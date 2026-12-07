package main

import (
	"bytes"
	"embed"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"syscall"
	"unsafe"
)

//go:embed sdk/*.dll sdk/LICENSE
var sdk embed.FS

// This layout is the transport.dll x64 HID enumeration ABI.
type usbInterface struct {
	path                      uintptr
	vendor, product           uint16
	serial                    uintptr
	release                   uint16
	manufacturer, productName uintptr
	usagePage, usage          uint16
	interfaceNumber           int32
	next                      *usbInterface
}

type dock struct {
	reported map[string]bool
	model    string
	dir      string
	library  *syscall.DLL
	api      map[string]*syscall.Proc
	handle   uintptr
	logf     func(string, ...any)
}

func openDevice(model string, logf func(string, ...any)) (Device, error) {
	if model != "pro" && model != "cn" {
		return nil, fmt.Errorf("unknown model %q", model)
	}
	dir, err := os.MkdirTemp("", "n4-lab-sdk-")
	if err != nil {
		return nil, err
	}
	d := &dock{reported: make(map[string]bool), dir: dir, model: model, logf: logf, api: make(map[string]*syscall.Proc)}
	if err := d.load(); err != nil {
		return nil, errors.Join(err, d.Close())
	}
	if err := d.open(); err != nil {
		return nil, errors.Join(err, d.Close())
	}
	return d, nil
}

func (d *dock) load() error {
	files, err := sdk.ReadDir("sdk")
	if err != nil {
		return err
	}
	for _, file := range files {
		data, err := sdk.ReadFile("sdk/" + file.Name())
		if err != nil {
			return err
		}
		if err := os.WriteFile(filepath.Join(d.dir, file.Name()), data, 0600); err != nil {
			return err
		}
	}
	path, err := syscall.UTF16PtrFromString(filepath.Join(d.dir, "transport.dll"))
	if err != nil {
		return err
	}
	loader := syscall.NewLazyDLL("kernel32.dll").NewProc("LoadLibraryExW")
	// Search the extracted SDK and System32 for dependencies.
	handle, _, err := loader.Call(uintptr(unsafe.Pointer(path)), 0, 0x100|0x800)
	if handle == 0 {
		return fmt.Errorf("load transport.dll: %w", err)
	}
	d.library = &syscall.DLL{Name: "transport.dll", Handle: syscall.Handle(handle)}
	for _, name := range []string{"hid_enumerate", "hid_free_enumeration", "create", "destroy", "set_reportSize", "get_firmware_version", "wakeup_screen", "clear_background_frame_stream", "clear_all_keys", "clear_task_queue", "heartbeat", "set_background_frame_stream", "set_key_image_stream", "refresh", "can_write"} {
		proc, err := d.library.FindProc("transport_" + name)
		if err != nil {
			return err
		}
		d.api[name] = proc
	}
	return nil
}

//go:uintptrescapes
func (d *dock) call(name string, args ...uintptr) error {
	code, _, _ := d.api[name].Call(args...)
	signed := int32(uint32(code))
	if signed != 0 || !d.reported[name] {
		d.logf("transport_%s signed=%d hex=0x%08X", name, signed, uint32(code))
		if signed == 0 {
			d.reported[name] = true
		}
	}
	if signed != 0 {
		return fmt.Errorf("transport_%s returned %d (0x%08X)", name, signed, uint32(code))
	}
	return nil
}

func (d *dock) open() error {
	vid := uint16(0x6602)
	products := []uint16{0x1001}
	if d.model == "pro" {
		vid = 0x5548
		products = []uint16{0x1021, 0x1008, 0x1023}
	}
	var matched *usbInterface
	count := 0
	for _, pid := range products {
		head, _, _ := d.api["hid_enumerate"].Call(uintptr(vid), uintptr(pid))
		if head == 0 {
			continue
		}
		defer d.api["hid_free_enumeration"].Call(head)
		seen := make(map[*usbInterface]bool)
		for entry := (*usbInterface)(unsafe.Pointer(head)); entry != nil; entry = entry.next {
			if seen[entry] {
				return errors.New("invalid HID enumeration cycle")
			}
			seen[entry] = true
			if entry.path != 0 && entry.vendor == vid && entry.product == pid && entry.usagePage == 0xffa0 && entry.usage == 1 {
				count++
				matched = entry
			}
		}
	}
	if count != 1 {
		return fmt.Errorf("expected one matching %s interface, found %d", d.model, count)
	}
	d.logf("USB model=%s VID=%04X PID=%04X", d.model, matched.vendor, matched.product)
	if err := d.call("create", uintptr(unsafe.Pointer(matched)), uintptr(unsafe.Pointer(&d.handle))); err != nil {
		return err
	}
	if d.handle == 0 {
		return errors.New("empty SDK handle")
	}
	if err := d.call("set_reportSize", d.handle, 513, 1025, 0); err != nil {
		return err
	}
	var version [64]byte
	if err := d.call("get_firmware_version", d.handle, uintptr(unsafe.Pointer(&version[0])), uintptr(len(version))); err != nil {
		return err
	}
	d.logf("firmware=%q", string(bytes.TrimRight(version[:], "\x00")))
	if err := d.call("wakeup_screen", d.handle); err != nil {
		return err
	}
	return d.Heartbeat()
}

func (d *dock) Close() error {
	if d.handle != 0 {
		// Native tasks may still reference library code until destruction succeeds.
		if err := d.call("destroy", d.handle); err != nil {
			return err
		}
		d.handle = 0
	}
	if d.library != nil {
		if err := d.library.Release(); err != nil {
			return err
		}
		d.library = nil
	}
	return os.RemoveAll(d.dir)
}

func (d *dock) Heartbeat() error { return d.call("heartbeat", d.handle) }
func (d *dock) BeginCalibration() error {
	return clearForCalibration(d.model, d.handle, d.call)
}

func (d *dock) BeginFull() error {
	clear(d.reported)
	for _, command := range []string{"clear_task_queue", "clear_all_keys"} {
		if err := d.call(command, d.handle); err != nil && d.model == "pro" {
			return err
		}
	}
	return nil
}
func (d *dock) WriteFull(data []byte, width, height int) error {
	if d.model == "pro" {
		var writable int32
		if err := d.call("can_write", d.handle, uintptr(unsafe.Pointer(&writable))); err != nil {
			return err
		}
		if writable == 0 {
			return errors.New("device is not writable")
		}
	}
	return d.call("set_background_frame_stream", d.handle, uintptr(unsafe.Pointer(&data[0])), uintptr(len(data)), uintptr(width), uintptr(height), 0, 0, 0)
}
func (d *dock) WriteSlot(id int, data []byte) error {
	return d.call("set_key_image_stream", d.handle, uintptr(unsafe.Pointer(&data[0])), uintptr(len(data)), uintptr(id))
}
func (d *dock) Refresh() error { return d.call("refresh", d.handle) }
