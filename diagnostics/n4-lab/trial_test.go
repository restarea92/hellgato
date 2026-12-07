package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"image/jpeg"
	"slices"
	"testing"
)

type traceDevice struct {
	calls []string
	data  [][]byte
	fail  string
}

var testUSBError = errors.New("USB failure")

func (d *traceDevice) event(name string) error {
	d.calls = append(d.calls, name)
	if d.fail == name {
		return testUSBError
	}
	return nil
}
func (d *traceDevice) Close() error            { return d.event("close") }
func (d *traceDevice) BeginCalibration() error { return d.event("begin calibration") }
func (d *traceDevice) BeginFull() error        { return d.event("begin full") }
func (d *traceDevice) Heartbeat() error        { return d.event("heartbeat") }
func (d *traceDevice) Refresh() error          { return d.event("refresh") }
func (d *traceDevice) WriteSlot(slot int, data []byte) error {
	d.data = append(d.data, data)
	return d.event(fmt.Sprintf("slot %d", slot))
}
func (d *traceDevice) WriteFull(data []byte, w, h int) error {
	d.data = append(d.data, data)
	return d.event(fmt.Sprintf("full %dx%d", w, h))
}

func TestSlotRefreshBoundaries(t *testing.T) {
	layout := defaults("pro")
	frame := encodedFrame{}
	for _, tile := range layout.Tiles {
		frame.slots = append(frame.slots, []byte{byte(tile.Slot)})
	}
	for _, interval := range []int{0, 1, 14} {
		var order []string
		for i, tile := range layout.Tiles {
			order = append(order, fmt.Sprintf("slot %d", tile.Slot))
			if interval == 1 || interval == 14 && i == 13 {
				order = append(order, "refresh")
			}
		}
		for _, failure := range []string{"", "slot 4", "refresh"} {
			t.Run(fmt.Sprintf("interval-%d/fail-%s", interval, failure), func(t *testing.T) {
				stats := Stats{}
				d := &traceDevice{fail: failure}
				err := sendFrame(context.Background(), d, layout, frame, Trial{Mode: "slots", RefreshEvery: interval}, &stats)
				want := order
				wantBatches := 1
				failedIndex := slices.Index(order, failure)
				if failedIndex >= 0 {
					want = order[:failedIndex+1]
					wantBatches = 0
					if !errors.Is(err, testUSBError) {
						t.Fatal(err)
					}
				} else if err != nil {
					t.Fatal(err)
				}
				refreshes := 0
				for _, call := range want {
					if call == "refresh" {
						refreshes++
					}
				}
				images := len(want) - refreshes
				if failedIndex >= 0 && failure != "refresh" {
					images--
				}
				if !slices.Equal(d.calls, want) || stats.Images != images || stats.Bytes != images || stats.Batches != wantBatches || stats.Refreshes != refreshes {
					t.Fatalf("calls %v stats %+v", d.calls, stats)
				}
				for i, data := range d.data {
					if !bytes.Equal(data, frame.slots[i]) {
						t.Fatal("different JPEG sent to slot", i)
					}
				}
			})
		}
	}
}

func TestFullUsesActualCanvasAndRefreshesOnlySubmittedJPEG(t *testing.T) {
	layout := defaults("pro")
	layout.Width++
	frame := encodedFrame{full: []byte("JPEG")}
	name := fmt.Sprintf("full %dx%d", layout.Width, layout.Height)
	for _, failure := range []string{"", name, "refresh"} {
		d := &traceDevice{fail: failure}
		stats := Stats{}
		err := sendFrame(context.Background(), d, layout, frame, Trial{Mode: "full"}, &stats)
		expect := []string{name, "refresh"}
		if failure == name {
			expect = expect[:1]
		}
		if !slices.Equal(d.calls, expect) || len(d.data) != 1 || !bytes.Equal(d.data[0], frame.full) {
			t.Fatal(d.calls)
		}
		if (failure == "") != (err == nil) || (stats.Batches == 1) != (failure == "") {
			t.Fatal(err, stats)
		}
	}
}

func TestCalibrationWritesOneJPEGPerSlot(t *testing.T) {
	d := new(traceDevice)
	layout := defaults("pro")
	if err := showCalibration(d, layout); err != nil {
		t.Fatal(err)
	}
	if len(d.calls) != len(layout.Tiles) {
		t.Fatal(d.calls)
	}
	for i, area := range layout.Tiles {
		config, err := jpeg.DecodeConfig(bytes.NewReader(d.data[i]))
		if err != nil || config.Width != area.Output[0] || config.Height != area.Output[1] {
			t.Fatal(config, err)
		}
	}
}

func TestCancelledTrialDoesNotTouchUSB(t *testing.T) {
	d := new(traceDevice)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	err := playTrial(ctx, d, defaults("cn"), Trial{Mode: "full", FPS: 30, FirstFull: true}, func(Stats) {})
	if !errors.Is(err, context.Canceled) || len(d.calls) != 0 {
		t.Fatal(err, d.calls)
	}
}

func TestCalibrationClearsPreviousFrameAndKeys(t *testing.T) {
	const handle = uintptr(0x1122)
	expected := []string{"clear_task_queue", "clear_background_frame_stream", "clear_all_keys", "refresh"}
	for _, model := range []string{"pro", "cn"} {
		for index := -1; index < len(expected); index++ {
			var calls []string
			err := clearForCalibration(model, handle, func(name string, args ...uintptr) error {
				calls = append(calls, name)
				want := []uintptr{handle}
				if name == "clear_background_frame_stream" {
					want = append(want, 0x03)
				}
				if !slices.Equal(args, want) {
					t.Fatalf("%s: %v", name, args)
				}
				if len(calls)-1 == index {
					return testUSBError
				}
				return nil
			})
			want := expected
			if model == "pro" && index >= 0 {
				want = want[:index+1]
				if !errors.Is(err, testUSBError) {
					t.Fatal(err)
				}
			} else if err != nil {
				t.Fatal(err)
			}
			if !slices.Equal(calls, want) {
				t.Fatal(model, index, calls)
			}
		}
	}
}
