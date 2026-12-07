package main

import (
	"bytes"
	"image/color"
	"image/jpeg"
	"testing"
	"time"
)

type recorder struct {
	writes    []int
	refreshAt []int
}

func (d *recorder) slot(id int, b []byte) error {
	d.writes = append(d.writes, id)
	_, e := jpeg.DecodeConfig(bytes.NewReader(b))
	return e
}
func (d *recorder) refresh() error    { d.refreshAt = append(d.refreshAt, len(d.writes)); return nil }
func (d *recorder) full([]byte) error { return nil }
func (d *recorder) clear() error      { return nil }
func (d *recorder) heartbeat() error  { return nil }
func TestNumberRefreshOrder(t *testing.T) {
	s := defaults()
	d := new(recorder)
	if e := sequence(d, s.Tiles, func(time.Duration) {}); e != nil {
		t.Fatal(e)
	}
	if len(d.refreshAt) != 2 || d.refreshAt[0] != 14 || d.refreshAt[1] != 154 {
		t.Fatal(d.refreshAt)
	}
	for i, id := range d.writes {
		if id != s.Tiles[i%14].Slot {
			t.Fatal(i, id)
		}
	}
}
func TestLayoutAndCalibration(t *testing.T) {
	s := defaults()
	if e := s.validate(); e != nil {
		t.Fatal(e)
	}
	im := calibration(s)
	for _, p := range [][2]int{{3, 3}, {122, 122}, {799, 464}} {
		if im.RGBAAt(p[0], p[1]) != (color.RGBA{255, 0, 0, 255}) {
			t.Fatal(p)
		}
	}
	for i := 0; i < 4; i++ {
		x := i * 200
		for _, p := range [][2]int{{x, 375}, {x + 199, 375}, {x + 99, 369}} {
			if im.RGBAAt(p[0], p[1]) != (color.RGBA{255, 0, 0, 255}) {
				t.Fatal("missing strip outline or ring", p)
			}
		}
		if im.RGBAAt(x+99, 409) != (color.RGBA{0, 0, 0, 255}) {
			t.Fatal("filled strip center", i)
		}
	}
	if im.RGBAAt(123, 122) != (color.RGBA{0, 0, 0, 255}) {
		t.Fatal("margin")
	}
	s.Tiles[0].Output = [2]int{128, 100}
	data, e := wire(im, s.Tiles[0])
	if e != nil {
		t.Fatal(e)
	}
	cfg, e := jpeg.DecodeConfig(bytes.NewReader(data))
	if e != nil || cfg.Width != 128 || cfg.Height != 100 {
		t.Fatal(cfg, e)
	}
	s.Width = 799
	if s.validate() == nil {
		t.Fatal("overflow accepted")
	}
}

func TestMovingLines(t *testing.T) {
	for frame := 0; frame <= 16; frame++ {
		im := pattern(frame)
		for x := 0; x < width; x++ {
			want := (x-frame+64)%64 < 4
			for _, y := range []int{0, 119, 175, 353, height - 1} {
				white := im.RGBAAt(x, y) == (color.RGBA{255, 255, 255, 255})
				if white != want {
					t.Fatalf("unexpected line at frame %d, x=%d, y=%d", frame, x, y)
				}
			}
		}
	}
}

type timedDisplay struct {
	recorder
	current time.Time
	latency time.Duration
	writes  int
}

func (d *timedDisplay) slot(_ int, _ []byte) error {
	d.current = d.current.Add(d.latency)
	d.writes++
	return nil
}
func TestBenchmarkRates(t *testing.T) {
	tiles := defaults().Tiles
	for _, mode := range []string{"slots", "full"} {
		for _, rate := range []int{10, 20, 30, 60} {
			d := new(timedDisplay)
			s := sample{full: []byte{1, 2}, slots: make([][]byte, 14)}
			for i := range s.slots {
				s.slots[i] = []byte{1, 2}
			}
			var last measurement
			err := stage(d, tiles, []sample{s}, mode, rate, false, time.Second, func() time.Time { return d.current }, func(v time.Duration) { d.current = d.current.Add(v) }, func(m measurement) { last = m })
			want := rate
			if mode == "slots" {
				want *= 14
			}
			if err != nil || last.Images != want || last.Bytes != 2*want || last.Batches != rate || last.Seconds != 1 || !last.Complete {
				t.Fatal(last, err)
			}
		}
	}
	d := &timedDisplay{latency: 4 * time.Millisecond}
	var last measurement
	err := stage(d, tiles, []sample{{slots: make([][]byte, 14)}}, "slots", 60, false, time.Second, func() time.Time { return d.current }, func(v time.Duration) { d.current = d.current.Add(v) }, func(m measurement) { last = m })
	if err != nil || last.Images != d.writes || last.Images >= 840 || last.Seconds < 1 || last.Images != 14*last.Batches {
		t.Fatal(last, err)
	}
}
func TestCompressedMotion(t *testing.T) {
	tiles := defaults().Tiles
	all, e := prepare(tiles, "slots", 60)
	if e != nil {
		t.Fatal(e)
	}
	total := 0
	count := 0
	for _, s := range all {
		for _, b := range s.slots {
			im, e := jpeg.Decode(bytes.NewReader(b))
			if e != nil {
				t.Fatal(e)
			}
			lo, hi := 255, 0
			for x := 0; x < im.Bounds().Dx(); x++ {
				v := int(color.GrayModel.Convert(im.At(x, 0)).(color.Gray).Y)
				lo = min(lo, v)
				hi = max(hi, v)
			}
			if hi-lo < 140 {
				t.Fatal("stripe contrast lost", hi, lo)
			}
			total += len(b)
			count++
		}
	}
	t.Logf("Default layout: %.0f JPEG bytes per slot image over %d images", float64(total)/float64(count), count)
}

func TestOptionalRefresh(t *testing.T) {
	tiles := defaults().Tiles
	data, e := wire(numeral(1, 16, 16), tile{Slot: 11, Rect: [4]int{0, 0, 16, 16}, Output: [2]int{16, 16}})
	if e != nil {
		t.Fatal(e)
	}
	s := sample{}
	for range tiles {
		s.slots = append(s.slots, data)
	}
	for _, skip := range []bool{false, true} {
		d := new(recorder)
		m := measurement{Mode: "slots", SkipRefresh: skip}
		if e := sendSample(d, tiles, s, &m); e != nil {
			t.Fatal(e)
		}
		calls := 1
		if skip {
			calls = 0
		}
		if m.Images != 14 || m.Batches != 1 || m.RefreshCalls != calls || len(d.refreshAt) != calls {
			t.Fatal(m, d.refreshAt)
		}
	}
}
