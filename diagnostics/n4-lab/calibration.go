package main

// The SDK uses selector 0x03 to clear the background frame stream.
const clearBackgroundSelector = 0x03

func clearForCalibration(model string, handle uintptr, call func(string, ...uintptr) error) error {
	for _, step := range []struct {
		name string
		args []uintptr
	}{
		{"clear_task_queue", []uintptr{handle}},
		{"clear_background_frame_stream", []uintptr{handle, clearBackgroundSelector}},
		{"clear_all_keys", []uintptr{handle}},
		{"refresh", []uintptr{handle}},
	} {
		if err := call(step.name, step.args...); err != nil && model == "pro" {
			return err
		}
	}
	return nil
}
