package jmaphttp

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/GrupoNU/muu/internal/authn"
	"github.com/GrupoNU/muu/internal/session"
	"github.com/GrupoNU/muu/internal/session/sessiontest"
	"github.com/GrupoNU/muu/internal/store"
)

// "Your devices" (docs/specs/L2-device-sessions.md §11, S6).

// newDevicesFixture is a server where the webmail's secret is what kind says.
func newDevicesFixture(t *testing.T, kind authn.Classification, mutate func(*Config)) *oauthFixture {
	t.Helper()
	return newOAuthFixture(t, func(c *Config, a *AuthConfig) {
		a.Classifier = &fakeClassifier{c: kind}
		if mutate != nil {
			mutate(c)
		}
	})
}

var (
	byPassword    = authn.Classification{Kind: authn.MailboxPassword}                                 // secret-guard:allow
	byAppPassword = authn.Classification{Kind: authn.AppPassword, AppPasswordID: 3, Sufficient: true} // secret-guard:allow
	byWhoKnows    = authn.Classification{Kind: authn.Unverifiable}
)

// web asks as the webmail does.
func (fx *oauthFixture) web(method, path, body string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, path, strings.NewReader(body))
	r.Host = oaHost
	r.SetBasicAuth(oaAna, oaRight)
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set("Origin", oaIssuer)
	r.Header.Set("Sec-Fetch-Site", "same-origin")
	return fx.do(r)
}

func (fx *oauthFixture) devices(t *testing.T) devicesJSON {
	t.Helper()
	return listOf(t, fx.web(http.MethodGet, PathDevices, "").Body.Bytes())
}

func listOf(t *testing.T, raw []byte) devicesJSON {
	t.Helper()
	var out devicesJSON
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatalf("%v: %s", err, raw)
	}
	return out
}

// trust ends the observation of every session.
func (fx *oauthFixture) trust() {
	for i := range fx.store.sessions {
		at := fx.clock.Now()
		fx.store.sessions[i].TrustedAt = &at
	}
}

func closing(id string) string { return PathDevices + "/" + id + "/revoke" }

func (a *testApp) post(path, body string) answer {
	a.t.Helper()
	if body == "" {
		body = "{}"
	}
	return a.call(http.MethodPost, a.issuer+path, body)
}

func TestDevicesAreListed(t *testing.T) {
	t.Parallel()
	fx := newDevicesFixture(t, byPassword, nil)
	a, b := fx.signedIn(t), fx.signedIn(t)
	fx.signedIn(t)
	fx.store.change(3, func(s *store.Session) {
		at := fx.clock.Now()
		s.RevokedAt, s.RevokedReason, s.Wipe = &at, session.ReasonUserRevoked, true
	})
	w := fx.web(http.MethodGet, PathDevices, "")
	if w.Header().Get("Cache-Control") != "no-store" || strings.Contains(w.Body.String(), "192.0.2.") {
		t.Errorf("%v %s", w.Header(), w.Body)
	}
	got := listOf(t, w.Body.Bytes())
	if len(got.Sessions) != 3 || !got.CanManage || !got.CanWipe {
		t.Fatalf("%+v", got)
	}
	if d := got.Sessions[0]; d.ID != a.tokens.DeviceID || d.State != "active" || d.Kind != "device" || d.Current || d.Limited || d.Authn != "mailbox_password" || d.DeviceName != "Pixel" {
		t.Errorf("%+v", d)
	}
	if d := got.Sessions[2]; d.State != "revoked" || d.Reason != "user_revoked" || !d.Wipe || d.WipeSignaledAt != nil || d.RevokedAt == nil {
		t.Errorf("%+v", d)
	}
	fx.trust()
	mine := listOf(t, b.get(PathDevices).body)
	if len(mine.Sessions) != 3 || mine.Sessions[0].Current || !mine.Sessions[1].Current || !mine.CanManage || mine.CanWipe {
		t.Errorf("from a phone: %+v", mine)
	}
	fx.clock.Advance(25 * time.Hour) // neither was ever used
	if d := fx.devices(t).Sessions[0]; d.State != "expired" || d.Reason != "idle_expired" {
		t.Errorf("%+v", d)
	}
}

