package main

import (
	"fmt"
	"image"
	"image/color"
	"image/draw"
	"strconv"
	"time"
)

var digits = []string{"111101101101111", "010110010010111", "111001111100111", "111001111001111", "101101111001001", "111100111001111", "111100111101111", "111001001001001", "111101111101111", "111101111001111"}

func numeral(n, w, h int) *image.RGBA {
	im := image.NewRGBA(image.Rect(0, 0, w, h))
	draw.Draw(im, im.Bounds(), image.NewUniform(color.RGBA{19, 26, 38, 255}), image.Point{}, draw.Src)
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
	return im
}
func sequence(d display, tiles []tile, pause func(time.Duration)) error {
	for n := 0; n <= 10; n++ {
		cache := map[[2]int][]byte{}
		for _, t := range tiles {
			b := cache[t.Output]
			if b == nil {
				w, h := t.Output[0], t.Output[1]
				var e error
				b, e = wire(numeral(n, w, h), tile{Slot: t.Slot, Rect: [4]int{0, 0, w, h}, Output: t.Output})
				if e != nil {
					return e
				}
				cache[t.Output] = b
			}
			if e := d.slot(t.Slot, b); e != nil {
				return fmt.Errorf("number %d slot %d: %w", n, t.Slot, e)
			}
		}
		if n == 0 {
			if e := d.refresh(); e != nil {
				return e
			}
			fmt.Println("BASELINE 0")
			pause(time.Second)
		} else {
			fmt.Printf("Queued number %d on all 14 slots\n", n)
			pause(400 * time.Millisecond)
		}
	}
	fmt.Print("\aREFRESH NOW: 10\n")
	if e := d.refresh(); e != nil {
		return e
	}
	pause(2 * time.Second)
	return nil
}
func numberTest(d display, tiles []tile) error { return sequence(d, tiles, time.Sleep) }
