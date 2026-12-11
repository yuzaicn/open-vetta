// Package remote implements hostclient.HostClient by connecting over a local
// Unix Domain Socket to a single-writer vetta-hostd RuntimeHost process.
// It speaks the same JSONL RPC protocol as hostclient/local after an initial
// token-authenticated `uds_open` handshake, so upper layers (pool, router,
// bridge) require no protocol changes and never contend for .owner.lock.
package remote

import (
	"context"
	"fmt"
	"net"
	"time"

	"vetta-im-gateway/internal/hostclient"
)

const (
	defaultHandshakeTimeout = 15 * time.Second
	defaultCloseTimeout     = 5 * time.Second
)

// Options configures a UDS remote HostClient.
type Options struct {
	// SocketPath is the Unix Domain Socket served by vetta-hostd.
	SocketPath string
	// Token is the per-process 256-bit memory-only UDS session token delivered
	// via hostproto init frame over stdin.
	Token string
	// HandshakeTimeout bounds dial + uds_open + get_state.
	HandshakeTimeout time.Duration
	// CloseTimeout bounds graceful session close.
	CloseTimeout time.Duration
}

// Client implements hostclient.HostClient over a Unix Domain Socket.
type Client struct {
	opts Options
}

// New constructs a UDS remote HostClient.
func New(opts Options) *Client {
	if opts.HandshakeTimeout == 0 {
		opts.HandshakeTimeout = defaultHandshakeTimeout
	}
	if opts.CloseTimeout == 0 {
		opts.CloseTimeout = defaultCloseTimeout
	}
	return &Client{opts: opts}
}

var _ hostclient.HostClient = (*Client)(nil)

// OpenSession dials the vetta-hostd UDS, authenticates with Token, attaches to
// (or creates) the target session on the single-writer RuntimeHost, and runs
// the standard get_state handshake.
func (c *Client) OpenSession(ctx context.Context, cwd, sessionPath string) (hostclient.HostSession, error) {
	if c.opts.SocketPath == "" {
		return nil, &hostclient.HostFailure{
			Code:           hostclient.FailureCodeInvalidRequest,
			Phase:          hostclient.FailurePhaseStartup,
			Recoverability: hostclient.FailureUserAction,
			Message:        "hostclient/remote: socketPath is required",
		}
	}

	hctx, cancel := context.WithTimeout(ctx, c.opts.HandshakeTimeout)
	defer cancel()

	var d net.Dialer
	conn, err := d.DialContext(hctx, "unix", c.opts.SocketPath)
	if err != nil {
		return nil, &hostclient.HostFailure{
			Code:           hostclient.FailureCodeProcessSpawnFailed,
			Phase:          hostclient.FailurePhaseStartup,
			Recoverability: hostclient.FailureRestartSession,
			Message:        fmt.Sprintf("hostclient/remote: dial %s: %v", c.opts.SocketPath, err),
			Cause:          err,
		}
	}

	s := newSession(conn, cwd, sessionPath, c.opts.CloseTimeout)
	go s.readerLoop()

	openResp, err := s.Send(hctx, hostclient.Command{
		Type: "uds_open",
		Data: map[string]any{
			"token":       c.opts.Token,
			"cwd":         cwd,
			"sessionPath": sessionPath,
		},
	})
	if err != nil {
		_ = s.Close()
		return nil, err
	}
	if file, ok := openResp.Data["sessionFile"].(string); ok && file != "" {
		s.setResolvedSessionPath(file)
	}

	stateResp, err := s.Send(hctx, hostclient.Command{Type: hostclient.CommandTypeGetState})
	if err != nil {
		_ = s.Close()
		return nil, err
	}
	if file, ok := stateResp.Data["sessionFile"].(string); ok && file != "" {
		s.setResolvedSessionPath(file)
	}

	return s, nil
}
