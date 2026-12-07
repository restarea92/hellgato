package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"strings"
	"time"
)

type Trial struct {
	Mode              string
	FPS, RefreshEvery int
	FirstFull         bool
}
type Stats struct {
	Images, Batches, Bytes, Refreshes int
	Seconds                           float64
}
type View struct {
	Title, Text, Progress, Primary, Action, Model string
	Choices                                       []string
	ShowModel, ShowLayout, ShowNote, ShowLog      bool
	Layout                                        *settings
}
type Event struct {
	Kind, Value, Note string
	Layout            *settings
}

var trials = [...]Trial{
	{Mode: "numbers"},
	{Mode: "slots", FPS: 30, RefreshEvery: 1}, {Mode: "slots", FPS: 30, RefreshEvery: 14},
	{Mode: "slots", FPS: 60, RefreshEvery: 1}, {Mode: "slots", FPS: 60, RefreshEvery: 14},
	{Mode: "full", FPS: 30, FirstFull: true}, {Mode: "full", FPS: 60},
}

func (t Trial) name() string {
	switch t.Mode {
	case "numbers":
		return "숫자 0 → 10"
	case "full":
		return fmt.Sprintf("전체 JPEG · %d FPS", t.FPS)
	default:
		return fmt.Sprintf("%d장마다 갱신 · %d FPS", t.RefreshEvery, t.FPS)
	}
}

type lab struct {
	ctx       context.Context
	events    <-chan Event
	views     chan<- View
	log       *log.Logger
	showLog   func()
	connect   func(string, func(string, ...any)) (Device, error)
	play      func(context.Context, Device, settings, Trial, func(Stats)) error
	calibrate func(Device, settings) error
	model     string
	layout    settings
	device    Device
	step      string
}

func (l *lab) show(v View) error {
	v.Model = l.model
	if v.Progress == "" {
		v.Progress = l.step
	}
	select {
	case <-l.ctx.Done():
		return l.ctx.Err()
	case l.views <- v:
		return nil
	}
}
func (l *lab) record(kind string, data any) {
	payload, err := json.Marshal(data)
	if err == nil {
		l.log.Printf("%s %s", kind, payload)
	}
}
func (l *lab) closeDevice() error {
	if l.device == nil {
		return nil
	}
	err := l.device.Close()
	l.device = nil
	return err
}

func (l *lab) next(timer <-chan time.Time) (Event, error) {
	beats := time.NewTicker(3 * time.Second)
	defer beats.Stop()
	for {
		select {
		case <-l.ctx.Done():
			return Event{}, l.ctx.Err()
		case <-timer:
			return Event{Kind: "timer"}, nil
		case <-beats.C:
			if l.device != nil {
				if err := l.device.Heartbeat(); err != nil {
					l.log.Printf("Heartbeat: %v", err)
					l.closeDevice()
				}
			}
		case ev, ok := <-l.events:
			if !ok || ev.Kind == "close" {
				return Event{}, context.Canceled
			}
			if ev.Kind == "log" {
				l.showLog()
				continue
			}
			return ev, nil
		}
	}
}