// AC 1, mutation: looking a session up by its id alone.
func TestCannotRevokeAnotherLoginsDevice(t *testing.T) {
	t.Parallel()
	fx := newDevicesFixture(t, byPassword, nil)
	a := fx.signedIn(t)
	fx.store.change(1, func(s *store.Session) { s.AccountID = 8 })
	foreign := fx.web(http.MethodPost, closing(a.tokens.DeviceID), `{"wipe":true}`)
	unknown := fx.web(http.MethodPost, closing("dv_nobody"), `{"wipe":true}`)
	if foreign.Code != http.StatusNotFound || foreign.Body.String() != unknown.Body.String() || unknown.Code != http.StatusNotFound {
		t.Errorf("%d %s, %d %s", foreign.Code, foreign.Body, unknown.Code, unknown.Body)
	}
	if n := len(fx.devices(t).Sessions); n != 0 {
		t.Errorf("%d devices of another mailbox are listed", n)
	}
	fx.web(http.MethodPost, PathDevicesOthers, "")
	if fx.store.session(1).RevokedAt != nil {
		t.Error("the device of another mailbox was closed")
	}
}

func TestDeviceIsClosedFromTheWeb(t *testing.T) {
	t.Parallel()
	announced := 0
	fx := newDevicesFixture(t, byPassword, func(c *Config) { c.SessionsEnded = func() { announced++ } })
	a, b := fx.signedIn(t), fx.signedIn(t)
	stream := fx.srv.streams.open(&Identity{Account: anaAccount(), session: sessionKey{device: 1}})
	for range 2 { // closing it again is no error
		if w := fx.web(http.MethodPost, closing(a.tokens.DeviceID), `{"wipe":true}`); w.Code != http.StatusNoContent || w.Body.Len() != 0 {
			t.Errorf("%d %s", w.Code, w.Body)
		}
	}
	if s := fx.store.session(1); s.RevokedReason != session.ReasonUserRevoked || !s.Wipe {
		t.Errorf("%+v", s)
	}
	if !stream.isClosed() || announced != 1 {
		t.Errorf("stream closed: %t, announced %d times", stream.isClosed(), announced)
	}
	if got := a.get(PathWellKnown); got.json(t)["reason"] != "user_revoked" || got.json(t)["wipe"] != true {
		t.Errorf("the phone is told %s", got.body)
	}
	wantServed(t, "the other phone", b.get(PathWellKnown))
	// Without the box ticked, and without a body at all.
	if w := fx.web(http.MethodPost, closing(b.tokens.DeviceID), ""); w.Code != http.StatusNoContent || fx.store.session(2).Wipe {
		t.Errorf("%d %s", w.Code, w.Body)
	}
	if w := fx.web(http.MethodPost, closing(b.tokens.DeviceID), `{"wipe":`); w.Code != http.StatusBadRequest {
		t.Errorf("a broken body: %d", w.Code)
	}
	fx.store.err = errors.New("down")
	if w := fx.web(http.MethodPost, closing(b.tokens.DeviceID), ""); w.Code != http.StatusServiceUnavailable {
		t.Errorf("without a store: %d", w.Code)
	}
}

// Audit of S6, M-1, mutation: leaving a session that is over with the order it ended
// with. The owner of a stolen phone changes the password first. The phone hears of
// the order the next time it asks, weeks later and by either way, with the last
// tokens it had.
func TestOrderToEraseAfterTheSessionEnded(t *testing.T) {
	t.Parallel()
	for name, tell := range map[string]func(*testApp) answer{
		"on a resource": func(a *testApp) answer { return a.get(PathWellKnown) },
		"on a refresh":  (*testApp).refresh,
	} {
		fx := newDevicesFixture(t, byPassword, nil)
		a := fx.signedIn(t)
		wantServed(t, name+": in use", a.get(PathWellKnown))
		fx.store.change(1, func(s *store.Session) {
			at := fx.clock.Now()
			s.RevokedAt, s.RevokedReason = &at, session.ReasonPasswordChanged
		})
		if got := tell(a).json(t); got["wipe"] == true || got["muu_wipe"] == true {
			t.Errorf("%s, before: %v", name, got)
		}
		if w := fx.web(http.MethodPost, closing(a.tokens.DeviceID), `{"wipe":true}`); w.Code != http.StatusNoContent {
			t.Errorf("%s: %d %s", name, w.Code, w.Body)
		}
		if s := fx.store.session(1); !s.Wipe || s.RevokedReason != session.ReasonPasswordChanged {
			t.Errorf("%s: %+v", name, s)
		}
		fx.clock.Advance(20 * 24 * time.Hour)
		if got := tell(a).json(t); got["wipe"] != true && got["muu_wipe"] != true {
			t.Errorf("%s, after: %v", name, got)
		}
		if n := len(fx.store.tokens[1].signaled); n != 1 {
			t.Errorf("%s: recorded %d times", name, n)
		}
	}
	// It takes the same as any other order.
	fx := newDevicesFixture(t, byWhoKnows, nil)
	a := fx.signedIn(t)
	fx.web(http.MethodPost, closing(a.tokens.DeviceID), "")
	if w := fx.web(http.MethodPost, closing(a.tokens.DeviceID), `{"wipe":true}`); strings.TrimSpace(w.Body.String()) != `{"wipe":false}` || fx.store.session(1).Wipe {
		t.Errorf("%d %s", w.Code, w.Body)
	}
}

