package main

import (
	"bytes"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"math"
	"testing"
)

func TestMotionCropsMatchFullStream(t *testing.T) {
	layout := defaults("pro")
	const rate = 10
	full, err := prepare(layout, "full", rate)
	if err != nil {
		t.Fatal(err)
	}
	slots, err := prepare(layout, "slots", rate)
	if err != nil {
		t.Fatal(err)
	}
	decode := func(data []byte) image.Image {
		t.Helper()
		im, err := jpeg.Decode(bytes.NewReader(data))
		if err != nil {
			t.Fatal(err)
		}
		return im
	}
	// Both encoders rotate for the panel, so crop in the rotated coordinate system.
	for _, phase := range []int{0, 7, 19} {
		canvas := decode(full[phase].full)
		for i, tile := range layout.Tiles {
			crop := decode(slots[phase].slots[i])
			left := canvas.Bounds().Dx() - tile.Rect[0] - tile.Rect[2]
			top := canvas.Bounds().Dy() - tile.Rect[1] - tile.Rect[3]
			var difference float64
			for y := 0; y < tile.Rect[3]; y++ {
				for x := 0; x < tile.Rect[2]; x++ {
					a := color.GrayModel.Convert(canvas.At(left+x, top+y)).(color.Gray)
					b := color.GrayModel.Convert(crop.At(x, y)).(color.Gray)
					difference += math.Abs(float64(a.Y) - float64(b.Y))
				}
			}
			// Re-encoding at the slot byte budget changes pixels slightly.
			if mean := difference / float64(tile.Rect[2]*tile.Rect[3]); mean > 12 {
				t.Errorf("phase %d slot %d mean luminance difference %.1f", phase, tile.Slot, mean)
			}
		}
	}
}

func TestEarthFrameBackgroundAndMotion(t *testing.T) {
	layout := defaults("pro")
	photo, err := png.Decode(bytes.NewReader(earthPNG))
	if err != nil {
		t.Fatal(err)
	}
	if photo.Bounds() != image.Rect(0, 0, 480, 480) {
		t.Fatal(photo.Bounds())
	}
	first := earthFrame(photo, layout, 0, 120)
	later := earthFrame(photo, layout, 30, 120)
	if first.RGBAAt(0, 0) != (color.RGBA{0, 0, 0, 255}) {
		t.Fatal("missing opaque black sky")
	}
	for x := 0; x < layout.Width-120; x++ {
		for _, y := range []int{63, 235, 409} {
			if first.RGBAAt(x, y) != later.RGBAAt(x+120, y) {
				t.Fatalf("motion mismatch at %d,%d", x, y)
			}
		}
	}
}
