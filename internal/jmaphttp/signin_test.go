package jmaphttp

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/GrupoNU/muu/internal/authn"
	"github.com/GrupoNU/muu/internal/session"
)

// E2 on the Basic path (docs/specs/L2-device-sessions.md §5.21).

type fakeClassifier struct {
	mu    sync.Mutex
	calls int
	who   authn.Subject
	c     authn.Classification
	err   error
	gate  chan struct{}
	// answered makes the answer known beforehand.
	answered bool
}

func (f *fakeClassifier) Answered(authn.Subject, string) (authn.Classification, bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.c, f.answered
}

func (f *fakeClassifier) Classify(_ context.Context, who authn.Subject, _ string) (authn.Classification, error) {
	f.mu.Lock()
	f.calls++
	f.who = who
	c, err, gate := f.c, f.err, f.gate
	f.mu.Unlock()
	if gate != nil {
		<-gate
	}
	return c, err
}

func (f *fakeClassifier) set(c authn.Classification, err error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.c, f.err = c, err
}

func (f *fakeClassifier) callCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.calls
}

type signinCounter struct {
	mu   sync.Mutex
	seen []string
}

func (s *signinCounter) IncSigninClassification(where, result string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.seen = append(s.seen, where+"/"+result)
}

var (
	mailboxPassword = authn.Classification{Kind: authn.MailboxPassword}                                 // secret-guard:allow
	fullAppPassword = authn.Classification{Kind: authn.AppPassword, AppPasswordID: 3, Sufficient: true} // secret-guard:allow
	imapAppPassword = authn.Classification{Kind: authn.AppPassword, AppPasswordID: 3}                   // secret-guard:allow
	unverifiable    = authn.Classification{Reason: "test"}
)

func setupSignin(t *testing.T, c authn.Classification) (*Authenticator, *fakeClassifier, *fakeValidator, *fakeClock, *signinCounter) {
	t.Helper()
	fc, rec := &fakeClassifier{c: c}, &signinCounter{}
	a, v, _, clock := setupAuth(t, func(cfg *AuthConfig) { cfg.Classifier, cfg.Recorder = fc, rec })
	return a, fc, v, clock, rec
}

func signIn(a *Authenticator) (*Identity, *httptest.ResponseRecorder) {
	w, r := authRequest("user@example.com", testPassword, "")
	id, _ := a.Authenticate(w, r)
	return id, w
}

