package jmaphttp

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/GrupoNU/muu/internal/imap"
	"github.com/GrupoNU/muu/internal/oauth"
)

// tries sends one attempt each way in, from one address, and says how it was
// refused.
type tries struct {
	name string
	send func(t *testing.T, fx *oauthFixture, address, password string) string
}

func bothWaysIn() []tries {
	return []tries{
		{"basic", func(_ *testing.T, fx *oauthFixture, address, password string) string {
			r := httptest.NewRequest(http.MethodGet, PathWellKnown, nil)
			r.Host = oaHost
			r.SetBasicAuth(address, password)
			return map[int]string{200: "ok", 401: signinInvalid, 429: signinRateLimited, 503: signinBackend}[fx.do(r).Code]
		}},
		{"page", func(t *testing.T, fx *oauthFixture, address, password string) string {
			w := fx.submit(t, address, password)
			if w.Code == http.StatusSeeOther {
				return "ok"
			}
			return codeOf(w)
		}},
	}
}

// A password nobody has is a wrong one, and never reaches Dovecot: a LOGIN it
// hangs up on is an answer an attacker could order.
func TestPasswordsAreBounded(t *testing.T) {
	t.Parallel()
	for _, way := range bothWaysIn() {
		for name, typed := range map[string][2]string{
			"too long":            {oaAna, strings.Repeat("x", maxPasswordBytes+1)},
			"a control character": {oaAna, "abc\x00def"},
			"a line break":        {oaAna, "abc\r\ndef"},
			"in the address":      {"ana\x01@example.test", rand.Text()},
			"a long address":      {strings.Repeat("a", 300) + "@example.test", rand.Text()},
		} {
			fx := newOAuthFixture(t, nil)
			before := fx.clock.Now()
			if got := way.send(t, fx, typed[0], typed[1]); got != signinInvalid {
				t.Errorf("%s, %s: %s", way.name, name, got)
			}
			if fx.dovecot.logins() != 0 || fx.clock.Now().Sub(before) != DefaultFailureFloor {
				t.Errorf("%s, %s: %d LOGINs, %s", way.name, name, fx.dovecot.logins(), fx.clock.Now().Sub(before))
			}
		}
		// The longest one allowed, and what people do put in passwords.
		fx := newOAuthFixture(t, nil)
		for _, password := range []string{strings.Repeat("x", maxPasswordBytes), "contraseña ñ 密码 \xff"} {
			way.send(t, fx, oaAna, password)
			fx.clock.Advance(time.Hour)
		}
		if fx.dovecot.logins() != 2 {
			t.Errorf("%s: %d LOGINs, want 2", way.name, fx.dovecot.logins())
		}
	}
}

// Only Dovecot saying so makes passwords unchecked for everybody.
func TestABrokenLoginIsNotAnOutage(t *testing.T) {
	t.Parallel()
	for _, way := range bothWaysIn() {
		for name, tc := range map[string]struct {
			err  error
			down bool
			want string
		}{
			"it hung up":        {errors.New("EOF"), false, signinInvalid},
			"it took too long":  {context.DeadlineExceeded, false, signinInvalid},
			"it said BYE":       {imap.ErrAuthUnavailable, false, signinInvalid},
			"it is not there":   {errors.New("connection refused"), true, signinBackend},
			"it said it cannot": {fmt.Errorf("%w: %w", imap.ErrAuthUnavailable, imap.ErrAuthTemporary), false, signinBackend},
		} {
			fx := newOAuthFixture(t, nil)
			fx.dovecot.script = []func(bool) (bool, error){func(bool) (bool, error) { return false, tc.err }}
			fx.dovecot.unreachable = tc.down
			if got := way.send(t, fx, oaAna, oaRight); got != signinBackend {
				t.Errorf("%s, %s: the mailbox gets %s", way.name, name, got)
			}
			if got := way.send(t, fx, oaNobody, rand.Text()); got != tc.want {
				t.Errorf("%s, %s: then a mailbox that is not there gets %s, want %s", way.name, name, got, tc.want)
			}
		}
	}
}

// An answer that nothing could be checked is held back like the others.
func TestNoVerdictSharesTheFloor(t *testing.T) {
	t.Parallel()
	for _, way := range bothWaysIn() {
		fx := newOAuthFixture(t, nil)
		fx.dovecot.down = true
		for _, address := range []string{oaAna, oaNobody} {
			before := fx.clock.Now()
			if got := way.send(t, fx, address, oaRight); got != signinBackend || fx.clock.Now().Sub(before) != DefaultFailureFloor {
				t.Errorf("%s, %s: %s after %s", way.name, address, got, fx.clock.Now().Sub(before))
			}
		}
	}
}

