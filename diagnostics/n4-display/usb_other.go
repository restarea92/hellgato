//go:build !windows

package main

import "errors"

func hardware(model string, run func(display) error) error {
	return errors.New("Windows x64 is required for USB")
}
