package jmaphttp

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/GrupoNU/muu/internal/authn"
	"github.com/GrupoNU/muu/internal/session"
	"github.com/GrupoNU/muu/internal/store"
)

// How sessions end by what happens elsewhere (docs/specs/L2-device-sessions.md
// §11, S5).

// fakeStanding is what Mailcow would say.
type fakeStanding struct {
	says  authn.Standing
	asked []int64
}

func (f *fakeStanding) Standing(_ context.Context, who authn.Subject, id int64) authn.Standing {
	if who.Mailbox == "" || who.AccountID == 0 {
		panic("asked about nobody")
	}
	f.asked = append(f.asked, id)
	return f.says
}

// unchanged is a Mailcow where nothing happened since the last sign-in.
type unchanged struct{ api *fakeExaminer }

func (u unchanged) Standing(context.Context, authn.Subject, int64) authn.Standing {
	return authn.Standing{PasswordMarker: u.api.ev.PasswordMarker, MarkerKnown: true, AppPassword: authn.AppPasswordHolds}
}

func newStandingFixture(t *testing.T, mutate func(*OAuthConfig)) (*oauthFixture, *fakeStanding, *int) {
	t.Helper()
	st, announced := &fakeStanding{says: authn.Standing{PasswordMarker: "marker-1", MarkerKnown: true, AppPassword: authn.AppPasswordHolds}}, new(int) // secret-guard:allow
	fx := newOAuthFixture(t, func(c *Config, _ *AuthConfig) {
		c.OAuth.Standing, c.SessionsEnded = st, func() { *announced++ }
		if mutate != nil {
			mutate(c.OAuth)
		}
	})
	return fx, st, announced
}

// tiedTo makes the next sign-ins be by an app password.
func (fx *oauthFixture) tiedTo(id int64) {
	fx.api.ev = authn.Evidence{
		Classification: authn.Classification{Kind: authn.AppPassword, AppPasswordID: id, Sufficient: true}, PasswordMarker: "marker-1", // secret-guard:allow
	}
}

// AC 2: the password changed, and every phone that was signed in with the one
// before goes, including the one that did not ask.
func TestPasswordChangeEndsSessions(t *testing.T) {
	t.Parallel()
	fx, mailcow, announced := newStandingFixture(t, nil)
	a, other := fx.signedIn(t), fx.signedIn(t)
	wantServed(t, "nothing has changed", a.refresh())
	mailcow.says.PasswordMarker = "marker-2" // secret-guard:allow
	later := fx.app(t)
	fx.api.ev.PasswordMarker = "marker-2" // secret-guard:allow
	later.signIn(oaAna, oaRight)
	stream := fx.srv.streams.open(&Identity{Account: anaAccount(), session: sessionKey{device: 2}})
	wantServed(t, "until it refreshes", a.get(PathWellKnown))

	got := a.refresh()
	wantRefusal(t, "refreshing", got, http.StatusBadRequest, "invalid_grant", "session_revoked")
	if m := got.json(t); m["muu_reason"] != "password_changed" || m["muu_wipe"] != false {
		t.Errorf("%s", got.body)
	}
	wantDenied(t, "the other phone", other.get(PathWellKnown), http.StatusUnauthorized, "sessionRevoked")
	if !stream.isClosed() {
		t.Error("the other phone's stream stayed open")
	}
	wantServed(t, "the one signed in with the new password", later.refresh())
	if *announced != 1 {
		t.Errorf("announced %d times", *announced)
	}
	if want := []string{"password/unchanged", "password/changed", "password/unchanged"}; !slices.Equal(fx.counter.checks, want) {
		t.Errorf("counted %v", fx.counter.checks)
	}
}

// AC 2: what is not known ends nothing.
func TestPasswordChangeNotKnown(t *testing.T) {
	t.Parallel()
	for name, tc := range map[string]struct {
		says   authn.Standing
		marker string
		mutate func(*OAuthConfig)
	}{
		"Mailcow does not answer":         {authn.Standing{}, "marker-1", nil},
		"it keeps no password any more":   {authn.Standing{MarkerKnown: true}, "marker-1", nil},
		"it kept none at the sign-in":     {authn.Standing{MarkerKnown: true, PasswordMarker: "marker-2"}, "", nil}, // secret-guard:allow
		"there is no key":                 {authn.Standing{}, "marker-1", func(c *OAuthConfig) { c.Standing = nil }},
		"the operator said to leave them": {authn.Standing{MarkerKnown: true, PasswordMarker: "marker-2"}, "marker-1", func(c *OAuthConfig) { c.KeepOnPasswordChange = true }}, // secret-guard:allow
	} {
		fx, mailcow, _ := newStandingFixture(t, tc.mutate)
		fx.api.ev.PasswordMarker = tc.marker
		a := fx.signedIn(t)
		mailcow.says = tc.says
		if got := a.refresh(); got.status != http.StatusOK || fx.store.session(1).RevokedAt != nil {
			t.Errorf("%s: %d %s", name, got.status, got.body)
		}
	}
}

