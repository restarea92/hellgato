package main

import (
	"encoding/json"

	"fmt"
	"time"
)

type display interface {
	clear() error
	full([]byte) error
	slot(int, []byte) error
	refresh() error
	heartbeat() error
}

type measurement struct {
	Target                               int
	Mode                                 string
	Images, Batches, Bytes, RefreshCalls int
	SkipRefresh                          bool
	Seconds                              float64
	Complete                             bool
}

func sendSample(d display, tiles []tile, s sample, m *measurement) error {
	if m.Mode == "slots" {
		for i, t := range tiles {
			data := s.slots[i]
			if err := d.slot(t.Slot, data); err != nil {
				return fmt.Errorf("slot %d: %w", t.Slot, err)
			}
			m.Images++
			m.Bytes += len(data)
		}
	} else {
		if err := d.full(s.full); err != nil {
			return err
		}
		m.Images++
		m.Bytes += len(s.full)
	}
	if !m.SkipRefresh {
		if err := d.refresh(); err != nil {
			return err
		}
		m.RefreshCalls++
	}
	m.Batches++
	return nil
}
func report(m measurement) { b, _ := json.Marshal(m); fmt.Println("RATE", string(b)) }
func stage(d display, tiles []tile, all []sample, mode string, rate int, skipRefresh bool, duration time.Duration, now func() time.Time, sleep func(time.Duration), publish func(measurement)) error {
	m := measurement{Target: rate, Mode: mode, SkipRefresh: skipRefresh}
	start := now()
	publish(m)
	nextReport := start.Add(time.Second)
	nextHeartbeat := start.Add(3 * time.Second)
	for {
		elapsed := now().Sub(start)
		if elapsed >= duration {
			break
		}
		tick := int64(elapsed) * int64(rate) / int64(time.Second)
		// The stripes travel at 60 pixels per second in every stage.
		pose := tick * 60 / int64(rate) % int64(len(all))
		err := sendSample(d, tiles, all[pose], &m)
		current := now()
		m.Seconds = current.Sub(start).Seconds()
		if err != nil {
			publish(m)
			return err
		}
		if !current.Before(nextReport) {
			publish(m)
			nextReport = current.Add(time.Second)
		}
		if !current.Before(nextHeartbeat) {
			if err := d.heartbeat(); err != nil {
				return err
			}
			nextHeartbeat = current.Add(3 * time.Second)
		}
		next := start.Add(time.Duration(((tick+1)*int64(time.Second) + int64(rate) - 1) / int64(rate)))
		if delay := next.Sub(now()); delay > 0 {
			sleep(delay)
		}
	}
	m.Seconds = now().Sub(start).Seconds()
	m.Complete = true
	publish(m)
	return nil
}
