package main

import (
	"bytes"
	"encoding/json"
	"log"
	"strings"
	"testing"
)

func TestRejectedSubmissionAndPanelObservationAreIndependent(t *testing.T) {
	const submission = "transport_set_background_frame_stream returned -1 (0xFFFFFFFF)"
	var output bytes.Buffer
	c := controller{log: log.New(&output, "", 0), stageError: submission}
	for _, observed := range []string{"yes", "no", "unsure"} {
		output.Reset()
		op := operation{TrialCommand: TrialCommand{Action: "observation", Mode: "full", Rate: 30}, Model: "cn", Step: "motion", Visible: observed, Torn: "unobserved"}
		if observed == "yes" {
			op.Torn = "no"
		}
		if err := c.handle(op); err != nil {
			t.Fatal(err)
		}
		var record map[string]any
		if err := json.Unmarshal([]byte(strings.TrimPrefix(output.String(), "USER_OBSERVATION ")), &record); err != nil {
			t.Fatal(err)
		}
		if record["videoVisible"] != observed || record["transportError"] != submission {
			t.Fatal(record)
		}
	}
}
