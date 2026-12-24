package jmaphttp

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/GrupoNU/muu/internal/session"
	"github.com/GrupoNU/muu/internal/store"
)

// E1 (docs/specs/L2-device-sessions.md §11): an open stream ends with the
// session or the account behind it, and only then.

// streamFixture is the delegated fixture behind a real listener, with push
// wired: ending a stream can only be observed on a real connection.
type streamFixture struct {
	*delegatedFixture
	srv      *httptest.Server
	notifier *fakeNotifier
	closed   *closeRecorder
}

type closeRecorder struct {
	mu      sync.Mutex
	reasons []string
}

func (*closeRecorder) ObserveHTTP(string, int, time.Duration) {}

func (c *closeRecorder) IncEventSourceClosed(reason string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.reasons = append(c.reasons, reason)
}

func (c *closeRecorder) seen() []string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return slices.Clone(c.reasons)
}

func newStreamFixture(t *testing.T) *streamFixture {
	t.Helper()
	fx := &streamFixture{
		delegatedFixture: newDelegatedFixture(t, nil),
		notifier:         newFakeNotifier(),
		closed:           &closeRecorder{},
	}
	fx.s.notifier = fx.notifier
	fx.s.state = newFakeStates()
	fx.s.metrics = fx.closed
	fx.s.maxSSEPerAccount = 10
	fx.srv = httptest.NewServer(fx.s.Handler())
	t.Cleanup(fx.srv.Close)
	return fx
}

// liveStream is one open EventSource and what became of it.
type liveStream struct {
	name string
	r    *bufio.Reader
	eof  chan struct{}
	ev   chan string
}

// open connects and waits for the first event, so the stream is registered.
func (fx *streamFixture) open(t *testing.T, name, query string, header map[string]string) *liveStream {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, fx.srv.URL+PathEventSource+query, nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Host = delegatedHostA
	for k, v := range header {
		req.Header.Set(k, v)
	}
	return openLive(t, http.DefaultClient, req, name)
}

// openLive sends the request of a stream and waits for its first event.
func openLive(t *testing.T, client *http.Client, req *http.Request, name string) *liveStream {
	t.Helper()
	ctx, cancel := context.WithCancel(req.Context())
	t.Cleanup(cancel)
	resp, err := client.Do(req.WithContext(ctx))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = resp.Body.Close() })
	if resp.StatusCode != http.StatusOK {
		b, _ := io.ReadAll(resp.Body)
		t.Fatalf("%s: opening the stream: %d %s", name, resp.StatusCode, b)
	}
	st := &liveStream{name: name, r: bufio.NewReader(resp.Body), eof: make(chan struct{}), ev: make(chan string, 16)}
	go func() {
		defer close(st.eof)
		for {
			line, err := st.r.ReadString('\n')
			if err != nil {
				return
			}
			if name, ok := strings.CutPrefix(line, "event: "); ok {
				st.ev <- strings.TrimSpace(name)
			}
		}
	}()
	st.wantEvent(t)
	return st
}

func (st *liveStream) wantEvent(t *testing.T) {
	t.Helper()
	select {
	case <-st.ev:
	case <-st.eof:
		t.Fatalf("%s: the stream ended; want it alive", st.name)
	case <-time.After(5 * time.Second):
		t.Fatalf("%s: no event", st.name)
	}
}

func (st *liveStream) wantClosed(t *testing.T) {
	t.Helper()
	select {
	case <-st.eof:
	case <-time.After(3 * time.Second):
		t.Fatalf("%s: the stream is still open", st.name)
	}
}

// wantAlive proves a stream still delivers, not merely that it has not ended.
func (fx *streamFixture) wantAlive(t *testing.T, streams ...*liveStream) {
	t.Helper()
	fx.notifier.notify(testAccount().ID)
	for _, st := range streams {
		st.wantEvent(t)
	}
}

func basicHeader() map[string]string {
	r := httptest.NewRequest(http.MethodGet, "/", nil)
	r.SetBasicAuth("user@example.com", testPassword)
	return map[string]string{"Authorization": r.Header.Get("Authorization")}
}

func mustJSON(t *testing.T, body []byte, into any) {
	t.Helper()
	if err := json.Unmarshal(body, into); err != nil {
		t.Fatalf("decoding %s: %v", body, err)
	}
}