// AC 3: the app password went, and with it every session it opened, and no other.
func TestAppPasswordGoneEndsItsSessions(t *testing.T) {
	t.Parallel()
	fx, mailcow, _ := newStandingFixture(t, nil)
	fx.tiedTo(3)
	a, twin := fx.signedIn(t), fx.signedIn(t)
	fx.tiedTo(4)
	other := fx.signedIn(t)
	wantServed(t, "while it holds", a.refresh())
	if !slices.Contains(mailcow.asked, 3) {
		t.Errorf("asked about %v", mailcow.asked)
	}
	mailcow.says.AppPassword = authn.AppPasswordGone
	got := a.refresh()
	wantRefusal(t, "once it is gone", got, http.StatusBadRequest, "invalid_grant", "session_revoked")
	if got.json(t)["muu_reason"] != "app_password_revoked" {
		t.Errorf("%s", got.body)
	}
	wantDenied(t, "another phone with the same one", twin.get(PathWellKnown), http.StatusUnauthorized, "sessionRevoked")
	wantServed(t, "a phone with another", other.get(PathWellKnown))
}

// AC 3, mutation: ending sessions because Mailcow does not answer. They go on for
// six hours, wait, and go on again.
func TestCredentialChecksFailOpenThenPause(t *testing.T) {
	t.Parallel()
	fx, mailcow, _ := newStandingFixture(t, nil)
	full := fx.signedIn(t)
	wantServed(t, "in use", full.get(PathWellKnown))
	fx.tiedTo(3)
	a := fx.signedIn(t)
	fx.clock.Advance(time.Hour)
	wantServed(t, "it held an hour later", a.refresh()) // and that is when the six hours begin
	mailcow.says = authn.Standing{}
	fx.clock.Advance(6*time.Hour - time.Second)
	wantServed(t, "six hours into the outage, almost", a.refresh())
	fx.clock.Advance(time.Second)
	wantRefusal(t, "six", a.refresh(), http.StatusServiceUnavailable, "temporarily_unavailable", "verification_unavailable")
	fx.clock.Advance(24 * time.Hour)
	wantRefusal(t, "a day", a.refresh(), http.StatusServiceUnavailable, "temporarily_unavailable", "verification_unavailable")
	if fx.store.session(2).RevokedAt != nil {
		t.Fatal("an outage ended the session")
	}
	wantRefusal(t, "a session of the mailbox password", full.refresh(), http.StatusServiceUnavailable, "temporarily_unavailable", "verification_unavailable")
	mailcow.says = authn.Standing{PasswordMarker: "marker-1", MarkerKnown: true, AppPassword: authn.AppPasswordHolds} // secret-guard:allow
	wantServed(t, "when Mailcow is back", a.refresh())
	wantServed(t, "and on", a.get(PathWellKnown))
}