// What is not asked of Dovecot takes as long as what is, slow answers included.
func TestUnprovisionedTakesAsLongAsARecentRefusal(t *testing.T) {
	t.Parallel()
	for _, way := range bothWaysIn() {
		fx := newOAuthFixture(t, func(_ *Config, a *AuthConfig) { a.GlobalFailureBudget, a.PerIPFailureBudget = 1000, 1000 })
		slow := DefaultFailureFloor + 2*time.Second
		takes := []time.Duration{2 * time.Second, slow}
		n := 0
		fx.dovecot.takes = func() { fx.clock.Advance(takes[n%2]); n++ }
		measure := func(address string) time.Duration {
			fx.clock.Advance(time.Hour)
			before := fx.clock.Now()
			if got := way.send(t, fx, address, rand.Text()); got != signinInvalid {
				t.Fatalf("%s: %s", way.name, got)
			}
			return fx.clock.Now().Sub(before)
		}
		for _, want := range []time.Duration{DefaultFailureFloor, slow} {
			if got := measure(oaAna); got != want {
				t.Errorf("%s: a refusal takes %s, want %s", way.name, got, want)
			}
		}
		seen := map[time.Duration]int{}
		for range 60 {
			seen[measure(oaNobody)]++
		}
		// One in 2^59 that one of the two never comes up.
		if len(seen) != 2 || seen[DefaultFailureFloor] == 0 || seen[slow] == 0 {
			t.Errorf("%s: a mailbox that is not there takes %v", way.name, seen)
		}
		if want := takes; !slices.Equal(fx.counter.refusals, want) || len(fx.counter.exceeded) != 1 {
			t.Errorf("%s: measured %v and %v over the floor, want only what Dovecot took", way.name, fx.counter.refusals, fx.counter.exceeded)
		}
		if n := fx.srv.auth.refusals.n; n != len(takes) {
			t.Errorf("%s: %d times to draw from, want the %d real ones", way.name, n, len(takes))
		}
	}
}

// The limits are taken on the way in. A burst used to find them all untouched.
func TestABurstDoesNotPassTheLimits(t *testing.T) {
	t.Parallel()
	const burst = 40
	fire := func(t *testing.T, off bool, address func(i int) string, ip func(i int) string) (*oauthFixture, map[int]int) {
		t.Helper()
		fx := newOAuthFixture(t, func(c *Config, a *AuthConfig) {
			a.sleep = func(time.Duration) { time.Sleep(60 * time.Millisecond) }
			if off {
				c.OAuth = nil
			}
		})
		for i := range burst {
			acct := anaAccount()
			acct.ID, acct.Email = int64(100+i), fmt.Sprintf("p%d@example.test", i)
			fx.dir.put(acct)
		}
		var mu sync.Mutex
		codes := map[int]int{}
		var wg sync.WaitGroup
		for i := range burst {
			wg.Go(func() {
				r := httptest.NewRequest(http.MethodGet, PathWellKnown, nil)
				r.Host = oaHost
				r.SetBasicAuth(address(i), rand.Text())
				w := fx.do(fromIP(r, ip(i)))
				mu.Lock()
				defer mu.Unlock()
				codes[w.Code]++
			})
		}
		wg.Wait()
		return fx, codes
	}
	one := func(int) string { return "198.51.100.9" }
	many := func(i int) string { return fmt.Sprintf("198.51.100.%d", i+1) }
	each := func(i int) string { return fmt.Sprintf("p%d@example.test", i) }
	ghosts := func(i int) string { return fmt.Sprintf("ghost%d@example.test", i) }

	for _, off := range []bool{false, true} {
		if fx, codes := fire(t, off, func(int) string { return oaAna }, one); fx.dovecot.logins() != 1 {
			t.Errorf("one mailbox, one address: %d LOGINs, %v", fx.dovecot.logins(), codes)
		}
		if fx, codes := fire(t, off, each, one); fx.dovecot.logins() != DefaultPerIPFailureBudget {
			t.Errorf("many mailboxes, one address: %d LOGINs, %v", fx.dovecot.logins(), codes)
		}
		if fx, codes := fire(t, off, each, many); fx.dovecot.logins() != DefaultGlobalFailureBudget {
			t.Errorf("many mailboxes and addresses: %d LOGINs, %v", fx.dovecot.logins(), codes)
		}
		// The same for mailboxes that are not there: what waits is bounded.
		if _, codes := fire(t, off, ghosts, one); codes[http.StatusUnauthorized] != DefaultPerIPFailureBudget || codes[http.StatusTooManyRequests] != burst-DefaultPerIPFailureBudget {
			t.Errorf("no such mailboxes, one address: %v", codes)
		}
	}
}