func problemCode(t *testing.T, w *httptest.ResponseRecorder) string {
	t.Helper()
	var p struct {
		Code string `json:"code"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &p); err != nil {
		t.Fatalf("not a problem document: %s", w.Body)
	}
	return p.Code
}

// AC 3: what each answer is worth, on the first request and on the cached
// ones. Whatever the answer, ten requests cost one LOGIN and one
// classification: nothing is asked of Mailcow on the warm path.
func TestBasicGrantsWhatTheSecretIsWorth(t *testing.T) {
	t.Parallel()
	mailOnly := []string{session.ScopeMail}
	full := []string{session.ScopeMail, session.ScopeDevices, session.ScopeBrandAdmin}
	cases := []struct {
		name   string
		c      authn.Classification
		status int
		scopes []string
		result string
	}{
		{"mailbox password", mailboxPassword, http.StatusOK, full, "basic/mailbox_password"},
		{"app password with the three protocols", fullAppPassword, http.StatusOK, mailOnly, "basic/app_password"},
		{"app password without them", imapAppPassword, http.StatusForbidden, nil, "basic/app_password_scope"},
		{"could not be verified: as before", unverifiable, http.StatusOK, full, "basic/unverifiable"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			a, fc, v, _, rec := setupSignin(t, tc.c)
			for i := range 10 {
				id, w := signIn(a)
				if w.Code != tc.status {
					t.Fatalf("request %d: %d %s, want %d", i, w.Code, w.Body, tc.status)
				}
				if tc.status == http.StatusOK && !slices.Equal(id.scopes, tc.scopes) {
					t.Fatalf("request %d: scopes %v, want %v", i, id.scopes, tc.scopes)
				}
				if tc.status != http.StatusOK && (id != nil || problemCode(t, w) != "appPasswordScope") {
					t.Fatalf("request %d: %+v %s", i, id, w.Body)
				}
			}
			if v.callCount() != 1 || fc.callCount() != 1 {
				t.Errorf("%d LOGINs and %d classifications for ten requests, want one of each", v.callCount(), fc.callCount())
			}
			if fc.who != (authn.Subject{AccountID: 7, Mailbox: "user@example.com"}) {
				t.Errorf("classified for %+v", fc.who)
			}
			if !slices.Equal(rec.seen, []string{tc.result}) {
				t.Errorf("counted %v, want %s", rec.seen, tc.result)
			}
		})
	}
}

// The fifth case of §5.21: no API key. As it always was.
func TestBasicWithoutAClassifierIsAsBefore(t *testing.T) {
	t.Parallel()
	a, _, _, _ := setupAuth(t, nil)
	id, w := signIn(a)
	if id == nil || !id.HasScope(session.ScopeBrandAdmin) {
		t.Fatalf("%+v %d", id, w.Code)
	}
}

func TestImapOnlyAppPasswordRefused(t *testing.T) {
	t.Parallel()
	a, fc, v, clock, _ := setupSignin(t, imapAppPassword)
	if id, w := signIn(a); id != nil || w.Code != http.StatusForbidden || w.Header().Get("WWW-Authenticate") != "" {
		t.Fatalf("%+v %d", id, w.Code)
	}
	// The person fixes it in Mailcow: a minute later it works.
	fc.set(fullAppPassword, nil)
	clock.Advance(refusedCacheTTL + time.Second)
	if id, w := signIn(a); id == nil {
		t.Fatalf("still refused after the fix: %d %s", w.Code, w.Body)
	}
	if v.callCount() != 2 {
		t.Errorf("%d LOGINs", v.callCount())
	}
}

// An account that is not served says so first, whatever was typed.
func TestSuspensionIsAnsweredBeforeTheAppPassword(t *testing.T) {
	t.Parallel()
	fc := &fakeClassifier{c: imapAppPassword}
	a, _, d, _ := setupAuth(t, func(cfg *AuthConfig) { cfg.Classifier = fc })
	acct := testAccount()
	acct.Suspended = true
	d.put(acct)
	if _, w := signIn(a); problemCode(t, w) != "suspended" {
		t.Errorf("%s", w.Body)
	}
}

// A wrong password is still only a wrong password: nothing is classified, so
// guessing costs neither an API call nor a hash comparison.
func TestWrongPasswordIsNotClassified(t *testing.T) {
	t.Parallel()
	a, fc, _, _, _ := setupSignin(t, mailboxPassword)
	w, r := authRequest("user@example.com", "wrong", "")
	if _, ok := a.Authenticate(w, r); ok || w.Code != http.StatusUnauthorized {
		t.Fatalf("%d", w.Code)
	}
	if fc.callCount() != 0 {
		t.Error("a rejected secret was classified")
	}
}

// A refused app password does not clear the failures of whoever is guessing
// the mailbox password from the same address.
func TestRefusedAppPasswordDoesNotClearTheLockout(t *testing.T) {
	t.Parallel()
	a, _, _, clock, _ := setupSignin(t, imapAppPassword)
	guess := func() {
		w, r := authRequest("user@example.com", "wrong", "198.51.100.9:1")
		a.Authenticate(w, r)
	}
	guess()
	clock.Advance(6 * time.Second)
	w, r := authRequest("user@example.com", testPassword, "198.51.100.9:1")
	a.Authenticate(w, r)
	if w.Code != http.StatusForbidden {
		t.Fatalf("%d", w.Code)
	}
	guess()
	// The second failure locks for ten seconds, not five.
	clock.Advance(6 * time.Second)
	w, r = authRequest("user@example.com", "wrong", "198.51.100.9:1")
	a.Authenticate(w, r)
	if w.Code != http.StatusTooManyRequests {
		t.Errorf("status %d: the refused app password reset the backoff", w.Code)
	}
}

// The classification shares the LOGIN's coalescing.
func TestConcurrentSignInsClassifyOnce(t *testing.T) {
	t.Parallel()
	a, fc, v, _, _ := setupSignin(t, fullAppPassword)
	fc.gate = make(chan struct{})
	var wg sync.WaitGroup
	results := make(chan *Identity, 8)
	for range 8 {
		wg.Go(func() {
			id, _ := signIn(a)
			results <- id
		})
	}
	for fc.callCount() == 0 {
		time.Sleep(time.Millisecond)
	}
	time.Sleep(20 * time.Millisecond)
	close(fc.gate)
	wg.Wait()
	for range 8 {
		if id := <-results; id == nil || !slices.Equal(id.scopes, []string{session.ScopeMail}) {
			t.Errorf("a coalesced caller got %+v", id)
		}
	}
	if v.callCount() != 1 || fc.callCount() != 1 {
		t.Errorf("%d LOGINs, %d classifications; want one of each", v.callCount(), fc.callCount())
	}
}

// Load is answered with "retry", never with access: 503 when the server is
// busy, 429 when one client keeps presenting different valid secrets.
func TestClassificationLoadNeverGrants(t *testing.T) {
	t.Parallel()
	a, fc, v, clock, _ := setupSignin(t, authn.Classification{})
	fc.set(authn.Classification{}, authn.ErrBusy)
	// However often: a busy server costs the person nothing but the wait.
	const busy = 3 * classificationsPerMinute
	for range busy {
		id, w := signIn(a)
		if id != nil || w.Code != http.StatusServiceUnavailable || w.Header().Get("Retry-After") == "" {
			t.Fatalf("busy: %+v %d", id, w.Code)
		}
	}

	fc.set(mailboxPassword, nil)
	clock.Advance(time.Minute)
	var last int
	for i := range classificationsPerMinute + 1 {
		secret := fmt.Sprintf("%s-%d", testPassword, i)
		v.mu.Lock()
		v.valid["user@example.com"] = secret
		v.mu.Unlock()
		w, r := authRequest("user@example.com", secret, "")
		a.Authenticate(w, r)
		last = w.Code
	}
	if last != http.StatusTooManyRequests || fc.callCount() != busy+classificationsPerMinute {
		t.Errorf("status %d after %d classifications", last, fc.callCount())
	}
	// An answer already known needs no allowance.
	fc.mu.Lock()
	fc.answered = true
	fc.mu.Unlock()
	w, r := authRequest("user@example.com", testPassword+"-10", "")
	if _, ok := a.Authenticate(w, r); !ok {
		t.Errorf("a known answer was refused: %d", w.Code)
	}
	// Whoever is already in notices nothing.
	fc.mu.Lock()
	fc.answered = false
	fc.mu.Unlock()
	w, r = authRequest("user@example.com", testPassword+"-10", "")
	if _, ok := a.Authenticate(w, r); !ok {
		t.Errorf("a cached sign-in was refused: %d", w.Code)
	}
}

// An app password reads and sends mail; it does not administer the brand,
// although its mailbox is a brand admin.
func TestBasicAppPasswordHasMailOnly(t *testing.T) {
	t.Parallel()
	probe := func(c authn.Classification) *httptest.ResponseRecorder {
		s, _, _ := brandAdminServer(t, true, nil)
		s.auth.classifier = &fakeClassifier{c: c}
		return adminReq(s, http.MethodGet, PathBrandingAdmin, nil, "", true)
	}
	if w := probe(mailboxPassword); w.Code != http.StatusOK {
		t.Fatalf("the mailbox password: %d %s", w.Code, w.Body)
	}
	assertGeneric404(t, probe(fullAppPassword), "an app password")
}

type auditSpy struct{ seen []string }

func (a *auditSpy) AppPasswordRefused(_ context.Context, address string, id int64) {
	a.seen = append(a.seen, fmt.Sprintf("%s/%d", address, id))
}

// The refusal leaves a trace where an operator looks for one, and a client
// that keeps trying leaves one an hour, not one a minute.
func TestRefusedAppPasswordIsAudited(t *testing.T) {
	t.Parallel()
	spy := &auditSpy{}
	a, _, _, clock := setupAuth(t, func(cfg *AuthConfig) {
		cfg.Classifier, cfg.Auditor = &fakeClassifier{c: imapAppPassword}, spy
	})
	for range 30 {
		signIn(a)
		clock.Advance(refusedCacheTTL + time.Second)
	}
	if !slices.Equal(spy.seen, []string{"user@example.com/3"}) {
		t.Errorf("audited %v, want one row", spy.seen)
	}
	clock.Advance(time.Hour)
	signIn(a)
	if len(spy.seen) != 2 {
		t.Errorf("audited %v an hour later, want a second row", spy.seen)
	}
}

// One address may spend a quarter of the failures everyone shares, whatever
// kind of failure it is, and then waits alone.
func TestOneAddressCannotSpendTheWholeBudget(t *testing.T) {
	t.Parallel()
	setup := func(share int) (*Authenticator, *fakeValidator) {
		a, v, d, _ := setupAuth(t, func(cfg *AuthConfig) {
			cfg.GlobalFailureBudget, cfg.PerIPFailureBudget = 20, share
		})
		for i := range 30 {
			acct := testAccount()
			acct.ID, acct.Email = int64(100+i), fmt.Sprintf("u%d@example.com", i)
			d.put(acct)
		}
		return a, v
	}
	try := func(a *Authenticator, user, pass, ip string) int {
		w, r := authRequest(user, pass, ip+":1")
		a.Authenticate(w, r)
		return w.Code
	}

	a, v := setup(DefaultPerIPFailureBudget)
	for i := range DefaultPerIPFailureBudget {
		// Mailboxes that exist and that do not count alike.
		user := fmt.Sprintf("u%d@example.com", i)
		if i%2 == 1 {
			user = "ghost-" + user
		}
		if code := try(a, user, "wrong", "198.51.100.1"); code != http.StatusUnauthorized {
			t.Fatalf("failure %d: %d", i, code)
		}
	}
	calls := v.callCount()
	for _, user := range []string{"u20@example.com", "ghost@example.com"} {
		if code := try(a, user, "wrong", "198.51.100.1"); code != http.StatusTooManyRequests {
			t.Errorf("%s after the share: %d, want 429", user, code)
		}
	}
	if v.callCount() != calls {
		t.Error("an address without a share still reached Dovecot")
	}
	if code := try(a, "user@example.com", testPassword, "198.51.100.2"); code != http.StatusOK {
		t.Errorf("another address: %d", code)
	}

	// No share configured: as before.
	a, _ = setup(0)
	for i := range DefaultPerIPFailureBudget + 5 {
		if code := try(a, fmt.Sprintf("u%d@example.com", i), "wrong", "198.51.100.1"); code != http.StatusUnauthorized {
			t.Fatalf("without a share, failure %d: %d", i, code)
		}
	}
}