// Audit of S5, M-1, mutation: going on for ever while nobody can say whether the
// password changed. A day, then waiting, and on again by itself.
func TestUnknownPasswordPausesAfterADay(t *testing.T) {
	t.Parallel()
	for name, tc := range map[string]struct {
		silent authn.Standing
		mutate func(*OAuthConfig)
		waits  bool
	}{
		"Mailcow does not answer":         {waits: true},
		"it keeps no password any more":   {silent: authn.Standing{MarkerKnown: true}},
		"the operator said to leave them": {mutate: func(c *OAuthConfig) { c.KeepOnPasswordChange = true }},
	} {
		fx, mailcow, _ := newStandingFixture(t, tc.mutate)
		good := mailcow.says
		a := fx.signedIn(t)
		fx.clock.Advance(time.Hour)
		wantServed(t, name+": the last time it was known", a.refresh())
		mailcow.says = tc.silent
		fx.clock.Advance(24*time.Hour - time.Second)
		wantServed(t, name+": almost a day", a.refresh())
		wantServed(t, name+": in use", a.get(PathWellKnown))
		fx.clock.Advance(time.Second)
		got := a.refresh()
		if !tc.waits {
			wantServed(t, name+": a day", got)
			continue
		}
		wantRefusal(t, name+": a day", got, http.StatusServiceUnavailable, "temporarily_unavailable", "verification_unavailable")
		fx.clock.Advance(7 * 24 * time.Hour)
		wantRefusal(t, name+": a week", a.refresh(), http.StatusServiceUnavailable, "temporarily_unavailable", "verification_unavailable")
		if s := fx.store.session(1); s.RevokedAt != nil || s.Wipe {
			t.Fatalf("%s: the session was ended", name)
		}
		mailcow.says = good
		wantServed(t, name+": once it answers", a.refresh())
		wantServed(t, name+": and on", a.get(PathWellKnown))
	}
	// A key that was taken away.
	fx, _, _ := newStandingFixture(t, nil)
	a := fx.signedIn(t)
	wantServed(t, "in use", a.get(PathWellKnown))
	fx.srv.oauth.standing = nil
	fx.clock.Advance(24 * time.Hour)
	wantRefusal(t, "without a key", a.refresh(), http.StatusServiceUnavailable, "temporarily_unavailable", "verification_unavailable")
}

// Audit of S5, M-1: the operator knows long before the phones do, and is not told
// for a hiccup, nor every minute.
func TestSilentMailcowIsLogged(t *testing.T) {
	t.Parallel()
	var u unanswered
	var buf bytes.Buffer
	log := slog.New(slog.NewTextHandler(&buf, nil))
	at := time.Date(2026, 12, 24, 0, 0, 0, 0, time.UTC)
	silent, heard, nothingToAsk := credentialVerdict{passwordUnknown: true}, credentialVerdict{heard: true}, credentialVerdict{}
	for _, step := range []struct {
		after   time.Duration
		v       credentialVerdict
		waiting bool
		want    int
	}{
		{0, silent, false, 0},
		{59 * time.Minute, silent, false, 0},
		{time.Minute, nothingToAsk, false, 0},
		{0, silent, false, 1}, // an hour
		{59 * time.Minute, silent, false, 1},
		{time.Minute, silent, false, 2},
		{time.Hour, heard, false, 2},
		{time.Hour, silent, false, 2},
		{time.Minute, silent, true, 3}, // after a restart, say
		{time.Minute, silent, true, 3},
	} {
		at = at.Add(step.after)
		u.note(log, step.v, step.waiting, at)
		if n := strings.Count(buf.String(), "level=ERROR"); n != step.want {
			t.Fatalf("at %s: %d lines, want %d", at.Format(time.TimeOnly), n, step.want)
		}
	}
	// And it is told.
	fx, mailcow, _ := newStandingFixture(t, nil)
	a := fx.signedIn(t)
	mailcow.says = authn.Standing{}
	a.refresh()
	if fx.srv.oauth.unanswered.since.IsZero() {
		t.Error("nobody took note of a refresh without an answer")
	}
}

// Audit of S5, b-2, mutation: comparing text. The same instant written otherwise
// is the same password, also for the phones that did not ask.
func TestMarkerWrittenOtherwise(t *testing.T) {
	t.Parallel()
	const first, sameOne, second = "2026-12-01 10:00:00", "2026-12-01T10:00:00.000Z", "2026-12-20 10:00:00"
	fx, mailcow, _ := newStandingFixture(t, nil)
	born := func(marker string) *testApp {
		fx.api.ev.PasswordMarker = marker
		return fx.signedIn(t)
	}
	old, a, twin := born(second), born(first), born(sameOne)
	mailcow.says.PasswordMarker = sameOne
	wantServed(t, "the same instant", a.refresh())
	if want := []string{"password/unchanged"}; !slices.Equal(fx.counter.checks, want) {
		t.Errorf("counted %v", fx.counter.checks)
	}
	if got := old.refresh(); got.status != http.StatusBadRequest {
		t.Errorf("another instant: %d", got.status)
	}
	wantServed(t, "one written as it was", a.refresh())
	wantServed(t, "one written as it is", twin.refresh())
}

