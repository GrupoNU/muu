package jmaphttp

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"maps"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/GrupoNU/muu/internal/branding"
	"github.com/GrupoNU/muu/internal/jmap"
	"github.com/GrupoNU/muu/internal/jmap/mail"
	"github.com/GrupoNU/muu/internal/oauth"
	"github.com/GrupoNU/muu/internal/session"
	"github.com/GrupoNU/muu/internal/store"
)

// Scopes (docs/specs/L2-device-sessions.md §5.11).

// everyMethod is a server with the whole JMAP surface registered over stores
// that hold nothing and would panic if asked: what is tested here is decided
// before any store is.
func everyMethod(t *testing.T) *Server {
	t.Helper()
	s, _, _, _ := newTestServer(t, func(c *Config) {
		c.Submission, c.Prefs, c.Triage, c.Vacation, c.Quota, c.Filters = true, true, true, true, true, true
		c.Sieve = &SieveCapability{}
	})
	deps := &mail.Deps{
		Mailboxes: emptyMailReaders{}, Emails: emptyMailReaders{}, Threads: emptyMailReaders{},
		Blobs: emptyMailReaders{}, State: emptyMailReaders{}, Limits: s.cfg.Limits,
		Search:        struct{ mail.SearchReader }{},
		Changes:       struct{ mail.ChangesReader }{},
		ThreadChanges: struct{ mail.ThreadChangeReader }{},
		Snippets:      struct{ mail.SnippetReader }{},
		Writer:        struct{ mail.EmailWriter }{},
		Mailboxer:     struct{ mail.MailboxWriter }{},
		Creator:       struct{ mail.EmailCreator }{},
		Submissions:   struct{ mail.SubmissionStore }{},
		Identities:    struct{ mail.IdentityStore }{},
		Prefs:         struct{ mail.PrefsStore }{},
		Triage:        struct{ mail.TriageStore }{},
		Sieve:         struct{ mail.SieveStore }{},
		Vacation:      struct{ mail.VacationStore }{},
		Filters:       struct{ mail.FilterStore }{},
		Forwarding:    struct{ mail.ForwardingStore }{},
		Quota:         struct{ mail.QuotaReader }{},
	}
	r := s.Registry()
	mail.RegisterGetMethods(r, deps)
	mail.RegisterQueryMethods(r, deps)
	mail.RegisterSetMethods(r, deps)
	mail.RegisterSubmissionMethods(r, deps)
	mail.RegisterPrefsMethods(r, deps)
	mail.RegisterTriageMethods(r, deps)
	mail.RegisterSieveMethods(r, deps)
	mail.RegisterVacationMethods(r, deps)
	mail.RegisterFilterMethods(r, deps)
	mail.RegisterQuotaMethods(r, deps)
	return s
}

// caller is an identity as the authenticator would leave it.
func caller(scopes ...string) *Identity {
	acct := testAccount()
	return &Identity{Account: acct, AccountID: jmap.EncodeAccountID(acct.ID), scopes: scopes}
}

// phone is a caller with a device session, past its observation.
func phone(authn string, scopes ...string) *Identity {
	id := caller()
	trusted := time.Now()
	sess := store.Session{ID: 9, PublicID: "dv_x", TrustedAt: &trusted, Kind: session.KindDevice, Authn: authn, AccountID: id.Account.ID,
		Host: "mail.example.test", Scopes: scopes}
	id.Session, id.scopes, id.session = infoOf(sess), effectiveScopes(sess), sessionKeyOf(sess)
	return id
}

// as runs a handler with the caller already authenticated.
func as(id *Identity, h http.HandlerFunc, method, body string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, "/", strings.NewReader(body))
	r.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	h(w, r.WithContext(context.WithValue(r.Context(), identityKey{}, id)))
	return w
}

