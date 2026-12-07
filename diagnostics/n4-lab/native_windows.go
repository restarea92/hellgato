//go:build windows

package main

import (
	"errors"
	"fmt"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"unsafe"
)

var (
	windowAPI         = syscall.NewLazyDLL("user32.dll")
	graphicsAPI       = syscall.NewLazyDLL("gdi32.dll")
	createWindow      = windowAPI.NewProc("CreateWindowExW")
	sendWindowMessage = windowAPI.NewProc("SendMessageW")
	postWindowMessage = windowAPI.NewProc("PostMessageW")
	defaultWindowProc = windowAPI.NewProc("DefWindowProcW")
	setWindowText     = windowAPI.NewProc("SetWindowTextW")
	getWindowText     = windowAPI.NewProc("GetWindowTextW")
	placeWindow       = windowAPI.NewProc("MoveWindow")
	showWindow        = windowAPI.NewProc("ShowWindow")
	enableWindow      = windowAPI.NewProc("EnableWindow")
	setWindowTimer    = windowAPI.NewProc("SetTimer")
	killWindowTimer   = windowAPI.NewProc("KillTimer")
	getClientRect     = windowAPI.NewProc("GetClientRect")
	getDPI            = windowAPI.NewProc("GetDpiForWindow")
)

const (
	viewReadyMessage = 0x8001
	commandMessage   = 0x111
	editTimer        = 1
	idPro            = 100
	idCN             = 101
	idRegion         = 102
	idPrimary        = 103
	idLog            = 104
	idNote           = 105
	idReset          = 106
	idEditor         = 107
	idField          = 120
	idChoice         = 150
	maxChoices       = 8
)

type windowClass struct {
	size, style                                                   uint32
	procedure                                                     uintptr
	classExtra, windowExtra                                       int32
	instance, icon, cursor, brush, menuName, className, smallIcon uintptr
}

type windowMessage struct {
	window         uintptr
	message        uint32
	wParam, lParam uintptr
	time           uint32
	x, y           int32
	private        uint32
}
type screenRect struct{ left, top, right, bottom int32 }
type trackSizes struct{ reserved, maximum, position, minimum, tracking [2]int32 }

func wide(s string) *uint16 {
	p, err := syscall.UTF16PtrFromString(strings.ReplaceAll(s, "\x00", ""))
	if err != nil {
		panic(err)
	}
	return p
}
func setCaption(handle uintptr, text string) {
	setWindowText.Call(handle, uintptr(unsafe.Pointer(wide(text))))
}
func caption(handle uintptr) string {
	buf := make([]uint16, 512)
	n, _, _ := getWindowText.Call(handle, uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)))
	return syscall.UTF16ToString(buf[:n])
}
func cloneGeometry(s settings) *settings { out := s; out.Tiles = slices.Clone(s.Tiles); return &out }
func displayed(handle uintptr, yes bool) {
	var state uintptr
	if yes {
		state = 5
	}
	showWindow.Call(handle, state)
}
func enabled(handle uintptr, yes bool) {
	var state uintptr
	if yes {
		state = 1
	}
	enableWindow.Call(handle, state)
}
func checked(handle uintptr, yes bool) {
	var state uintptr
	if yes {
		state = 1
	}
	sendWindowMessage.Call(handle, 0xf1, state, 0)
}
func dropItem(handle uintptr, label string) {
	sendWindowMessage.Call(handle, 0x143, 0, uintptr(unsafe.Pointer(wide(label))))
}

type wizardWindow struct {
	handle, instance                                                                                                 uintptr
	title, progress, body, pro, cn, region, editor, regionLabel, reset, geometryError, noteLabel, note, primary, log uintptr
	fieldLabels, fieldEdits                                                                                          [6]uintptr
	choiceButtons                                                                                                    [maxChoices]uintptr
	controls                                                                                                         []uintptr
	normalFont, headingFont                                                                                          uintptr
	dpi                                                                                                              int
	view                                                                                                             View
	selected, regionIndex                                                                                            int
	model                                                                                                            string
	geometry                                                                                                         *settings
	editing, valid, submitted, editorOpen                                                                            bool
	events                                                                                                           chan Event
	updateMu                                                                                                         sync.Mutex
	pending                                                                                                          []View
}

func (w *wizardWindow) child(class, text string, id int, style, extended uintptr) (uintptr, error) {
	h, _, err := createWindow.Call(extended, uintptr(unsafe.Pointer(wide(class))), uintptr(unsafe.Pointer(wide(text))), 0x40000000|style, 0, 0, 1, 1, w.handle, uintptr(id), w.instance, 0)
	if h == 0 {
		return 0, fmt.Errorf("create %s control: %w", class, err)
	}
	w.controls = append(w.controls, h)
	return h, nil
}

