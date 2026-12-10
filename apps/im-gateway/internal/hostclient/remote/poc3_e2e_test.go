package remote_test

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"os"
	"sync"
	"testing"
	"time"

	"vetta-im-gateway/internal/command"
	"vetta-im-gateway/internal/hostclient"
	hcremote "vetta-im-gateway/internal/hostclient/remote"
	"vetta-im-gateway/internal/router"
	"vetta-im-gateway/internal/state"
	"vetta-im-gateway/internal/transport"
)

type memStore struct {
	mu sync.Mutex
	m  map[string]state.SessionEntry
}

func (s *memStore) Load(context.Context) (state.RouterState, error) { return state.RouterState{}, nil }
func (s *memStore) Save(context.Context, state.RouterState) error   { return nil }
func (s *memStore) GetSession(_ context.Context, userID, chatID string) (state.SessionEntry, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	e, ok := s.m[userID+"::"+chatID]
	return e, ok, nil
}
func (s *memStore) SetSession(_ context.Context, e state.SessionEntry) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.m[e.UserID+"::"+e.ChatID] = e
	return nil
}

type captureTransport struct {
	mu   sync.Mutex
	sent []string
}

func (t *captureTransport) Name() string { return "mock" }
func (t *captureTransport) Capabilities() transport.Capabilities {
	return transport.Capabilities{MaxMessageLength: 4000}
}
func (t *captureTransport) Start(context.Context, transport.MessageHandler) error { return nil }
func (t *captureTransport) Stop() error                                           { return nil }
func (t *captureTransport) SendMessage(_ context.Context, _ string, msg transport.OutboundMessage) (string, error) {
	t.mu.Lock()
	t.sent = append(t.sent, msg.Text)
	t.mu.Unlock()
	return fmt.Sprintf("m-%d", len(t.sent)), nil
}
func (t *captureTransport) EditMessage(context.Context, string, string, transport.OutboundMessage) error {
	return nil
}
func (t *captureTransport) EndStream(context.Context, string, string) error { return nil }
func (t *captureTransport) DeleteMessage(context.Context, string, string) error {
	return nil
}
func (t *captureTransport) ShowTyping(context.Context, string) error { return nil }
func (t *captureTransport) SendAttachment(context.Context, string, transport.OutboundAttachment) (string, error) {
	return "att-1", nil
}
func (t *captureTransport) messages() []string {
	t.mu.Lock()
	defer t.mu.Unlock()
	out := make([]string, len(t.sent))
	copy(out, t.sent)
	return out
}

type hostdStatus struct {
	SessionID         string           `json:"sessionId"`
	SessionFile       string           `json:"sessionFile"`
	SessionLockErrors int              `json:"sessionLockErrors"`
	AbortCount        int              `json:"abortCount"`
	UdsClients        int              `json:"udsClients"`
	EventTypes        []string         `json:"eventTypes"`
	ReceivedCommands  []string         `json:"receivedCommands"`
	ModelCalls        []map[string]any `json:"modelCalls"`
}

// udsClient is a bare hostclient/remote connection used to drive the single writer directly.
func openUDS(t *testing.T, sock, token string) hostclient.HostSession {
	t.Helper()
	sess, err := hcremote.New(hcremote.Options{SocketPath: sock, Token: token}).OpenSession(context.Background(), "/tmp", "")
	if err != nil {
		t.Fatalf("open UDS session: %v", err)
	}
	return sess
}