// Mailcow is asked for whoever has proven to be the phone, and for nobody else.
func TestMailcowIsAskedOnlyForGoodRequests(t *testing.T) {
	t.Parallel()
	fx, mailcow, _ := newStandingFixture(t, nil)
	a := fx.signedIn(t)
	stranger := a.thief()
	stranger.key = newTestApp(t, a.http, oaIssuer, fx.clock.Now).key
	stranger.refresh()
	a.askToken(a.refreshForm(), "")
	b := a.thief()
	b.clientID = "mc1_AAAA"
	b.refresh()
	if len(mailcow.asked) != 0 {
		t.Errorf("asked %v", mailcow.asked)
	}
	wantServed(t, "the app", a.refresh())
	if len(mailcow.asked) != 1 {
		t.Errorf("asked %v", mailcow.asked)
	}
	// The store failing to end them must not pass for a good refresh.
	mailcow.says.PasswordMarker = "marker-2" // secret-guard:allow
	fx.srv.oauth.store = &failingEnd{fakeOAuthStore: fx.store}
	wantRefusal(t, "they could not be ended", a.refresh(), http.StatusServiceUnavailable, "temporarily_unavailable", "backend_unavailable")
}

type failingEnd struct{ *fakeOAuthStore }

func (*failingEnd) EndDevices(context.Context, store.DeviceFilter, string, bool, string, time.Time) ([]int64, error) {
	return nil, errors.New("down")
}

// AC 4: the order to erase is given with every answer and dated once, when a
// phone that proved to be the one was told.
func TestWipeIsSignaled(t *testing.T) {
	t.Parallel()
	for name, tell := range map[string]func(*testApp) answer{
		"on a resource": func(a *testApp) answer { return a.get(PathWellKnown) },
		"on a refresh":  (*testApp).refresh,
	} {
		fx := newOAuthFixture(t, nil)
		a := fx.signedIn(t)
		fx.store.change(1, func(s *store.Session) {
			at := fx.clock.Now()
			s.RevokedAt, s.RevokedReason, s.Wipe = &at, session.ReasonUserRevoked, true
		})
		stranger := a.thief()
		stranger.key = newTestApp(t, a.http, oaIssuer, fx.clock.Now).key
		tell(stranger)
		if n := len(fx.store.tokens[1].signaled); n != 0 {
			t.Errorf("%s: recorded for somebody else", name)
		}
		if got := tell(a).json(t); got["wipe"] != true && got["muu_wipe"] != true {
			t.Errorf("%s: %v", name, got)
		}
		if n := len(fx.store.tokens[1].signaled); n != 1 {
			t.Errorf("%s: recorded %d times", name, n)
		}
	}
	// Nothing is recorded where there is no such order.
	fx := newOAuthFixture(t, nil)
	a := fx.signedIn(t)
	a.revoke()
	a.get(PathWellKnown)
	a.refresh()
	if n := len(fx.store.tokens[1].signaled); n != 0 {
		t.Errorf("recorded %d times without an order", n)
	}
}

// AC 4, mutation: short-lived tokens revoked by account. Ending one phone leaves
// the other's, and the webmail's.
func TestRevokedDeviceTokensDieOthersLive(t *testing.T) {
	t.Parallel()
	fx := newOAuthFixture(t, nil)
	a, b := fx.signedIn(t), fx.signedIn(t)
	mint := func(app *testApp) string {
		var out mintResponse
		mustJSON(t, app.call(http.MethodPost, oaIssuer+PathToken, `{"scopes":["blob"]}`).body, &out)
		return out.Tokens["blob"].Token
	}
	one, two := mint(a), mint(b)
	web, _, _ := fx.srv.tokens.Mint(7, ScopeBlob, sessionKey{})
	stream := fx.srv.streams.open(&Identity{Account: anaAccount(), session: sessionKey{device: 2}})
	// As the sweep does for a revocation by another process.
	fx.srv.SessionEnded(session.DeviceRevoked{SessionID: 1, AccountID: 7, Kind: session.KindDevice})
	if _, err := fx.srv.tokens.Verify(one, ScopeBlob); err == nil {
		t.Error("the token of the phone that is over still works")
	}
	for name, token := range map[string]string{"the other phone's": two, "the webmail's": web} {
		if _, err := fx.srv.tokens.Verify(token, ScopeBlob); err != nil {
			t.Errorf("%s token: %v", name, err)
		}
	}
	if stream.isClosed() {
		t.Error("the other phone's stream was closed")
	}
	// Rows of portals end all day long: nothing of a phone's goes with them.
	fx.srv.SessionEnded(session.DeviceRevoked{SessionID: 2, AccountID: 7, Kind: session.KindDelegated})
	if _, err := fx.srv.tokens.Verify(two, ScopeBlob); err != nil {
		t.Error("the end of a portal's session took a phone's token")
	}
}

