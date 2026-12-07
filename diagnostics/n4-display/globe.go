package main

import (
	"bytes"
	_ "embed"
	"image"
	"image/color"
	"image/draw"
	"image/png"
	"math"
)

// Land mask rasterized from the public-domain Natural Earth 1:110m land polygons, v5.1.2.
//
//go:embed land.png
var landPNG []byte

const rotationSeconds = 4

type surfacePoint struct {
	x, y, u, row int
	shade        uint8
}
type globeScene struct {
	size    int
	mask    *image.Gray
	surface []surfacePoint
	palette [2][256]color.RGBA
}

func newGlobeScene(w, h int) (*globeScene, error) {
	texture, err := png.Decode(bytes.NewReader(landPNG))
	if err != nil {
		return nil, err
	}
	g := &globeScene{size: max(1, min(w/2, h)*96/100), mask: image.NewGray(texture.Bounds())}
	draw.Draw(g.mask, g.mask.Bounds(), texture, image.Point{}, draw.Src)
	for i := 0; i < 256; i++ {
		for kind, base := range []color.RGBA{{34, 110, 193, 255}, {178, 231, 123, 255}} {
			g.palette[kind][i] = color.RGBA{uint8(int(base.R) * i / 255), uint8(int(base.G) * i / 255), uint8(int(base.B) * i / 255), 255}
		}
	}
	for y := 0; y < g.size; y++ {
		for x := 0; x < g.size; x++ {
			nx := float64(2*x+1)/float64(g.size) - 1
			ny := 1 - float64(2*y+1)/float64(g.size)
			depth := 1 - nx*nx - ny*ny
			if depth < 0 {
				continue
			}
			nz := math.Sqrt(depth)
			u := int((math.Atan2(nx, nz)/(2*math.Pi) + 0.5) * float64(g.mask.Rect.Dx()))
			v := min(g.mask.Rect.Dy()-1, int((0.5-math.Asin(ny)/math.Pi)*float64(g.mask.Rect.Dy())))
			shade := uint8(135 + 120*math.Max(0, -0.36*nx+0.48*ny+0.8*nz))
			g.surface = append(g.surface, surfacePoint{x, y, u, v * g.mask.Stride, shade})
		}
	}
	return g, nil
}
func (g *globeScene) frame(w, h, phase, period int) *image.RGBA {
	im := image.NewRGBA(image.Rect(0, 0, w, h))
	draw.Draw(im, im.Bounds(), image.Black, image.Point{}, draw.Src)
	left := (w/2 - g.size) / 2
	top := (h - g.size) / 2
	textureWidth := g.mask.Rect.Dx()
	offset := phase * textureWidth / period
	for _, p := range g.surface {
		u := (p.u + offset) % textureWidth
		land := int(g.mask.Pix[p.row+u] >> 7)
		im.SetRGBA(left+p.x, top+p.y, g.palette[land][p.shade])
	}
	// Copy the rendered hemisphere so both globes have exactly the same pose and lighting.
	right := w/2 + left
	draw.Draw(im, image.Rect(right, top, right+g.size, top+g.size), im, image.Pt(left, top), draw.Src)
	return im
}
