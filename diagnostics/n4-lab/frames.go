package main

import (
	"bytes"
	"context"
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
var earthPhoto []byte

type encodedFrame struct {
	full  []byte
	slots [][]byte
}

func region(area [4]int) image.Rectangle {
	return image.Rect(area[0], area[1], area[0]+area[2], area[1]+area[3])
}

func canvas(layout settings) *image.RGBA {
	frame := image.NewRGBA(image.Rect(0, 0, layout.Width, layout.Height))
	draw.Draw(frame, frame.Bounds(), image.Black, image.Point{}, draw.Src)
	return frame
}

var glyphs = [...]string{"111101101101111", "010110010010111", "111001111100111", "111001111001111", "101101111001001", "111100111001111", "111100111101111", "111001001001001", "111101111101111", "111101111001111"}

func paintNumber(frame *image.RGBA, rect image.Rectangle, value int) {
	label := strconv.Itoa(value)
	columns := len(label)*4 - 1
	pixel := max(1, min(rect.Dx()/(columns+2), rect.Dy()/7))
	origin := rect.Min.Add(image.Pt((rect.Dx()-columns*pixel)/2, (rect.Dy()-5*pixel)/2))
	for i, digit := range label {
		for j, bit := range glyphs[digit-'0'] {
			if bit == '1' {
				point := origin.Add(image.Pt((4*i+j%3)*pixel, j/3*pixel))
				block := image.Rectangle{Min: point, Max: point.Add(image.Pt(pixel, pixel))}
				draw.Draw(frame, block.Intersect(rect), image.White, image.Point{}, draw.Src)
			}
		}
	}
}

func numberFrame(layout settings, n int) (encodedFrame, error) {
	if n < 0 || n > 10 {
		return encodedFrame{}, fmt.Errorf("invalid number trial value %d", n)
	}
	if err := layout.validate(); err != nil {
		return encodedFrame{}, err
	}
	frame := canvas(layout)
	for _, area := range layout.Tiles {
		paintNumber(frame, region(area.Rect), n)
	}
	return encodeFrame(frame, layout, "slots")
}

func calibrationFrame(layout settings) (encodedFrame, error) {
	if err := layout.validate(); err != nil {
		return encodedFrame{}, err
	}
	frame := canvas(layout)
	red := color.RGBA{R: 255, A: 255}
	var strip image.Rectangle
	for _, tile := range layout.Tiles {
		r := region(tile.Rect)
		if tile.Slot >= 1 && tile.Slot <= 4 {
			strip = strip.Union(r)
		}
		w, h := r.Dx(), r.Dy()
		radius := 0.36 * float64(min(w, h))
		for y := 0; y < h; y++ {
			for x := 0; x < w; x++ {
				edge := min(x, y, w-1-x, h-1-y) < 2
				distance := math.Hypot(float64(2*x+1-w)/2, float64(2*y+1-h)/2)
				if edge || math.Abs(distance-radius) < 1.5 {
					frame.SetRGBA(r.Min.X+x, r.Min.Y+y, red)
				}
			}
		}
	}
	// A single stripe makes a physical gap visible on both sides of a slot boundary.
	middle := strip.Min.Y + strip.Dy()/2
	stripe := image.Rect(strip.Min.X, middle-2, strip.Max.X, middle+2)
	for _, tile := range layout.Tiles {
		if tile.Slot >= 1 && tile.Slot <= 4 {
			draw.Draw(frame, stripe.Intersect(region(tile.Rect)), image.White, image.Point{}, draw.Src)
		}
	}
	return encodeFrame(frame, layout, "slots")
}

func motionFrames(ctx context.Context, layout settings, mode string, fps int) ([]encodedFrame, error) {
	if err := layout.validate(); err != nil {
		return nil, err
	}
	if fps < 1 || fps > 60 {
		return nil, fmt.Errorf("invalid motion rate %d", fps)
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	photo, err := png.Decode(bytes.NewReader(earthPhoto))
	if err != nil {
		return nil, err
	}
	var label image.Rectangle
	for _, area := range layout.Tiles {
		if area.Slot == 11 {
			r := region(area.Rect)
			size := image.Pt(min(r.Dx(), 42), min(r.Dy(), 30))
			start := r.Min.Add(image.Pt(min(4, r.Dx()-size.X), min(4, r.Dy()-size.Y)))
			label = image.Rectangle{Min: start, Max: start.Add(size)}
			break
		}
	}
	const loopSeconds = 2
	sequence := make([]encodedFrame, fps*loopSeconds)
	for i := range sequence {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		frame := canvas(layout)
		size := photo.Bounds().Size()
		offset := size.X * i / len(sequence)
		for x := offset - size.X; x < layout.Width; x += size.X {
			dest := photo.Bounds().Add(image.Pt(x, (layout.Height-size.Y)/2))
			draw.Draw(frame, dest, photo, photo.Bounds().Min, draw.Over)
		}
		paintNumber(frame, label, fps)
		sequence[i], err = encodeFrame(frame, layout, mode)
		if err != nil {
			return nil, err
		}
	}
	return sequence, nil
}

func encodeFrame(frame *image.RGBA, layout settings, mode string) (encodedFrame, error) {
	switch mode {
	case "full":
		data, err := panelJPEG(frame, frame.Bounds(), frame.Bounds().Size(), false)
		return encodedFrame{full: data}, err
	case "slots":
		result := encodedFrame{slots: make([][]byte, len(layout.Tiles))}
		for i, t := range layout.Tiles {
			data, err := panelJPEG(frame, region(t.Rect), image.Pt(t.Output[0], t.Output[1]), true)
			if err != nil {
				return encodedFrame{}, fmt.Errorf("slot %d: %w", t.Slot, err)
			}
			result.slots[i] = data
		}
		return result, nil
	default:
		return encodedFrame{}, fmt.Errorf("invalid display mode %q", mode)
	}
}

func panelJPEG(frame *image.RGBA, crop image.Rectangle, output image.Point, slot bool) ([]byte, error) {
	// The panel expects a 180-degree rotation after cropping in adapter coordinates.
	panel := image.NewRGBA(image.Rectangle{Max: output})
	for y := 0; y < output.Y; y++ {
		sy := crop.Min.Y + (2*y+1)*crop.Dy()/(2*output.Y)
		for x := 0; x < output.X; x++ {
			sx := crop.Min.X + (2*x+1)*crop.Dx()/(2*output.X)
			panel.SetRGBA(output.X-1-x, output.Y-1-y, frame.RGBAAt(sx, sy))
		}
	}
	const targetBytes = 3000
	const maxSlotBytes = 10100
	for _, quality := range [...]int{76, 62, 48, 36, 25, 12, 1} {
		var data bytes.Buffer
		if err := jpeg.Encode(&data, panel, &jpeg.Options{Quality: quality}); err != nil {
			return nil, err
		}
		if !slot || data.Len() <= targetBytes || quality <= 25 && data.Len() <= maxSlotBytes {
			return data.Bytes(), nil
		}
	}
	return nil, errors.New("image exceeds slot JPEG capacity")
}
