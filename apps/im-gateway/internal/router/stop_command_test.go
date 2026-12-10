package router

import (
	"context"
	"sync"
	"testing"
	"time"

	"vetta-im-gateway/internal/command"
	"vetta-im-gateway/internal/hostclient"
	"vetta-im-gateway/internal/state"
	"vetta-im-gateway/internal/transport"
)

// recordingHostSession records every command it receives and lets a test unblock a fake in-flight turn.
type recordingHostSession struct {
	mu       sync.Mutex
	commands []string
	release  chan struct{}
	events   chan hostclient.AgentEvent
}

func newRecordingHostSession() *recordingHostSession {
	return &recordingHostSession{release: make(chan struct{}), events: make(chan hostclient.AgentEvent)}
}

func (s *recordingHostSession) SessionPath() string                  { return "/tmp/poc.stop.jsonl" }
func (s *recordingHostSession) Events() <-chan hostclient.AgentEvent { return s.events }
func (s *recordingHostSession) Close() error                         { return nil }

func (s *recordingHostSession) Send(ctx context.Context, cmd hostclient.Command) (hostclient.Response, error) {
	s.mu.Lock()
	s.commands = append(s.commands, cmd.Type)
	s.mu.Unlock()
	if cmd.Type == hostclient.CommandTypeAbort {
		// Unblock the fake in-flight turn the way a real abort would.
		select {
		case <-s.release:
		default:
			close(s.release)
		}
	}
	return hostclient.Response{ID: cmd.ID, Command: cmd.Type, Success: true}, nil
}

func (s *recordingHostSession) SendNoReply(_ context.Context, cmd hostclient.Command) error {
	s.mu.Lock()
	s.commands = append(s.commands, cmd.Type)
	s.mu.Unlock()
	return nil
}

func (s *recordingHostSession) seen(typ string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, c := range s.commands {
		if c == typ {
			return true
		}
	}
	return false
}

// TestStopInterceptsOutOfBand proves /stop never enters the per-conversation queue: it reaches the live
// session as an `abort` command immediately, even while that session is blocked in a turn.
func TestStopInterceptsOutOfBand(t *testing.T) {
	sess := newRecordingHostSession()
	r := New(&captureTransportForStop{}, command.NewRouter(), newMemStoreForStop(), nil, "/tmp")
	defer r.Shutdown()

	key := convKey("u1", "c1")
	r.setActiveSession(key, sess)

	start := time.Now()
	if err := r.HandleInbound(context.Background(), transport.InboundMessage{
		UserID: "u1", ChatID: "c1", Text: "/stop",
	}); err != nil {
		t.Fatalf("HandleInbound(/stop): %v", err)
	}

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) && !sess.seen(hostclient.CommandTypeAbort) {
		time.Sleep(5 * time.Millisecond)
	}
	elapsed := time.Since(start)
	if !sess.seen(hostclient.CommandTypeAbort) {
		t.Fatalf("expected out-of-band abort command on the live session, got %v", sess.commands)
	}
	if elapsed > time.Second {
		t.Fatalf("abort dispatch took %dms, want <1000ms", elapsed.Milliseconds())
	}
	t.Logf("PASS oob_stop_dispatch elapsed=%dms", elapsed.Milliseconds())

	// A /stop buries no queued conversation goroutine: the queue stays empty for this key.
	r.mu.Lock()
	queueLen := 0
	if q, ok := r.queues[key]; ok {
		queueLen = len(q)
	}
	r.mu.Unlock()
	if queueLen != 0 {
		t.Fatalf("expected /stop to bypass the queue, found %d queued messages", queueLen)
	}
	t.Log("PASS stop_not_queued")
}

func TestApprovalCallbackBypassesQueue(t *testing.T) {
	r := New(&captureTransportForStop{}, command.NewRouter(), newMemStoreForStop(), nil, "/tmp")
	defer r.Shutdown()

	got := make(chan ApprovalCallback, 2)
	r.SetApprovalHandler(func(cb ApprovalCallback) { got <- cb })

	// 1. Card ActionID callback
	if err := r.HandleInbound(context.Background(), transport.InboundMessage{
		UserID: "ou_owner", ChatID: "oc_1", ActionID: "approval:approved:apr-1:1999999999000:deadbeef",
	}); err != nil {
		t.Fatalf("HandleInbound card approval: %v", err)
	}
	select {
	case cb := <-got:
		if cb.ApprovalID != "apr-1" || cb.Decision != "approved" || cb.ApproverID != "ou_owner" || cb.Signature != "deadbeef" || cb.ExpiresAt != 1999999999000 {
			t.Fatalf("unexpected card callback: %+v", cb)
		}
	case <-time.After(time.Second):
		t.Fatalf("timeout waiting for card approval callback")
	}

	// 2. Text /deny command
	if err := r.HandleInbound(context.Background(), transport.InboundMessage{
		UserID: "ou_owner", ChatID: "oc_1", Text: "/deny apr-2 1999999999000 cafebabe",
	}); err != nil {
		t.Fatalf("HandleInbound text deny: %v", err)
	}
	select {
	case cb := <-got:
		if cb.ApprovalID != "apr-2" || cb.Decision != "denied" || cb.ApproverID != "ou_owner" || cb.Signature != "cafebabe" {
			t.Fatalf("unexpected text callback: %+v", cb)
		}
	case <-time.After(time.Second):
		t.Fatalf("timeout waiting for text approval callback")
	}

	r.mu.Lock()
	qLen := len(r.queues[convKey("ou_owner", "oc_1")])
	r.mu.Unlock()
	if qLen != 0 {
		t.Fatalf("expected approval callbacks to bypass queue, found %d", qLen)
	}
}

// --- minimal collaborators (kept local so this file does not disturb existing test helpers) ---

type captureTransportForStop struct{}

func (captureTransportForStop) Name() string { return "mock" }
func (captureTransportForStop) Capabilities() transport.Capabilities {
	return transport.Capabilities{MaxMessageLength: 4000}
}
func (captureTransportForStop) Start(context.Context, transport.MessageHandler) error { return nil }
func (captureTransportForStop) Stop() error                                           { return nil }
func (captureTransportForStop) SendMessage(context.Context, string, transport.OutboundMessage) (string, error) {
	return "m1", nil
}
func (captureTransportForStop) EditMessage(context.Context, string, string, transport.OutboundMessage) error {
	return nil
}
func (captureTransportForStop) EndStream(context.Context, string, string) error { return nil }
func (captureTransportForStop) DeleteMessage(context.Context, string, string) error {
	return nil
}
func (captureTransportForStop) ShowTyping(context.Context, string) error { return nil }
func (captureTransportForStop) SendAttachment(context.Context, string, transport.OutboundAttachment) (string, error) {
	return "a1", nil
}

type memStoreForStop struct {
	mu sync.Mutex
	m  map[string]state.SessionEntry
}

func newMemStoreForStop() *memStoreForStop {
	return &memStoreForStop{m: map[string]state.SessionEntry{}}
}
func (s *memStoreForStop) Load(context.Context) (state.RouterState, error) {
	return state.RouterState{}, nil
}
func (s *memStoreForStop) Save(context.Context, state.RouterState) error { return nil }
func (s *memStoreForStop) GetSession(_ context.Context, userID, chatID string) (state.SessionEntry, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	e, ok := s.m[userID+"::"+chatID]
	return e, ok, nil
}
func (s *memStoreForStop) SetSession(_ context.Context, e state.SessionEntry) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.m[e.UserID+"::"+e.ChatID] = e
	return nil
}
