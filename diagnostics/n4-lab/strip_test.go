package main

import (
	"bytes"
	"image"
	"image/color"
	"image/draw"
	"image/jpeg"
	"testing"
)

func TestStripEdgesSurviveJPEG(t *testing.T) {
	layout := defaults("pro")
	source := canvas(layout)
	const value = 192
	draw.Draw(source, source.Bounds(), image.NewUniform(color.Gray{Y: value}), image.Point{}, draw.Src)
	solid, err := encodeFrame(source, layout, "slots")
	if err != nil {
		t.Fatal(err)
	}
	calibration, err := calibrationFrame(layout)
	if err != nil {
		t.Fatal(err)
	}
	right := 0
	for i, tile := range layout.Tiles {
		if tile.Slot < 1 || tile.Slot > 4 {
			continue
		}
		r := region(tile.Rect)
		if r.Min != image.Pt(right, 353) || r.Size() != image.Pt(200, 112) {
			t.Fatalf("gap or shift at slot %d: %v", tile.Slot, r)
		}
		right = r.Max.X
		for _, test := range []struct {
			jpeg   []byte
			stripe bool
		}{{solid.slots[i], false}, {calibration.slots[i], true}} {
			img, err := jpeg.Decode(bytes.NewReader(test.jpeg))
			if err != nil {
				t.Fatal(err)
			}
			if img.Bounds().Size() != r.Size() {
				t.Fatalf("slot %d output size %v", tile.Slot, img.Bounds())
			}
			for y := 0; y < r.Dy(); y++ {
				if test.stripe && (y < r.Dy()/2-1 || y > r.Dy()/2) {
					continue
				}
				for _, x := range []int{0, 1, r.Dx() - 2, r.Dx() - 1} {
					brightness := color.GrayModel.Convert(img.At(x, y)).(color.Gray).Y
					if test.stripe && brightness < 215 || !test.stripe && (brightness < value-2 || brightness > value+2) {
						t.Fatalf("slot %d raw JPEG pixel (%d,%d) luminance %d, stripe %t", tile.Slot, x, y, brightness, test.stripe)
					}
				}
			}
		}
	}
	if right != layout.Width {
		t.Fatalf("strip ended at %d", right)
	}
}
