package main

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"os/exec"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

type TrialCommand struct {
	RefreshEvery int
	Action, Mode string
	Rate         int
	Layout       settings
}

type operation struct {
	Preference string
	TrialCommand
	Model, Step                                                      string
	SkipRefresh                                                      bool
	Visible, Detail, StripVisible, StripDetail, Torn, Location, Note string
}

type rateKey struct {
	Mode  string
	Rate  int
	Every int
}

type controller struct {
	mu         sync.Mutex
	browsers   atomic.Int32
	rates      sync.Map
	phase      atomic.Value
	api        *localAPI
	pair       *pairing
	process    *exec.Cmd
	input      io.WriteCloser
	replies    <-chan string
	closed     chan struct{}
	model      string
	log        *log.Logger
	last       time.Time
	stageError string
}

func (c *controller) releaseWorker() {
	if c.process == nil {
		return
	}
	close(c.closed)
	c.input.Close()
	done := make(chan struct{})
	go func(cmd *exec.Cmd) { cmd.Wait(); close(done) }(c.process)
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		c.process.Process.Kill()
		<-done
	}
	c.process = nil
}

func (c *controller) stop() error {
	c.releaseWorker()
	if c.pair != nil {
		if err := c.api.command("connect-device", *c.pair); err != nil {
			return err
		}
		if err := c.api.waitPair(*c.pair, true); err != nil {
			return err
		}
		c.log.Println("Hellgato reconnected")
		c.pair = nil
	}
	c.model = ""
	return nil
}

func (c *controller) detach(model string) error {
	api, err := readAPI()
	if err != nil || api == nil {
		return err
	}
	pair, err := api.selected(model)
	if err != nil || pair == nil {
		return err
	}
	c.api, c.pair = api, pair
	if err := api.command("disconnect-device", *pair); err != nil {
		return err
	}
	return api.waitPair(*pair, false)
}

func (c *controller) receive(stdout io.Reader, replies chan<- string, closed <-chan struct{}) {
	defer close(replies)
	lines := bufio.NewScanner(stdout)
	hidFailed := false
	for lines.Scan() {
		line := lines.Text()
		c.log.Println(line)
		switch {
		case strings.HasPrefix(line, "RATE "):
			var m measurement
			if json.Unmarshal([]byte(strings.TrimPrefix(line, "RATE ")), &m) == nil {
				c.rates.Store(rateKey{m.Mode, m.Target, m.RefreshEvery}, m)
			}
		case strings.HasPrefix(line, "BASELINE"), strings.HasPrefix(line, "Queued number"), strings.HasPrefix(line, "FINAL NUMBER"):
			c.phase.Store(line)
		}
		if hidFailed {
			continue
		}
		switch {
		case strings.Contains(line, "hid_write FAILED"):
			hidFailed = true
			line = "PROBE_ERROR USB_WRITE_FAILED: " + line
		case line == "PROBE_OK", strings.HasPrefix(line, "PROBE_ERROR "):
		default:
			continue
		}
		select {
		case replies <- line:
		case <-closed:
			return
		}
	}
}

func (c *controller) await(timeout time.Duration) error {
	select {
	case reply, ok := <-c.replies:
		if !ok {
			return errors.New("USB worker exited")
		}
		if reply != "PROBE_OK" {
			return errors.New(reply)
		}
		return nil
	case <-time.After(timeout):
		return errors.New("USB worker timed out")
	}
}

func (c *controller) open(model string) error {
	path, err := os.Executable()
	if err != nil {
		return err
	}
	cmd := exec.Command(path, "--usb-worker", model)
	in, err := cmd.StdinPipe()
	if err != nil {
		return err
	}
	out, err := cmd.StdoutPipe()
	if err != nil {
		in.Close()
		return err
	}
	cmd.Stderr = cmd.Stdout
	if err := cmd.Start(); err != nil {
		in.Close()
		out.Close()
		return err
	}
	replies := make(chan string, 1)
	c.process, c.input, c.replies, c.closed = cmd, in, replies, make(chan struct{})
	go c.receive(out, replies, c.closed)
	return c.await(20 * time.Second)
}

