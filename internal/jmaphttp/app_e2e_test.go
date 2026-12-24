package jmaphttp

import (
	"bytes"
	"context"
	"database/sql"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/GrupoNU/muu/internal/authn"
	"github.com/GrupoNU/muu/internal/blob"
	"github.com/GrupoNU/muu/internal/crypto"
	"github.com/GrupoNU/muu/internal/jmap"
	"github.com/GrupoNU/muu/internal/jmap/mail"
	"github.com/GrupoNU/muu/internal/session"
	"github.com/GrupoNU/muu/internal/store"
)

// The whole of it, the way an app goes through it: over TLS, against a real
// PostgreSQL, with everything muud runs except Dovecot and Mailcow
// (docs/specs/L2-device-sessions.md §11, S3: "una app ingresa").
//
// It reads the mailbox, keeps a stream open, and finds out that it was signed
// out. Requires MUU_TEST_DATABASE_URL.
func TestAnAppSignsInAndReadsItsMail(t *testing.T) {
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
		PerIPFailureBudget: DefaultPerIPFailureBudget,
	})
	if err != nil {
		t.Fatal(err)
	}
	deps, err := mail.NewDeps(st, blobs, jmap.DefaultLimits())
	if err != nil {
		t.Fatal(err)
	}
	notifier := newFakeNotifier()
	srv, err := New(Config{
		Logger: discardLogger(), Blobs: deps.Blobs, Notifier: notifier, State: deps.State, Sessions: st,
		TrustedProxies: []netip.Prefix{netip.MustParsePrefix("127.0.0.0/8")},
		OAuth: &OAuthConfig{
			Store: st, Sealer: keyring, ClientKey: bytes.Repeat([]byte{1}, 32), TransactionKey: bytes.Repeat([]byte{2}, 32),
			Hosts: []string{oaHost}, ownSchemes: []string{"com.example.muu"},
			Classifier: &fakeExaminer{events: &events, ev: authn.Evidence{Classification: authn.Classification{Kind: authn.MailboxPassword}}},
		},
	}, auth)
	if err != nil {
		t.Fatal(err)
	}
	mail.RegisterGetMethods(srv.Registry(), deps)
	mail.RegisterQueryMethods(srv.Registry(), deps)
	ts := httptest.NewTLSServer(srv.Handler())
	defer ts.Close()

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