// An office whose webmails sign in again all at once gets in: a limit that is
// only held is worth waiting for.
func TestManyGoodSignInsAtOnce(t *testing.T) {
	t.Parallel()
	fx := newOAuthFixture(t, func(_ *Config, a *AuthConfig) { a.patience = 10 * time.Second })
	fx.dovecot.script = []func(bool) (bool, error){func(ok bool) (bool, error) { time.Sleep(5 * time.Millisecond); return ok, nil }}
	const people = 30
	var wg sync.WaitGroup
	codes := make([]int, people)
	for i := range people {
		acct := anaAccount()
		acct.ID, acct.Email = int64(100+i), fmt.Sprintf("p%d@example.test", i)
		fx.dir.put(acct)
		wg.Go(func() {
			r := httptest.NewRequest(http.MethodGet, PathWellKnown, nil)
			r.Host = "other.example.test"
			r.SetBasicAuth(acct.Email, oaRight)
			codes[i] = fx.do(fromIP(r, "198.51.100.9")).Code
		})
	}
	wg.Wait()
	for i, code := range codes {
		// The other host does not serve them; the password was accepted.
		if code != http.StatusForbidden {
			t.Errorf("person %d: %d", i, code)
		}
	}
	if fx.srv.auth.lockout.budgetHeld() {
		t.Error("a token was never settled")
	}
}

func TestWaitingRoomIsBounded(t *testing.T) {
	t.Parallel()
	var w waitingRoom
	var leaves []func()
	for range maxAttemptsPerIP {
		leave, ok := w.enter("a", maxAttemptsPerIP)
		if !ok {
			t.Fatal("full too soon")
		}
		leaves = append(leaves, leave)
	}
	if _, ok := w.enter("a", maxAttemptsPerIP); ok {
		t.Error("one address took more than its places")
	}
	for i := len(leaves); i < maxAttempts; i++ {
		leave, ok := w.enter(fmt.Sprint(i), maxAttemptsPerIP)
		if !ok {
			t.Fatalf("full at %d", i)
		}
		leaves = append(leaves, leave)
	}
	if _, ok := w.enter("new", maxAttemptsPerIP); ok {
		t.Error("more than all the places were taken")
	}
	for _, leave := range leaves {
		leave()
	}
	if w.total != 0 || len(w.perIP) != 0 {
		t.Errorf("%d in the room after everybody left", w.total)
	}

	// Full: the same answer at once for a mailbox and for none.
	fx := newOAuthFixture(t, nil)
	fx.srv.auth.room.total = maxAttempts
	for _, way := range bothWaysIn() {
		for _, address := range []string{oaAna, oaNobody} {
			before := fx.clock.Now()
			if got := way.send(t, fx, address, oaRight); got != signinRateLimited || fx.clock.Now() != before {
				t.Errorf("%s, %s: %s after %s", way.name, address, got, fx.clock.Now().Sub(before))
			}
		}
	}
	if fx.dovecot.logins() != 0 {
		t.Error("a LOGIN was made")
	}
	// Our clients wait by themselves for up to ten seconds, and past that show an
	// error (packages/core/src/api/patience.ts).
	r := httptest.NewRequest(http.MethodGet, PathWellKnown, nil)
	r.SetBasicAuth(oaAna, oaRight)
	if w := fx.do(r); w.Code != http.StatusTooManyRequests || w.Header().Get("Retry-After") != "5" {
		t.Errorf("%d, Retry-After %q", w.Code, w.Header().Get("Retry-After"))
	}
}

// Whatever breaks, the places and the tokens come back.
func TestAPanicSettlesTheAttempt(t *testing.T) {
	t.Parallel()
	for _, way := range bothWaysIn() {
		fx := newOAuthFixture(t, nil)
		fx.dovecot.script = []func(bool) (bool, error){func(bool) (bool, error) { panic("broken") }, func(ok bool) (bool, error) { return ok, nil }}
		way.send(t, fx, oaAna, oaRight)
		if fx.srv.auth.room.total != 0 || fx.srv.auth.lockout.budgetHeld() {
			t.Errorf("%s: something was kept", way.name)
			continue // the next attempt would wait for it for ever
		}
		if got := way.send(t, fx, oaAna, oaRight); got != "ok" {
			t.Errorf("%s: afterwards %s", way.name, got)
		}
	}
}

