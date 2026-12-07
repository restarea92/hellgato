package main

import (
	"context"
	"errors"
	"fmt"
	"time"
)

type Device interface {
	Close() error
	Heartbeat() error
	BeginCalibration() error
	BeginFull() error
	WriteFull(data []byte, width, height int) error
	WriteSlot(id int, data []byte) error
	Refresh() error
}

const playbackDuration = 8 * time.Second
const heartbeatPeriod = 3 * time.Second

func showCalibration(device Device, layout settings) error {
	if err := layout.validate(); err != nil {
		return err
	}
	frame, err := calibrationFrame(layout)
	if err != nil {
		return err
	}
	return sendFrame(context.Background(), device, layout, frame, Trial{Mode: "slots"}, &Stats{})
}

func sendFrame(ctx context.Context, d Device, layout settings, frame encodedFrame, trial Trial, stats *Stats) error {
	refresh := func() error { stats.Refreshes++; return d.Refresh() }
	if err := ctx.Err(); err != nil {
		return err
	}
	if trial.Mode == "full" {
		if len(frame.full) == 0 {
			return errors.New("empty full JPEG")
		}
		if err := d.WriteFull(frame.full, layout.Width, layout.Height); err != nil {
			return err
		}
		stats.Images++
		stats.Bytes += len(frame.full)
		if err := refresh(); err != nil {
			return err
		}
	} else {
		if len(frame.slots) != len(layout.Tiles) {
			return errors.New("incorrect tile image count")
		}
		for i, tile := range layout.Tiles {
			if err := ctx.Err(); err != nil {
				return err
			}
			data := frame.slots[i]
			if len(data) == 0 {
				return fmt.Errorf("empty JPEG for slot %d", tile.Slot)
			}
			if err := d.WriteSlot(tile.Slot, data); err != nil {
				return fmt.Errorf("slot %d: %w", tile.Slot, err)
			}
			stats.Images++
			stats.Bytes += len(data)
			if trial.RefreshEvery > 0 && (i+1)%trial.RefreshEvery == 0 {
				if err := refresh(); err != nil {
					return fmt.Errorf("refresh after slot %d: %w", tile.Slot, err)
				}
			}
		}
	}
	stats.Batches++
	return nil
}

func waitUntil(ctx context.Context, device Device, deadline time.Time, beats <-chan time.Time) error {
	clock := time.NewTimer(time.Until(deadline))
	defer clock.Stop()
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-beats:
			if err := device.Heartbeat(); err != nil {
				return err
			}
		case <-clock.C:
			return nil
		}
	}
}

func prepareMotion(ctx context.Context, d Device, layout settings, trial Trial, beats <-chan time.Time) ([]encodedFrame, error) {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	type result struct {
		frames []encodedFrame
		err    error
	}
	done := make(chan result, 1)
	go func() { frames, err := motionFrames(ctx, layout, trial.Mode, trial.FPS); done <- result{frames, err} }()
	for {
		select {
		case <-ctx.Done():
			<-done
			return nil, ctx.Err()
		case <-beats:
			if err := d.Heartbeat(); err != nil {
				cancel()
				<-done
				return nil, err
			}
		case result := <-done:
			return result.frames, result.err
		}
	}
}

func playTrial(ctx context.Context, device Device, layout settings, trial Trial, rate func(Stats)) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := layout.validate(); err != nil {
		return err
	}
	beats := time.NewTicker(heartbeatPeriod)
	defer beats.Stop()
	var stats Stats
	if trial.Mode == "numbers" {
		if trial.RefreshEvery != 0 || trial.FPS != 0 {
			return errors.New("invalid number trial settings")
		}
		start := time.Now()
		for n := 0; n <= 10; n++ {
			frame, err := numberFrame(layout, n)
			if err != nil {
				return err
			}
			if err := sendFrame(ctx, device, layout, frame, trial, &stats); err != nil {
				return err
			}
			stats.Seconds = time.Since(start).Seconds()
			rate(stats)
			pause := 400 * time.Millisecond
			if n == 0 {
				pause = time.Second
			}
			if err := waitUntil(ctx, device, time.Now().Add(pause), beats.C); err != nil {
				return err
			}
		}
		return nil
	}
	switch trial.Mode {
	case "slots":
		if trial.RefreshEvery != 1 && trial.RefreshEvery != len(layout.Tiles) {
			return fmt.Errorf("unsupported tile refresh interval %d", trial.RefreshEvery)
		}
	case "full":
		if trial.RefreshEvery != 0 {
			return errors.New("invalid full-frame refresh interval")
		}
	default:
		return fmt.Errorf("unknown trial %q", trial.Mode)
	}
	if trial.FPS != 30 && trial.FPS != 60 {
		return fmt.Errorf("unsupported FPS %d", trial.FPS)
	}
	frames, err := prepareMotion(ctx, device, layout, trial, beats.C)
	if err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if len(frames) == 0 {
		return errors.New("empty motion sequence")
	}
	if trial.Mode == "full" && trial.FirstFull {
		if err := device.BeginFull(); err != nil {
			return err
		}
	}
	start := time.Now()
	nextReport := start.Add(time.Second)
	defer func() { stats.Seconds = time.Since(start).Seconds(); rate(stats) }()
	for elapsed := time.Since(start); elapsed < playbackDuration; elapsed = time.Since(start) {
		tick := elapsed.Nanoseconds() * int64(trial.FPS) / int64(time.Second)
		if err := sendFrame(ctx, device, layout, frames[tick%int64(len(frames))], trial, &stats); err != nil {
			return err
		}
		now := time.Now()
		if !now.Before(nextReport) {
			stats.Seconds = now.Sub(start).Seconds()
			rate(stats)
			nextReport = now.Add(time.Second)
		}
		select {
		case <-beats.C:
			if err := device.Heartbeat(); err != nil {
				return err
			}
		default:
		}
		// Round up so the next write cannot reuse this frame's time slot.
		next := time.Duration(((tick+1)*int64(time.Second) + int64(trial.FPS) - 1) / int64(trial.FPS))
		deadline := start.Add(next)
		if time.Now().Before(deadline) {
			if err := waitUntil(ctx, device, deadline, beats.C); err != nil {
				return err
			}
		}
	}
	return nil
}