// §9: the limits and the record an operator chooses.
func TestDeviceSessionSettings(t *testing.T) {
	t.Parallel()
	const day = 24 * time.Hour
	fx := newOAuthFixture(t, func(c *Config, _ *AuthConfig) {
		c.OAuth.DeviceIdle, c.OAuth.DeviceMax, c.OAuth.RecordIP = 30*day, 45*day, true
	})
	a := fx.signedIn(t)
	if ip := fx.store.tokens[1].ip; ip != "192.0.2.1" {
		t.Errorf("created from %q", ip)
	}
	wantServed(t, "in use", a.get(PathWellKnown))
	fx.clock.Advance(29 * day)
	wantServed(t, "before it is idle", a.refresh())
	wantServed(t, "and seen", a.get(PathWellKnown))
	fx.clock.Advance(16 * day)
	got := a.refresh()
	wantRefusal(t, "past its limit", got, http.StatusBadRequest, "invalid_grant", "session_expired")
	if got.json(t)["muu_reason"] != "max_lifetime" {
		t.Errorf("%s", got.body)
	}
	b := fx.signedIn(t)
	wantServed(t, "in use", b.get(PathWellKnown))
	fx.clock.Advance(30 * day)
	if got := b.refresh(); got.json(t)["muu_reason"] != "idle_expired" {
		t.Errorf("%s", got.body)
	}
	// A limited session keeps its week, however long the others may last.
	fx.api.ev.RecentPassword = true
	c := fx.signedIn(t)
	if s := fx.store.session(3); !s.AbsoluteExpiresAt.Equal(fx.clock.Now().Add(7 * day)) {
		t.Errorf("until %s", s.AbsoluteExpiresAt)
	}
	wantServed(t, "the limited one", c.get(PathWellKnown))

	fx = newOAuthFixture(t, nil)
	fx.signedIn(t).get(PathWellKnown)
	if ip := fx.store.tokens[1].ip; ip != "" {
		t.Errorf("kept %q, and nobody asked", ip)
	}
}

// Audit of S4, b-3: a sign-in nobody went on with.
func TestUnusedSessionIsKeptADay(t *testing.T) {
	t.Parallel()
	fx := newOAuthFixture(t, nil)
	a, used := fx.signedIn(t), fx.signedIn(t)
	wantServed(t, "used once", used.get(PathWellKnown))
	fx.clock.Advance(24 * time.Hour)
	if got := a.refresh(); got.json(t)["muu_reason"] != "idle_expired" {
		t.Errorf("%s", got.body)
	}
	wantServed(t, "the other", used.refresh())
}

// Audit of S4, b-2: a clock that jumps ahead ends nothing for lack of use, and
// tells no phone that it did. Once it is right again everything goes on.
func TestClockInDoubtEndsNothing(t *testing.T) {
	t.Parallel()
	doubtful := false
	fx := newOAuthFixture(t, func(c *Config, _ *AuthConfig) { c.OAuth.ClockDoubtful = func() bool { return doubtful } })
	a := fx.signedIn(t)
	wantServed(t, "in use", a.get(PathWellKnown))
	seen := fx.store.session(1).LastSeenAt
	fx.clock.Advance(100 * 24 * time.Hour)
	doubtful = true
	if got := a.get(PathWellKnown); got.status != http.StatusServiceUnavailable {
		t.Errorf("a request: %d %s", got.status, got.body)
	}
	wantRefusal(t, "a refresh", a.refresh(), http.StatusServiceUnavailable, "temporarily_unavailable", "backend_unavailable")
	if got := fx.store.session(1); got.RevokedAt != nil || !got.LastSeenAt.Equal(*seen) {
		t.Errorf("%+v", got)
	}
	// A real revocation is said whatever the clock.
	b := fx.signedIn(t)
	b.revoke()
	wantDenied(t, "one that was ended", b.get(PathWellKnown), http.StatusUnauthorized, "sessionRevoked")
	fx.clock.Advance(-100 * 24 * time.Hour)
	doubtful = false
	wantServed(t, "the clock put right", a.get(PathWellKnown))
	wantServed(t, "and refreshing", a.refresh())
}