func (w *wizardWindow) build() error {
	const tab = 0x10000
	const radio = tab | 0x1000 | 4
	var err error
	add := func(dst *uintptr, class, label string, id int, style, ex uintptr) {
		if err == nil {
			*dst, err = w.child(class, label, id, style, ex)
		}
	}
	add(&w.progress, "STATIC", "", 0, 0, 0)
	add(&w.title, "STATIC", "", 0, 0, 0)
	add(&w.body, "STATIC", "", 0, 0, 0)
	add(&w.pro, "BUTTON", "N4 Pro", idPro, radio|0x20000, 0)
	add(&w.cn, "BUTTON", "N4 일반 (CN)", idCN, radio, 0)
	add(&w.editor, "BUTTON", "배치 조정", idEditor, tab, 0)
	add(&w.regionLabel, "STATIC", "배치 편집", 0, 0, 0)
	add(&w.region, "COMBOBOX", "", idRegion, tab|3|0x200000, 0)
	add(&w.reset, "BUTTON", "기본값 복원", idReset, tab, 0)
	for i, label := range []string{"X", "Y", "너비", "높이", "전송 너비", "전송 높이"} {
		add(&w.fieldLabels[i], "STATIC", label, 0, 0, 0)
		add(&w.fieldEdits[i], "EDIT", "", idField+i, tab|0x80, 0x200)
	}
	add(&w.geometryError, "STATIC", "영역의 좌표와 크기를 확인하세요.", 0, 0, 0)
	for i := range w.choiceButtons {
		add(&w.choiceButtons[i], "BUTTON", "", idChoice+i, radio, 0)
	}
	add(&w.noteLabel, "STATIC", "추가 관찰 (선택)", 0, 0, 0)
	add(&w.note, "EDIT", "", idNote, tab|4|0x40|0x1000|0x200000, 0x200)
	add(&w.primary, "BUTTON", "", idPrimary, tab|1, 0)
	add(&w.log, "BUTTON", "진단 로그 열기", idLog, tab, 0)
	if err != nil {
		return err
	}
	sendWindowMessage.Call(w.note, 0xc5, 300, 0)
	w.setFonts()
	return nil
}

func (w *wizardWindow) units(value int) int { return (value*w.dpi + 48) / 96 }
func (w *wizardWindow) setFonts() {
	oldNormal, oldHeading := w.normalFont, w.headingFont
	font := func(height, weight int) uintptr {
		h, _, _ := graphicsAPI.NewProc("CreateFontW").Call(uintptr(int32(-w.units(height))), 0, 0, 0, uintptr(weight), 0, 0, 0, 1, 0, 0, 5, 0, uintptr(unsafe.Pointer(wide("Malgun Gothic"))))
		return h
	}
	w.normalFont, w.headingFont = font(16, 400), font(26, 700)
	for _, child := range w.controls {
		current := w.normalFont
		if child == w.title {
			current = w.headingFont
		}
		sendWindowMessage.Call(child, 0x30, current, 1)
	}
	for _, old := range []uintptr{oldNormal, oldHeading} {
		if old != 0 {
			graphicsAPI.NewProc("DeleteObject").Call(old)
		}
	}
}

func (w *wizardWindow) loadGeometry(s settings) {
	w.geometry = cloneGeometry(s)
	w.editing = true
	sendWindowMessage.Call(w.region, 0x14b, 0, 0)
	dropItem(w.region, "전체 화면")
	for _, t := range w.geometry.Tiles {
		label := "버튼"
		if t.Slot < 5 {
			label = "스트립"
		}
		dropItem(w.region, fmt.Sprintf("%s %d", label, t.Slot))
	}
	w.regionIndex = 0
	sendWindowMessage.Call(w.region, 0x14e, 0, 0)
	w.editing = false
	w.fillFields()
}

func (w *wizardWindow) fillFields() {
	if w.geometry == nil {
		return
	}
	w.editing = true
	defer func() { w.editing = false }()
	values := [6]int{0, 0, w.geometry.Width, w.geometry.Height}
	if w.regionIndex > 0 {
		t := w.geometry.Tiles[w.regionIndex-1]
		copy(values[:4], t.Rect[:])
		copy(values[4:], t.Output[:])
	}
	for i, value := range values {
		setCaption(w.fieldEdits[i], strconv.Itoa(value))
	}
	w.valid = true
}
func (w *wizardWindow) readFields() bool {
	if w.geometry == nil {
		return false
	}
	s := cloneGeometry(*w.geometry)
	values := [6]int{}
	for i, h := range w.fieldEdits {
		if w.regionIndex == 0 && i != 2 && i != 3 {
			continue
		}
		value, err := strconv.Atoi(strings.TrimSpace(caption(h)))
		if err != nil {
			return false
		}
		values[i] = value
	}
	if w.regionIndex == 0 {
		s.Width, s.Height = values[2], values[3]
	} else {
		t := &s.Tiles[w.regionIndex-1]
		copy(t.Rect[:], values[:4])
		copy(t.Output[:], values[4:])
	}
	if s.validate() != nil {
		return false
	}
	w.geometry = s
	return true
}