// call makes one JMAP call and returns the response name and, for an error, its
// type; a request refused whole is returned as its problem type.
func call(t *testing.T, s *Server, id *Identity, using []string, method, args string) (name, errType string) {
	t.Helper()
	body, err := json.Marshal(map[string]any{"using": using,
		"methodCalls": []any{[]any{method, json.RawMessage(args), "c1"}}})
	if err != nil {
		t.Fatal(err)
	}
	w := as(id, s.handleAPI, http.MethodPost, string(body))
	var resp struct {
		Type            string              `json:"type"`
		MethodResponses [][]json.RawMessage `json:"methodResponses"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatalf("%d %s", w.Code, w.Body)
	}
	if len(resp.MethodResponses) == 0 {
		return "", resp.Type
	}
	var problem struct {
		Type string `json:"type"`
	}
	_ = json.Unmarshal(resp.MethodResponses[0][0], &name)
	_ = json.Unmarshal(resp.MethodResponses[0][1], &problem)
	return name, problem.Type
}

// TestEveryRouteDeclaresItsScope pins what each mailbox route asks for. A route
// added without a scope is refused to everybody at runtime; it fails here first.
func TestEveryRouteDeclaresItsScope(t *testing.T) {
	t.Parallel()
	want := map[string]string{
		"GET " + PathWellKnown:             session.ScopeMail,
		"POST " + PathAPI:                  session.ScopeMail,
		"GET " + PathDownload:              session.ScopeMail,
		"POST " + PathUpload:               session.ScopeMail,
		"GET " + PathEventSource:           session.ScopeMail,
		"POST " + PathToken:                session.ScopeMail,
		"POST " + PathTokenRevoke:          session.ScopeMail,
		"GET " + PathForwardingVerify:      session.ScopeMail,
		"POST " + PathImageProxySign:       session.ScopeMail,
		"GET " + PathBrandingAdmin:         session.ScopeBrandAdmin,
		"GET " + PathBrandingAdminBrand:    session.ScopeBrandAdmin,
		"PUT " + PathBrandingAdminBrand:    session.ScopeBrandAdmin,
		"PUT " + PathBrandingAdminAsset:    session.ScopeBrandAdmin,
		"DELETE " + PathBrandingAdminAsset: session.ScopeBrandAdmin,
		"POST " + PathBrandingAdminReset:   session.ScopeBrandAdmin,
		"GET " + PathDevices:               session.ScopeMail,
		"POST " + PathDeviceRevoke:         session.ScopeMail,
		"POST " + PathDevicesOthers:        session.ScopeMail,

		"POST " + oauth.PathPairing:                   session.ScopeMail,
		"GET " + oauth.PathPairing + "/{id}":          session.ScopeMail,
		"POST " + oauth.PathPairing + "/{id}/approve": session.ScopeMail,
	}
	s, _, _, _ := newTestServer(t, nil)
	got := map[string]string{}
	for _, rt := range s.routes() {
		name := rt.method + " " + rt.pattern
		if rt.public || rt.serviceScope != "" {
			// These authenticate another way, so a scope here would be a promise
			// nothing keeps.
			if rt.scope != "" {
				t.Errorf("%s declares scope %q and nothing checks it", name, rt.scope)
			}
			continue
		}
		if rt.scope == "" {
			t.Errorf("%s declares no scope", name)
		}
		got[name] = rt.scope
	}
	if !maps.Equal(got, want) {
		t.Errorf("scopes by route:\n got %v\nwant %v", got, want)
	}
}

// What has no scope declared is nobody's: a route, a method, a capability.
func TestScopedSessionDeniedByDefault(t *testing.T) {
	t.Parallel()
	s, _, _, _ := newTestServer(t, nil)
	served := func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) }
	everything := []string{session.ScopeMail, session.ScopeDevices, session.ScopePush, session.ScopeBrandAdmin}

	if w := as(caller(everything...), requireScope("", served), http.MethodGet, ""); w.Code != http.StatusForbidden {
		t.Errorf("a route without a scope: %d, want 403", w.Code)
	}
	if w := as(caller(), requireScope(session.ScopeMail, served), http.MethodGet, ""); w.Code != http.StatusForbidden {
		t.Errorf("a caller without scopes: %d, want 403", w.Code)
	}
	w := as(phone(store.AuthnAppPassword, session.ScopeMail), requireScope(session.ScopeDevices, served), http.MethodGet, "")
	if w.Code != http.StatusForbidden || problemCode(t, w) != "insufficientScope" ||
		w.Header().Get("WWW-Authenticate") != `DPoP error="insufficient_scope"` {
		t.Errorf("a phone without the scope: %d %v %s", w.Code, w.Header(), w.Body)
	}
	if w := as(caller(session.ScopeMail), requireScope(session.ScopeMail, served), http.MethodGet, ""); w.Code != http.StatusNoContent {
		t.Errorf("a caller with the scope: %d", w.Code)
	}

	// JMAP. A core method nobody listed must not become everybody's.
	ok := func(context.Context, json.RawMessage) (any, *jmap.MethodError) { return map[string]any{}, nil }
	const undeclared = "urn:example:undeclared"
	s.registry.Register("Undeclared/get", jmap.CapCore, ok)
	s.registry.Register("PushSubscription/get", jmap.CapCore, ok)
	s.registry.Register("Email/get", jmap.CapMail, ok)
	s.registry.Register("Other/get", undeclared, ok)
	s.engine = jmap.NewEngine(s.registry, s.cfg.Limits, []string{jmap.CapCore, jmap.CapMail, undeclared}, s.log)
	s.engine.SetGate(jmapGate)
	core, both := []string{jmap.CapCore}, []string{jmap.CapCore, jmap.CapMail}
	for _, tc := range []struct {
		who       string
		id        *Identity
		using     []string
		method    string
		name, err string
	}{
		{"everything", caller(everything...), core, "Undeclared/get", "error", "forbidden"},
		{"everything", caller(everything...), []string{jmap.CapCore, undeclared}, "Other/get", "", string(jmap.ProblemUnknownCapability)},
		{"everything", caller(everything...), core, "PushSubscription/get", "PushSubscription/get", ""},
		{"mail", caller(session.ScopeMail), core, "PushSubscription/get", "error", "forbidden"},
		{"mail", caller(session.ScopeMail), both, "Email/get", "Email/get", ""},
		{"mail", caller(session.ScopeMail), core, "Core/echo", "Core/echo", ""},
		{"push alone", caller(session.ScopePush), both, "Email/get", "", string(jmap.ProblemUnknownCapability)},
		{"nothing", caller(), core, "Core/echo", "", string(jmap.ProblemUnknownCapability)},
		// Unknown to the server stays unknown, whoever asks.
		{"mail", caller(session.ScopeMail), core, "Nope/get", "error", "unknownMethod"},
	} {
		if name, errType := call(t, s, tc.id, tc.using, tc.method, "{}"); name != tc.name || errType != tc.err {
			t.Errorf("%s calling %s: %q %q, want %q %q", tc.who, tc.method, name, errType, tc.name, tc.err)
		}
	}
	// With no caller at all the answer is no.
	if jmapGate(context.Background(), jmap.CapCore, "") || jmapGate(context.Background(), jmap.CapMail, "Email/get") {
		t.Error("a request without an identity passed the gate")
	}
}

// TestEveryMethodHasAScope pins the scope of every method this server
// registers. A new method fails here until somebody decides whose it is.
func TestEveryMethodHasAScope(t *testing.T) {
	t.Parallel()
	mailMethods := strings.Fields(`
		Core/echo
		Email/changes Email/get Email/query Email/queryChanges Email/set
		EmailSubmission/changes EmailSubmission/get EmailSubmission/query EmailSubmission/set
		FilterRule/get FilterRule/set
		Forwarding/get Forwarding/set ForwardingAddress/get ForwardingAddress/set
		Identity/changes Identity/get Identity/set
		Mailbox/changes Mailbox/get Mailbox/query Mailbox/queryChanges Mailbox/set
		Mute/get Mute/set
		Prefs/changes Prefs/get Prefs/set
		Quota/changes Quota/get Quota/query Quota/queryChanges
		SearchSnippet/get
		SieveScript/changes SieveScript/get SieveScript/query SieveScript/queryChanges SieveScript/set SieveScript/validate
		Snooze/get Snooze/set
		Thread/changes Thread/get
		VacationResponse/get VacationResponse/set`)
	s := everyMethod(t)
	if got := s.Registry().MethodNames(); !slices.Equal(got, slices.Sorted(slices.Values(mailMethods))) {
		t.Errorf("registered methods:\n got %v\nwant %v", got, mailMethods)
	}
	// Callable with the mail scope, and with every other scope together not.
	everythingElse := caller(session.ScopeDevices, session.ScopePush, session.ScopeBrandAdmin)
	mailOnly := caller(session.ScopeMail)
	using := supportedCapabilities(&s.cfg)
	for _, m := range mailMethods {
		if name, errType := call(t, s, mailOnly, using, m, "{}"); errType == "forbidden" || errType == "unknownMethod" || name == "" {
			t.Errorf("%s with the mail scope: %q %q", m, name, errType)
		}
		if _, errType := call(t, s, everythingElse, using, m, "{}"); errType != string(jmap.ProblemUnknownCapability) {
			t.Errorf("%s without the mail scope: %q", m, errType)
		}
	}
	for _, m := range []string{"PushSubscription/get", "PushSubscription/set"} {
		if got := methodScope(jmap.CapCore, m); got != session.ScopePush {
			t.Errorf("%s needs %q, want the push scope", m, got)
		}
	}
	for _, uri := range using {
		if capabilityScopes[uri] == "" {
			t.Errorf("capability %s has no scope", uri)
		}
	}
}

// The Session object lists what this caller may name in "using", and its state
// string tells two different objects apart.
func TestSessionObjectListsOnlyWhatTheCallerMayUse(t *testing.T) {
	t.Parallel()
	s := everyMethod(t)
	object := func(id *Identity) (sets [3]map[string]any, state string) {
		obj := s.sessionObject("https://mail.example.test", id)
		body, err := json.Marshal(obj)
		if err != nil {
			t.Fatal(err)
		}
		var doc struct {
			Capabilities map[string]any `json:"capabilities"`
			Primary      map[string]any `json:"primaryAccounts"`
			State        string         `json:"state"`
			Accounts     map[string]struct {
				Capabilities map[string]any `json:"accountCapabilities"`
			} `json:"accounts"`
		}
		if err := json.Unmarshal(body, &doc); err != nil {
			t.Fatal(err)
		}
		return [3]map[string]any{doc.Capabilities, doc.Accounts[id.AccountID].Capabilities, doc.Primary}, doc.State
	}
	full, fullState := object(caller(basicScopes(grantFull)...))
	if got, want := slices.Sorted(maps.Keys(full[0])), slices.Sorted(slices.Values(supportedCapabilities(&s.cfg))); !slices.Equal(got, want) {
		t.Errorf("a full sign-in sees %v, want %v", got, want)
	}
	portal, portalState := object(caller(grantableScopes(session.KindDelegated, store.AuthnDelegated)...))
	for i := range full {
		if !maps.EqualFunc(full[i], portal[i], func(a, b any) bool { return fmt.Sprint(a) == fmt.Sprint(b) }) {
			t.Errorf("a portal's session sees %v where a password sees %v", portal[i], full[i])
		}
	}
	if portalState != fullState {
		t.Error("the same object has two states")
	}
	none, noneState := object(caller(session.ScopePush))
	for i, set := range none {
		if len(set) != 0 {
			t.Errorf("without the mail scope, set %d still lists %v", i, set)
		}
	}
	if noneState == fullState {
		t.Error("two different objects share a state")
	}
}

// An account the session does not reach does not exist for it, in every method
// that takes one.
func TestDeviceSessionCannotReachAnotherAccount(t *testing.T) {
	t.Parallel()
	s := everyMethod(t)
	id := phone(store.AuthnMailboxPassword, session.ScopeMail)
	using := supportedCapabilities(&s.cfg)
	foreign := jmap.EncodeAccountID(testAccount().ID + 1)
	// These refuse every account alike, without looking at which.
	constant := []string{"Quota/changes", "Quota/queryChanges", "SieveScript/changes", "SieveScript/queryChanges"}
	for _, m := range s.Registry().MethodNames() {
		if m == "Core/echo" {
			continue
		}
		args := fmt.Sprintf(`{"accountId":%q,"ids":[],"sinceState":"s1","sinceQueryState":"s1","blobId":"b1"}`, foreign)
		want := "accountNotFound"
		if slices.Contains(constant, m) {
			want = "cannotCalculateChanges"
			own := strings.Replace(args, foreign, id.AccountID, 1)
			if _, errType := call(t, s, id, using, m, own); errType != want {
				t.Errorf("%s no longer refuses the caller's own account (%q): it must check whose it is", m, errType)
			}
		}
		if name, errType := call(t, s, id, using, m, args); name != "error" || errType != want {
			t.Errorf("%s with a foreign accountId: %q %q, want %s", m, name, errType, want)
		}
	}
}

func TestScopesByWayOfSigningIn(t *testing.T) {
	t.Parallel()
	all := []string{session.ScopeMail, session.ScopeDevices, session.ScopePush, session.ScopeBrandAdmin, "https://example.test/unknown"}
	for _, tc := range []struct {
		kind, authn string
		granted     []string
		want        []string
	}{
		{session.KindDelegated, store.AuthnDelegated, all, []string{session.ScopeMail}},
		{session.KindDevice, store.AuthnMailboxPassword, all, []string{session.ScopeMail, session.ScopeDevices, session.ScopePush}},
		{session.KindDevice, store.AuthnPairing, all, []string{session.ScopeMail, session.ScopeDevices, session.ScopePush}},
		{session.KindDevice, store.AuthnAppPassword, all, []string{session.ScopeMail, session.ScopePush}},
		{session.KindDevice, store.AuthnUnverified, all, []string{session.ScopeMail, session.ScopePush}},
		// Never more than was granted.
		{session.KindDevice, store.AuthnMailboxPassword, []string{session.ScopeMail}, []string{session.ScopeMail}},
		{session.KindDelegated, store.AuthnDelegated, nil, nil},
		// What nobody has decided yet may do nothing.
		{session.KindDevice, "something new", all, nil},
		{session.KindBrowser, store.AuthnMailboxPassword, all, nil},
		{"something new", store.AuthnMailboxPassword, all, nil},
	} {
		trusted := time.Now()
		sess := store.Session{Kind: tc.kind, Authn: tc.authn, Scopes: tc.granted, TrustedAt: &trusted}
		if got := effectiveScopes(sess); !slices.Equal(got, tc.want) {
			t.Errorf("%s by %s with %v may %v, want %v", tc.kind, tc.authn, tc.granted, got, tc.want)
		}
	}
}

// ---------------------------------------------------------------------------
// The live path: a portal's session through the real authenticator
// ---------------------------------------------------------------------------

// The device routes do not exist yet; the scope that will guard them does. A
// portal's session is refused it, even with a row that says otherwise.
func TestDelegatedCannotManageDevices(t *testing.T) {
	t.Parallel()
	fx := newDelegatedFixture(t, nil)
	sess := fx.session(t, tokenSpec{})
	devices := fx.s.mailboxRoute(route{scope: session.ScopeDevices,
		handler: func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) }})
	try := func(auth func(*http.Request)) *httptest.ResponseRecorder {
		r := httptest.NewRequest(http.MethodGet, "/oauth/sessions", nil)
		r.Host = delegatedHostA
		auth(r)
		w := httptest.NewRecorder()
		devices(w, r)
		return w
	}
	viaPortal := func(r *http.Request) { r.Header.Set("Authorization", "Bearer "+sess.SessionToken) }

	refused := func(what string) {
		t.Helper()
		w := try(viaPortal)
		if w.Code != http.StatusForbidden || problemCode(t, w) != "insufficientScope" ||
			w.Header().Get("WWW-Authenticate") != `Bearer error="insufficient_scope"` {
			t.Errorf("%s: %d %v %s, want 403 insufficientScope", what, w.Code, w.Header(), w.Body)
		}
	}
	refused("a portal's session")
	fx.store.mu.Lock()
	for _, row := range fx.store.sessions {
		if !slices.Equal(row.Scopes, []string{session.ScopeMail}) {
			t.Errorf("minted with %v, want the mail scope alone", row.Scopes)
		}
		row.Scopes = append(row.Scopes, session.ScopeDevices)
	}
	fx.store.mu.Unlock()
	refused("a portal's session whose row grants more")

	if w := try(func(r *http.Request) { r.SetBasicAuth("user@example.com", testPassword) }); w.Code != http.StatusNoContent {
		t.Errorf("the mailbox password: %d %s", w.Code, w.Body)
	}
}

// The mailbox administers the brand; the portal that opened it does not, and is
// answered like anybody who does not.
func TestDelegatedCannotAdministerTheBrand(t *testing.T) {
	t.Parallel()
	var delegated *DelegatedConfig
	fx := newDelegatedFixture(t, func(c *DelegatedConfig) { delegated = c })
	root := t.TempDir()
	d, err := branding.HostDir(root, delegatedHostA)
	if err != nil {
		t.Fatal(err)
	}
	var f branding.File
	if _, err := f.Grant("user@example.com"); err != nil {
		t.Fatal(err)
	}
	if _, err := d.Write(f); err != nil {
		t.Fatal(err)
	}
	s, err := New(Config{Logger: discardLogger(), Delegated: delegated, BrandingDir: root}, fx.s.auth)
	if err != nil {
		t.Fatal(err)
	}
	fx.s = s
	sess := fx.session(t, tokenSpec{})

	r := httptest.NewRequest(http.MethodGet, PathBrandingAdmin, nil)
	r.Host = delegatedHostA
	r.SetBasicAuth("user@example.com", testPassword)
	w := httptest.NewRecorder()
	s.Handler().ServeHTTP(w, r)
	if w.Code != http.StatusOK {
		t.Fatalf("the mailbox is not a brand admin, so this proves nothing: %d %s", w.Code, w.Body)
	}
	checked := 0
	for _, rt := range s.routes() {
		if rt.scope != session.ScopeBrandAdmin {
			continue
		}
		checked++
		path := strings.ReplaceAll(rt.pattern, "{kind}", "logo")
		assertGeneric404(t, fx.do(rt.method, path, "{}", bearer(sess.SessionToken)), rt.method+" "+rt.pattern)
	}
	if checked != 6 {
		t.Errorf("%d brand routes checked, want 6", checked)
	}
}

// Everything below the authenticator can ask the context which session it is
// serving. Basic has none, and neither does a query-string token.
func TestRequestContextNamesTheSession(t *testing.T) {
	t.Parallel()
	fx := newDelegatedFixture(t, nil)
	sess := fx.session(t, tokenSpec{})
	push := mintTestTokensWith(t, fx, sess.SessionToken)
	var seen *session.Info
	h := fx.s.mailboxRoute(route{scope: session.ScopeMail, tokenScope: ScopePush,
		handler: func(_ http.ResponseWriter, r *http.Request) { seen, _ = session.FromContext(r.Context()) }})
	try := func(query string, auth func(*http.Request)) *session.Info {
		t.Helper()
		seen = nil
		r := httptest.NewRequest(http.MethodGet, "/x"+query, nil)
		r.Host = delegatedHostA
		auth(r)
		w := httptest.NewRecorder()
		h(w, r)
		if w.Code != http.StatusOK {
			t.Fatalf("%d %s", w.Code, w.Body)
		}
		return seen
	}
	info := try("", func(r *http.Request) { r.Header.Set("Authorization", "Bearer "+sess.SessionToken) })
	if info == nil {
		t.Fatal("a portal's session is not in the context")
	}
	if info.Kind != session.KindDelegated || info.SessionID == 0 || !strings.HasPrefix(string(info.ID), "ss_") ||
		info.Host != delegatedHostA || !slices.Equal(info.Accounts(), []int64{testAccount().ID}) ||
		!info.HasScope(session.ScopeMail) || info.HasScope(session.ScopeDevices) {
		t.Errorf("info = %+v", info)
	}
	if info := try("", func(r *http.Request) { r.SetBasicAuth("user@example.com", testPassword) }); info != nil {
		t.Errorf("Basic has a session: %+v", info)
	}
	if info := try(tokenQuery(push), func(*http.Request) {}); info != nil {
		t.Errorf("a query-string token has a session: %+v", info)
	}
}

// Each way a portal's session ends leaves its reason, and a renewal keeps the
// host of the sign-in.
func TestDelegatedSessionsRecordHostAndReason(t *testing.T) {
	t.Parallel()
	fx := newDelegatedFixture(t, nil)
	rows := func(reason string) (n int) {
		fx.store.mu.Lock()
		defer fx.store.mu.Unlock()
		for _, row := range fx.store.sessions {
			if row.Host != delegatedHostA {
				t.Errorf("session %d was created on %q, want %q", row.ID, row.Host, delegatedHostA)
			}
			if row.RevokedReason == reason && row.RevokedAt != nil {
				n++
			}
		}
		return n
	}
	first := fx.session(t, tokenSpec{})
	if w := fx.do(http.MethodPost, PathDelegatedRenew, "", bearer(first.SessionToken)); w.Code != http.StatusOK {
		t.Fatalf("renew: %d", w.Code)
	}
	fx.do(http.MethodPost, PathDelegatedLogout, "", bearer(first.SessionToken))
	if n := rows(session.ReasonUserSignedOut); n != 2 {
		t.Errorf("%d sessions signed out, want the first and its renewal", n)
	}
	fx.session(t, tokenSpec{})
	revoke := signToken(t, fx.keys, fx.clock.Now(), tokenSpec{claims: map[string]any{"purpose": purposeRevoke}})
	fx.do(http.MethodPost, PathDelegatedRevoke, exchangeBody(revoke), nil)
	if n := rows(session.ReasonUserSignedOut); n != 3 {
		t.Errorf("%d sessions signed out after the issuer's revocation, want 3", n)
	}
	fx.session(t, tokenSpec{})
	if err := fx.s.RevokeAccountSessions(context.Background(), testAccount().ID, session.ReasonAccountSuspended); err != nil {
		t.Fatal(err)
	}
	if n := rows(session.ReasonAccountSuspended); n != 1 {
		t.Errorf("%d sessions ended by the suspension, want 1", n)
	}
	// What the table holds is no more fit for a log than the token.
	fx.store.mu.Lock()
	defer fx.store.mu.Unlock()
	for hash := range fx.store.sessions {
		if strings.Contains(fx.logs.String(), hex.EncodeToString([]byte(hash))) || strings.Contains(fx.logs.String(), b64([]byte(hash))) {
			t.Error("a token's hash reached the log")
		}
	}
}

// revokingStore ends the session between the moment a renewal is authenticated
// and the moment it is written.
type revokingStore struct {
	*fakeDelegatedStore
	at time.Time
}

func (s *revokingStore) RenewDelegatedSession(ctx context.Context, oldID int64, next store.Session, grace time.Time) (store.Session, error) {
	if _, err := s.RevokeSessions(ctx, store.SessionFilter{AccountID: next.AccountID}, session.ReasonUserSignedOut, false, s.at); err != nil {
		return store.Session{}, err
	}
	return s.fakeDelegatedStore.RenewDelegatedSession(ctx, oldID, next, grace)
}

// M-1, on the wire: the tab whose session was revoked while it renewed is
// signed out like any other revoked one, and holds no new token.
func TestRenewalOfASessionJustRevoked(t *testing.T) {
	t.Parallel()
	fx := newDelegatedFixture(t, nil)
	sess := fx.session(t, tokenSpec{})
	fx.s.delegated.sessions = &revokingStore{fx.store, fx.clock.Now()}
	w := fx.do(http.MethodPost, PathDelegatedRenew, "", bearer(sess.SessionToken))
	if w.Code != http.StatusUnauthorized || strings.Contains(w.Body.String(), "sessionToken") {
		t.Fatalf("renew: %d %s, want 401", w.Code, w.Body)
	}
	fx.store.mu.Lock()
	defer fx.store.mu.Unlock()
	for _, row := range fx.store.sessions {
		if row.RevokedAt == nil {
			t.Errorf("session %d is alive", row.ID)
		}
	}
}

// Signing out ends the renewals of the same sign-in, whichever token says it.
func TestLogoutEndsTheWholeSignIn(t *testing.T) {
	t.Parallel()
	fx := newDelegatedFixture(t, nil)
	first := fx.session(t, tokenSpec{})
	fx.clock.Advance(time.Second)
	other := fx.session(t, tokenSpec{})
	w := fx.do(http.MethodPost, PathDelegatedRenew, "", bearer(first.SessionToken))
	var second sessionResponse
	mustJSON(t, w.Body.Bytes(), &second)
	// The tab never saw the renewal's answer and signs out with the old token.
	fx.do(http.MethodPost, PathDelegatedLogout, "", bearer(first.SessionToken))
	if w := fx.do(http.MethodGet, PathWellKnown, "", bearer(second.SessionToken)); w.Code != http.StatusUnauthorized {
		t.Errorf("the renewed session after signing out: %d, want 401", w.Code)
	}
	if w := fx.do(http.MethodGet, PathWellKnown, "", bearer(other.SessionToken)); w.Code != http.StatusOK {
		t.Errorf("another sign-in: %d, want 200", w.Code)
	}
}

// A mailbox that becomes read-only under a phone: the phone stays signed in,
// keeps its open stream, learns of the change on its next request, reads, and
// may not send. The browsers go as they always did.
func TestReadOnlyUnderADeviceSession(t *testing.T) {
	t.Parallel()
	s := everyMethod(t)
	dir, ok := s.auth.directory.(*fakeDirectory)
	if !ok {
		t.Fatal("not the fake directory")
	}
	// now is the phone as the next request finds it: its session, and the
	// account read anew.
	now := func() *Identity {
		id := phone(store.AuthnMailboxPassword, session.ScopeMail)
		acct, err := dir.GetAccount(context.Background(), id.Account.ID)
		if err != nil {
			t.Fatal(err)
		}
		id.Account = acct
		return id
	}
	using := supportedCapabilities(&s.cfg)
	const submission = `{"accountId":%q,"create":{}}`
	before := now()
	request := httptest.NewRequest(http.MethodGet, "/", nil)
	stateBefore := s.sessionState(request, before)

	portal := caller(session.ScopeMail)
	portal.session = sessionKeyOf(store.Session{Kind: session.KindDelegated, Issuer: "https://id.example.test"})
	phoneStream, webStream, portalStream := s.streams.open(before), s.streams.open(caller(session.ScopeMail)), s.streams.open(portal)
	phoneToken, _, _ := s.tokens.Mint(before.Account.ID, ScopeBlob, before.session)
	webToken, _, _ := s.tokens.Mint(before.Account.ID, ScopeBlob, sessionKey{})

	acct := before.Account
	acct.ReadOnly, acct.UpdatedAt = true, acct.UpdatedAt.Add(time.Second)
	dir.put(acct)
	if err := s.RevokeWebSessions(context.Background(), acct.ID, session.ReasonAdminRevoked); err != nil {
		t.Fatal(err)
	}

	if phoneStream.isClosed() || s.streamOver(context.Background(), phoneStream) != "" {
		t.Error("the phone's stream was closed")
	}
	if !webStream.isClosed() || !portalStream.isClosed() {
		t.Error("a browser's stream stayed open")
	}
	if _, err := s.tokens.Verify(phoneToken, ScopeBlob); err != nil {
		t.Errorf("the phone's token: %v", err)
	}
	if _, err := s.tokens.Verify(webToken, ScopeBlob); err == nil {
		t.Error("a browser's token still works")
	}

	after := now()
	if s.sessionState(request, after) == stateBefore {
		t.Error("the session's state did not change: the phone would not notice")
	}
	obj, err := json.Marshal(s.sessionObject("https://mail.example.test", after))
	if err != nil || !strings.Contains(string(obj), `"isReadOnly":true`) {
		t.Errorf("the session object does not say it is read-only (%v)", err)
	}
	args := fmt.Sprintf(submission, after.AccountID)
	if name, errType := call(t, s, after, using, "EmailSubmission/set", args); name != "error" || errType != "forbidden" {
		t.Errorf("sending: %q %q, want forbidden", name, errType)
	}
	if name, errType := call(t, s, after, using, "Email/get", fmt.Sprintf(`{"accountId":%q,"ids":[]}`, after.AccountID)); name != "Email/get" {
		t.Errorf("reading: %q %q", name, errType)
	}
	// Suspending is another matter.
	if err := s.RevokeAccountSessions(context.Background(), acct.ID, session.ReasonAccountSuspended); err != nil {
		t.Fatal(err)
	}
	if !phoneStream.isClosed() {
		t.Error("a suspension left the phone's stream open")
	}
	if _, err := s.tokens.Verify(phoneToken, ScopeBlob); err == nil {
		t.Error("a suspension left the phone's token working")
	}
}
