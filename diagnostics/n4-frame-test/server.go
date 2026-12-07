package main

import (
	"crypto/rand"
	_ "embed"
	"encoding/hex"
	"encoding/json"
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
	"time"
)

//go:embed ui.html
var page string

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
				for _, rate := range []int{30, 60} {
					for _, every := range []int{0, 1, 14} {
						if m, ok := c.rates.Load(rateKey{mode, rate, every}); ok {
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
			w.Header().Set("Content-Disposition", "attachment; filename=n4-frame-test.log")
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
	fmt.Println("N4 Frame Test", address, "\nLog:", f.Name())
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
				if c.browsers.Load() == 0 && time.Since(c.last) > 45*time.Second && (c.process != nil || c.pair != nil) {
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
