package remote

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"net"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"vetta-im-gateway/internal/hostclient"
)

const (
	eventBufferSize = 128
	maxLineBytes    = 16 * 1024 * 1024
)

type session struct {
	cwd          string
	sessionPath  string
	closeTimeout time.Duration

	resolvedMu          sync.Mutex
	resolvedSessionPath string

	conn    net.Conn
	writeMu sync.Mutex

	pendingMu sync.Mutex
	pending   map[string]chan hostclient.Response
	nextID    atomic.Uint64

	events chan hostclient.AgentEvent

	closedOnce sync.Once
	exited     chan struct{}
}

func newSession(conn net.Conn, cwd, sessionPath string, closeTimeout time.Duration) *session {
	return &session{
		cwd:          cwd,
		sessionPath:  sessionPath,
		closeTimeout: closeTimeout,
		conn:         conn,
		pending:      make(map[string]chan hostclient.Response),
		events:       make(chan hostclient.AgentEvent, eventBufferSize),
		exited:       make(chan struct{}),
	}
}

var _ hostclient.HostSession = (*session)(nil)

func (s *session) SessionPath() string {
	s.resolvedMu.Lock()
	defer s.resolvedMu.Unlock()
	if s.resolvedSessionPath != "" {
		return s.resolvedSessionPath
	}
	return s.sessionPath
}

func (s *session) setResolvedSessionPath(path string) {
	s.resolvedMu.Lock()
	s.resolvedSessionPath = path
	s.resolvedMu.Unlock()
}

func (s *session) Events() <-chan hostclient.AgentEvent { return s.events }

func (s *session) Send(ctx context.Context, cmd hostclient.Command) (hostclient.Response, error) {
	if cmd.ID == "" {
		cmd.ID = "rem-" + strconv.FormatUint(s.nextID.Add(1), 10)
	}
	respCh := make(chan hostclient.Response, 1)

	s.pendingMu.Lock()
	if s.pending == nil {
		s.pendingMu.Unlock()
		return hostclient.Response{}, &hostclient.HostFailure{
			Code:           hostclient.FailureCodeClientClosed,
			Phase:          commandPhase(cmd.Type),
			Recoverability: hostclient.FailureRestartSession,
			Message:        "hostclient/remote: session is closed",
		}
	}
	s.pending[cmd.ID] = respCh
	s.pendingMu.Unlock()

	defer func() {
		s.pendingMu.Lock()
		delete(s.pending, cmd.ID)
		s.pendingMu.Unlock()
	}()

	if err := s.writeCommand(cmd); err != nil {
		return hostclient.Response{}, err
	}

	select {
	case resp := <-respCh:
		if !resp.Success {
			return resp, failureFromResponse(resp, commandPhase(cmd.Type))
		}
		return resp, nil
	case <-s.exited:
		return hostclient.Response{}, &hostclient.HostFailure{
			Code:           hostclient.FailureCodeProcessExited,
			Phase:          commandPhase(cmd.Type),
			Recoverability: hostclient.FailureRestartSession,
			Message:        fmt.Sprintf("hostclient/remote: connection closed before response (id=%s, type=%s)", cmd.ID, cmd.Type),
		}
	case <-ctx.Done():
		code := hostclient.FailureCodeRequestCancelled
		if ctx.Err() == context.DeadlineExceeded {
			code = hostclient.FailureCodeRequestTimeout
		}
		return hostclient.Response{}, &hostclient.HostFailure{
			Code:           code,
			Phase:          commandPhase(cmd.Type),
			Recoverability: hostclient.FailureContinueSession,
			Message:        fmt.Sprintf("hostclient/remote: command %s canceled: %v", cmd.Type, ctx.Err()),
			Cause:          ctx.Err(),
		}
	}
}

func (s *session) SendNoReply(_ context.Context, cmd hostclient.Command) error {
	return s.writeCommand(cmd)
}