// Audit of S6, M-2, mutation: taking a request whoever wrote it. A browser adds the
// password it was once given to what another site sends.
func TestDevicesRefuseOtherSites(t *testing.T) {
	t.Parallel()
	fx := newDevicesFixture(t, byPassword, nil)
	a := fx.signedIn(t)
	for _, rt := range fx.srv.routes() {
		if rt.public || !isOAuthPath(rt.pattern) {
			continue
		}
		path := strings.Replace(rt.pattern, "{id}", a.tokens.DeviceID, 1)
		for name, tc := range map[string]struct {
			header, value string
			want          int
		}{
			"another site":          {"Sec-Fetch-Site", "cross-site", http.StatusForbidden},
			"a neighbor":            {"Sec-Fetch-Site", "same-site", http.StatusForbidden},
			"an old browser":        {"Origin", "https://evil.test", http.StatusForbidden},
			"a page without a name": {"Origin", "null", http.StatusForbidden},
			"a form":                {"Content-Type", "text/plain", http.StatusUnsupportedMediaType},
			"nothing said":          {"Content-Type", "", http.StatusUnsupportedMediaType},
		} {
			if tc.header == "Content-Type" && rt.method == http.MethodGet {
				continue
			}
			r := httptest.NewRequest(rt.method, path, strings.NewReader(`{"wipe":true}`))
			r.Host = oaHost
			r.SetBasicAuth(oaAna, oaRight)
			r.Header.Set("Content-Type", "application/json")
			r.Header.Set(tc.header, tc.value)
			if w := fx.do(r); w.Code != tc.want {
				t.Errorf("%s %s, %s: %d, want %d", rt.method, rt.pattern, name, w.Code, tc.want)
			}
		}
	}
	if fx.store.session(1).RevokedAt != nil {
		t.Error("another site closed it")
	}
}

// AC 2, mutation: honoring the order from a phone. And whoever did not prove the
// mailbox password is no better.
func TestPhoneCannotWipeOtherDevices(t *testing.T) {
	t.Parallel()
	fx := newDevicesFixture(t, byWhoKnows, nil)
	a, other, third := fx.signedIn(t), fx.signedIn(t), fx.signedIn(t)
	fx.trust()
	for name, tc := range map[string]struct {
		id     string
		n      int64
		answer func(path string) (int, string)
	}{
		"a phone": {other.tokens.DeviceID, 2, func(path string) (int, string) {
			got := a.post(path, `{"wipe":true}`)
			return got.status, string(got.body)
		}},
		"the web, with a secret nobody could tell": {third.tokens.DeviceID, 3, func(path string) (int, string) {
			w := fx.web(http.MethodPost, path, `{"wipe":true}`)
			return w.Code, w.Body.String()
		}},
	} {
		status, body := tc.answer(closing(tc.id))
		if status != http.StatusOK || strings.TrimSpace(body) != `{"wipe":false}` {
			t.Errorf("%s: %d %s", name, status, body)
		}
		if s := fx.store.session(tc.n); s.RevokedAt == nil || s.Wipe {
			t.Errorf("%s: %+v", name, s)
		}
	}
	if got := fx.devices(t); got.CanWipe || !got.CanManage {
		t.Errorf("%+v", got)
	}
	fourth := fx.signedIn(t)
	if got := a.post(PathDevicesOthers, `{"wipe":true}`); strings.TrimSpace(string(got.body)) != `{"revoked":1,"wipe":false}` || fx.store.session(4).Wipe {
		t.Errorf("all the others: %d %s", got.status, got.body)
	}
	wantDenied(t, "the last one", fourth.get(PathWellKnown), http.StatusUnauthorized, "sessionRevoked")
	wantServed(t, "the one that closed them", a.get(PathWellKnown))
}

