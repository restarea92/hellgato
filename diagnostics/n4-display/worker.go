package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"image"
	"image/draw"
	"os"
	"time"
)

type operation struct {
	Action, Model, Mode                                              string
	Layout                                                           settings
	Rate                                                             int
	SkipRefresh                                                      bool
	Step, Visible, Detail, StripVisible, StripDetail, Boundary, Note string
}

func preview(d display, s settings, mode string) error {
	im := calibration(s)
	return sendCanvas(d, s, mode, im)
}
func sendCanvas(d display, s settings, mode string, im *image.RGBA) error {
	if mode == "full" {
		b, e := wire(im, tile{Rect: [4]int{0, 0, s.Width, s.Height}, Output: [2]int{s.Width, s.Height}})
		if e != nil {
			return e
		}
		if e = d.full(b); e != nil {
			return e
		}
	} else {
		for _, t := range s.Tiles {
			b, e := wire(im, t)
			if e != nil {
				return e
			}
			if e = d.slot(t.Slot, b); e != nil {
				return fmt.Errorf("slot %d: %w", t.Slot, e)
			}
		}
	}
	return d.refresh()
}
func worker(model string) error {
	return hardware(model, func(d display) error {
		fmt.Println("PROBE_OK")
		scanner := bufio.NewScanner(os.Stdin)
		previewMode := ""
		for scanner.Scan() {
			var op operation
			e := json.Unmarshal(scanner.Bytes(), &op)
			if e == nil {
				e = op.Layout.validate()
			}
			if e == nil {
				width, height = op.Layout.Width, op.Layout.Height
				switch op.Action {
				case "preview":
					e = preview(d, op.Layout, op.Mode)
					if e == nil {
						previewMode = op.Mode
					}
				case "numbers", "motion":
					if op.Mode == "full" {
						e = d.clear()
					}
					if e == nil {
						blank := image.NewRGBA(image.Rect(0, 0, width, height))
						draw.Draw(blank, blank.Bounds(), image.Black, image.Point{}, draw.Src)
						if previewMode != "" && previewMode != op.Mode {
							e = sendCanvas(d, op.Layout, previewMode, blank)
						}
						if e == nil {
							e = sendCanvas(d, op.Layout, op.Mode, blank)
						}
						previewMode = ""
					}
					if e == nil {
						if op.Action == "numbers" {
							e = numberTest(d, op.Layout.Tiles)
						} else {
							var all []sample
							all, e = prepare(op.Layout.Tiles, op.Mode, op.Rate)
							if e == nil {
								e = stage(d, op.Layout.Tiles, all, op.Mode, op.Rate, op.SkipRefresh, 8*time.Second, time.Now, time.Sleep, report)
							}
						}
					}
				default:
					e = fmt.Errorf("unknown operation")
				}
			}
			if e != nil {
				fmt.Println("PROBE_ERROR", e)
			} else {
				fmt.Println("PROBE_OK")
			}
		}
		return scanner.Err()
	})
}
