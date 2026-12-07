package main

import (
	"bytes"
	"errors"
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

func setSlots(d display, tiles []tile, s sample, prev *sample) (int, error) {
	count := 0
	for i, t := range tiles {
		if prev != nil && bytes.Equal(prev.slots[i], s.slots[i]) {
			continue
		}
		if err := d.slot(t.Slot, s.slots[i]); err != nil {
			return count, fmt.Errorf("slot %d: %w", t.Slot, err)
		}
		count++
	}
	return count, nil
}
func playback(d display, tiles []tile, all []sample, mode string) error {
	if mode != "full" && mode != "slots" {
		return errors.New("unknown mode")
	}
	start := time.Now()
	nextHeartbeat := start.Add(3 * time.Second)
	sent := 0
	skipped := 0
	last := -1
	for {
		elapsed := time.Since(start)
		i := int(elapsed * time.Duration(fps) / time.Second)
		if i >= len(all) {
			break
		}
		if i == last {
			time.Sleep(time.Until(start.Add(time.Duration(last+1) * time.Second / fps)))
			continue
		}
		skipped += i - last - 1
		if time.Now().After(nextHeartbeat) {
			if e := d.heartbeat(); e != nil {
				return e
			}
			nextHeartbeat = time.Now().Add(3 * time.Second)
		}
		var e error
		n := 1
		payload := len(all[i].full)
		if mode == "slots" {
			var prev *sample
			if last >= 0 {
				prev = &all[last]
			}
			n, e = setSlots(d, tiles, all[i], prev)
			payload = 0
			for j, b := range all[i].slots {
				if prev == nil || !bytes.Equal(b, prev.slots[j]) {
					payload += len(b)
				}
			}
		} else {
			e = d.full(all[i].full)
		}
		if e != nil {
			return e
		}
		if e = d.refresh(); e != nil {
			return e
		}
		fmt.Printf("frame=%d writes=%d jpeg_bytes=%d elapsed_ms=%d\n", i, n, payload, time.Since(start).Milliseconds())
		sent++
		last = i
	}
	skipped += len(all) - last - 1
	fmt.Printf("submitted=%d skipped=%d; visible output requires observation\n", sent, skipped)
	return nil
}
