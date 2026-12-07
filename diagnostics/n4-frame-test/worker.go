package main

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"time"
)

const (
	heartbeatInterval = 3 * time.Second
	motionDuration    = 8 * time.Second
)

type display interface {
	clear() error
	discardQueuedWrites() error
	writable() error
	full([]byte, int, int) error
	refresh() error
	slot(int, []byte) error
	heartbeat() error
}

type measurement struct {
	Target, Images, Batches, Bytes, RefreshCalls, RefreshEvery int
	Mode                                                       string
	Seconds                                                    float64
	Complete, SkipRefresh                                      bool
}

type usbSession struct {
	device display
	model  string
	mode   string
}

func (s *usbSession) selectMode(mode string) error {
	if mode == "full" && s.mode == "slots" {
		for _, step := range []struct {
			name string
			run  func() error
		}{
			{"discard pending slot writes", s.device.discardQueuedWrites},
			{"clear slot overlays", s.device.clear},
		} {
			if err := step.run(); err != nil {
				if s.model == "pro" {
					return fmt.Errorf("%s: %w", step.name, err)
				}
				fmt.Printf("CN preparation: %s: %v; attempting full JPEG\n", step.name, err)
			}
		}
	}
	s.mode = mode
	return nil
}

func (s *usbSession) send(layout settings, data sample, m *measurement) error {
	if m.Mode == "slots" {
		if len(data.slots) != len(layout.Tiles) {
			return errors.New("slot image count differs from the layout")
		}
		for i, t := range layout.Tiles {
			jpeg := data.slots[i]
			if len(jpeg) == 0 {
				return fmt.Errorf("empty JPEG for slot %d", t.Slot)
			}
			if err := s.device.slot(t.Slot, jpeg); err != nil {
				return fmt.Errorf("slot %d: %w", t.Slot, err)
			}
			m.Images++
			m.Bytes += len(jpeg)
			if m.RefreshEvery > 0 && (i+1)%m.RefreshEvery == 0 {
				m.RefreshCalls++
				if err := s.device.refresh(); err != nil {
					return fmt.Errorf("refresh after slot %d: %w", t.Slot, err)
				}
			}
		}
	} else {
		if len(data.full) == 0 {
			return errors.New("empty full JPEG")
		}
		if s.model == "pro" {
			if err := s.device.writable(); err != nil {
				return err
			}
		}
		if err := s.device.full(data.full, layout.Width, layout.Height); err != nil {
			return err
		}
		m.Images++
		m.Bytes += len(data.full)
		m.RefreshCalls++
		if err := s.device.refresh(); err != nil {
			return err
		}
	}
	m.Batches++
	return nil
}

func emitRate(m measurement) {
	b, _ := json.Marshal(m)
	fmt.Println("RATE", string(b))
}

func (s *usbSession) wait(delay time.Duration, beats <-chan time.Time) error {
	timer := time.NewTimer(delay)
	defer timer.Stop()
	for {
		select {
		case <-timer.C:
			return nil
		case <-beats:
			if err := s.device.heartbeat(); err != nil {
				return err
			}
		}
	}
}

func (s *usbSession) numbers(layout settings, beats <-chan time.Time) error {
	for n := 0; n <= 10; n++ {
		data := sample{slots: make([][]byte, len(layout.Tiles))}
		for i, t := range layout.Tiles {
			w, h := t.Output[0], t.Output[1]
			var err error
			data.slots[i], err = wire(numeral(n, w, h), tile{Slot: t.Slot, Rect: [4]int{0, 0, w, h}, Output: t.Output})
			if err != nil {
				return err
			}
		}
		if err := s.send(layout, data, &measurement{Mode: "slots"}); err != nil {
			return err
		}
		var delay time.Duration
		switch n {
		case 0:
			fmt.Println("BASELINE 0")
			delay = time.Second
		case 10:
			fmt.Println("FINAL NUMBER 10")
			delay = 2 * time.Second
		default:
			fmt.Printf("Queued number %d on all 14 slots\n", n)
			delay = 400 * time.Millisecond
		}
		if err := s.wait(delay, beats); err != nil {
			return err
		}
	}
	return nil
}

