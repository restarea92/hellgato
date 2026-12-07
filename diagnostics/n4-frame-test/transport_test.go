package main

import (
	"bytes"
	"errors"
	"fmt"
	"slices"
	"testing"
)

type recordedDisplay struct {
	calls    []string
	failures map[string]error
	frames   [][]byte
}

func (d *recordedDisplay) record(name string) error {
	d.calls = append(d.calls, name)
	return d.failures[name]
}
func (d *recordedDisplay) discardQueuedWrites() error { return d.record("discard") }
func (d *recordedDisplay) clear() error               { return d.record("clear") }
func (d *recordedDisplay) writable() error            { return d.record("writable") }
func (d *recordedDisplay) refresh() error             { return d.record("refresh") }
func (d *recordedDisplay) heartbeat() error           { return d.record("heartbeat") }
func (d *recordedDisplay) full(data []byte, width, height int) error {
	d.frames = append(d.frames, data)
	return d.record(fmt.Sprintf("full %dx%d", width, height))
}
func (d *recordedDisplay) slot(slot int, data []byte) error {
	d.frames = append(d.frames, data)
	return d.record(fmt.Sprintf("slot %d", slot))
}

func TestProTransitionSendsOnlyRealFrames(t *testing.T) {
	layout := defaults("pro")
	layout.Width++
	data := sample{full: []byte("real image")}
	d := new(recordedDisplay)
	s := usbSession{model: "pro", mode: "slots", device: d}
	m := measurement{Mode: "full"}
	for range 2 {
		if err := s.selectMode("full"); err != nil {
			t.Fatal(err)
		}
		if err := s.send(layout, data, &m); err != nil {
			t.Fatal(err)
		}
	}
	fullCall := fmt.Sprintf("full %dx%d", layout.Width, layout.Height)
	expect := []string{"discard", "clear", "writable", fullCall, "refresh", "writable", fullCall, "refresh"}
	if !slices.Equal(d.calls, expect) || m.Images != 2 || m.RefreshCalls != 2 || m.Batches != 2 {
		t.Fatal(d.calls, m)
	}
	for _, frame := range d.frames {
		if !bytes.Equal(frame, data.full) {
			t.Fatal("unexpected preliminary frame")
		}
	}
}

func TestUnsupportedCNStillSubmitsFullFrame(t *testing.T) {
	errUnsupported := errors.New("unsupported")
	layout := defaults("cn")
	fullCall := fmt.Sprintf("full %dx%d", layout.Width, layout.Height)
	d := &recordedDisplay{failures: map[string]error{"discard": errUnsupported, "clear": errUnsupported, fullCall: errUnsupported}}
	s := usbSession{model: "cn", mode: "slots", device: d}
	m := measurement{Mode: "full"}
	if err := s.selectMode("full"); err != nil {
		t.Fatal(err)
	}
	err := s.send(layout, sample{full: []byte("real image")}, &m)
	if !errors.Is(err, errUnsupported) || !slices.Equal(d.calls, []string{"discard", "clear", fullCall}) || m.RefreshCalls != 0 || m.Batches != 0 {
		t.Fatal(err, d.calls, m)
	}
}

func TestSlotSendUsesEachProvidedTileOnce(t *testing.T) {
	layout := defaults("pro")
	d := new(recordedDisplay)
	s := usbSession{model: "pro", device: d}
	data := sample{}
	for _, tile := range layout.Tiles {
		data.slots = append(data.slots, []byte{byte(tile.Slot)})
	}
	m := measurement{Mode: "slots", SkipRefresh: true}
	if err := s.selectMode("slots"); err != nil {
		t.Fatal(err)
	}
	if err := s.send(layout, data, &m); err != nil {
		t.Fatal(err)
	}
	if len(d.calls) != 14 || m.Images != 14 || m.Batches != 1 || m.Bytes != 14 || m.RefreshCalls != 0 {
		t.Fatal(d.calls, m)
	}
	for i, tile := range layout.Tiles {
		if d.calls[i] != fmt.Sprintf("slot %d", tile.Slot) || !bytes.Equal(d.frames[i], data.slots[i]) {
			t.Fatal(i)
		}
	}
}

func TestProFailureIsReportedAtSpecificCall(t *testing.T) {
	layout := defaults("pro")
	fullCall := fmt.Sprintf("full %dx%d", layout.Width, layout.Height)
	for i, call := range []string{"writable", fullCall, "refresh"} {
		errFailure := errors.New(call)
		d := &recordedDisplay{failures: map[string]error{call: errFailure}}
		s := usbSession{model: "pro", device: d}
		m := measurement{Mode: "full"}
		err := s.send(layout, sample{full: []byte("real image")}, &m)
		if !errors.Is(err, errFailure) || len(d.calls) != i+1 || d.calls[i] != call || m.Batches != 0 {
			t.Fatal(err, d.calls, m)
		}
	}
}

func TestMotionRejectsObsoleteRatesBeforeOpeningOutput(t *testing.T) {
	d := new(recordedDisplay)
	s := usbSession{model: "pro", device: d}
	for _, rate := range []int{0, 10, 20, 45} {
		if err := s.execute(TrialCommand{Action: "motion", Mode: "full", Rate: rate, Layout: defaults("pro")}, nil); err == nil {
			t.Fatalf("accepted %d FPS", rate)
		}
	}
	if len(d.calls) != 0 {
		t.Fatal(d.calls)
	}
}

func TestSlotMotionRefreshOrder(t *testing.T) {
	layout := defaults("pro")
	var data sample
	var writes []string
	for _, tile := range layout.Tiles {
		data.slots = append(data.slots, []byte{byte(tile.Slot)})
		writes = append(writes, fmt.Sprintf("slot %d", tile.Slot))
	}
	errUSB := errors.New("USB error")
	for _, interval := range []int{1, 14} {
		var expected []string
		for i, write := range writes {
			expected = append(expected, write)
			if interval == 1 || i == 13 {
				expected = append(expected, "refresh")
			}
		}
		for _, failed := range []string{"", writes[0], writes[13], "refresh"} {
			t.Run(fmt.Sprintf("every-%d/failure-%s", interval, failed), func(t *testing.T) {
				d := &recordedDisplay{failures: map[string]error{failed: errUSB}}
				s := usbSession{model: "pro", device: d}
				m := measurement{Mode: "slots", RefreshEvery: interval}
				err := s.send(layout, data, &m)
				want := expected
				wantImages, wantBatches := 14, 1
				if failed != "" {
					want = want[:slices.Index(want, failed)+1]
					wantBatches = 0
					if !errors.Is(err, errUSB) {
						t.Fatal(err)
					}
				} else if err != nil {
					t.Fatal(err)
				}
				wantRefreshes := 0
				for _, cmd := range want {
					if cmd == "refresh" {
						wantRefreshes++
					}
				}
				if failed != "" {
					wantImages = len(want) - wantRefreshes
					if failed != "refresh" {
						wantImages--
					}
				}
				if !slices.Equal(d.calls, want) || m.RefreshCalls != wantRefreshes || m.Batches != wantBatches || m.Images != wantImages || m.Bytes != wantImages {
					t.Fatal(d.calls, m)
				}
			})
		}
	}
}
