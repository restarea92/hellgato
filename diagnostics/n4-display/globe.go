package main

import (
	"bytes"
	_ "embed"
	"image"
	"image/draw"
	"image/png"
)

// NASA Apollo 17 photograph AS17-148-22727, resized from the public-domain Blue Marble image.
//
//go:embed earth.png
var earthPNG []byte

const scrollSeconds = 2

type earthScene struct {
	width, height, pitch int
	photo                *image.RGBA
	centers              []int
}

func newEarthScene(w, h int, tiles []tile) (*earthScene, error) {
	original, err := png.Decode(bytes.NewReader(earthPNG))
	if err != nil {
		return nil, err
	}
	scene := &earthScene{width: w, height: h, pitch: max(1, w/5)}
	size := scene.pitch
	for _, t := range tiles {
		switch t.Slot {
		case 11, 6, 1:
			scene.centers = append(scene.centers, t.Rect[1]+t.Rect[3]/2)
			size = min(size, t.Rect[3])
		}
	}
	scene.photo = image.NewRGBA(image.Rect(0, 0, size, size))
	for y := 0; y < size; y++ {
		for x := 0; x < size; x++ {
			scene.photo.Set(x, y, original.At((2*x+1)*original.Bounds().Dx()/(2*size), (2*y+1)*original.Bounds().Dy()/(2*size)))
		}
	}
	return scene, nil
}

func (s *earthScene) frame(phase, period int) *image.RGBA {
	im := image.NewRGBA(image.Rect(0, 0, s.width, s.height))
	draw.Draw(im, im.Bounds(), image.Black, image.Point{}, draw.Src)
	shift := (phase % period) * s.pitch / period
	for _, cy := range s.centers {
		for x := shift - s.pitch; x < s.width; x += s.pitch {
			rect := s.photo.Bounds().Add(image.Pt(x, cy-s.photo.Bounds().Dy()/2))
			draw.Draw(im, rect, s.photo, image.Point{}, draw.Src)
		}
	}
	return im
}
