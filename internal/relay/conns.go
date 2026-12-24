package relay

import (
	"context"
	"net"
	"net/http"
	"sync"
	"time"
)

// silencesBeforeReset is how many requests in a row may go unanswered before a
// platform's connections are taken for dead.
const silencesBeforeReset = 2

// platformClient is an HTTP client that can drop its connections.
//
// It has to be able to, because net/http will not. When an HTTP/2 connection
// stops answering without closing — a firewall that forgot it, a far end that
// hung — Go 1.27 times the request out, keeps the connection and sends the next
// request down the same hole. CloseIdleConnections is no way out: with anything
// in flight the connection is not idle, and on a busy relay something always is.
// Only a ping would find out, and ours is an hour away, because an hour is what
// Apple asks. TestDeadConnectionIsReplaced shows both halves.
type platformClient struct {
	*http.Client

	mu       sync.Mutex
	conns    map[net.Conn]struct{}
	silences int
}

func newPlatformClient(transport *http.Transport) *platformClient {
	c := &platformClient{conns: make(map[net.Conn]struct{})}
	dial := (&net.Dialer{Timeout: 5 * time.Second, KeepAlive: 30 * time.Second}).DialContext
	if transport.DialContext != nil {
		dial = transport.DialContext
	}
	transport.DialContext = func(ctx context.Context, network, address string) (net.Conn, error) {
		conn, err := dial(ctx, network, address)
		if err != nil {
			return nil, err
		}
		tracked := &trackedConn{Conn: conn, client: c}
		c.mu.Lock()
		defer c.mu.Unlock()
		c.conns[tracked] = struct{}{}
		return tracked, nil
	}
	c.Client = &http.Client{
		Transport:     transport,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	return c
}

type trackedConn struct {
	net.Conn
	client *platformClient
}

func (t *trackedConn) Close() error {
	t.client.mu.Lock()
	delete(t.client.conns, t)
	t.client.mu.Unlock()
	return t.Conn.Close()
}

// observe records whether a request was answered, and closes every connection
// after silencesBeforeReset in a row that were not. Whatever else was in flight
// on them was not being answered either.
func (c *platformClient) observe(answered bool) {
	c.mu.Lock()
	if answered {
		c.silences = 0
		c.mu.Unlock()
		return
	}
	c.silences++
	var dead []net.Conn
	if c.silences >= silencesBeforeReset {
		c.silences = 0
		for conn := range c.conns {
			dead = append(dead, conn)
		}
	}
	c.mu.Unlock()
	for _, conn := range dead {
		_ = conn.Close()
	}
}