// Over IPv6 a client has as many addresses as it wants, all in one /64. Every
// limit per address counts them as one.
func TestIPv6CountsByItsNetwork(t *testing.T) {
	t.Parallel()
	inside := func(i int) string { return fmt.Sprintf("2001:db8:7:7::%x", i+1) }
	const neighbor = "2001:db8:7:8::1"
	basic := func(fx *oauthFixture, address, password, ip string) int {
		r := httptest.NewRequest(http.MethodGet, PathWellKnown, nil)
		r.Host = oaHost
		r.SetBasicAuth(address, password)
		return fx.do(fromIP(r, ip)).Code
	}

	// The share of the failures.
	fx := newOAuthFixture(t, nil)
	for i := range DefaultPerIPFailureBudget {
		if code := basic(fx, fmt.Sprintf("g%d@example.test", i), "x", inside(i)); code != http.StatusUnauthorized {
			t.Fatalf("guess %d: %d", i, code)
		}
	}
	if code := basic(fx, "more@example.test", "x", inside(99)); code != http.StatusTooManyRequests {
		t.Errorf("the share: a new address of the same network gets %d", code)
	}
	if code := basic(fx, "more@example.test", "x", neighbor); code != http.StatusUnauthorized {
		t.Errorf("the share: another network gets %d", code)
	}

	// The lockout.
	fx = newOAuthFixture(t, func(_ *Config, a *AuthConfig) { a.LockoutBase = time.Hour })
	basic(fx, oaAna, "x", inside(0))
	if code := basic(fx, oaAna, oaRight, inside(1)); code != http.StatusTooManyRequests {
		t.Errorf("the lockout: a new address of the same network gets %d", code)
	}
	if code := basic(fx, oaAna, oaRight, neighbor); code != http.StatusOK {
		t.Errorf("the lockout: another network gets %d", code)
	}

	// The room.
	fx = newOAuthFixture(t, nil)
	for i := range maxAttemptsPerIP {
		if _, ok := fx.srv.auth.room.enter(networkOf(inside(i)), maxAttemptsPerIP); !ok {
			t.Fatal("full too soon")
		}
	}
	if code := basic(fx, oaAna, oaRight, inside(200)); code != http.StatusTooManyRequests {
		t.Errorf("the room: a new address of the same network gets %d", code)
	}
	if code := basic(fx, oaAna, oaRight, neighbor); code != http.StatusOK {
		t.Errorf("the room: another network gets %d", code)
	}
	// The page counts in the same room.
	for ip, want := range map[string]int{inside(200): http.StatusTooManyRequests, neighbor: http.StatusSeeOther} {
		if w := fx.do(fromIP(submission(fx.open(t), oaAna, oaRight), ip)); w.Code != want {
			t.Errorf("the room, from the page at %s: %d", ip, w.Code)
		}
	}

	// A portal's exchange, and its sessions that are refused.
	dx := newDelegatedFixture(t, nil)
	from := func(ip string) { dx.ip = "[" + ip + "]:5555" }
	exchange := func() int { return dx.exchange("garbage").Code }
	session := func() int {
		return dx.do(http.MethodGet, PathWellKnown, "", bearer("mds1_"+strings.Repeat("B", 43))).Code
	}
	for name, tc := range map[string]struct {
		ask   func() int
		limit int
	}{"the exchange": {exchange, delegatedExchangeRate}, "a refused session": {session, delegatedBearerFailureRate}} {
		for i := range tc.limit {
			from(inside(i))
			if code := tc.ask(); code != http.StatusUnauthorized {
				t.Fatalf("%s %d: %d", name, i, code)
			}
		}
		from(inside(200))
		if code := tc.ask(); code != http.StatusTooManyRequests {
			t.Errorf("%s: a new address of the same network gets %d", name, code)
		}
		from(neighbor)
		if code := tc.ask(); code != http.StatusUnauthorized {
			t.Errorf("%s: another network gets %d", name, code)
		}
	}

	// Registering an app, and opening the page.
	fx = newOAuthFixture(t, nil)
	register := func(ip string) int {
		r := httptest.NewRequest(http.MethodPost, oauth.PathRegister, strings.NewReader("{}"))
		r.Host = oaHost
		r.Header.Set("Content-Type", "application/json")
		return fx.do(fromIP(r, ip)).Code
	}
	page := func(ip string) int {
		r := httptest.NewRequest(http.MethodGet, oauth.PathAuthorize, nil)
		r.Host = oaHost
		return fx.do(fromIP(r, ip)).Code
	}
	for name, ask := range map[string]func(string) int{"registration": register, "the page": page} {
		for i := range registrationsPerMinute {
			if code := ask(inside(i)); code != http.StatusBadRequest {
				t.Fatalf("%s %d: %d", name, i, code)
			}
		}
		if code := ask(inside(200)); code != http.StatusTooManyRequests {
			t.Errorf("%s: a new address of the same network gets %d", name, code)
		}
		if code := ask(neighbor); code != http.StatusBadRequest {
			t.Errorf("%s: another network gets %d", name, code)
		}
	}
}
