package main

import (
	"bytes"
	_ "embed"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/draw"
	"image/jpeg"
	"image/png"
	"math"
	"strconv"
)

// NASA Apollo 17 photograph AS17-148-22727, cropped to the Earth's limb.
//
//go:embed earth.png
var earthPNG []byte

type sample struct {
	full  []byte
	slots [][]byte
}

const (
	earthRepeatSeconds = 2
	targetSlotBytes    = 3000
	maxSlotBytes       = 10100
)

func prepare(layout settings, mode string, rate int) ([]sample, error) {
	if err := layout.validate(); err != nil {
		return nil, err
	}
	if rate < 1 || rate > 60 {
		return nil, fmt.Errorf("unsupported frame rate %d", rate)
	}
	photo, err := png.Decode(bytes.NewReader(earthPNG))
	if err != nil {
		return nil, err
	}
	var label *image.RGBA
	var position image.Point
	for _, area := range layout.Tiles {
		if area.Slot == 11 {
			w, h := min(42, area.Rect[2]), min(30, area.Rect[3])
			label = image.NewRGBA(image.Rect(0, 0, w, h))
			drawDigits(label, rate)
			position = image.Pt(area.Rect[0]+min(4, area.Rect[2]-w), area.Rect[1]+min(4, area.Rect[3]-h))
			break
		}
	}
	if label == nil {
		return nil, errors.New("layout has no upper-left key")
	}
	frames := make([]sample, rate*earthRepeatSeconds)
	for phase := range frames {
		im := earthFrame(photo, layout, phase, len(frames))
		draw.Draw(im, label.Bounds().Add(position), label, image.Point{}, draw.Over)
		frames[phase], err = encodeCanvas(im, layout, mode)
		if err != nil {
			return nil, err
		}
	}
	return frames, nil
}

func earthFrame(photo image.Image, layout settings, phase, period int) *image.RGBA {
	im := image.NewRGBA(image.Rect(0, 0, layout.Width, layout.Height))
	draw.Draw(im, im.Bounds(), image.Black, image.Point{}, draw.Src)
	pitch := photo.Bounds().Dx()
	offset := (phase % period) * pitch / period
	top := (layout.Height - photo.Bounds().Dy()) / 2
	for x := offset - pitch; x < layout.Width; x += pitch {
		draw.Draw(im, photo.Bounds().Add(image.Pt(x, top)), photo, image.Point{}, draw.Over)
	}
	return im
}

func encodeCanvas(im *image.RGBA, layout settings, mode string) (sample, error) {
	if im.Bounds() != image.Rect(0, 0, layout.Width, layout.Height) {
		return sample{}, errors.New("image dimensions differ from the adapter canvas")
	}
	switch mode {
	case "full":
		encoded, err := wire(im, tile{Rect: [4]int{0, 0, layout.Width, layout.Height}, Output: [2]int{layout.Width, layout.Height}})
		return sample{full: encoded}, err
	case "slots":
		frame := sample{slots: make([][]byte, len(layout.Tiles))}
		for i, area := range layout.Tiles {
			encoded, err := wire(im, area)
			if err != nil {
				return sample{}, err
			}
			frame.slots[i] = encoded
		}
		return frame, nil
	default:
		return sample{}, fmt.Errorf("unsupported image mode %q", mode)
	}
}

func calibration(s settings) *image.RGBA {
	im := image.NewRGBA(image.Rect(0, 0, s.Width, s.Height))
	draw.Draw(im, im.Bounds(), image.Black, image.Point{}, draw.Src)
	for _, t := range s.Tiles {
		x, y, w, h := t.Rect[0], t.Rect[1], t.Rect[2], t.Rect[3]
		radius := float64(min(w, h)) * 0.36
		for j := 0; j < h; j++ {
			for i := 0; i < w; i++ {
				edge := min(i, j, w-1-i, h-1-j) < 2
				ring := math.Abs(math.Hypot(float64(2*i+1-w)/2, float64(2*j+1-h)/2)-radius) < 1.5
				if edge || ring {
					im.SetRGBA(x+i, y+j, color.RGBA{255, 0, 0, 255})
				}
			}
		}
	}
	return im
}
func wire(src *image.RGBA, v tile) ([]byte, error) {
	x, y, w, h := v.Rect[0], v.Rect[1], v.Rect[2], v.Rect[3]
	ow, oh := v.Output[0], v.Output[1]
	out := image.NewRGBA(image.Rect(0, 0, ow, oh))
	for j := 0; j < oh; j++ {
		for i := 0; i < ow; i++ {
			out.SetRGBA(ow-1-i, oh-1-j, src.RGBAAt(x+(2*i+1)*w/(2*ow), y+(2*j+1)*h/(2*oh)))
		}
	}
	for _, q := range []int{76, 62, 48, 36, 25, 12, 1} {
		var b bytes.Buffer
		if err := jpeg.Encode(&b, out, &jpeg.Options{Quality: q}); err != nil {
			return nil, err
		}
		if v.Slot == 0 || b.Len() <= targetSlotBytes || q <= 25 && b.Len() <= maxSlotBytes {
			return b.Bytes(), nil
		}
	}
	return nil, fmt.Errorf("slot %d exceeds its JPEG budget", v.Slot)
}

var digits = []string{"111101101101111", "010110010010111", "111001111100111", "111001111001111", "101101111001001", "111100111001111", "111100111101111", "111001001001001", "111101111101111", "111101111001111"}

func numeral(n, w, h int) *image.RGBA {
	im := image.NewRGBA(image.Rect(0, 0, w, h))
	draw.Draw(im, im.Bounds(), image.Black, image.Point{}, draw.Src)
	drawDigits(im, n)
	return im
}

func drawDigits(im *image.RGBA, n int) {
	w, h := im.Bounds().Dx(), im.Bounds().Dy()
	label := strconv.Itoa(n)
	cols := len(label)*4 - 1
	scale := max(1, min(w/(cols+2), h/7))
	left := (w - cols*scale) / 2
	top := (h - 5*scale) / 2
	for k, c := range label {
		for i, on := range digits[c-'0'] {
			if on == '1' {
				x := left + (k*4+i%3)*scale
				y := top + i/3*scale
				draw.Draw(im, image.Rect(x, y, x+scale, y+scale), image.White, image.Point{}, draw.Src)
			}
		}
	}
}
