package main

import (
	"bytes"
	"context"
	"errors"
	"log"
	"slices"
	"strings"
	"testing"
	"time"
)

type workflowDevice struct{ Device }

func (workflowDevice) Close() error            { return nil }
func (workflowDevice) Heartbeat() error        { return nil }
func (workflowDevice) BeginCalibration() error { return nil }

func TestGuidedCycle(t *testing.T) {
	for _, model := range []string{"pro", "cn"} {
		t.Run(model, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			var logOutput bytes.Buffer
			views := make(chan View)
			events := make(chan Event, 1)
			var played []Trial
			l := lab{ctx: ctx, views: views, events: events, model: model, layout: defaults(model), log: log.New(&logOutput, "", 0),
				connect: func(string, func(string, ...any)) (Device, error) { return workflowDevice{}, nil },
				play: func(_ context.Context, _ Device, _ settings, trial Trial, publish func(Stats)) error {
					played = append(played, trial)
					if model == "cn" && trial.Mode == "full" {
						return errors.New("full submission returned -1")
					}
					publish(Stats{Images: 14, Batches: 1, Refreshes: 1, Seconds: .5})
					return nil
				},
			}
			done := make(chan error, 1)
			go func() { done <- l.runTrials() }()
			comparisons := 0
			for {
				select {
				case <-ctx.Done():
					t.Fatal("workflow did not finish")
				case err := <-done:
					want := trials[:]
					if model == "cn" {
						want = want[:len(want)-1]
					}
					if !slices.Equal(played, want) || comparisons != 2 {
						t.Fatalf("trials %v, comparisons %d", played, comparisons)
					}
					if (err != nil) != (model == "cn") || strings.Contains(logOutput.String(), "returned -1") != (model == "cn") {
						t.Fatal(err, logOutput.String())
					}
					return
				case v := <-views:
					if len(v.Choices) == 0 {
						continue
					}
					answer := v.Choices[0]
					if strings.Contains(v.Text, "returned -1") {
						answer = "아니오"
					}
					if slices.Contains(v.Choices, "14장마다 갱신") {
						comparisons++
						answer = "14장마다 갱신"
					}
					events <- Event{Kind: "choice", Value: answer}
				}
			}
		})
	}
}