func (w *wizardWindow) apply(v View) {
	reset := v.Action != w.view.Action || v.Title != w.view.Title || v.Text != w.view.Text && len(v.Choices) > 0 || !slices.Equal(v.Choices, w.view.Choices)
	if reset {
		w.submitted = false
		w.selected = -1
		for i, h := range w.choiceButtons {
			if i < len(v.Choices) {
				setCaption(h, v.Choices[i])
			}
			checked(h, false)
		}
		setCaption(w.note, "")
	}
	if v.Layout != nil && (w.geometry == nil || v.Model != "" && v.Model != w.model || v.ShowLayout && !w.view.ShowLayout) {
		w.loadGeometry(*v.Layout)
	}
	if v.Model != "" {
		w.model = v.Model
	}
	if !v.ShowLayout {
		w.editorOpen = false
	}
	w.view = v
	checked(w.pro, w.model != "cn")
	checked(w.cn, w.model == "cn")
	setCaption(w.progress, v.Progress)
	setCaption(w.title, v.Title)
	setCaption(w.body, v.Text)
	setCaption(w.primary, v.Primary)
	w.arrange()
}
func (w *wizardWindow) arrange() {
	if w.primary == 0 || w.dpi == 0 {
		return
	}
	var bounds screenRect
	getClientRect.Call(w.handle, uintptr(unsafe.Pointer(&bounds)))
	width, height := int(bounds.right)*96/w.dpi, int(bounds.bottom)*96/w.dpi
	const pad = 24
	content := max(1, width-2*pad)
	place := func(h uintptr, visible bool, x, y, dx, dy int) {
		if visible {
			placeWindow.Call(h, uintptr(w.units(x)), uintptr(w.units(y)), uintptr(w.units(dx)), uintptr(w.units(dy)), 1)
		}
		displayed(h, visible)
	}
	v := w.view
	y := 20
	place(w.progress, v.Progress != "", pad, y, content, 23)
	if v.Progress != "" {
		y += 28
	}
	place(w.title, true, pad, y, content, 48)
	y += 51
	place(w.body, v.Text != "", pad, y, content, 82)
	if v.Text != "" {
		y += 86
	}
	place(w.pro, v.ShowModel, pad, y, 130, 35)
	place(w.cn, v.ShowModel, pad+138, y, 160, 35)
	if v.ShowModel {
		y += 49
	}
	place(w.editor, v.ShowLayout, pad, y, 150, 36)
	if v.ShowLayout {
		y += 46
	}
	if w.editorOpen {
		setCaption(w.editor, "조정 완료")
	} else {
		setCaption(w.editor, "배치 조정")
	}
	enabled(w.editor, !w.editorOpen || w.valid)
	geometry := v.ShowLayout && w.geometry != nil && w.editorOpen
	place(w.regionLabel, geometry, pad, y+7, 86, 27)
	place(w.region, geometry, pad+91, y, 208, 300)
	place(w.reset, geometry, pad+310, y, 122, 34)
	if geometry {
		y += 48
	}
	cell := min(115, (content-5*8)/6)
	col := 0
	for i := range w.fieldEdits {
		visible := geometry && (w.regionIndex != 0 || i == 2 || i == 3)
		x := pad + col*(cell+8)
		place(w.fieldLabels[i], visible, x, y, cell, 23)
		place(w.fieldEdits[i], visible, x, y+25, cell, 32)
		if visible {
			col++
		}
	}
	if geometry {
		y += 65
	}
	place(w.geometryError, geometry && !w.valid, pad, y, content, 26)
	if geometry && !w.valid {
		y += 30
	}
	n := len(v.Choices)
	for i, h := range w.choiceButtons {
		itemWidth := min(240, (content-8)/2)
		place(h, i < n, pad+(i%2)*(itemWidth+8), y+(i/2)*44, itemWidth, 37)
	}
	y += ((n + 1) / 2) * 44
	place(w.noteLabel, v.ShowNote, pad, y+8, content, 22)
	place(w.note, v.ShowNote, pad, y+33, content, 61)
	primaryY := height - 60
	place(w.primary, v.Primary != "", width-pad-160, primaryY, 160, 39)
	place(w.log, v.ShowLog, pad, primaryY, 160, 39)
	enabled(w.primary, !w.submitted && (!geometry || w.valid) && (n == 0 || w.selected >= 0))
}
func (w *wizardWindow) emitLayout() {
	if w.valid && w.geometry != nil {
		w.events <- Event{Kind: "layout", Layout: cloneGeometry(*w.geometry)}
	}
}