func (s *session) writeCommand(cmd hostclient.Command) error {
	payload := map[string]any{
		"type": cmd.Type,
	}
	if cmd.ID != "" {
		payload["id"] = cmd.ID
	}
	for k, v := range cmd.Data {
		if k == "id" || k == "type" {
			continue
		}
		payload[k] = v
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		return &hostclient.HostFailure{
			Code:           hostclient.FailureCodeInvalidRequest,
			Phase:          commandPhase(cmd.Type),
			Recoverability: hostclient.FailureUserAction,
			Message:        fmt.Sprintf("hostclient/remote: marshal command: %v", err),
			Cause:          err,
		}
	}
	raw = append(raw, '\n')

	s.writeMu.Lock()
	_, err = s.conn.Write(raw)
	s.writeMu.Unlock()
	if err != nil {
		return &hostclient.HostFailure{
			Code:           hostclient.FailureCodeProcessIOFailed,
			Phase:          commandPhase(cmd.Type),
			Recoverability: hostclient.FailureRestartSession,
			Message:        fmt.Sprintf("hostclient/remote: write unix socket: %v", err),
			Cause:          err,
		}
	}
	return nil
}

func (s *session) Close() error {
	var closeErr error
	s.closedOnce.Do(func() {
		s.pendingMu.Lock()
		s.pending = nil
		s.pendingMu.Unlock()
		closeErr = s.conn.Close()
	})
	select {
	case <-s.exited:
	case <-time.After(s.closeTimeout):
	}
	return closeErr
}

func (s *session) readerLoop() {
	defer func() {
		close(s.exited)
		s.pendingMu.Lock()
		for id, ch := range s.pending {
			select {
			case ch <- hostclient.Response{
				ID:             id,
				Success:        false,
				Error:          "remote connection closed",
				ErrorCode:      hostclient.FailureCodeProcessExited,
				Recoverability: hostclient.FailureRestartSession,
			}:
			default:
			}
		}
		s.pendingMu.Unlock()
		close(s.events)
	}()

	scanner := bufio.NewScanner(s.conn)
	scanner.Buffer(make([]byte, 0, 64*1024), maxLineBytes)
	for scanner.Scan() {
		line := scanner.Bytes()
		if len(line) == 0 {
			continue
		}
		var head struct {
			Type           string                           `json:"type"`
			ID             string                           `json:"id"`
			Command        string                           `json:"command"`
			Success        *bool                            `json:"success"`
			Error          string                           `json:"error"`
			ErrorCode      hostclient.FailureCode           `json:"errorCode"`
			Phase          hostclient.FailurePhase          `json:"phase"`
			Recoverability hostclient.FailureRecoverability `json:"recoverability"`
			Data           json.RawMessage                  `json:"data"`
		}
		if err := json.Unmarshal(line, &head); err != nil {
			raw := make(json.RawMessage, len(line))
			copy(raw, line)
			s.events <- hostclient.AgentEvent{Type: hostclient.AgentEventTypeError, Raw: raw}
			continue
		}
		if head.Type == "response" && head.ID != "" {
			var data map[string]any
			if len(head.Data) > 0 {
				_ = json.Unmarshal(head.Data, &data)
			}
			s.pendingMu.Lock()
			ch, ok := s.pending[head.ID]
			s.pendingMu.Unlock()
			if ok {
				select {
				case ch <- hostclient.Response{
					ID:             head.ID,
					Command:        head.Command,
					Success:        head.Success != nil && *head.Success,
					Error:          head.Error,
					ErrorCode:      head.ErrorCode,
					Phase:          head.Phase,
					Recoverability: head.Recoverability,
					Data:           data,
				}:
				default:
				}
			}
			continue
		}
		raw := make(json.RawMessage, len(line))
		copy(raw, line)
		s.events <- hostclient.AgentEvent{Type: head.Type, Raw: raw}
	}
}

func failureFromResponse(resp hostclient.Response, fallbackPhase hostclient.FailurePhase) *hostclient.HostFailure {
	code := resp.ErrorCode
	if code == "" {
		code = hostclient.FailureCodeCommandFailed
	}
	phase := resp.Phase
	if phase == "" {
		phase = fallbackPhase
	}
	recoverability := resp.Recoverability
	if recoverability == "" {
		recoverability = hostclient.FailureContinueSession
	}
	return &hostclient.HostFailure{
		Code:           code,
		Phase:          phase,
		Recoverability: recoverability,
		Message:        resp.Error,
	}
}

func commandPhase(commandType string) hostclient.FailurePhase {
	switch commandType {
	case hostclient.CommandTypePrompt, hostclient.CommandTypeAbort:
		return hostclient.FailurePhaseTurn
	case hostclient.CommandTypeNewSession, hostclient.CommandTypeSwitchSession:
		return hostclient.FailurePhaseTransition
	default:
		return hostclient.FailurePhaseCommand
	}
}
