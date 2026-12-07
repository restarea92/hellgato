package main

import (
	"bytes"
	"context"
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
	full, err := motionFrames(context.Background(), layout, "full", rate)
	if err != nil {
		t.Fatal(err)
	}
	slots, err := motionFrames(context.Background(), layout, "slots", rate)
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

func TestMotionBackgroundAndDirection(t *testing.T) {
	photo, err := png.Decode(bytes.NewReader(earthPhoto))
	if err != nil || photo.Bounds() != image.Rect(0, 0, 480, 480) {
		t.Fatal("invalid source", err)
	}
	layout := defaults("pro")
	frames, err := motionFrames(context.Background(), layout, "full", 10)
	if err != nil {
		t.Fatal(err)
	}
	decode := func(i int) image.Image {
		im, err := jpeg.Decode(bytes.NewReader(frames[i].full))
		if err != nil {
			t.Fatal(err)
		}
		return im
	}
	first, later := decode(0), decode(5)
	// Inspect panel-oriented JPEGs with the inverse rotation.
	brightness := func(im image.Image, x, y int) int {
		return int(color.GrayModel.Convert(im.At(layout.Width-1-x, layout.Height-1-y)).(color.Gray).Y)
	}
	if brightness(first, 0, 0) > 5 {
		t.Fatal("background is not black")
	}
	for x := 100; x < 600; x += 8 {
		for _, y := range []int{60, 230, 400} {
			if math.Abs(float64(brightness(first, x, y)-brightness(later, x+120, y))) > 25 {
				t.Fatalf("wrong motion direction at %d,%d", x, y)
			}
		}
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := motionFrames(ctx, layout, "slots", 10); err != context.Canceled {
		t.Fatal(err)
	}
}
