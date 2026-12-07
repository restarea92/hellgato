package main

import (
	"context"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"time"
	"unsafe"
)

func runNative() error {
	dir, err := os.UserConfigDir()
	if err != nil {
		return err
	}
	dir = filepath.Join(dir, "HellgatoDiagnostics")
	if err = os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	f, err := os.CreateTemp(dir, "n4-lab-"+time.Now().Format("20060102-150405")+"-*.log")
	if err != nil {
		return err
	}
	defer f.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	events := make(chan Event, 64)
	views := make(chan View, 1)
	done := make(chan struct{})
	logger := log.New(f, "", log.Ldate|log.Ltime|log.Lmicroseconds)
	workflow := lab{ctx: ctx, model: "pro", events: events, views: views, log: logger,
		connect: openDevice, play: playTrial, calibrate: showCalibration,
		showLog: func() {
			cmd := exec.Command("notepad.exe", f.Name())
			if err := cmd.Start(); err != nil {
				logger.Printf("Open log: %v", err)
			} else {
				go cmd.Wait()
			}
		},
	}
	go func() { defer close(done); workflow.run() }()
	err = nativeApp(events, views)
	cancel()
	<-done
	return err
}

func main() {
	if err := runNative(); err != nil {
		msg, _ := syscall.UTF16PtrFromString(err.Error())
		title, _ := syscall.UTF16PtrFromString("N4 전송 테스트")
		syscall.NewLazyDLL("user32.dll").NewProc("MessageBoxW").Call(0, uintptr(unsafe.Pointer(msg)), uintptr(unsafe.Pointer(title)), 0x10)
	}
}