// TestPoC3_UDS_SingleWriter_And_OutOfBandStop runs the PoC 3 gate against a live single-writer hostd shim.
// Gate: (a) a bad UDS token fails closed, (b) IM and Desktop both drive ONE RuntimeHost on ONE session with
// zero ErrSessionLocked, (c) an out-of-band abort releases a blocked tool call in under a second.
func TestPoC3_UDS_SingleWriter_And_OutOfBandStop(t *testing.T) {
	sock := os.Getenv("POC3_UDS_SOCKET")
	token := os.Getenv("POC3_UDS_TOKEN")
	ctlURL := os.Getenv("POC3_CTL_URL")
	if sock == "" || token == "" || ctlURL == "" {
		t.Skip("set POC3_UDS_SOCKET, POC3_UDS_TOKEN, POC3_CTL_URL to run the live PoC 3 gate")
	}

	// (a) Wrong token must be rejected, not silently accepted.
	if _, err := hcremote.New(hcremote.Options{SocketPath: sock, Token: "wrong-token"}).OpenSession(context.Background(), "/tmp", ""); err == nil {
		t.Fatalf("expected wrong UDS token to fail closed")
	}
	t.Log("PASS uds_bad_token_rejected")

	// (b) im-gateway router and a Desktop-style prompt both reach the same single writer.
	pool := hostclient.NewProcessPool(hcremote.New(hcremote.Options{SocketPath: sock, Token: token}), 4)
	pool.SetCloseOnIdle(false)
	defer func() { _ = pool.Shutdown(context.Background()) }()

	tr := &captureTransport{}
	r := router.New(tr, command.NewRouter(), &memStore{m: map[string]state.SessionEntry{}}, pool, "/tmp")
	defer r.Shutdown()

	var desktopErr error
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		if err := r.HandleInbound(context.Background(), transport.InboundMessage{UserID: "u1", ChatID: "c1", Text: "hello from im"}); err != nil {
			desktopErr = fmt.Errorf("im inbound: %w", err)
		}
	}()
	go func() {
		defer wg.Done()
		resp, err := http.Post(ctlURL+"/desktop-prompt", "application/json", bytes.NewBufferString(`{"message":"desktop_ping"}`))
		if err != nil {
			desktopErr = fmt.Errorf("desktop prompt: %w", err)
			return
		}
		defer resp.Body.Close()
		if resp.StatusCode != 200 {
			desktopErr = fmt.Errorf("desktop prompt status %d", resp.StatusCode)
		}
	}()
	wg.Wait()
	if desktopErr != nil {
		t.Fatalf("concurrent prompts failed: %v", desktopErr)
	}

	var st hostdStatus
	waitFor(t, 20*time.Second, "both prompts at the single writer", func() bool {
		fetchJSON(t, ctlURL+"/status", &st)
		return len(st.ModelCalls) >= 2
	})
	calls, _ := json.Marshal(st.ModelCalls)
	for _, want := range []string{"hello from im", "desktop_ping"} {
		if !bytes.Contains(calls, []byte(want)) {
			t.Fatalf("single writer never ran prompt %q; modelCalls=%s", want, calls)
		}
	}
	if st.SessionLockErrors != 0 {
		t.Fatalf("expected 0 ErrSessionLocked, got %d", st.SessionLockErrors)
	}
	t.Logf("PASS single_writer_both_callers lockErrors=%d udsClients=%d", st.SessionLockErrors, st.UdsClients)

	// (c) A blocked 30s tool call must be aborted out-of-band in under a second.
	blocked := openUDS(t, sock, token)
	defer func() { _ = blocked.Close() }()
	if _, err := blocked.Send(context.Background(), hostclient.Command{Type: hostclient.CommandTypePrompt, Data: map[string]any{"message": "trigger_block"}}); err != nil {
		t.Fatalf("prompt trigger_block: %v", err)
	}
	waitFor(t, 20*time.Second, "tool_execution_start", func() bool {
		fetchJSON(t, ctlURL+"/status", &st)
		for _, ev := range st.EventTypes {
			if ev == "tool_execution_start" {
				return true
			}
		}
		return false
	})
	eventsAtBlock := len(st.EventTypes)

	stopStart := time.Now()
	controller := openUDS(t, sock, token)
	defer func() { _ = controller.Close() }()
	if _, err := controller.Send(context.Background(), hostclient.Command{Type: hostclient.CommandTypeAbort}); err != nil {
		t.Fatalf("out-of-band abort: %v", err)
	}
	waitFor(t, 5*time.Second, "agent_end after abort", func() bool {
		fetchJSON(t, ctlURL+"/status", &st)
		for _, ev := range st.EventTypes[eventsAtBlock:] {
			if ev == "agent_end" {
				return true
			}
		}
		return false
	})
	elapsed := time.Since(stopStart)
	t.Logf("PASS oob_abort released blocked tool call in %dms (abortCount=%d)", elapsed.Milliseconds(), st.AbortCount)
	if elapsed >= time.Second {
		t.Fatalf("expected abort under 1000ms, took %dms", elapsed.Milliseconds())
	}
}

func waitFor(t *testing.T, timeout time.Duration, label string, pred func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if pred() {
			return
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatalf("timeout waiting for %s", label)
}

func fetchJSON(t *testing.T, url string, dst any) {
	t.Helper()
	client := &http.Client{
		Timeout:   5 * time.Second,
		Transport: &http.Transport{DialContext: (&net.Dialer{Timeout: 2 * time.Second}).DialContext},
	}
	resp, err := client.Get(url)
	if err != nil {
		t.Fatalf("GET %s: %v", url, err)
	}
	defer resp.Body.Close()
	if err := json.NewDecoder(resp.Body).Decode(dst); err != nil {
		t.Fatalf("decode %s: %v", url, err)
	}
}
