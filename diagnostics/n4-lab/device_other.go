//go:build !windows

package main

import "errors"

func openDevice(model string, logf func(string, ...any)) (Device, error) {
	return nil, errors.New("USB display testing requires Windows x64")
}
