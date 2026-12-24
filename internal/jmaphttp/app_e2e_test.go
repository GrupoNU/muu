package jmaphttp

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/http/httptrace"
	"net/netip"
	"os"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/GrupoNU/muu/internal/authn"
	"github.com/GrupoNU/muu/internal/blob"
	"github.com/GrupoNU/muu/internal/crypto"
	"github.com/GrupoNU/muu/internal/jmap"
	"github.com/GrupoNU/muu/internal/jmap/mail"
	"github.com/GrupoNU/muu/internal/oauth"
	"github.com/GrupoNU/muu/internal/session"
	"github.com/GrupoNU/muu/internal/store"
)

// liveMuu is what muud runs, over TLS and a real PostgreSQL, except Dovecot and
// Mailcow. It requires MUU_TEST_DATABASE_URL.
type liveMuu struct {
	t        *testing.T
	st       *store.Store
	acct     store.Account
	keyring  *crypto.Keyring
	srv      *Server
	ts       *httptest.Server
	notifier *fakeNotifier
	counter  *oauthCounter
}

func newLiveMuu(t *testing.T) *liveMuu {
	t.Helper()
	dsn := os.Getenv("MUU_TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("MUU_TEST_DATABASE_URL is not set")
	}
	ctx := context.Background()
	db, err := sql.Open("pgx", dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()
	if err := store.Migrate(ctx, db); err != nil {
		t.Fatal(err)
	}
	st, err := store.Open(ctx, store.Config{DSN: dsn, MaxConns: 8, AnalyticMaxConns: 2})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(st.Close)
	acct, err := st.CreateAccount(ctx, store.Account{
		Email: fmt.Sprintf("app-%d@example.test", time.Now().UnixNano()), IMAPHost: "dovecot.internal", IMAPPort: 143,
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.DeleteAccount(context.Background(), acct.ID, time.Now()) })
	blobs, err := blob.New(blob.Config{Root: t.TempDir(), Pool: st.Pool()})
	if err != nil {
		t.Fatal(err)
	}
	deliver(t, st, blobs, acct.ID)

	k, err := crypto.NewKey(1, bytes.Repeat([]byte{7}, crypto.KeySize))
	if err != nil {
		t.Fatal(err)
	}
	keyring, err := crypto.NewKeyring(k)
	if err != nil {
		t.Fatal(err)
	}
	var events []string
	auth, err := NewAuthenticator(AuthConfig{
		Validator: &scriptedDovecot{events: &events}, Directory: st, Logger: discardLogger(),
		PerIPFailureBudget: DefaultPerIPFailureBudget, Classifier: &fakeClassifier{c: byPassword},
	})
	if err != nil {
		t.Fatal(err)
	}
	deps, err := mail.NewDeps(st, blobs, jmap.DefaultLimits())
	if err != nil {
		t.Fatal(err)
	}
	notifier, counter := newFakeNotifier(), &oauthCounter{}
	srv, err := New(Config{
		Logger: discardLogger(), Blobs: deps.Blobs, Notifier: notifier, State: deps.State, Sessions: st,
		TrustedProxies: []netip.Prefix{netip.MustParsePrefix("127.0.0.0/8")},
		OAuth: &OAuthConfig{
			Store: st, Sealer: keyring, ClientKey: bytes.Repeat([]byte{1}, 32), TransactionKey: bytes.Repeat([]byte{2}, 32),
			Recorder: counter, Hosts: []string{oaHost}, ownSchemes: []string{"com.example.muu"},
			Pairing: true, PairingAudit: st,
			Classifier: &fakeExaminer{events: &events, ev: authn.Evidence{Classification: authn.Classification{Kind: authn.MailboxPassword}}},
		},
	}, auth)
	if err != nil {
		t.Fatal(err)
	}
	mail.RegisterGetMethods(srv.Registry(), deps)
	mail.RegisterQueryMethods(srv.Registry(), deps)
	ts := httptest.NewTLSServer(srv.Handler())
	t.Cleanup(ts.Close)
	return &liveMuu{t: t, st: st, acct: acct, keyring: keyring, srv: srv, ts: ts, notifier: notifier, counter: counter}
}

// The whole of it, the way an app goes through it: over TLS, against a real
// PostgreSQL, with everything muud runs except Dovecot and Mailcow
// (docs/specs/L2-device-sessions.md §11, S3: "una app ingresa").
//
// It reads the mailbox, keeps a stream open, and finds out that it was signed
// out. Requires MUU_TEST_DATABASE_URL.
func TestAnAppSignsInAndReadsItsMail(t *testing.T) {
	live := newLiveMuu(t)
	ctx := context.Background()
	st, acct, keyring, srv, ts, notifier := live.st, live.acct, live.keyring, live.srv, live.ts, live.notifier
	app := newTestApp(t, clientOf(t, ts), oaIssuer, time.Now)
	app.signIn(acct.Email, oaRight)
	if app.tokens.Login != acct.Email || app.tokens.Limited {
		t.Errorf("%+v", app.tokens)
	}

	// The addresses to use come from the session object, not from the app.
	got := app.call(http.MethodGet, app.tokens.JMAP, "")
	if got.status != http.StatusOK {
		t.Fatalf("the session: %d %s", got.status, got.body)
	}
	var obj struct {
		APIURL          string            `json:"apiUrl"`
		DownloadURL     string            `json:"downloadUrl"`
		EventSourceURL  string            `json:"eventSourceUrl"`
		PrimaryAccounts map[string]string `json:"primaryAccounts"`
	}
	mustJSON(t, got.body, &obj)
	accountID := obj.PrimaryAccounts[jmap.CapMail]

	got = app.call(http.MethodPost, obj.APIURL, fmt.Sprintf(`{"using":["urn:ietf:params:jmap:core","urn:ietf:params:jmap:mail"],"methodCalls":[
		["Email/query",{"accountId":%[1]q,"filter":{"text":"presupuesto"}},"q"],
		["Email/get",{"accountId":%[1]q,"#ids":{"resultOf":"q","name":"Email/query","path":"/ids"},"properties":["subject","blobId"]},"g"]]}`, accountID))
	if got.status != http.StatusOK || !strings.Contains(string(got.body), "El presupuesto de diciembre") {
		t.Fatalf("the mail: %d %s", got.status, got.body)
	}
	_, blobID, _ := strings.Cut(string(got.body), `"blobId":"`)
	blobID, _, _ = strings.Cut(blobID, `"`)
	target := strings.NewReplacer("{accountId}", accountID, "{blobId}", blobID, "{name}", "caf%C3%A9.eml", "{type}", "message%2Frfc822").Replace(obj.DownloadURL)
	if got := app.call(http.MethodGet, target, ""); got.status != http.StatusOK || !strings.Contains(string(got.body), "el presupuesto del mes") {
		t.Errorf("downloading: %d %s", got.status, got.body)
	}

	// The stream, with a header like any other request.
	r := app.request(http.MethodGet, strings.NewReplacer("{types}", "*", "{closeafter}", "no", "{ping}", "0").Replace(obj.EventSourceURL), "", nil)
	app.prove(r)
	stream := openLive(t, app.http, r, "the app's")
	notifier.notify(acct.ID)
	stream.wantEvent(t)

	// Signed out from elsewhere: the stream ends, and the next request says why.
	if err := srv.RevokeAccountSessions(ctx, acct.ID, session.ReasonAccountSuspended); err != nil {
		t.Fatal(err)
	}
	stream.wantClosed(t)
	got = app.call(http.MethodGet, app.tokens.JMAP, "")
	wantDenied(t, "after the revocation", got, http.StatusUnauthorized, "sessionRevoked")
	if m := got.json(t); m["reason"] != "account_suspended" || m["wipe"] != false {
		t.Errorf("%s", got.body)
	}

	// What it left behind: no token in the clear, and the key of the refresh
	// tokens opens only for its own session.
	var sealed []byte
	if err := st.Pool().QueryRow(ctx, `SELECT rt_key_sealed FROM sessions WHERE public_id = $1`, app.tokens.DeviceID).Scan(&sealed); err != nil {
		t.Fatal(err)
	}
	if _, err := keyring.Open(sealed, crypto.SessionAAD("dv_another")); err == nil {
		t.Error("the key opens for another session")
	}
	if key, err := keyring.Open(sealed, crypto.SessionAAD(app.tokens.DeviceID)); err != nil || len(key) != 32 {
		t.Errorf("the key does not open: %v", err)
	}
}

// deliver puts one message in the mailbox, as the sync engine would.
func deliver(t *testing.T, st *store.Store, blobs *blob.Store, accountID int64) {
	t.Helper()
	ctx := context.Background()
	inbox, err := st.UpsertMailbox(ctx, store.Mailbox{
		AccountID: accountID, Name: "INBOX", Delimiter: "/", Role: store.RoleInbox, Subscribed: true, Selectable: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	raw := "From: bob@example.test\r\nTo: ana@example.test\r\nSubject: El presupuesto de diciembre\r\n" +
		"Message-ID: <e2e@example.test>\r\n\r\nel presupuesto del mes\r\n"
	h, size, err := blobs.Put(ctx, strings.NewReader(raw))
	if err != nil {
		t.Fatal(err)
	}
	ids, err := st.InsertMessages(ctx, []store.NewMessage{{
		Message: store.Message{
			AccountID: accountID, RawSHA256: h.Bytes(), RawSize: size, MessageID: "e2e@example.test",
			Subject: "El presupuesto de diciembre", FromAddr: "bob@example.test", BodyText: "el presupuesto del mes",
			ParseStatus: store.ParseOK, Parser: "go-message", ParserVersion: 1,
		},
		State: store.MessageState{AccountID: accountID, MailboxID: inbox.ID, UID: 1, UIDValidity: 1},
	}})
	if err != nil {
		t.Fatal(err)
	}
	if err := blobs.AddRefTx(ctx, h, accountID, blob.OwnerMessage, ids[0]); err != nil {
		t.Fatal(err)
	}
}

// S9, over TLS and against a real PostgreSQL: the webmail shows a code, the phone gets
// in with it, and from the same screen it is signed out with its mail erased.
func TestAnAppIsPairedAndErased(t *testing.T) {
	live := newLiveMuu(t)
	client := clientOf(t, live.ts)
	app := newTestApp(t, client, oaIssuer, time.Now)
	app.discover()
	app.register()
	web := func(method, path, body string, into any) int {
		t.Helper()
		r := app.request(method, oaIssuer+path, "application/json", strings.NewReader(body))
		r.SetBasicAuth(live.acct.Email, oaRight)
		r.Header.Set("Origin", oaIssuer)
		r.Header.Set("Sec-Fetch-Site", "same-origin")
		got := app.send(r)
		if into != nil {
			mustJSON(t, got.body, into)
		}
		return got.status
	}

	var shown shownPairing
	if status := web(http.MethodPost, oauth.PathPairing, "{}", &shown); status != http.StatusCreated {
		t.Fatalf("no code: %d", status)
	}
	number, _ := app.scan(shown.QR)
	wantRefusal(t, "before the number", app.askToBeLetIn(), http.StatusBadRequest, "authorization_pending", "")
	var p pairingJSON
	web(http.MethodPost, oauth.PathPairing+"/"+shown.ID+"/approve", `{"matchCode":"`+number+`"}`, &p)
	if p.State != oauth.PairingApproved {
		t.Fatalf("%+v", p)
	}
	got := app.askToBeLetIn()
	if got.status != http.StatusOK {
		t.Fatalf("%d %s", got.status, got.body)
	}
	app.keep(got)
	wantServed(t, "in use", app.get(PathWellKnown))
	wantServed(t, "and refreshed", app.refresh())

	var list devicesJSON
	web(http.MethodGet, PathDevices, "", &list)
	if len(list.Sessions) != 1 || list.Sessions[0].ID != app.tokens.DeviceID || list.Sessions[0].Authn != store.AuthnPairing || list.Sessions[0].Limited || !list.CanPair {
		t.Errorf("%+v", list)
	}
	// Closed by a new password first, and told to erase afterwards.
	ctx := context.Background()
	if _, err := live.st.EndDevices(ctx, store.DeviceFilter{AccountID: live.acct.ID}, session.ReasonPasswordChanged, false, "muud", time.Now()); err != nil {
		t.Fatal(err)
	}
	if m := app.refresh().json(t); m["muu_wipe"] != false {
		t.Errorf("%v", m)
	}
	if status := web(http.MethodPost, closing(app.tokens.DeviceID), `{"wipe":true}`, nil); status != http.StatusNoContent {
		t.Errorf("the order: %d", status)
	}
	if m := app.get(PathWellKnown).json(t); m["wipe"] != true || m["reason"] != session.ReasonPasswordChanged {
		t.Errorf("%v", m)
	}
	web(http.MethodGet, PathDevices, "", &list)
	if list.Sessions[0].WipeSignaledAt == nil {
		t.Error("nobody wrote down that it was told")
	}
}

// S4, AC 1, on a network that loses answers: the connection is cut once muud has
// answered and before the app has read any of it. muud did everything; the app
// knows nothing.
func TestAnAppOnABadNetwork(t *testing.T) {
	live := newLiveMuu(t)
	network := &lossyNetwork{}
	client := clientOf(t, live.ts)
	network.install(t, client)
	app := newTestApp(t, client, oaIssuer, time.Now)
	app.signIn(live.acct.Email, oaRight)
	wantServed(t, "signed in", app.get(PathWellKnown))

	generation := func() (g int, confirmed bool) {
		t.Helper()
		if err := live.st.Pool().QueryRow(context.Background(), `SELECT rt_gen, rt_confirmed FROM sessions WHERE public_id = $1`,
			app.tokens.DeviceID).Scan(&g, &confirmed); err != nil {
			t.Fatal(err)
		}
		return g, confirmed
	}
	lose := func() {
		t.Helper()
		r := app.request(http.MethodPost, oaIssuer+oauth.PathToken, "application/x-www-form-urlencoded", strings.NewReader(app.refreshForm().Encode()))
		r.Header.Set("DPoP", app.tokenProof())
		if resp, err := client.Do(network.loseAnswer(r)); err == nil {
			_ = resp.Body.Close()
			t.Fatalf("an answer arrived: %d", resp.StatusCode)
		}
	}

	lose()
	if g, confirmed := generation(); g != 1 || confirmed {
		t.Fatalf("muud is at generation %d, confirmed %t: the answer was not lost after the work", g, confirmed)
	}
	// The app goes on with what it has, then comes back; twice more in vain.
	wantServed(t, "the old access token", app.get(PathWellKnown))
	lose()
	lose()
	old := app.tokens
	wantServed(t, "the refresh, at last", app.refresh())
	if app.tokens.Refresh == old.Refresh || app.tokens.Access == old.Access {
		t.Error("the app got what it had")
	}
	if g, _ := generation(); g != 1 {
		t.Errorf("generation %d: one refresh is one generation, however many times it was asked", g)
	}
	wantServed(t, "the new access token", app.get(PathWellKnown))
	if g, confirmed := generation(); g != 1 || !confirmed {
		t.Errorf("generation %d, confirmed %t", g, confirmed)
	}

	// Two in a row, one that arrives, two in a row: a bad network and no thief.
	for i := range 6 {
		if i%3 != 0 {
			lose()
		}
		wantServed(t, "refreshing", app.refresh())
		wantServed(t, "and going on", app.get(PathWellKnown))
	}
	if len(live.counter.reuses) != 0 {
		t.Errorf("taken for a thief: %v", live.counter.reuses)
	}

	// Backup restored: an old token, with the key.
	restored := app.thief()
	restored.tokens = old
	wantRefusal(t, "from a backup", restored.refresh(), http.StatusBadRequest, "invalid_grant", "refresh_reuse")
	wantDenied(t, "the session", app.get(PathWellKnown), http.StatusUnauthorized, "sessionRevoked")
}

// S4, AC 2: an app that refreshes several times at once, which it should not
// (spec §5.20-1), ends with one session and one refresh token.
func TestAnAppThatRefreshesTwiceAtOnce(t *testing.T) {
	live := newLiveMuu(t)
	app := newTestApp(t, clientOf(t, live.ts), oaIssuer, time.Now)
	app.signIn(live.acct.Email, oaRight)
	wantServed(t, "signed in", app.get(PathWellKnown))
	const n = 5
	for round := range 2 {
		live.counter.tokens = nil
		copies := make([]*testApp, n)
		start := make(chan struct{})
		var wg sync.WaitGroup
		for i := range copies {
			copies[i] = app.thief()
			r := app.request(http.MethodPost, oaIssuer+oauth.PathToken, "application/x-www-form-urlencoded", strings.NewReader(app.refreshForm().Encode()))
			r.Header.Set("DPoP", app.tokenProof())
			wg.Go(func() {
				<-start
				resp, err := app.http.Do(r)
				if err != nil {
					t.Error(err)
					return
				}
				defer func() { _ = resp.Body.Close() }()
				if err := json.NewDecoder(resp.Body).Decode(&copies[i].tokens); err != nil || resp.StatusCode != http.StatusOK {
					t.Errorf("%d %v", resp.StatusCode, err)
				}
			})
		}
		close(start)
		wg.Wait()
		good := -1
		for i, c := range copies {
			if c.tokens.Refresh != copies[0].tokens.Refresh || c.tokens.Refresh == app.tokens.Refresh {
				t.Fatal("not one new refresh token for all")
			}
			if c.get(PathWellKnown).status == http.StatusOK {
				if good >= 0 {
					t.Error("two of the new access tokens work")
				}
				good = i
			}
		}
		if good < 0 {
			t.Fatal("none of the new access tokens works")
		}
		slices.Sort(live.counter.tokens)
		if want := []string{"refresh/ok", "refresh/retry", "refresh/retry", "refresh/retry", "refresh/retry"}; !slices.Equal(live.counter.tokens, want) {
			t.Errorf("round %d: counted %v", round, live.counter.tokens)
		}
		app = copies[good]
	}
	wantServed(t, "the session goes on", app.refresh())
}

// lossyNetwork cuts the connection of one request when its answer begins to
// arrive.
type lossyNetwork struct{ cut atomic.Bool }

type lossyConn struct {
	net.Conn
	network *lossyNetwork
}

func (n *lossyNetwork) install(t *testing.T, client *http.Client) {
	t.Helper()
	tr, ok := client.Transport.(*http.Transport)
	if !ok {
		t.Fatalf("%T", client.Transport)
	}
	tr.ForceAttemptHTTP2 = false
	dial := tr.DialContext
	tr.DialContext = func(ctx context.Context, network, address string) (net.Conn, error) {
		c, err := dial(ctx, network, address)
		return &lossyConn{c, n}, err
	}
}

// loseAnswer arranges for the answer of r to be lost, and only that: the request
// has left whole before the cut can happen.
func (n *lossyNetwork) loseAnswer(r *http.Request) *http.Request {
	return r.WithContext(httptrace.WithClientTrace(r.Context(), &httptrace.ClientTrace{
		WroteRequest: func(httptrace.WroteRequestInfo) { n.cut.Store(true) },
	}))
}

func (c *lossyConn) Read(p []byte) (int, error) {
	n, err := c.Conn.Read(p)
	if n > 0 && c.network.cut.CompareAndSwap(true, false) {
		_ = c.Close()
		return 0, io.ErrUnexpectedEOF
	}
	return n, err
}
