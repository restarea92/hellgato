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

const lineSpacing = 64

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
func pattern(frame int) *image.RGBA {
	im := image.NewRGBA(image.Rect(0, 0, width, height))
	draw.Draw(im, im.Bounds(), image.NewUniform(color.Black), image.Point{}, draw.Src)
	const lineWidth = 4
	offset := frame % lineSpacing
	for x := offset - lineSpacing; x < width; x += lineSpacing {
		draw.Draw(im, image.Rect(x, 0, x+lineWidth, height), image.White, image.Point{}, draw.Src)
	}
	return im
}
func wire(src *image.RGBA, v tile) ([]byte, error) {
	return encodeTile(src, v, []int{76, 62, 48, 36, 25})
}
func encodeTile(src *image.RGBA, v tile, qualities []int) ([]byte, error) {
	x, y, w, h := v.Rect[0], v.Rect[1], v.Rect[2], v.Rect[3]
	ow, oh := v.Output[0], v.Output[1]
	out := image.NewRGBA(image.Rect(0, 0, ow, oh))
	for j := 0; j < oh; j++ {
		for i := 0; i < ow; i++ {
			out.SetRGBA(ow-1-i, oh-1-j, src.RGBAAt(x+(2*i+1)*w/(2*ow), y+(2*j+1)*h/(2*oh)))
		}
	}
	for i, q := range qualities {
		var b bytes.Buffer
		if err := jpeg.Encode(&b, out, &jpeg.Options{Quality: q}); err != nil {
			return nil, err
		}
		if v.Slot == 0 || b.Len() <= 3000 || i == len(qualities)-1 && b.Len() <= 10100 {
			return b.Bytes(), nil
		}
	}
	return nil, fmt.Errorf("slot %d exceeds its JPEG budget", v.Slot)
}

type sample struct {
	full  []byte
	slots [][]byte
}

func prepare(tiles []tile, mode string, rate int) ([]sample, error) {
	var badge *image.RGBA
	var position image.Point
	for _, t := range tiles {
		if t.Slot == 11 {
			w, h := min(42, t.Rect[2]), min(30, t.Rect[3])
			badge = numeral(rate, w, h)
			position = image.Pt(t.Rect[0]+min(4, t.Rect[2]-w), t.Rect[1]+min(4, t.Rect[3]-h))
			break
		}
	}
	if badge == nil {
		return nil, errors.New("missing upper-left key")
	}
	all := make([]sample, lineSpacing)
	for i := range all {
		im := pattern(i)
		draw.Draw(im, badge.Bounds().Add(position), badge, image.Point{}, draw.Src)
		var err error
		if mode == "full" {
			all[i].full, err = encodeTile(im, tile{Rect: [4]int{0, 0, width, height}, Output: [2]int{width, height}}, []int{1})
			if err != nil {
				return nil, err
			}
			continue
		}
		for _, tile := range tiles {
			jpeg, err := encodeTile(im, tile, []int{1})
			if err != nil {
				return nil, err
			}
			all[i].slots = append(all[i].slots, jpeg)
		}
	}
	return all, nil
}