func (w *wizardWindow) command(id, notify int) {
	switch {
	case (id == idPro || id == idCN) && notify == 0:
		w.model = "pro"
		if id == idCN {
			w.model = "cn"
		}
		checked(w.pro, w.model == "pro")
		checked(w.cn, w.model == "cn")
		w.events <- Event{Kind: "model", Value: w.model}
	case (id == idPrimary || id == 1) && notify == 0:
		if w.submitted || w.view.Action == "" || (w.view.ShowLayout && !w.valid) {
			return
		}
		e := Event{Kind: w.view.Action}
		switch e.Kind {
		case "choice":
			if w.selected < 0 || w.selected >= len(w.view.Choices) {
				return
			}
			e.Value = w.view.Choices[w.selected]
		case "start":
			e.Value = w.model
		}
		if w.view.ShowNote {
			e.Note = caption(w.note)
		}
		if w.view.ShowLayout && w.geometry != nil {
			e.Layout = cloneGeometry(*w.geometry)
		}
		w.submitted = true
		enabled(w.primary, false)
		w.events <- e
	case id == idEditor && notify == 0:
		if !w.view.ShowLayout {
			return
		}
		if w.editorOpen && !w.valid {
			return
		}
		w.editorOpen = !w.editorOpen
		if w.editorOpen {
			w.events <- Event{Kind: "edit"}
		} else {
			active, _, _ := killWindowTimer.Call(w.handle, editTimer)
			if active != 0 {
				w.emitLayout()
			}
			w.events <- Event{Kind: "resume"}
		}
		w.arrange()
	case id == idRegion && notify == 1:
		if w.editing {
			return
		}
		selected, _, _ := sendWindowMessage.Call(w.region, 0x147, 0, 0)
		if selected > uintptr(len(w.geometry.Tiles)) {
			return
		}
		w.regionIndex = int(selected)
		w.fillFields()
		w.arrange()
	case id == idReset && notify == 0:
		killWindowTimer.Call(w.handle, editTimer)
		w.loadGeometry(defaults(w.model))
		w.emitLayout()
		w.arrange()
	case id >= idField && id < idField+len(w.fieldEdits) && notify == 0x300:
		if w.editing || !w.editorOpen {
			return
		}
		w.valid = w.readFields()
		killWindowTimer.Call(w.handle, editTimer)
		if w.valid {
			setWindowTimer.Call(w.handle, editTimer, 120, 0)
		}
		w.arrange()
	case id >= idChoice && id < idChoice+len(w.view.Choices) && notify == 0:
		if w.submitted {
			return
		}
		w.selected = id - idChoice
		for i, h := range w.choiceButtons {
			checked(h, i == w.selected)
		}
		w.arrange()
	case id == idLog && notify == 0:
		w.events <- Event{Kind: "log"}
	}
}

func (w *wizardWindow) dispatch(h uintptr, m uint32, wp, lp uintptr) uintptr {
	switch m {
	case viewReadyMessage:
		w.updateMu.Lock()
		views := w.pending
		w.pending = nil
		w.updateMu.Unlock()
		for _, v := range views {
			w.apply(v)
		}
		return 0
	case commandMessage:
		w.command(int(wp&0xffff), int(wp>>16))
		return 0
	case 0x113:
		if wp == editTimer {
			killWindowTimer.Call(h, editTimer)
			if w.editorOpen {
				w.emitLayout()
			}
		}
		return 0
	case 5:
		w.arrange()
		return 0
	case 0x24:
		info := (*trackSizes)(unsafe.Pointer(lp))
		info.minimum = [2]int32{int32(w.units(600)), int32(w.units(540))}
		return 0
	case 0x2e0:
		w.dpi = int(wp & 0xffff)
		r := (*screenRect)(unsafe.Pointer(lp))
		w.setFonts()
		placeWindow.Call(h, uintptr(r.left), uintptr(r.top), uintptr(r.right-r.left), uintptr(r.bottom-r.top), 1)
		w.arrange()
		return 0
	case 0x10:
		windowAPI.NewProc("DestroyWindow").Call(h)
		return 0
	case 2:
		windowAPI.NewProc("PostQuitMessage").Call(0)
		return 0
	}
	result, _, _ := defaultWindowProc.Call(h, uintptr(m), wp, lp)
	return result
}

