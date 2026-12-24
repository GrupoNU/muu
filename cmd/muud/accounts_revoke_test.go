package main

import (
	"bufio"
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"github.com/GrupoNU/muu/internal/jmaphttp"
	"github.com/GrupoNU/muu/internal/session"
	"github.com/GrupoNU/muu/internal/store"
)

// AUTHZ-5, the behavioral half of the seam TestSuspendRevokesDelegatedSessions
// pins by source: when revoking the delegated sessions fails (a database
// hiccup), suspend must STILL evict the account's cached Basic credentials.
// Before the fix the error returned early and the eviction below it never
// ran, so a suspended user kept reading mail from Muu's store until the
// credential cache's TTL — the opposite of what the function's own comment
// promised.

const revokeTestEmail = "user@example.com"
const revokeTestPassword = "app-password-123" // secret-guard:allow — test fixture, not a credential

type countingValidator struct{ calls atomic.Int64 }

func (v *countingValidator) Validate(_ context.Context, user, pass string) (bool, error) {
	v.calls.Add(1)
	return user == revokeTestEmail && pass == revokeTestPassword, nil
}

type oneAccountDirectory struct{ acct store.Account }

func (d oneAccountDirectory) GetAccountByEmail(_ context.Context, email string) (store.Account, error) {
	if email == d.acct.Email {
		return d.acct, nil
	}
	return store.Account{}, store.ErrNotFound
}

func (d oneAccountDirectory) GetAccount(_ context.Context, id int64) (store.Account, error) {
	if id == d.acct.ID {
		return d.acct, nil
	}
	return store.Account{}, store.ErrNotFound
}

// failingSessions is a delegated session store whose bulk revoke fails.
type failingSessions struct{ reason string }

func (*failingSessions) CreateDelegatedSession(context.Context, store.Session) (store.Session, error) {
	return store.Session{}, errors.New("unused")
}
func (*failingSessions) GetDelegatedSession(context.Context, []byte) (store.Session, error) {
	return store.Session{}, store.ErrNotFound
}
func (*failingSessions) TouchSession(context.Context, int64, time.Time) error { return nil }
func (*failingSessions) RenewDelegatedSession(context.Context, int64, store.Session, time.Time) (store.Session, error) {
	return store.Session{}, errors.New("unused")
}
func (f *failingSessions) RevokeSessions(_ context.Context, _ store.SessionFilter, reason string, _ bool, _ time.Time) (int64, error) {
	f.reason = reason
	return 0, errors.New("pg: connection reset")
}
func (*failingSessions) DelegatedSignInLive(context.Context, int64, string, time.Time, time.Time) (bool, error) {
	return false, errors.New("unused")
}
func (*failingSessions) ConsumeDelegatedJTI(context.Context, string, string, time.Time, time.Time) (bool, error) {
	return true, nil
}

func TestSuspendEvictsBasicCredentialsEvenWhenDelegatedRevokeFails(t *testing.T) {
	t.Parallel()
	acct := store.Account{ID: 7, Email: revokeTestEmail, State: store.AccountActive}
	dir := oneAccountDirectory{acct: acct}
	v := &countingValidator{}
	auth, err := jmaphttp.NewAuthenticator(jmaphttp.AuthConfig{Validator: v, Directory: dir})
	if err != nil {
		t.Fatal(err)
	}
	sessions := &failingSessions{}
	srv, err := jmaphttp.New(jmaphttp.Config{Delegated: &jmaphttp.DelegatedConfig{
		Issuers: []jmaphttp.DelegatedIssuer{{
			Host: "mail.example.test", Issuer: "https://id.example.test",
			JWKSURL: "https://id.example.test/jwks", Domains: []string{"example.com"},
		}},
		Sessions: sessions,
	}}, auth)
	if err != nil {
		t.Fatal(err)
	}

	login := func() int {
		r := httptest.NewRequest(http.MethodGet, jmaphttp.PathWellKnown, nil)
		r.SetBasicAuth(revokeTestEmail, revokeTestPassword)
		w := httptest.NewRecorder()
		srv.Handler().ServeHTTP(w, r)
		return w.Code
	}
	if code := login(); code != http.StatusOK {
		t.Fatalf("first login: %d", code)
	}
	if code := login(); code != http.StatusOK || v.calls.Load() != 1 {
		t.Fatalf("second login: %d after %d upstream validations, want a cache hit", code, v.calls.Load())
	}

	p := &atomic.Pointer[jmaphttp.Server]{}
	p.Store(srv)
	r := serverRevoker{server: p, auth: auth, store: dir}
	if err := r.RevokeAccount(context.Background(), acct.ID, session.ReasonAccountSuspended); err == nil {
		t.Fatal("the delegated revoke failure was swallowed; the caller must see it to log and retry")
	}
	if sessions.reason != session.ReasonAccountSuspended {
		t.Errorf("the sessions were ended because of %q, not of what the caller said", sessions.reason)
	}

	// The credential cache was evicted regardless: the next login has to go
	// back upstream.
	login()
	if got := v.calls.Load(); got != 2 {
		t.Fatalf("upstream validations after suspend = %d, want 2: the cached Basic credential survived "+
			"a failed delegated revoke", got)
	}
}