func (l *lab) setup() error {
	l.step = ""
	for {
		if err := l.show(View{Title: "화면 전송 테스트", Text: "기기를 선택하면 Hellgato 연결을 잠시 해제하고 버튼과 스트립에 보정 도형을 표시합니다.", ShowModel: true, Primary: "테스트 시작", Action: "start"}); err != nil {
			return err
		}
		ev, err := l.next(nil)
		if err != nil {
			return err
		}
		if ev.Kind != "start" && ev.Kind != "model" {
			continue
		}
		if ev.Value != "pro" && ev.Value != "cn" {
			continue
		}
		l.model = ev.Value
		l.layout = defaults(l.model)
		if ev.Kind == "start" {
			return nil
		}
	}
}
func (l *lab) ensureDevice() error {
	if l.device != nil {
		return nil
	}
	d, err := l.connect(l.model, l.log.Printf)
	if err != nil {
		return err
	}
	l.device = d
	return nil
}
func (l *lab) alignment() error {
	if err := l.ensureDevice(); err != nil {
		return err
	}
	if err := l.device.BeginCalibration(); err != nil {
		return fmt.Errorf("보정 전 화면 초기화: %w", err)
	}
	send := func() error {
		if l.device == nil {
			return errors.New("USB connection lost during calibration")
		}
		if err := l.calibrate(l.device, l.layout); err != nil {
			return err
		}
		l.record("CALIBRATION", l.layout)
		return nil
	}
	if err := send(); err != nil {
		return err
	}
	editing := false
	remaining := 3
	for remaining > 0 {
		text := fmt.Sprintf("버튼은 빨간 테두리, 하단 스트립은 흰 선이 경계에서 이어지는지 확인하세요. %d초 후 시작합니다.", remaining)
		var tick <-chan time.Time
		if editing {
			text = "배치를 조정한 뒤 완료를 누르면 테스트를 시작합니다."
		} else {
			tick = time.After(time.Second)
		}
		snapshot := l.layout
		snapshot.Tiles = append([]tile(nil), l.layout.Tiles...)
		if err := l.show(View{Title: "빨간 네모의 위치를 확인하세요", Text: text, ShowLayout: true, Layout: &snapshot}); err != nil {
			return err
		}
		ev, err := l.next(tick)
		if err != nil {
			return err
		}
		switch ev.Kind {
		case "timer":
			remaining--
		case "edit":
			editing = true
		case "resume":
			editing = false
			remaining = 3
		case "layout":
			if ev.Layout != nil && ev.Layout.validate() == nil {
				l.layout = *ev.Layout
				l.layout.Tiles = append([]tile(nil), ev.Layout.Tiles...)
				if err := send(); err != nil {
					return err
				}
				remaining = 3
			}
		}
	}
	return nil
}

func (l *lab) ask(title, contextText string, choices []string, note bool) (Event, error) {
	if err := l.show(View{Title: title, Text: contextText, Choices: choices, ShowNote: note, Action: "choice", Primary: "다음"}); err != nil {
		return Event{}, err
	}
	for {
		ev, err := l.next(nil)
		if err != nil {
			return ev, err
		}
		if ev.Kind == "choice" {
			for _, choice := range choices {
				if ev.Value == choice {
					return ev, nil
				}
			}
		}
	}
}
func (l *lab) observe(t Trial, reason error) error {
	contextText := t.name()
	if reason != nil {
		contextText += "\n전송 오류 · " + reason.Error()
	}
	yesNo := []string{"예", "아니오", "확인 어려움"}
	ask := func(name, title string, choices []string) (string, error) {
		ev, err := l.ask(title, contextText, choices, true)
		if err == nil {
			l.record("OBSERVATION", map[string]any{"trial": t, "field": name, "answer": ev.Value, "note": ev.Note})
		}
		return ev.Value, err
	}
	if t.Mode == "numbers" {
		for _, region := range []string{"버튼", "스트립"} {
			_, err := ask(region, region+"에서 숫자가 어떻게 보였나요?", []string{"중간 숫자도 보였다", "0에서 10으로 바로 바뀌었다", "숫자가 안 보였다", "그 외 · 확인 어려움"})
			if err != nil {
				return err
			}
		}
		return nil
	}
	visible, err := ask("visible", "오른쪽으로 움직이는 지구가 보였나요?", yesNo)
	if err != nil || visible != "예" {
		return err
	}
	torn, err := ask("tearing", "지구가 찢어져 보였나요?", yesNo)
	if err != nil || torn != "예" {
		return err
	}
	_, err = ask("location", "어디에서 찢어져 보였나요?", []string{"버튼", "스트립", "둘 다"})
	return err
}