func nativeApp(events chan<- Event, views <-chan View) error {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	awareness := windowAPI.NewProc("SetProcessDpiAwarenessContext")
	if awareness.Find() == nil {
		awareness.Call(^uintptr(3))
	}
	instance, _, _ := syscall.NewLazyDLL("kernel32.dll").NewProc("GetModuleHandleW").Call(0)
	cursor, _, _ := windowAPI.NewProc("LoadCursorW").Call(0, 32512)
	w := &wizardWindow{instance: instance, dpi: 96, selected: -1, valid: true, model: "pro", events: make(chan Event, 32)}
	getSystemDPI := windowAPI.NewProc("GetDpiForSystem")
	if getSystemDPI.Find() == nil {
		if dpi, _, _ := getSystemDPI.Call(); dpi != 0 {
			w.dpi = int(dpi)
		}
	}
	className := wide("HellgatoN4FrameLab")
	procedure := syscall.NewCallback(w.dispatch)
	class := windowClass{procedure: procedure, instance: instance, cursor: cursor, brush: 16, className: uintptr(unsafe.Pointer(className))}
	class.size = uint32(unsafe.Sizeof(class))
	atom, _, err := windowAPI.NewProc("RegisterClassExW").Call(uintptr(unsafe.Pointer(&class)))
	if atom == 0 {
		return fmt.Errorf("register window: %w", err)
	}
	defer windowAPI.NewProc("UnregisterClassW").Call(uintptr(unsafe.Pointer(className)), instance)
	h, _, err := createWindow.Call(0, uintptr(unsafe.Pointer(className)), uintptr(unsafe.Pointer(wide("MiraBox N4 화면 전송 테스트"))),
		0x00cf0000|0x02000000, 0x80000000, 0x80000000, uintptr(w.units(750)), uintptr(w.units(580)), 0, 0, instance, 0)
	if h == 0 {
		return fmt.Errorf("create window: %w", err)
	}
	w.handle = h
	if getDPI.Find() == nil {
		if dpi, _, _ := getDPI.Call(h); dpi != 0 {
			w.dpi = int(dpi)
		}
	}
	if err = w.build(); err != nil {
		windowAPI.NewProc("DestroyWindow").Call(h)
		return err
	}
	defer func() {
		for _, f := range []uintptr{w.normalFont, w.headingFont} {
			if f != 0 {
				graphicsAPI.NewProc("DeleteObject").Call(f)
			}
		}
	}()
	stopped := make(chan struct{})
	defer close(stopped)
	// Do not block the window procedure while the device is writing a frame.
	go func() {
		for {
			select {
			case <-stopped:
				return
			case ev := <-w.events:
				select {
				case events <- ev:
				case <-stopped:
					return
				}
			}
		}
	}()
	go func() {
		for {
			select {
			case <-stopped:
				return
			case v, ok := <-views:
				if !ok {
					postWindowMessage.Call(h, 0x10, 0, 0)
					return
				}
				if v.Layout != nil {
					v.Layout = cloneGeometry(*v.Layout)
				}
				v.Choices = slices.Clone(v.Choices)
				w.updateMu.Lock()
				w.pending = append(w.pending, v)
				w.updateMu.Unlock()
				postWindowMessage.Call(h, viewReadyMessage, 0, 0)
			}
		}
	}()
	showWindow.Call(h, 5)
	windowAPI.NewProc("UpdateWindow").Call(h)
	getMessage := windowAPI.NewProc("GetMessageW")
	dialogMessage := windowAPI.NewProc("IsDialogMessageW")
	translate := windowAPI.NewProc("TranslateMessage")
	dispatch := windowAPI.NewProc("DispatchMessageW")
	var msg windowMessage
	for {
		result, _, _ := getMessage.Call(uintptr(unsafe.Pointer(&msg)), 0, 0, 0)
		if int32(result) == -1 {
			return errors.New("read window message failed")
		}
		if result == 0 {
			break
		}
		if handled, _, _ := dialogMessage.Call(h, uintptr(unsafe.Pointer(&msg))); handled == 0 {
			translate.Call(uintptr(unsafe.Pointer(&msg)))
			dispatch.Call(uintptr(unsafe.Pointer(&msg)))
		}
	}
	// Cancellation in the caller also interrupts a trial that is currently writing.
	select {
	case events <- Event{Kind: "close"}:
	default:
	}
	return nil
}
