package main

import (
	"embed"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"syscall"
	"unsafe"
)

//go:embed sdk/*
var vendor embed.FS

type hidInfo struct {
	Path               uintptr
	Vendor, Product    uint16
	Serial             uintptr
	Release            uint16
	Manufacturer, Name uintptr
	Page, Usage        uint16
	Interface          int32
	Next               *hidInfo
}
type device struct {
	handle uintptr
	procs  map[string]*syscall.Proc
}

//go:uintptrescapes
func (d *device) call(name string, args ...uintptr) error {
	r, _, _ := d.procs[name].Call(args...)
	n := uint32(r)
	if n != 0 || name != "transport_set_key_image_stream" {
		fmt.Printf("%s signed=%d hex=0x%08X\n", name, int32(n), n)
	}
	if n != 0 {
		return fmt.Errorf("%s returned %d (0x%08X)", name, int32(n), n)
	}
	return nil
}
func connect(model string, run func(*device) error) (err error) {
	dir, err := os.MkdirTemp("", "n4-frame-test-sdk-")
	if err != nil {
		return errors.New("cannot prepare vendor DLLs")
	}
	defer os.RemoveAll(dir)
	files, err := vendor.ReadDir("sdk")
	if err != nil {
		return err
	}
	for _, f := range files {
		if filepath.Ext(f.Name()) != ".dll" {
			continue
		}
		b, e := vendor.ReadFile("sdk/" + f.Name())
		if e != nil {
			return e
		}
		if os.WriteFile(filepath.Join(dir, f.Name()), b, 0600) != nil {
			return errors.New("cannot extract vendor DLL")
		}
	}
	p, err := syscall.UTF16PtrFromString(filepath.Join(dir, "transport.dll"))
	if err != nil {
		return err
	}
	loader := syscall.NewLazyDLL("kernel32.dll").NewProc("LoadLibraryExW")
	h, _, e := loader.Call(uintptr(unsafe.Pointer(p)), 0, 0x100|0x800)
	if h == 0 {
		return fmt.Errorf("load pinned vendor DLL: %v", e)
	}
	lib := syscall.DLL{Name: "transport.dll", Handle: syscall.Handle(h)}
	defer lib.Release()
	d := device{procs: map[string]*syscall.Proc{}}
	for _, n := range []string{"transport_hid_enumerate", "transport_hid_free_enumeration", "transport_create", "transport_destroy", "transport_get_firmware_version", "transport_set_reportSize", "transport_wakeup_screen", "transport_clear_all_keys", "transport_clear_task_queue", "transport_can_write", "transport_refresh", "transport_set_background_frame_stream", "transport_set_key_image_stream", "transport_heartbeat"} {
		f, e := lib.FindProc(n)
		if e != nil {
			return fmt.Errorf("missing %s", n)
		}
		d.procs[n] = f
	}
	vid := uint16(0x6602)
	pids := []uint16{0x1001}
	if model == "pro" {
		vid = 0x5548
		pids = []uint16{0x1021, 0x1008, 0x1023}
	}
	var selected *hidInfo
	matches := 0
	for _, pid := range pids {
		head, _, _ := d.procs["transport_hid_enumerate"].Call(uintptr(vid), uintptr(pid))
		if head == 0 {
			continue
		}
		defer d.procs["transport_hid_free_enumeration"].Call(head)
		count := 0
		for item := (*hidInfo)(unsafe.Pointer(head)); item != nil; item = item.Next {
			count++
			if count > 128 {
				return errors.New("unexpected interface list")
			}
			if item.Vendor == vid && item.Product == pid && item.Page == 0xffa0 && item.Usage == 1 && item.Path != 0 {
				selected = item
				matches++
			}
		}
	}
	fmt.Printf("matching %s USB interfaces: %d\n", model, matches)
	if matches != 1 {
		return errors.New("connect exactly one matching device; no device was opened")
	}
	fmt.Printf("USB=%04X:%04X\n", selected.Vendor, selected.Product)
	if err = d.call("transport_create", uintptr(unsafe.Pointer(selected)), uintptr(unsafe.Pointer(&d.handle))); err != nil {
		return err
	}
	if d.handle == 0 {
		return errors.New("null device handle")
	}
	defer func() { err = errors.Join(err, d.call("transport_destroy", d.handle)) }()
	if err = d.call("transport_set_reportSize", d.handle, 513, 1025, 0); err != nil {
		return err
	}
	var fw [64]byte
	if err = d.call("transport_get_firmware_version", d.handle, uintptr(unsafe.Pointer(&fw[0])), uintptr(len(fw))); err != nil {
		return err
	}
	for i, c := range fw {
		if c == 0 {
			fmt.Printf("firmware=%q\n", fw[:i])
			break
		}
	}
	if err = d.call("transport_wakeup_screen", d.handle); err != nil {
		return err
	}
	if e := d.call("transport_clear_all_keys", d.handle); e != nil {
		fmt.Println("clear unsupported; testing output independently")
	}
	return run(&d)
}
func (d *device) refresh() error { return d.call("transport_refresh", d.handle) }

func (d *device) writable() error {
	var writable int32
	if err := d.call("transport_can_write", d.handle, uintptr(unsafe.Pointer(&writable))); err != nil {
		return err
	}
	if writable == 0 {
		return errors.New("native device is not writable")
	}
	return nil
}
func (d *device) full(b []byte, width, height int) error {
	return d.call("transport_set_background_frame_stream", d.handle, uintptr(unsafe.Pointer(&b[0])), uintptr(len(b)), uintptr(width), uintptr(height), 0, 0, 0)
}
func (d *device) slot(id int, b []byte) error {
	return d.call("transport_set_key_image_stream", d.handle, uintptr(unsafe.Pointer(&b[0])), uintptr(len(b)), uintptr(id))
}
func (d *device) heartbeat() error { return d.call("transport_heartbeat", d.handle) }
func hardware(model string, run func(display) error) error {
	return connect(model, func(d *device) error { return run(d) })
}

func (d *device) clear() error { return d.call("transport_clear_all_keys", d.handle) }

func (d *device) discardQueuedWrites() error { return d.call("transport_clear_task_queue", d.handle) }