func tokenQuery(token string) string { return "?" + TokenQueryParam + "=" + token }

func (fx *streamFixture) setAccount(mutate func(*store.Account)) {
	a := testAccount()
	mutate(&a)
	fx.d.put(a)
}

// AC 1 and 2: suspending an account ends every stream it has open, whichever
// way each was authenticated.
func TestSuspendClosesEventSource(t *testing.T) {
	t.Parallel()
	fx := newStreamFixture(t)
	sess := fx.session(t, tokenSpec{})
	push := mintTestTokensWith(t, fx.delegatedFixture, sess.SessionToken)

	streams := []*liveStream{
		fx.open(t, "basic", "", basicHeader()),
		fx.open(t, "delegated", "", bearer(sess.SessionToken)),
		fx.open(t, "push token", tokenQuery(push), nil),
	}

	fx.setAccount(func(a *store.Account) { a.Suspended = true })
	if err := fx.s.RevokeAccountSessions(context.Background(), testAccount().ID, session.ReasonAccountSuspended); err != nil {
		t.Fatal(err)
	}
	for _, st := range streams {
		st.wantClosed(t)
	}
	if got := fx.closed.seen(); !slices.Equal(got, []string{"suspended", "suspended", "suspended"}) {
		t.Errorf("counted %v, want three suspended", got)
	}
	// Idempotent, and another account is not concerned.
	if err := fx.s.RevokeAccountSessions(context.Background(), testAccount().ID, session.ReasonAccountSuspended); err != nil {
		t.Fatal(err)
	}
}

// The streams end even when the database refuses the revocation: closing them
// is the part that needs no database.
func TestStreamsCloseWhenTheStoreFails(t *testing.T) {
	t.Parallel()
	fx := newStreamFixture(t)
	st := fx.open(t, "basic", "", basicHeader())
	fx.s.sessions = brokenRevokes{fx.store}
	if err := fx.s.RevokeAccountSessions(context.Background(), testAccount().ID, session.ReasonAccountSuspended); err == nil {
		t.Fatal("the store failure was swallowed")
	}
	st.wantClosed(t)
	if got := fx.closed.seen(); !slices.Equal(got, []string{"revoked"}) {
		t.Errorf("counted %v, want one revoked", got)
	}
}

type brokenRevokes struct{ DelegatedSessionStore }

func (brokenRevokes) RevokeSessions(context.Context, store.SessionFilter, string, bool, time.Time) (int64, error) {
	return 0, errors.New("pg: connection reset")
}

// AC 1: signing one delegated session out ends its streams and nobody else's:
// not the same mailbox's other portal session, not its Basic tab.
//
// The session is RENEWED before the logout, as every session older than eleven
// hours has been. The stream was opened through the previous row, so matching
// by row id would miss it.
func TestRevocationClosesOnlyThatSession(t *testing.T) {
	t.Parallel()
	fx := newStreamFixture(t)
	one := fx.session(t, tokenSpec{})
	oneDirect := fx.open(t, "one, header", "", bearer(one.SessionToken))
	oneToken := fx.open(t, "one, push token", tokenQuery(mintTestTokensWith(t, fx.delegatedFixture, one.SessionToken)), nil)

	fx.clock.Advance(time.Second) // two sign-ins are never the same instant
	two := fx.session(t, tokenSpec{})
	twoDirect := fx.open(t, "two", "", bearer(two.SessionToken))
	twoToken := fx.open(t, "two, push token", tokenQuery(mintTestTokensWith(t, fx.delegatedFixture, two.SessionToken)), nil)
	basic := fx.open(t, "basic", "", basicHeader())

	w := fx.do(http.MethodPost, PathDelegatedRenew, "", bearer(one.SessionToken))
	if w.Code != http.StatusOK {
		t.Fatalf("renew: %d %s", w.Code, w.Body)
	}
	var renewed sessionResponse
	mustJSON(t, w.Body.Bytes(), &renewed)

	if w := fx.do(http.MethodPost, PathDelegatedLogout, "", bearer(renewed.SessionToken)); w.Code != http.StatusNoContent {
		t.Fatalf("logout: %d", w.Code)
	}
	oneDirect.wantClosed(t)
	oneToken.wantClosed(t)
	fx.wantAlive(t, twoDirect, twoToken, basic)
	if got := fx.closed.seen(); !slices.Equal(got, []string{"revoked", "revoked"}) {
		t.Errorf("counted %v, want two revoked", got)
	}
}