// E1, through the seam suspend and delete actually call: an open event stream
// ends. The per-session
// rules are jmaphttp's own tests; this one is the line that joins them.
func TestRevokeAccountEndsOpenEventStreams(t *testing.T) {
	t.Parallel()
	acct := store.Account{ID: 7, Email: revokeTestEmail, State: store.AccountActive}
	dir := oneAccountDirectory{acct: acct}
	auth, err := jmaphttp.NewAuthenticator(jmaphttp.AuthConfig{Validator: &countingValidator{}, Directory: dir})
	if err != nil {
		t.Fatal(err)
	}
	srv, err := jmaphttp.New(jmaphttp.Config{Notifier: silentNotifier{}, State: constantStates{}}, auth)
	if err != nil {
		t.Fatal(err)
	}
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, ts.URL+jmaphttp.PathEventSource, nil)
	if err != nil {
		t.Fatal(err)
	}
	req.SetBasicAuth(revokeTestEmail, revokeTestPassword)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = resp.Body.Close() }()
	body := bufio.NewReader(resp.Body)
	if _, err := body.ReadString('\n'); err != nil {
		t.Fatalf("the stream never started: %v", err)
	}

	ended := make(chan struct{})
	go func() {
		defer close(ended)
		_, _ = io.Copy(io.Discard, body)
	}()
	p := &atomic.Pointer[jmaphttp.Server]{}
	p.Store(srv)
	if err := (serverRevoker{server: p, auth: auth, store: dir}).RevokeAccount(context.Background(), acct.ID, session.ReasonAccountSuspended); err != nil {
		t.Fatal(err)
	}
	select {
	case <-ended:
	case <-time.After(3 * time.Second):
		t.Fatal("the stream outlived the revocation")
	}
}

type silentNotifier struct{}

func (silentNotifier) StateEvents(int64) (<-chan jmaphttp.Notification, func()) {
	return make(chan jmaphttp.Notification), func() {}
}
func (silentNotifier) Subscribers(int64) int { return 0 }

type constantStates struct{}

func (constantStates) MailboxState(context.Context, int64) (string, error) { return "s", nil }
func (constantStates) EmailState(context.Context, int64) (string, error)   { return "s", nil }
func (constantStates) ThreadState(context.Context, int64) (string, error)  { return "s", nil }

// M-4: suspending ends the phones' sessions too, on an installation that never
// configured a portal, and deleting tells them to erase the mail.
func TestSuspendRevokesDeviceSessions(t *testing.T) {
	t.Parallel()
	acct := store.Account{ID: 7, Email: revokeTestEmail, State: store.AccountActive}
	dir := oneAccountDirectory{acct: acct}
	auth, err := jmaphttp.NewAuthenticator(jmaphttp.AuthConfig{Validator: &countingValidator{}, Directory: dir})
	if err != nil {
		t.Fatal(err)
	}
	sessions := &recordingSessions{}
	srv, err := jmaphttp.New(jmaphttp.Config{Sessions: sessions}, auth)
	if err != nil {
		t.Fatal(err)
	}
	p := &atomic.Pointer[jmaphttp.Server]{}
	p.Store(srv)
	r := serverRevoker{server: p, auth: auth, store: dir}
	for reason, wipe := range map[string]bool{
		session.ReasonAccountSuspended:  false,
		session.ReasonCredentialRevoked: false,
		session.ReasonAccountDeleted:    true,
	} {
		*sessions = recordingSessions{}
		if err := r.RevokeAccount(context.Background(), acct.ID, reason); err != nil {
			t.Fatal(err)
		}
		// The account and nothing narrower: no kind, no issuer.
		if want := (recordingSessions{store.SessionFilter{AccountID: acct.ID}, reason, wipe}); *sessions != want {
			t.Errorf("%s revoked %+v, want %+v", reason, *sessions, want)
		}
	}
}

// Becoming read-only ends what it always ended, the portals' sessions and the
// cached passwords, and leaves the phones alone.
func TestReadOnlyKeepsDeviceSessions(t *testing.T) {
	t.Parallel()
	acct := store.Account{ID: 7, Email: revokeTestEmail, State: store.AccountActive}
	dir := oneAccountDirectory{acct: acct}
	v := &countingValidator{}
	auth, err := jmaphttp.NewAuthenticator(jmaphttp.AuthConfig{Validator: v, Directory: dir})
	if err != nil {
		t.Fatal(err)
	}
	sessions := &recordingSessions{}
	srv, err := jmaphttp.New(jmaphttp.Config{Sessions: sessions}, auth)
	if err != nil {
		t.Fatal(err)
	}
	login := func() {
		r := httptest.NewRequest(http.MethodGet, jmaphttp.PathWellKnown, nil)
		r.SetBasicAuth(revokeTestEmail, revokeTestPassword)
		srv.Handler().ServeHTTP(httptest.NewRecorder(), r)
	}
	login()
	p := &atomic.Pointer[jmaphttp.Server]{}
	p.Store(srv)
	r := serverRevoker{server: p, auth: auth, store: dir}
	if err := r.RevokeWebSessions(context.Background(), acct.ID, session.ReasonAdminRevoked); err != nil {
		t.Fatal(err)
	}
	want := recordingSessions{store.SessionFilter{AccountID: acct.ID, Kind: session.KindDelegated}, session.ReasonAdminRevoked, false}
	if *sessions != want {
		t.Errorf("revoked %+v, want %+v", *sessions, want)
	}
	login()
	if got := v.calls.Load(); got != 2 {
		t.Errorf("%d upstream validations, want 2: the cached password outlived the change", got)
	}
}