func validTrial(op operation) bool {
	if op.Step == "numbers" {
		return op.Mode == "slots" && op.Rate == 0 && op.SkipRefresh && op.RefreshEvery == 0
	}
	return op.Step == "motion" && (op.Rate == 30 || op.Rate == 60) && !op.SkipRefresh && ((op.Mode == "full" && op.RefreshEvery == 0) || (op.Mode == "slots" && (op.RefreshEvery == 1 || op.RefreshEvery == 14)))
}

func (c *controller) observe(op operation) error {
	answer := func(v string) bool { return v == "yes" || v == "no" || v == "unsure" }
	pair := func(v, d string) bool {
		return answer(v) && ((v == "yes" && answer(d)) || (v != "yes" && d == "unobserved"))
	}
	if !validTrial(op) || len([]rune(op.Note)) > 300 {
		return errors.New("invalid observation")
	}
	record := map[string]any{"model": op.Model, "mode": op.Mode, "step": op.Step, "fps": op.Rate, "skipRefresh": op.SkipRefresh, "refreshEvery": op.RefreshEvery, "transportError": c.stageError, "note": op.Note}
	if op.Step == "numbers" {
		if !pair(op.Visible, op.Detail) || !pair(op.StripVisible, op.StripDetail) {
			return errors.New("invalid number observation")
		}
		record["keysVisible"], record["keysIntermediateDigits"] = op.Visible, op.Detail
		record["stripVisible"], record["stripIntermediateDigits"] = op.StripVisible, op.StripDetail
	} else {
		if !pair(op.Visible, op.Torn) {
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
		record["videoVisible"], record["earthTorn"] = op.Visible, op.Torn
	}
	b, err := json.Marshal(record)
	if err == nil {
		c.log.Printf("USER_OBSERVATION %s", b)
	}
	return err
}

func (c *controller) handle(op operation) (err error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	defer func() { c.last = time.Now() }()
	switch op.Action {
	case "stop":
		return c.stop()
	case "ping":
		return nil
	}
	if (op.Model != "pro" && op.Model != "cn") || (op.Mode != "slots" && op.Mode != "full") {
		return errors.New("unknown device or transmission mode")
	}
	switch op.Action {
	case "begin":
		if c.model != "" {
			return errors.New("cycle already running")
		}
		c.rates.Clear()
		c.stageError = ""
		c.log.Printf("TRIAL_BEGIN model=%s", op.Model)
		return nil
	case "comparison":
		if op.Mode != "slots" || (op.Rate != 30 && op.Rate != 60) {
			return errors.New("invalid comparison")
		}
		switch op.Preference {
		case "each", "batch", "same", "unsure":
		default:
			return errors.New("invalid preference")
		}
		for _, every := range []int{1, 14} {
			result, ok := c.rates.Load(rateKey{"slots", op.Rate, every})
			if !ok || !result.(measurement).Complete {
				return errors.New("incomplete refresh comparison")
			}
		}
		record, _ := json.Marshal(map[string]any{"model": op.Model, "fps": op.Rate, "preference": op.Preference})
		c.log.Printf("REFRESH_COMPARISON %s", record)
		return nil
	case "observation":
		return c.observe(op)
	}
	if err := op.Layout.validate(); err != nil {
		return err
	}
	if c.model != "" && c.model != op.Model {
		return errors.New("device changed during cycle")
	}
	switch op.Action {
	case "start", "open":
		if c.model == "" {
			c.model = op.Model
			if err := c.detach(op.Model); err != nil {
				return errors.Join(err, c.stop())
			}
		} else if op.Action == "start" {
			return errors.New("cycle already running")
		}
		c.releaseWorker()
		if err := c.open(op.Model); err != nil {
			c.stageError = err.Error()
			return err
		}
		if op.Action == "open" {
			return nil
		}
		op.Action = "preview"
	case "numbers", "motion":
		if op.Action != op.Step || !validTrial(op) {
			return errors.New("invalid trial")
		}
	case "preview":
	default:
		return errors.New("unknown action")
	}
	if c.process == nil {
		return errors.New("device is not open")
	}
	b, err := json.Marshal(op.TrialCommand)
	if err != nil {
		return err
	}
	c.log.Printf("DEVICE_REQUEST model=%s %s", op.Model, b)
	c.stageError = ""
	if _, err = c.input.Write(append(b, '\n')); err == nil {
		err = c.await(90 * time.Second)
	}
	if err != nil {
		c.stageError = err.Error()
		return fmt.Errorf("%s: %w", op.Action, err)
	}
	return nil
}