// An issuer's revoke ends the streams of ITS sessions.
func TestIssuerRevokeClosesOnlyItsStreams(t *testing.T) {
	t.Parallel()
	fx := newStreamFixture(t)
	a := fx.open(t, "issuer A", "", bearer(fx.session(t, tokenSpec{}).SessionToken))
	b := fx.open(t, "issuer B", "", bearer(fx.session(t, tokenSpec{claims: map[string]any{"iss": issuerB}}).SessionToken))
	basic := fx.open(t, "basic", "", basicHeader())

	revoke := signToken(t, fx.keys, fx.clock.Now(), tokenSpec{claims: map[string]any{"purpose": purposeRevoke}})
	if w := fx.do(http.MethodPost, PathDelegatedRevoke, exchangeBody(revoke), nil); w.Code != http.StatusOK {
		t.Fatalf("revoke: %d %s", w.Code, w.Body)
	}
	a.wantClosed(t)
	fx.wantAlive(t, b, basic)
}

// The webmail's own sign-out revokes the tokens it holds: the stream opened
// with one of them ends, another tab's does not.
func TestTokenRevokeClosesItsStream(t *testing.T) {
	t.Parallel()
	fx := newStreamFixture(t)
	mint := func() string {
		w := fx.do(http.MethodPost, PathToken, `{"scopes":["push"]}`, basicHeader())
		var resp mintResponse
		mustJSON(t, w.Body.Bytes(), &resp)
		return resp.Tokens["push"].Token
	}
	mine, other := mint(), mint()
	gone := fx.open(t, "this tab", tokenQuery(mine), nil)
	stays := fx.open(t, "another tab", tokenQuery(other), nil)

	if w := fx.do(http.MethodPost, PathTokenRevoke, `{"tokens":["`+mine+`","garbage"]}`, basicHeader()); w.Code != http.StatusNoContent {
		t.Fatalf("revoke: %d", w.Code)
	}
	gone.wantClosed(t)
	fx.wantAlive(t, stays)
	if got := fx.closed.seen(); !slices.Equal(got, []string{"token_voided"}) {
		t.Errorf("counted %v, want one token_voided", got)
	}
}

// racingNotifier runs a revocation at the worst instant: after the request was
// authenticated and before its stream is registered, when there is nothing for
// the revocation to close.
type racingNotifier struct {
	*fakeNotifier
	revoke func()
}

func (n *racingNotifier) StateEvents(accountID int64) (<-chan Notification, func()) {
	ch, cancel := n.fakeNotifier.StateEvents(accountID)
	n.revoke()
	return ch, cancel
}

func TestRevocationRacingAnOpeningStream(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name   string
		open   func(fx *streamFixture, session, push string) *httptest.ResponseRecorder
		revoke func(fx *streamFixture, session string)
		want   int
	}{
		{
			"suspend",
			func(fx *streamFixture, _, _ string) *httptest.ResponseRecorder {
				return fx.do(http.MethodGet, PathEventSource, "", basicHeader())
			},
			func(fx *streamFixture, _ string) {
				fx.setAccount(func(a *store.Account) { a.Suspended = true })
				_ = fx.s.RevokeAccountSessions(context.Background(), testAccount().ID, session.ReasonAccountSuspended)
			},
			http.StatusForbidden,
		},
		{
			"logout, stream by header",
			func(fx *streamFixture, session, _ string) *httptest.ResponseRecorder {
				return fx.do(http.MethodGet, PathEventSource, "", bearer(session))
			},
			func(fx *streamFixture, session string) {
				fx.do(http.MethodPost, PathDelegatedLogout, "", bearer(session))
			},
			http.StatusUnauthorized,
		},
		{
			"logout, stream by push token",
			func(fx *streamFixture, _, push string) *httptest.ResponseRecorder {
				return fx.do(http.MethodGet, PathEventSource+tokenQuery(push), "", nil)
			},
			func(fx *streamFixture, session string) {
				fx.do(http.MethodPost, PathDelegatedLogout, "", bearer(session))
			},
			http.StatusForbidden,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			fx := newStreamFixture(t)
			session := fx.session(t, tokenSpec{}).SessionToken
			push := mintTestTokensWith(t, fx.delegatedFixture, session)
			fx.s.notifier = &racingNotifier{fakeNotifier: fx.notifier, revoke: func() { tc.revoke(fx, session) }}

			done := make(chan *httptest.ResponseRecorder, 1)
			go func() { done <- tc.open(fx, session, push) }()
			select {
			case w := <-done:
				if w.Code != tc.want {
					t.Errorf("status %d %s, want %d", w.Code, w.Body, tc.want)
				}
			case <-time.After(3 * time.Second):
				t.Fatal("the stream opened on a credential that had just been revoked")
			}
			if n := fx.notifier.Subscribers(testAccount().ID); n != 0 {
				t.Errorf("%d subscriptions leaked", n)
			}
			fx.s.streams.mu.Lock()
			defer fx.s.streams.mu.Unlock()
			if len(fx.s.streams.byAccount) != 0 {
				t.Error("the refused stream is still registered")
			}
		})
	}
}