// AC 5, and whoever has no devices scope: they see and close their own, and that
// is all.
func TestOnlyTheOwnerManagesTheOthers(t *testing.T) {
	t.Parallel()
	fx := newDevicesFixture(t, byAppPassword, nil)
	a, other := fx.signedIn(t), fx.signedIn(t) // under observation
	if got := listOf(t, a.get(PathDevices).body); len(got.Sessions) != 1 || !got.Sessions[0].Current || got.CanManage {
		t.Errorf("a new phone sees %+v", got)
	}
	for _, path := range []string{closing(other.tokens.DeviceID), closing("dv_nobody"), PathDevicesOthers} {
		wantDenied(t, "a new phone, "+path, a.post(path, ""), http.StatusForbidden, "insufficientScope")
		if w := fx.web(http.MethodPost, path, ""); w.Code != http.StatusForbidden || !strings.Contains(w.Body.String(), "insufficientScope") {
			t.Errorf("an app password, %s: %d %s", path, w.Code, w.Body)
		}
	}
	if got := fx.devices(t); len(got.Sessions) != 0 || got.CanManage || got.CanWipe {
		t.Errorf("an app password sees %+v", got)
	}
	if got := a.post(closing(a.tokens.DeviceID), ""); got.status != http.StatusNoContent {
		t.Errorf("its own: %d %s", got.status, got.body)
	}
	if s := fx.store.session(1); s.RevokedReason != session.ReasonUserSignedOut {
		t.Errorf("%+v", s)
	}
	if fx.store.session(2).RevokedAt != nil {
		t.Error("the other phone was closed")
	}
}

func TestAllTheOthersAreClosed(t *testing.T) {
	t.Parallel()
	fx := newDevicesFixture(t, byPassword, nil)
	fx.signedIn(t)
	fx.signedIn(t)
	if w := fx.web(http.MethodPost, PathDevicesOthers, `{"wipe":true}`); w.Code != http.StatusOK || strings.TrimSpace(w.Body.String()) != `{"revoked":2,"wipe":true}` {
		t.Errorf("%d %s", w.Code, w.Body)
	}
	for id := int64(1); id < 3; id++ {
		if s := fx.store.session(id); s.RevokedAt == nil || !s.Wipe {
			t.Errorf("%+v", s)
		}
	}
	if w := fx.web(http.MethodPost, PathDevicesOthers, ""); strings.TrimSpace(w.Body.String()) != `{"revoked":0,"wipe":false}` {
		t.Errorf("nobody left: %s", w.Body)
	}
}

// Where no app signs in there are no devices, whoever asks and however.
func TestDevicesOnlyWhereAppsSignIn(t *testing.T) {
	t.Parallel()
	fx := newDevicesFixture(t, byPassword, nil)
	for _, host := range []string{"other.example.test", oaHost} {
		for _, authed := range []bool{true, false} {
			r := httptest.NewRequest(http.MethodGet, PathDevices, nil)
			r.Host = host
			if authed {
				r.SetBasicAuth(oaAna, oaRight)
			}
			want := http.StatusNotFound
			if host == oaHost {
				want = map[bool]int{true: http.StatusOK, false: http.StatusUnauthorized}[authed]
			}
			if w := fx.do(r); w.Code != want {
				t.Errorf("%s, authenticated %t: %d, want %d", host, authed, w.Code, want)
			}
		}
	}
	// Apps sign in at this one, and this mailbox does not.
	for _, rt := range fx.srv.routes() {
		if rt.public || !isOAuthPath(rt.pattern) {
			continue
		}
		r := httptest.NewRequest(rt.method, strings.Replace(rt.pattern, "{id}", "dv_x", 1), nil)
		r.Host = "webmail.example.test"
		r.Header.Set("Content-Type", "application/json")
		r.SetBasicAuth(oaAna, oaRight)
		if w := fx.do(r); w.Code != http.StatusForbidden || !strings.Contains(w.Body.String(), wrongHostCode) {
			t.Errorf("%s on the wrong host: %d %s", rt.pattern, w.Code, w.Body)
		}
	}
}

// AC 4, mutation: telling the others while the session is not there yet, or
// letting that decide.
func TestNoticeSinkFailureDoesNotBlockSignIn(t *testing.T) {
	t.Parallel()
	sink, woken := &sessiontest.Sink{}, 0
	fx := newOAuthFixture(t, func(c *Config, _ *AuthConfig) {
		c.OAuth.Notices, c.OAuth.NewDevice = sink, func() { woken++ }
	})
	a := fx.signedIn(t)
	got := sink.Notices()
	if len(got) != 1 || got[0].AccountID != 7 || got[0].ExceptSessionID != 1 || got[0].Kind != "device.added" ||
		string(got[0].Data) != `{"deviceId":"`+a.tokens.DeviceID+`"}` || woken != 1 {
		t.Errorf("%+v, woken %d times", got, woken)
	}
	sink.Fail(errors.New("the push tables are broken"))
	wantServed(t, "signing in", fx.signedIn(t).get(PathWellKnown))
	// A sign-in that gives no session is news of nobody.
	sink.Fail(nil)
	if got := a.exchange(); got.status != http.StatusBadRequest {
		t.Errorf("the same code again: %d", got.status)
	}
	if n := len(sink.Notices()); n != 1 || woken != 2 {
		t.Errorf("%d notices, woken %d times", n, woken)
	}
}
