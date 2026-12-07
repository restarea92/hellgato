package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"
)

type pairing struct {
	AdapterID string `json:"adapterId"`
	DeviceID  string `json:"deviceId"`
}
type session struct {
	Settings struct {
		SelectedAdapterID, SelectedDeviceID string
		ConnectionDesired                   bool
	}
	Runtime  struct{ State string }
	Devices  []struct{ ID, AdapterID, ModelID string }
	Sessions []session
}
type localAPI struct {
	endpoint, token string
	client          *http.Client
}

func readAPI() (*localAPI, error) {
	p := filepath.Join(os.Getenv("LOCALAPPDATA"), "Hellgato", "stream-dog-rust", "control.json")
	b, e := os.ReadFile(p)
	if os.IsNotExist(e) {
		return nil, nil
	}
	if e != nil {
		return nil, errors.New("cannot read Hellgato runtime descriptor")
	}
	var d struct{ Endpoint, Token string }
	if json.Unmarshal(b, &d) != nil || len(d.Token) != 64 {
		return nil, errors.New("invalid Hellgato runtime descriptor")
	}
	u, e := url.Parse(d.Endpoint)
	if e != nil || u.Scheme != "http" || u.Hostname() != "127.0.0.1" || u.Port() == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" || u.Path != "" {
		return nil, errors.New("expected local Hellgato endpoint")
	}
	conn, e := net.DialTimeout("tcp", u.Host, time.Second)
	if e != nil {
		return nil, nil
	}
	conn.Close()
	return &localAPI{d.Endpoint, d.Token, &http.Client{Transport: &http.Transport{Proxy: nil}, Timeout: 15 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}}, nil
}
func (a *localAPI) request(method, path string, body []byte, target any) error {
	req, e := http.NewRequest(method, a.endpoint+path, bytes.NewReader(body))
	if e != nil {
		return e
	}
	req.Header.Set("Authorization", "Bearer "+a.token)
	req.Header.Set("Content-Type", "application/json")
	r, e := a.client.Do(req)
	if e != nil {
		return errors.New("Hellgato runtime request failed")
	}
	defer r.Body.Close()
	if r.StatusCode != 200 {
		return fmt.Errorf("Hellgato returned HTTP %d", r.StatusCode)
	}
	if target == nil {
		_, e = io.Copy(io.Discard, r.Body)
		return e
	}
	return json.NewDecoder(io.LimitReader(r.Body, 16<<20)).Decode(target)
}
func (a *localAPI) command(action string, p pairing) error {
	b, e := json.Marshal(map[string]any{"action": action, "params": p})
	if e != nil {
		return e
	}
	return a.request("POST", "/api/command", b, nil)
}
func (a *localAPI) selected(model string) (*pairing, error) {
	var root session
	if e := a.request("GET", "/api/state", nil, &root); e != nil {
		return nil, e
	}
	var choices []pairing
	for _, s := range append([]session{root}, root.Sessions...) {
		v := s.Settings
		matches := model == "pro" && v.SelectedAdapterID == "mirabox" || model == "cn" && (v.SelectedAdapterID == "n4-cn-example" || v.SelectedAdapterID == "mirabox-n4-cn")
		for _, d := range root.Devices {
			if d.ID != v.SelectedDeviceID || d.AdapterID != v.SelectedAdapterID {
				continue
			}
			id := strings.ToLower(d.ModelID)
			matches = matches || (strings.Contains(id, "n4") && ((model == "pro" && strings.Contains(id, "pro")) || (model == "cn" && strings.Contains(id, "cn") && !strings.Contains(id, "pro"))))
		}
		if matches && v.ConnectionDesired {
			choices = append(choices, pairing{v.SelectedAdapterID, v.SelectedDeviceID})
		}
	}
	if len(choices) > 1 {
		return nil, errors.New("multiple matching active sessions; disconnect the extra device before testing")
	}
	if len(choices) == 1 {
		if strings.TrimSpace(choices[0].DeviceID) == "" {
			return nil, errors.New("missing paired device ID")
		}
		return &choices[0], nil
	}
	return nil, nil
}

func (a *localAPI) waitPair(p pairing, desired bool) error {
	deadline := time.Now().Add(20 * time.Second)
	for time.Now().Before(deadline) {
		var root session
		if err := a.request("GET", "/api/state", nil, &root); err != nil {
			return err
		}
		for _, s := range append([]session{root}, root.Sessions...) {
			v := s.Settings
			if v.SelectedAdapterID == p.AdapterID && v.SelectedDeviceID == p.DeviceID && v.ConnectionDesired == desired && ((desired && s.Runtime.State == "running") || (!desired && s.Runtime.State == "stopped")) {
				return nil
			}
		}
		time.Sleep(200 * time.Millisecond)
	}
	return errors.New("Hellgato connection state could not be verified")
}
