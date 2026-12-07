package main

import (
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
)

//go:generate sh -c "cargo run --locked --quiet --manifest-path ../../adapters/mirabox-rust/Cargo.toml --bin HellgatoMiraboxRustWorker -- --describe > n4-pro.json.tmp && mv n4-pro.json.tmp n4-pro.json"
//go:embed n4-pro.json
var proDescriptor []byte

type tile struct {
	Slot   int
	Rect   [4]int
	Output [2]int
}
type settings struct {
	Width, Height int
	Tiles         []tile
}

func defaults(model string) settings {
	var descriptor struct {
		ModelID string
		Layout  struct {
			Width, Height, Rotation int
			Keys                    []struct {
				ID                        string
				Rect                      [4]int
				SourceWidth, SourceHeight int
			}
			StripRect [4]int
		}
	}
	if err := json.Unmarshal(proDescriptor, &descriptor); err != nil {
		panic(err)
	}
	layout := descriptor.Layout
	keySlots := [...]int{11, 12, 13, 14, 15, 6, 7, 8, 9, 10}
	if descriptor.ModelID != "n4-pro" || layout.Rotation != 180 || len(layout.Keys) != len(keySlots) {
		panic("incompatible N4 Pro adapter descriptor")
	}

	s := settings{Width: layout.Width, Height: layout.Height}
	for i, key := range layout.Keys {
		if key.ID != fmt.Sprintf("key:%d", i) {
			panic("unexpected key order in N4 Pro adapter descriptor")
		}
		s.Tiles = append(s.Tiles, tile{Slot: keySlots[i], Rect: key.Rect, Output: [2]int{key.SourceWidth, key.SourceHeight}})
	}
	x, y, w, h := layout.StripRect[0], layout.StripRect[1], layout.StripRect[2], layout.StripRect[3]
	for i := 0; i < 4; i++ {
		left, right := i*w/4, (i+1)*w/4
		outputWidth := right - left
		if model == "cn" {
			outputWidth = 176
		}
		s.Tiles = append(s.Tiles, tile{Slot: i + 1, Rect: [4]int{x + left, y, right - left, h}, Output: [2]int{outputWidth, h}})
	}
	if err := s.validate(); err != nil {
		panic(err)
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
