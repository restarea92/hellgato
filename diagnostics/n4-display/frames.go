package main

import (
	"bytes"

	"errors"
	"fmt"
	"image"
	"image/color"
	"image/draw"
	"image/jpeg"
	"math"
)

var width, height = 800, 480

const frames = 120
const fps = 15

type tile struct {
	Slot   int
	Rect   [4]int
	Output [2]int
}
type settings struct {
	Width, Height int
	Tiles         []tile
}

func defaults() settings {
	s := settings{Width: 800, Height: 480}
	for i, id := range []int{11, 12, 13, 14, 15, 6, 7, 8, 9, 10, 1, 2, 3, 4} {
		t := tile{Slot: id, Rect: [4]int{3 + i%5*169, 3 + i/5*172, 120, 120}, Output: [2]int{120, 120}}
		if i >= 10 {
			t.Rect = [4]int{(i - 10) * 200, 353, 200, 112}
			t.Output = [2]int{176, 112}
		}
		s.Tiles = append(s.Tiles, t)
	}
	return s
}
func (s settings) validate() error {
	if s.Width < 1 || s.Height < 1 || s.Width > 2048 || s.Height > 2048 || s.Width*s.Height > 2097152 || len(s.Tiles) != 14 {
		return errors.New("canvas or slot count out of range")
	}
	used := map[int]bool{}
	pixels := 0
	for _, v := range s.Tiles {
		x, y, w, h := v.Rect[0], v.Rect[1], v.Rect[2], v.Rect[3]
		ow, oh := v.Output[0], v.Output[1]
		if v.Slot < 1 || v.Slot > 15 || v.Slot == 5 || used[v.Slot] || x < 0 || y < 0 || w < 1 || h < 1 || w > s.Width || h > s.Height || x > s.Width-w || y > s.Height-h || ow < 1 || oh < 1 || ow > 1024 || oh > 1024 {
			return fmt.Errorf("invalid geometry for slot %d", v.Slot)
		}
		pixels += ow * oh
		used[v.Slot] = true
	}
	if pixels > 2097152 {
		return errors.New("combined slot output too large")
	}
	return nil
}
func calibration(s settings) *image.RGBA {
	im := image.NewRGBA(image.Rect(0, 0, s.Width, s.Height))
	draw.Draw(im, im.Bounds(), image.Black, image.Point{}, draw.Src)
	var strip image.Rectangle
	var regions []image.Rectangle
	for _, t := range s.Tiles {
		x, y, w, h := t.Rect[0], t.Rect[1], t.Rect[2], t.Rect[3]
		rect := image.Rect(x, y, x+w, y+h)
		if t.Slot <= 4 {
			strip = strip.Union(rect)
		} else {
			regions = append(regions, rect)
		}
	}
	for _, rect := range append(regions, strip) {
		w, h := rect.Dx(), rect.Dy()
		radius := float64(min(w, h)) * 0.36
		for j := 0; j < h; j++ {
			for i := 0; i < w; i++ {
				edge := min(i, j, w-1-i, h-1-j) < 2
				ring := math.Abs(math.Hypot(float64(2*i+1-w)/2, float64(2*j+1-h)/2)-radius) < 1.5
				if edge || ring {
					im.SetRGBA(rect.Min.X+i, rect.Min.Y+j, color.RGBA{255, 0, 0, 255})
				}
			}
		}
	}
	return im
}
func pattern(frame int) *image.RGBA {
	im := image.NewRGBA(image.Rect(0, 0, width, height))
	draw.Draw(im, im.Bounds(), image.NewUniform(color.RGBA{10, 16, 26, 255}), image.Point{}, draw.Src)
	for i := 0; i < 20; i++ {
		phase := float64(i) * 2.399963
		t := float64(frame) / fps
		x := int((0.5 + 0.485*math.Sin(phase+t*(0.58+0.08*float64(i%8))+0.32*math.Sin(phase+t*1.43))) * float64(width-1))
		c := color.RGBA{uint8(100 + (i*57)%156), uint8(140 + (i*37)%116), uint8(120 + (i*71)%136), 255}
		draw.Draw(im, image.Rect(x, 0, x+4+i%3, height), image.NewUniform(c), image.Point{}, draw.Src)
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
	for _, q := range []int{76, 62, 48, 36, 25} {
		var b bytes.Buffer
		if err := jpeg.Encode(&b, out, &jpeg.Options{Quality: q}); err != nil {
			return nil, err
		}
		if v.Slot == 0 || b.Len() <= 3000 || q == 25 && b.Len() <= 10100 {
			return b.Bytes(), nil
		}
	}
	return nil, fmt.Errorf("slot %d exceeds its JPEG budget", v.Slot)
}

type sample struct {
	full  []byte
	slots [][]byte
}

func prepare(tiles []tile, mode string) ([]sample, error) {
	all := make([]sample, frames)
	for i := range all {
		im := pattern(i)
		var err error
		if mode == "full" {
			all[i].full, err = wire(im, tile{Rect: [4]int{0, 0, width, height}, Output: [2]int{width, height}})
			if err != nil {
				return nil, err
			}
			continue
		}
		for _, tile := range tiles {
			jpeg, err := wire(im, tile)
			if err != nil {
				return nil, err
			}
			all[i].slots = append(all[i].slots, jpeg)
		}
	}
	return all, nil
}
