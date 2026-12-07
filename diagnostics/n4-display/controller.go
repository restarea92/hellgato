package main

import (
	"bufio"
	"crypto/rand"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

//go:embed ui.html
var page string

type controller struct {
	browsers atomic.Int32
	rates    sync.Map
	phase    atomic.Value
	mu       sync.Mutex
	api      *localAPI
	pair     *pairing
	child    *exec.Cmd
	pipe     io.WriteCloser
	result   chan string
	model    string
	log      *log.Logger
	last     time.Time
}

func (c *controller) stop() error {
	if c.child != nil {
		c.pipe.Close()
		done := make(chan error, 1)
		go func() { done <- c.child.Wait() }()
		select {
		case <-done:
		case <-time.After(2 * time.Second):
			c.child.Process.Kill()
			<-done
		}
		c.child = nil
	}
	if c.pair != nil {
		if e := c.api.command("connect-device", *c.pair); e != nil {
			return e
		}
		if e := c.api.waitPair(*c.pair, true); e != nil {
			return e
		}
		c.pair = nil
		c.log.Println("Hellgato reconnected")
	}
	return nil
}
func (c *controller) ack(deadline time.Duration) error {
	select {
	case line, ok := <-c.result:
		if !ok {
			return errors.New("USB worker exited; see log")
		}
		if line != "PROBE_OK" {
			return errors.New(line)
		}
		return nil
	case <-time.After(deadline):
		return errors.New("USB operation timed out")
	}
}
func (c *controller) start(model string) error {
	a, e := readAPI()
	if e != nil {
		return e
	}
	c.api = a
	if a != nil {
		p, e := a.selected(model)
		if e != nil {
			return e
		}
		if p != nil {
			c.pair = p
			if e = a.command("disconnect-device", *p); e != nil {
				return e
			}
			if e = a.waitPair(*p, false); e != nil {
				return e
			}
		}
	}
	for i := 3; i > 0; i-- {
		c.phase.Store(fmt.Sprintf("기기 연결까지 %d초", i))
		c.log.Printf("USB test in %d", i)
		time.Sleep(time.Second)
	}
	path, e := os.Executable()
	if e != nil {
		return e
	}
	cmd := exec.Command(path, "--usb-worker", model)
	stdin, e := cmd.StdinPipe()
	if e != nil {
		return e
	}
	stdout, e := cmd.StdoutPipe()
	if e != nil {
		return e
	}
	cmd.Stderr = cmd.Stdout
	if e = cmd.Start(); e != nil {
		return e
	}
	c.child, c.pipe, c.model = cmd, stdin, model
	result := make(chan string, 2)
	c.result = result
	go func() {
		defer close(result)
		s := bufio.NewScanner(stdout)
		nativeFailed := false
		for s.Scan() {
			line := s.Text()
			c.log.Println(line)
			if strings.Contains(line, "hid_write FAILED") {
				if !nativeFailed {
					result <- "PROBE_ERROR USB_WRITE_FAILED: " + line
					nativeFailed = true
				}
				continue
			}
			if nativeFailed {
				continue
			}
			switch {
			case strings.HasPrefix(line, "RATE "):
				var m measurement
				if json.Unmarshal([]byte(strings.TrimPrefix(line, "RATE ")), &m) == nil {
					c.rates.Store(rateKey{m.Mode, m.Target, m.SkipRefresh}, m)
					c.phase.Store(fmt.Sprintf("%d FPS 전송 측정 중", m.Target))
				}
			case strings.HasPrefix(line, "BASELINE"):
				c.phase.Store("기준 숫자 0 표시")
			case strings.HasPrefix(line, "Queued number"):
				c.phase.Store(strings.Replace(strings.TrimSuffix(line, " on all 14 slots"), "Queued number ", "전송 숫자 ", 1))
			case strings.Contains(line, "FINAL NUMBER"):
				c.phase.Store("마지막 숫자 10 확인")
			case strings.HasPrefix(line, "MOTION"):
				c.phase.Store("오른쪽으로 이동하는 지구 사진 · 버튼 사이 움직임 확인")
			}
			if strings.Contains(line, "PROBE_OK") || strings.Contains(line, "PROBE_ERROR") {
				result <- line[strings.Index(line, "PROBE_"):]
			}
		}
	}()
	return c.ack(20 * time.Second)
}

type rateKey struct {
	Mode string
	Rate int
	Skip bool
}

func validTrial(op operation) bool {
	switch op.Step {
	case "numbers":
		return op.Mode == "slots" && op.Rate == 0 && op.SkipRefresh
	case "motion":
		return (op.Rate == 10 || op.Rate == 20 || op.Rate == 30 || op.Rate == 60) && op.SkipRefresh
	}
	return false
}
func validAnswer(s string) bool { return s == "yes" || s == "no" || s == "unsure" }
func (c *controller) handle(op operation) (err error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	defer func() { c.last = time.Now() }()
	if op.Action == "stop" {
		return c.stop()
	}
	if op.Action == "ping" {
		return nil
	}
	if op.Model != "cn" && op.Model != "pro" || op.Mode != "full" && op.Mode != "slots" {
		return errors.New("invalid model or mode")
	}
	if op.Action == "observation" {
		validPair := func(v, d string) bool {
			return validAnswer(v) && (v == "yes" && validAnswer(d) || v != "yes" && d == "unobserved")
		}
		if !validTrial(op) || len([]rune(op.Note)) > 300 {
			return errors.New("invalid observation")
		}
		record := map[string]any{"model": op.Model, "mode": op.Mode, "step": op.Step, "fps": op.Rate, "skipRefresh": op.SkipRefresh, "note": op.Note}
		if op.Step == "numbers" {
			if !validPair(op.Visible, op.Detail) || !validPair(op.StripVisible, op.StripDetail) {
				return errors.New("invalid digit observation")
			}
			record["keysVisible"] = op.Visible
			record["stripVisible"] = op.StripVisible
			record["keysIntermediateDigits"] = op.Detail
			record["stripIntermediateDigits"] = op.StripDetail
		} else {
			if !validPair(op.Visible, op.Torn) {
				return errors.New("invalid motion observation")
			}
			if op.Torn == "yes" {
				if op.Location != "buttons" && op.Location != "strip" && op.Location != "both" {
					return errors.New("invalid tear location")
				}
				record["tearLocation"] = op.Location
			} else if op.Location != "" {
				return errors.New("unexpected tear location")
			}
			record["videoVisible"] = op.Visible
			record["earthTorn"] = op.Torn
		}
		b, _ := json.Marshal(record)
		c.log.Printf("USER_OBSERVATION %s", b)
		return nil
	}
	if op.Action == "begin" {
		c.rates.Clear()
		c.log.Printf("TRIAL_BEGIN model=%s plan=%q", op.Model, op.Note)
		return nil
	}
	if (op.Action == "motion" || op.Action == "numbers") && (op.Step != op.Action || !validTrial(op)) {
		return errors.New("invalid trial")
	}
	if e := op.Layout.validate(); e != nil {
		return e
	}
	b, e := json.Marshal(op)
	if e != nil {
		return e
	}
	c.log.Print(string(b))
	if op.Action == "start" || op.Action == "open" {
		if c.child != nil || c.pair != nil {
			return errors.New("finish the current session first")
		}
		if e = c.start(op.Model); e != nil {
			return errors.Join(e, c.stop())
		}
		if op.Action == "open" {
			return nil
		}
		op.Action = "preview"
		b, _ = json.Marshal(op)
	} else if op.Action != "preview" && op.Action != "numbers" && op.Action != "motion" {
		return errors.New("unsupported operation")
	}
	if c.child == nil || c.model != op.Model {
		return errors.New("open the device preview first")
	}

	if _, e = c.pipe.Write(append(b, '\n')); e == nil {
		e = c.ack(90 * time.Second)
	}
	if e != nil {
		e = errors.Join(e, c.stop())
	}
	return e
}
func serve() error {
	listener, e := net.Listen("tcp4", "127.0.0.1:0")
	if e != nil {
		return e
	}
	defer listener.Close()
	output, e := os.UserConfigDir()
	if e != nil {
		return e
	}
	output = filepath.Join(output, "HellgatoDiagnostics")
	if e = os.MkdirAll(output, 0700); e != nil {
		return e
	}
	f, e := os.CreateTemp(output, "n4-"+time.Now().Format("20060102-150405")+"-*.log")
	if e != nil {
		return e
	}
	defer f.Close()
	logger := log.New(io.MultiWriter(os.Stdout, f), "", log.Ltime|log.Lmicroseconds)
	c := controller{log: logger, last: time.Now()}
	secret := make([]byte, 24)
	if _, e = rand.Read(secret); e != nil {
		return e
	}
	origin := "http://" + listener.Addr().String()
	route := "/" + hex.EncodeToString(secret)
	mux := http.NewServeMux()
	mux.HandleFunc(route+"/", func(w http.ResponseWriter, r *http.Request) {
		if r.Host != listener.Addr().String() {
			http.Error(w, "invalid host", 403)
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("X-Frame-Options", "DENY")
		switch {
		case r.Method == "GET" && r.URL.Path == route+"/":
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			io.WriteString(w, page)
		case r.Method == "GET" && r.URL.Path == route+"/settings":
			json.NewEncoder(w).Encode(map[string]settings{"pro": defaults("pro"), "cn": defaults("cn")})
		case r.Method == "GET" && r.URL.Path == route+"/rates":
			rows := []measurement{}
			for _, mode := range []string{"slots", "full"} {
				for _, rate := range []int{10, 20, 30, 60} {
					for _, skip := range []bool{false, true} {
						if m, ok := c.rates.Load(rateKey{mode, rate, skip}); ok {
							rows = append(rows, m.(measurement))
						}
					}
				}
			}
			json.NewEncoder(w).Encode(rows)
		case r.Method == "GET" && r.URL.Path == route+"/presence":
			w.Header().Set("Content-Type", "text/event-stream")
			io.WriteString(w, ": connected\n\n")
			w.(http.Flusher).Flush()
			c.browsers.Add(1)
			defer c.browsers.Add(-1)
			<-r.Context().Done()
		case r.Method == "GET" && r.URL.Path == route+"/phase":
			if phase, ok := c.phase.Load().(string); ok {
				io.WriteString(w, phase)
			}
		case r.Method == "GET" && r.URL.Path == route+"/log":
			w.Header().Set("Content-Disposition", "attachment; filename=n4-display.log")
			http.ServeFile(w, r, f.Name())
		case r.Method == "POST" && r.URL.Path == route+"/device" && r.Header.Get("Origin") == origin:
			var op operation
			if e := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16384)).Decode(&op); e != nil {
				http.Error(w, "invalid request", 400)
				return
			}
			if e := c.handle(op); e != nil {
				logger.Println("ERROR", e)
				http.Error(w, e.Error(), 409)
				return
			}
			w.WriteHeader(204)
		default:
			http.NotFound(w, r)
		}
	})
	done := make(chan os.Signal, 1)
	signal.Notify(done, os.Interrupt)
	defer signal.Stop(done)
	go http.Serve(listener, mux)
	address := origin + route + "/"
	fmt.Println("N4 Display Test", address, "\nLog:", f.Name())
	if runtime.GOOS == "windows" {
		if e := exec.Command("rundll32.exe", "url.dll,FileProtocolHandler", address).Start(); e != nil {
			fmt.Println(e)
		}
	}
	ticker := time.NewTicker(5 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-done:
			c.mu.Lock()
			defer c.mu.Unlock()
			return c.stop()
		case <-ticker.C:
			if c.mu.TryLock() {
				if c.browsers.Load() == 0 && time.Since(c.last) > 45*time.Second && (c.child != nil || c.pair != nil) {
					if e := c.stop(); e != nil {
						logger.Println(e)
					}
				}
				c.mu.Unlock()
			}
		}
	}
}
func main() {
	var e error
	if len(os.Args) == 3 && os.Args[1] == "--usb-worker" {
		e = worker(os.Args[2])
	} else {
		e = serve()
	}
	if e != nil {
		fmt.Fprintln(os.Stderr, e)
		os.Exit(1)
	}
}