// Another process (`muuctl account disable`) cannot reach the registry. The
// stream asks for itself; a store that does not answer ends nothing.
func TestOpenStreamRechecksItsAccount(t *testing.T) {
	old := streamRecheckInterval
	streamRecheckInterval = 20 * time.Millisecond
	defer func() { streamRecheckInterval = old }()

	fx := newStreamFixture(t)
	st := fx.open(t, "basic", "", basicHeader())

	fx.d.mu.Lock()
	fx.d.err = errors.New("pg: connection reset")
	fx.d.mu.Unlock()
	time.Sleep(100 * time.Millisecond)
	fx.wantAlive(t, st)

	fx.d.mu.Lock()
	fx.d.err = nil
	fx.d.mu.Unlock()
	fx.setAccount(func(a *store.Account) { a.State = store.AccountDisabled })
	st.wantClosed(t)
	if got := fx.closed.seen(); !slices.Equal(got, []string{"suspended"}) {
		t.Errorf("counted %v, want one suspended", got)
	}
}

// A delegated session that simply runs out ends its stream too; one that was
// renewed does not, although the row the stream was opened with has expired.
func TestStreamEndsWhenItsSessionExpires(t *testing.T) {
	old := streamRecheckInterval
	streamRecheckInterval = 20 * time.Millisecond
	defer func() { streamRecheckInterval = old }()

	fx := newStreamFixture(t)
	sess := fx.session(t, tokenSpec{})
	st := fx.open(t, "push token", tokenQuery(mintTestTokensWith(t, fx.delegatedFixture, sess.SessionToken)), nil)
	basic := fx.open(t, "basic", "", basicHeader())

	if w := fx.do(http.MethodPost, PathDelegatedRenew, "", bearer(sess.SessionToken)); w.Code != http.StatusOK {
		t.Fatalf("renew: %d", w.Code)
	}
	fx.clock.Advance(time.Hour) // past the renewed row's grace
	time.Sleep(100 * time.Millisecond)
	fx.wantAlive(t, st, basic)

	fx.clock.Advance(DefaultDelegatedSessionTTL)
	st.wantClosed(t)
	fx.wantAlive(t, basic)
	if got := fx.closed.seen(); !slices.Equal(got, []string{"expired"}) {
		t.Errorf("counted %v, want one expired", got)
	}
}

// The push token carries the session that asked for it; Basic's carries none.
func TestShortTokenCarriesItsSession(t *testing.T) {
	t.Parallel()
	fx := newStreamFixture(t)
	sess := fx.session(t, tokenSpec{})
	grant, _, err := fx.s.tokens.resolve(mintTestTokensWith(t, fx.delegatedFixture, sess.SessionToken), ScopePush)
	if err != nil || grant.session.issuer != issuerA || grant.session.absolute == 0 {
		t.Errorf("delegated: %+v, %v", grant, err)
	}
	w := fx.do(http.MethodPost, PathToken, `{"scopes":["push"]}`, basicHeader())
	var resp mintResponse
	mustJSON(t, w.Body.Bytes(), &resp)
	if grant, _, err := fx.s.tokens.resolve(resp.Tokens["push"].Token, ScopePush); err != nil || grant.session != (sessionKey{}) {
		t.Errorf("basic: %+v, %v", grant, err)
	}
}