func (l *lab) runTrials() error {
	errCount := 0
	eachOK := false
	for i, t := range trials {
		l.step = fmt.Sprintf("%d / %d", i+1, len(trials))
		v := View{Title: t.name(), Text: "기기 화면을 확인하세요."}
		if err := l.show(v); err != nil {
			return err
		}
		l.record("TRIAL_START", t)
		run := func() error {
			if err := l.ensureDevice(); err != nil {
				return err
			}
			return l.play(l.ctx, l.device, l.layout, t, func(m Stats) {
				l.record("MEASUREMENT", struct {
					Trial
					Stats
				}{t, m})
				if m.Seconds > 0 {
					v.Text = fmt.Sprintf("전송 %.1f장/초   ·   실제 %.1f FPS   ·   갱신 %.1f회/초", float64(m.Images)/m.Seconds, float64(m.Batches)/m.Seconds, float64(m.Refreshes)/m.Seconds)
					l.show(v)
				}
			})
		}
		err := run()
		if err != nil && (strings.Contains(err.Error(), "hid_write FAILED") || strings.Contains(err.Error(), "USB_WRITE_FAILED")) && l.ctx.Err() == nil {
			l.log.Printf("USB retry: %v", err)
			l.closeDevice()
			err = run()
		}
		if l.ctx.Err() != nil {
			return l.ctx.Err()
		}
		if err != nil {
			l.log.Printf("TRIAL_ERROR %v", err)
			errCount++
		}
		if observeErr := l.observe(t, err); observeErr != nil {
			return observeErr
		}
		if err != nil {
			l.closeDevice()
		}
		if t.Mode == "slots" {
			if t.RefreshEvery == 1 {
				eachOK = err == nil
			} else if eachOK && err == nil {
				ev, e := l.ask("어느 쪽에서 지구가 더 자연스럽게 움직였나요?", fmt.Sprintf("분할 전송 · %d FPS", t.FPS), []string{"1장마다 갱신", "14장마다 갱신", "차이 없음", "판단 어려움"}, false)
				if e != nil {
					return e
				}
				l.record("REFRESH_COMPARISON", map[string]any{"fps": t.FPS, "answer": ev.Value})
			}
		}
		if t.Mode == "full" && err != nil {
			break
		}
	}
	if errCount > 0 {
		return fmt.Errorf("전송 오류 %d건과 기기 관찰 결과를 로그에 기록했습니다.", errCount)
	}
	return nil
}

func (l *lab) cycle() (err error) {
	api, err := readAPI()
	if err != nil {
		return err
	}
	if api != nil {
		pair, selectionErr := api.selected(l.model)
		if selectionErr != nil {
			return selectionErr
		}
		if pair != nil {
			defer func() {
				restore := api.command("connect-device", *pair)
				if restore == nil {
					restore = api.waitPair(*pair, true)
				}
				if restore != nil {
					l.log.Printf("Reconnect: %v", restore)
					err = errors.Join(err, restore)
				}
			}()
			if err = api.command("disconnect-device", *pair); err != nil {
				return err
			}
			if err = api.waitPair(*pair, false); err != nil {
				return err
			}
		}
	}
	defer func() { err = errors.Join(err, l.closeDevice()) }()
	if err = l.alignment(); err != nil {
		return err
	}
	return l.runTrials()
}
func (l *lab) run() {
	for l.ctx.Err() == nil {
		if err := l.setup(); err != nil {
			return
		}
		l.log.Printf("CYCLE model=%s", l.model)
		if err := l.show(View{Title: "기기 연결 중", Text: "빨간 네모와 원이 기기에 표시됩니다."}); err != nil {
			return
		}
		err := l.cycle()
		if errors.Is(err, context.Canceled) || l.ctx.Err() != nil {
			return
		}
		title, text := "테스트 완료", "응답과 전송 기록을 로그에 저장했습니다."
		if err != nil {
			title = "테스트 종료"
			text = err.Error()
			l.log.Print(err)
		}
		l.step = ""
		if err := l.show(View{Title: title, Text: text, ShowLog: true, Primary: "다시 시작", Action: "again"}); err != nil {
			return
		}
		for {
			ev, err := l.next(nil)
			if err != nil {
				return
			}
			if ev.Kind == "again" {
				break
			}
		}
	}
}
