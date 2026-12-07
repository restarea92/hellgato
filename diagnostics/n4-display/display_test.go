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
	for _, p := range [][2]int{{14, 14}, {199, 375}, {200, 375}, {600, 375}} {
		if im.RGBAAt(p[0], p[1]) != (color.RGBA{0, 0, 0, 255}) {
			t.Fatalf("unexpected fill or seam at %v", p)
		}
	}
	if im.RGBAAt(399, 369) != (color.RGBA{255, 0, 0, 255}) {
		t.Fatal("missing strip ring")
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
			want := (x-frame*4+64)%64 < 4
			for _, y := range []int{0, 119, 175, 353, height - 1} {
				white := im.RGBAAt(x, y) == (color.RGBA{255, 255, 255, 255})
				if white != want {
					t.Fatalf("unexpected line at frame %d, x=%d, y=%d", frame, x, y)
				}
			}
		}
	}
}