func (s *usbSession) motion(cmd TrialCommand, beats <-chan time.Time) error {
	type result struct {
		frames []sample
		err    error
	}
	prepared := make(chan result, 1)
	go func() { frames, err := prepare(cmd.Layout, cmd.Mode, cmd.Rate); prepared <- result{frames, err} }()
	var data result
	for {
		select {
		case data = <-prepared:
			if data.err != nil {
				return data.err
			}
		case <-beats:
			if err := s.device.heartbeat(); err != nil {
				<-prepared
				return err
			}
			continue
		}
		break
	}
	if len(data.frames) == 0 {
		return errors.New("no frames to send")
	}
	if err := s.selectMode(cmd.Mode); err != nil {
		return err
	}
	start := time.Now()
	m := measurement{Target: cmd.Rate, Mode: cmd.Mode, RefreshEvery: cmd.RefreshEvery}
	defer func() { m.Seconds = time.Since(start).Seconds(); emitRate(m) }()
	emitRate(m)
	nextReport := start.Add(time.Second)
	for elapsed := time.Since(start); elapsed < motionDuration; elapsed = time.Since(start) {
		tick := int64(elapsed) * int64(cmd.Rate) / int64(time.Second)
		if err := s.send(cmd.Layout, data.frames[tick%int64(len(data.frames))], &m); err != nil {
			return err
		}
		now := time.Now()
		if !now.Before(nextReport) {
			m.Seconds = now.Sub(start).Seconds()
			emitRate(m)
			nextReport = now.Add(time.Second)
		}
		select {
		case <-beats:
			if err := s.device.heartbeat(); err != nil {
				return err
			}
		default:
		}
		// Round the next frame boundary up to a whole nanosecond.
		next := start.Add(time.Duration(((tick+1)*int64(time.Second) + int64(cmd.Rate) - 1) / int64(cmd.Rate)))
		if delay := time.Until(next); delay > 0 {
			time.Sleep(delay)
		}
	}
	m.Complete = true
	return nil
}

func (s *usbSession) execute(cmd TrialCommand, beats <-chan time.Time) error {
	if err := cmd.Layout.validate(); err != nil {
		return err
	}
	if cmd.Mode != "slots" && cmd.Mode != "full" {
		return fmt.Errorf("unknown mode %q", cmd.Mode)
	}
	switch cmd.Action {
	case "motion":
		switch cmd.Rate {
		case 30, 60:
		default:
			return fmt.Errorf("unknown rate %d", cmd.Rate)
		}
		if cmd.Mode == "slots" && cmd.RefreshEvery != 1 && cmd.RefreshEvery != len(cmd.Layout.Tiles) || cmd.Mode == "full" && cmd.RefreshEvery != 0 {
			return fmt.Errorf("invalid refresh interval %d for %s", cmd.RefreshEvery, cmd.Mode)
		}
		return s.motion(cmd, beats)
	case "preview":
		img, err := encodeCanvas(calibration(cmd.Layout), cmd.Layout, cmd.Mode)
		if err != nil {
			return err
		}
		if err := s.selectMode(cmd.Mode); err != nil {
			return err
		}
		return s.send(cmd.Layout, img, &measurement{Mode: cmd.Mode})
	case "numbers":
		if cmd.Mode != "slots" {
			return errors.New("numbers require per-slot output")
		}
		if err := s.selectMode(cmd.Mode); err != nil {
			return err
		}
		return s.numbers(cmd.Layout, beats)
	default:
		return fmt.Errorf("unknown action %q", cmd.Action)
	}
}

func worker(model string) error {
	if model != "pro" && model != "cn" {
		return fmt.Errorf("unknown model %q", model)
	}
	return hardware(model, func(d display) error {
		s := usbSession{model: model, device: d}
		scanner := bufio.NewScanner(os.Stdin)
		lines := make(chan string)
		done := make(chan struct{})
		defer close(done)
		go func() {
			defer close(lines)
			for scanner.Scan() {
				select {
				case lines <- scanner.Text():
				case <-done:
					return
				}
			}
		}()
		beats := time.NewTicker(heartbeatInterval)
		defer beats.Stop()
		fmt.Println("PROBE_OK")
		for {
			select {
			case <-beats.C:
				if err := d.heartbeat(); err != nil {
					return err
				}
			case line, ok := <-lines:
				if !ok {
					return scanner.Err()
				}
				var cmd TrialCommand
				err := json.Unmarshal([]byte(line), &cmd)
				if err == nil {
					err = s.execute(cmd, beats.C)
				}
				if err != nil {
					fmt.Println("PROBE_ERROR", err)
				} else {
					fmt.Println("PROBE_OK")
				}
			}
		}
	})
}
