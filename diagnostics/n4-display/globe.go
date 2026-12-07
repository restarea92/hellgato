package main

import (
	"bytes"
	_ "embed"
	"image"
	"image/color"
	"image/draw"
	"image/png"
)

// NASA Apollo 17 photograph AS17-148-22727, resized from the public-domain Blue Marble image.
//
//go:embed earth.png
var earthPNG []byte

const scrollSeconds = 2

type earthScene struct {
	width, height int
	photo         image.Image
}

func newEarthScene(w, h int) (*earthScene, error) {
	original, err := png.Decode(bytes.NewReader(earthPNG))
	if err != nil {
		return nil, err
	}
	return &earthScene{width: w, height: h, photo: original}, nil
}

func (s *earthScene) frame(phase, period int) *image.RGBA {
	im := image.NewRGBA(image.Rect(0, 0, s.width, s.height))
	draw.Draw(im, im.Bounds(), image.NewUniform(color.RGBA{72, 72, 72, 255}), image.Point{}, draw.Src)
	pitch := s.photo.Bounds().Dx()
	shift := (phase % period) * pitch / period
	top := (s.height - s.photo.Bounds().Dy()) / 2
	for x := shift - pitch; x < s.width; x += pitch {
		rect := s.photo.Bounds().Add(image.Pt(x, top))
		draw.Draw(im, rect, s.photo, image.Point{}, draw.Over)
	}
	return im
}
