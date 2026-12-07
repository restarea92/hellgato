package main

import (
	"bytes"
	"image"
	"image/color"
	"image/jpeg"
	"slices"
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
func (d *recorder) refresh() error             { d.refreshAt = append(d.refreshAt, len(d.writes)); return nil }
func (d *recorder) full([]byte) error          { return nil }
func (d *recorder) clear() error               { return nil }
func (d *recorder) heartbeat() error           { return nil }
func (d *recorder) discardQueuedWrites() error { d.writes = append(d.writes, -1); return nil }
func (d *recorder) clearSlot(id int) error     { d.writes = append(d.writes, id); return nil }

type transitionRecorder struct{ recorder }

func (d *transitionRecorder) clear() error     { d.writes = append(d.writes, -2); return nil }
func (d *transitionRecorder) heartbeat() error { d.writes = append(d.writes, -3); return nil }
func TestFullDisplayTransition(t *testing.T) {
	tiles := defaults("pro").Tiles
	d := new(transitionRecorder)
	if err := enterFullDisplay(d, tiles); err != nil {
		t.Fatal(err)
	}
	want := []int{-1, 11, 12, 13, 14, 15, 6, 7, 8, 9, 10, 1, 2, 3, 4, -2, -3}
	if !slices.Equal(d.writes, want) {
		t.Fatal(d.writes)
	}
}
func TestNumberRefreshOrder(t *testing.T) {
	s := defaults("pro")
	d := new(recorder)
	if e := sequence(d, s.Tiles, func(time.Duration) {}); e != nil {
		t.Fatal(e)
	}
	if len(d.refreshAt) != 0 || len(d.writes) != 154 {
		t.Fatal(d.refreshAt)
	}
	for i, id := range d.writes {
		if id != s.Tiles[i%14].Slot {
			t.Fatal(i, id)
		}
	}
}
func TestLayoutAndCalibration(t *testing.T) {
	s := defaults("pro")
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

func TestScrollingEarthPhotos(t *testing.T) {
	scene, e := newEarthScene(800, 480)
	if e != nil {
		t.Fatal(e)
	}
	a, b := scene.frame(0, 120), scene.frame(30, 120)
	if scene.photo.Bounds() != image.Rect(0, 0, 480, 480) {
		t.Fatal(scene.photo.Bounds())
	}
	for _, y := range []int{63, 235, 409} {
		for x := 0; x < 680; x++ {
			if a.RGBAAt(x, y) != b.RGBAAt(x+120, y) {
				t.Fatal("incorrect scroll", x, y)
			}
			if x < 320 && a.RGBAAt(x, y) != a.RGBAAt(x+480, y) {
				t.Fatal("incorrect repeat", x, y)
			}
		}
	}
	if a.RGBAAt(0, 464) != (color.RGBA{72, 72, 72, 255}) {
		t.Fatal("background missing at strip edge")
	}
	for _, t1 := range defaults("pro").Tiles {
		if t1.Slot <= 4 && t1.Output != [2]int{t1.Rect[2], t1.Rect[3]} {
			t.Fatal("strip resampled", t1)
		}
	}
	if !bytes.Equal(a.Pix, scene.frame(120, 120).Pix) {
		t.Fatal("horizontal loop mismatch")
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
	tiles := defaults("pro").Tiles
	for _, mode := range []string{"slots", "full"} {
		for _, rate := range []int{10, 20, 30, 60} {
			d := new(timedDisplay)
			s := sample{full: []byte{1, 2}, slots: make([][]byte, 14)}
			for i := range s.slots {
				s.slots[i] = []byte{1, 2}
			}
			var last measurement
			err := stage(d, tiles, []sample{s}, mode, rate, time.Second, func() time.Time { return d.current }, func(v time.Duration) { d.current = d.current.Add(v) }, func(m measurement) { last = m })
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
	err := stage(d, tiles, []sample{{slots: make([][]byte, 14)}}, "slots", 60, time.Second, func() time.Time { return d.current }, func(v time.Duration) { d.current = d.current.Add(v) }, func(m measurement) { last = m })
	if err != nil || last.Images != d.writes || last.Images >= 840 || last.Seconds < 1 || last.Images != 14*last.Batches {
		t.Fatal(last, err)
	}
}
func TestCompressedMotion(t *testing.T) {
	tiles := defaults("pro").Tiles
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
			if im.Bounds().Empty() || len(b) > 10100 {
				t.Fatal("invalid compressed slot")
			}
			total += len(b)
			count++
		}
	}
	t.Logf("Default layout: %.0f JPEG bytes per slot image over %d images", float64(total)/float64(count), count)
}

func TestOptionalRefresh(t *testing.T) {
	tiles := defaults("pro").Tiles
	data, e := wire(numeral(1, 16, 16), tile{Slot: 11, Rect: [4]int{0, 0, 16, 16}, Output: [2]int{16, 16}})
	if e != nil {
		t.Fatal(e)
	}
	s := sample{}
	for range tiles {
		s.slots = append(s.slots, data)
	}
	d := new(recorder)
	m := measurement{Mode: "slots", SkipRefresh: true}
	if err := sendSample(d, tiles, s, &m); err != nil {
		t.Fatal(err)
	}
	if m.Images != 14 || m.Batches != 1 || m.RefreshCalls != 0 || len(d.refreshAt) != 0 {
		t.Fatal(m)
	}
}

func TestEarthMotionQuality(t *testing.T) {
	scene, err := newEarthScene(width, height)
	if err != nil {
		t.Fatal(err)
	}
	source := scene.frame(0, 2)
	for _, mode := range []string{"full", "slots"} {
		tiles := defaults("pro").Tiles
		frames, err := prepare(tiles, mode, 1)
		if err != nil {
			t.Fatal(err)
		}
		area := tile{Rect: [4]int{0, 0, width, height}, Output: [2]int{width, height}}
		encoded := frames[0].full
		if mode == "slots" {
			area = tiles[6]
			encoded = frames[0].slots[6]
		}
		decoded, err := jpeg.Decode(bytes.NewReader(encoded))
		if err != nil {
			t.Fatal(err)
		}
		var squaredError float64
		var channels int
		for y := 0; y < area.Rect[3]; y++ {
			for x := 0; x < area.Rect[2]; x++ {
				if area.Slot == 0 && y < 40 {
					continue
				}
				r, g, b, _ := decoded.At(area.Output[0]-1-x, area.Output[1]-1-y).RGBA()
				c := source.RGBAAt(area.Rect[0]+x, area.Rect[1]+y)
				for _, v := range []int{int(r>>8) - int(c.R), int(g>>8) - int(c.G), int(b>>8) - int(c.B)} {
					squaredError += float64(v * v)
					channels++
				}
			}
		}
		if squaredError/float64(channels) > 150 {
			t.Errorf("%s Earth photo lost detail", mode)
		}
	}
}

func TestEarthLimb(t *testing.T) {
	scene, err := newEarthScene(800, 480)
	if err != nil {
		t.Fatal(err)
	}
	frame := scene.frame(0, 2)
	for _, y := range []int{120, 240, 360} {
		entered := false
		for x := 0; x < 240; x++ {
			r, g, b, a := scene.photo.At(x, y).RGBA()
			if a < 0xf000 {
				continue
			}
			if max(r, g, b) < 32*257 {
				t.Fatalf("opaque black limb at %d,%d", x, y)
			}
			if frame.RGBAAt(x, y).A != 255 {
				t.Fatal("incomplete composite")
			}
			entered = true
			break
		}
		if !entered {
			t.Fatal("missing limb", y)
		}
	}
}
