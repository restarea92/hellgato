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
	Action, Model, Mode                                                    string
	Layout                                                                 settings
	Rate                                                                   int
	SkipRefresh                                                            bool
	Step, Visible, Detail, StripVisible, StripDetail, Torn, Location, Note string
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
	return nil
}
func enterFullDisplay(d display, tiles []tile) error {
	if err := d.discardQueuedWrites(); err != nil {
		return fmt.Errorf("discard pending slot frames: %w", err)
	}
	for _, t := range tiles {
		if err := d.clearSlot(t.Slot); err != nil {
			return fmt.Errorf("clear overlay slot %d: %w", t.Slot, err)
		}
	}
	if err := d.clear(); err != nil {
		return fmt.Errorf("clear foreground: %w", err)
	}
	return d.heartbeat()
}
func worker(model string) error {
	return hardware(model, func(d display) error {
		fmt.Println("PROBE_OK")
		scanner := bufio.NewScanner(os.Stdin)
		activeMode := ""
		commands := make(chan string)
		done := make(chan struct{})
		defer close(done)
		go func() {
			defer close(commands)
			for scanner.Scan() {
				select {
				case commands <- scanner.Text():
				case <-done:
					return
				}
			}
		}()
		heartbeat := time.NewTicker(3 * time.Second)
		defer heartbeat.Stop()
		for {
			var command string
			select {
			case <-heartbeat.C:
				if err := d.heartbeat(); err != nil {
					return err
				}
				continue
			case line, ok := <-commands:
				if !ok {
					return scanner.Err()
				}
				command = line
			}

			var op operation
			e := json.Unmarshal([]byte(command), &op)
			if e == nil {
				e = op.Layout.validate()
			}
			if e == nil {
				width, height = op.Layout.Width, op.Layout.Height
				if op.Mode == "full" && activeMode != "full" {
					e = enterFullDisplay(d, op.Layout.Tiles)
					if e != nil {
						fmt.Println("PROBE_ERROR", e)
						continue
					}
					fmt.Println("Foreground cleared for full display")
				}
				switch op.Action {
				case "preview":
					e = preview(d, op.Layout, op.Mode)
					if e == nil {
						activeMode = op.Mode
					}
				case "numbers", "motion":

					if e == nil {
						blank := image.NewRGBA(image.Rect(0, 0, width, height))
						draw.Draw(blank, blank.Bounds(), image.Black, image.Point{}, draw.Src)
						if activeMode == "full" && op.Mode == "slots" {
							e = sendCanvas(d, op.Layout, "full", blank)
						}
						if e == nil {
							e = sendCanvas(d, op.Layout, op.Mode, blank)
						}
						if e == nil {
							activeMode = op.Mode
						}
					}
					if e == nil {
						if op.Action == "numbers" {
							e = numberTest(d, op.Layout.Tiles)
						} else {
							var all []sample
							ready := make(chan struct{})
							var encodeErr error
							go func() { all, encodeErr = prepare(op.Layout.Tiles, op.Mode, op.Rate); close(ready) }()
						preparing:
							for {
								select {
								case <-ready:
									e = encodeErr
									break preparing
								case <-heartbeat.C:
									if e = d.heartbeat(); e != nil {
										<-ready
										break preparing
									}
								}
							}

							if e == nil {
								e = stage(d, op.Layout.Tiles, all, op.Mode, op.Rate, 8*time.Second, time.Now, time.Sleep, report)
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
	})
}
