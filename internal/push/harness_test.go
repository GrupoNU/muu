package push

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"database/sql"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"os"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	_ "github.com/jackc/pgx/v5/stdlib" // the migrator's driver

	"github.com/GrupoNU/muu/internal/blob"
	"github.com/GrupoNU/muu/internal/crypto"
	"github.com/GrupoNU/muu/internal/jmap"
	"github.com/GrupoNU/muu/internal/jmap/mail"
	"github.com/GrupoNU/muu/internal/session"
	"github.com/GrupoNU/muu/internal/store"
	"github.com/GrupoNU/muu/internal/webpush"
	"github.com/GrupoNU/muu/internal/webpush/webpushtest"
)

const (
	testDBEnv = "MUU_TEST_DATABASE_URL"
	// serviceHost is where the push service of these tests lives. The lookup is
	// faked: it is this machine.
	serviceHost = "relay.example.test"
)

func openStore(t *testing.T) *store.Store {
	t.Helper()
	dsn := os.Getenv(testDBEnv)
	if dsn == "" {
		t.Skipf("%s is not set; start a dev database with `make db-up` to run the push tests", testDBEnv)
	}
	db, err := sql.Open("pgx", dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()
	if err := store.Migrate(t.Context(), db); err != nil {
		t.Fatal(err)
	}
	st, err := store.Open(context.Background(), store.Config{DSN: dsn, MaxConns: 10, AnalyticMaxConns: 2})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(st.Close)
	// The queue is the installation's, not an account's.
	if _, err := st.Pool().Exec(t.Context(), `TRUNCATE push_candidates, push_subscriptions, push_vapid_keys CASCADE`); err != nil {
		t.Fatal(err)
	}
	return st
}

func testKeyring(t *testing.T, id crypto.KeyID) *crypto.Keyring {
	t.Helper()
	material, err := crypto.GenerateKey()
	if err != nil {
		t.Fatal(err)
	}
	key, err := crypto.NewKey(id, material)
	if err != nil {
		t.Fatal(err)
	}
	ring, err := crypto.NewKeyring(key)
	if err != nil {
		t.Fatal(err)
	}
	return ring
}

// clock is the time of the service under test.
type clock struct {
	mu sync.Mutex
	t  time.Time
}

func (c *clock) now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.t
}

func (c *clock) advance(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.t = c.t.Add(d)
}

// syncBuffer is a log that is written and read at once.
type syncBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (b *syncBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.b.Write(p)
}

func (b *syncBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.b.String()
}

// pushService is an RFC 8030 push service that remembers what it was sent.
type pushService struct {
	*httptest.Server
	mu   sync.Mutex
	got  []received
	next func(received) (status int, header map[string]string, body string)
}

type received struct {
	path   string
	header http.Header
	body   []byte
}

func newPushService(t *testing.T) *pushService {
	t.Helper()
	return newPushServiceAt(t, "127.0.0.1:0")
}

func newPushServiceAt(t *testing.T, address string) *pushService {
	t.Helper()
	p := &pushService{}
	ln, err := (&net.ListenConfig{}).Listen(t.Context(), "tcp", address)
	if err != nil {
		t.Fatal(err)
	}
	p.Server = httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		got := received{r.URL.Path, r.Header.Clone(), body}
		p.mu.Lock()
		p.got = append(p.got, got)
		next := p.next
		p.mu.Unlock()
		status, header, text := http.StatusCreated, map[string]string(nil), ""
		if next != nil {
			status, header, text = next(got)
		}
		for k, v := range header {
			w.Header().Set(k, v)
		}
		w.WriteHeader(status)
		_, _ = io.WriteString(w, text)
	}))
	_ = p.Listener.Close()
	p.Listener = ln
	p.StartTLS()
	t.Cleanup(p.Close)
	return p
}

func (p *pushService) answer(next func(received) (int, map[string]string, string)) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.next = next
}

func (p *pushService) status(code int) {
	p.answer(func(received) (int, map[string]string, string) { return code, nil, "" })
}

// take returns what arrived since the last call.
func (p *pushService) take() []received {
	p.mu.Lock()
	defer p.mu.Unlock()
	out := p.got
	p.got = nil
	return out
}

func (p *pushService) port() string {
	u, err := url.Parse(p.URL)
	if err != nil {
		panic(err)
	}
	return u.Port()
}

// rig is the service with everything around it, and no loop running: a test
// starts each round.
type rig struct {
	t         *testing.T
	st        *store.Store
	svc       *Service
	push      *pushService
	keyring   *crypto.Keyring
	clock     *clock
	log       *syncBuffer
	account   store.Account
	inbox     store.Mailbox
	directory store.SessionDirectory
	engine    *jmap.Engine
	uid       int64
	recorder  recorder
	passSize  int // of the next deliveries; 0 is one
	inDoubt   bool
}

// recorder is a Recorder that remembers each call as its words.
type recorder struct {
	mu  sync.Mutex
	got map[string]int
}

func (r *recorder) note(words ...string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.got == nil {
		r.got = map[string]int{}
	}
	r.got[strings.Join(words, " ")]++
}

func (r *recorder) CandidateError()                       { r.note("candidate error") }
func (r *recorder) Sent(class, service, result string)    { r.note("sent", class, service, result) }
func (r *recorder) Latency(class string, _ time.Duration) { r.note("latency", class) }
func (r *recorder) Suppressed(reason string)              { r.note("suppressed", reason) }
func (r *recorder) Dropped(reason string)                 { r.note("dropped", reason) }
func (r *recorder) Verified(result string)                { r.note("verified", result) }
func (r *recorder) Destroyed(reason string)               { r.note("destroyed", reason) }

// take returns what was recorded since the last time.
func (r *recorder) take() map[string]int {
	r.mu.Lock()
	defer r.mu.Unlock()
	out := r.got
	r.got = nil
	return out
}

func newRig(t *testing.T, change ...func(*Options)) *rig {
	t.Helper()
	r := &rig{t: t, st: openStore(t), push: newPushService(t), keyring: testKeyring(t, 1), log: &syncBuffer{},
		clock: &clock{t: time.Now().UTC().Truncate(time.Microsecond)}}
	r.account = r.newAccount("one")
	r.inbox = r.mailbox(r.account, "INBOX", store.RoleInbox)
	r.svc = r.service(change...)
	return r
}

// service builds one over the rig's store, as a restarted daemon would.
func (r *rig) service(change ...func(*Options)) *Service {
	r.t.Helper()
	blobs, err := blob.New(blob.Config{Root: r.t.TempDir(), Pool: r.st.Pool()})
	if err != nil {
		r.t.Fatal(err)
	}
	adapter, err := mail.NewAdapter(r.st, blobs)
	if err != nil {
		r.t.Fatal(err)
	}
	allow, err := ParseAllow("test=" + serviceHost + ":" + r.push.port() + ";private")
	if err != nil {
		r.t.Fatal(err)
	}
	r.directory = store.SessionDirectory{Store: r.st, Now: r.clock.now}
	opts := Options{
		Store: r.st, Keyring: r.keyring, Sessions: r.directory, Mail: adapter,
		Allow: allow, Content: ContentSummary, AlertTTL: 48 * time.Hour, SilentTTL: 24 * time.Hour, SilentInterval: 5 * time.Minute, CatchUpMaxAge: 24 * time.Hour, FreshWindow: 10 * time.Minute, BulkThreshold: 20,
		SendTimeout: 5 * time.Second, DeadAfter: 720 * time.Hour, Workers: 4, MaxPerAccount: 40,
		Logger:        slog.New(slog.NewJSONHandler(r.log, &slog.HandlerOptions{Level: slog.LevelDebug})),
		Recorder:      &r.recorder,
		Now:           r.clock.now,
		ClockDoubtful: func() bool { return r.inDoubt },
		lookup:        thisMachine,
	}
	for _, f := range change {
		f(&opts)
	}
	svc, err := New(r.t.Context(), opts)
	if err != nil {
		r.t.Fatal(err)
	}
	trust(r.t, svc, r.push.Server)
	registry := jmap.NewRegistry()
	svc.Register(registry, jmap.DefaultLimits())
	r.engine = jmap.NewEngine(registry, jmap.DefaultLimits(), []string{jmap.CapCore, jmap.CapPush}, opts.Logger)
	return svc
}

func thisMachine(context.Context, string) ([]netip.Addr, error) {
	return []netip.Addr{netip.MustParseAddr("127.0.0.1")}, nil
}

// trust makes the service accept a test server's certificate, which httptest
// issues for example.com.
func trust(t *testing.T, svc *Service, server *httptest.Server) {
	t.Helper()
	transport, ok := svc.client.Transport.(*http.Transport)
	if !ok {
		t.Fatal("unexpected transport")
	}
	roots := x509.NewCertPool()
	roots.AddCert(server.Certificate())
	transport.TLSClientConfig = &tls.Config{MinVersion: tls.VersionTLS12, RootCAs: roots, ServerName: "example.com"}
}

func (r *rig) newAccount(name string) store.Account {
	r.t.Helper()
	acct, err := r.st.CreateAccount(context.Background(), store.Account{
		Email: fmt.Sprintf("push-%s-%d@example.test", name, time.Now().UnixNano()), IMAPHost: "dovecot.internal", IMAPPort: 143})
	if err != nil {
		r.t.Fatal(err)
	}
	r.t.Cleanup(func() { _ = r.st.DeleteAccount(context.Background(), acct.ID, time.Now()) })
	return acct
}

func (r *rig) mailbox(acct store.Account, name string, role store.MailboxRole) store.Mailbox {
	r.t.Helper()
	mb, err := r.st.UpsertMailbox(context.Background(), store.Mailbox{
		AccountID: acct.ID, Name: name, Role: role, Subscribed: true, Selectable: true})
	if err != nil {
		r.t.Fatal(err)
	}
	return mb
}

func (r *rig) exec(query string, args ...any) {
	r.t.Helper()
	if _, err := r.st.Pool().Exec(context.Background(), query, args...); err != nil {
		r.t.Fatalf("%s: %v", query, err)
	}
}

func (r *rig) count(query string, args ...any) (n int) {
	r.t.Helper()
	if err := r.st.Pool().QueryRow(context.Background(), query, args...).Scan(&n); err != nil {
		r.t.Fatalf("%s: %v", query, err)
	}
	return n
}

// phone is a signed-in device. Most tests need many, on a clock of their own, and
// write the session as the token exchange does. The one that goes all the way
// (endtoend_test.go) signs an app in instead.
type phone struct {
	r         *rig
	sessionID int64
	info      *session.Info
	keys      *webpushtest.Receiver
	app       *realApp // or nil
}

func (r *rig) phone() *phone { return r.phoneOf(r.account) }

func (r *rig) phoneOf(acct store.Account) *phone {
	r.t.Helper()
	p := &phone{r: r, keys: webpushtest.NewReceiver()}
	scopes := []string{session.ScopeMail, session.ScopePush}
	secret := make([]byte, 32)
	copy(secret, fmt.Sprint(time.Now().UnixNano()))
	if err := r.st.Pool().QueryRow(context.Background(), `
		INSERT INTO sessions (public_id, kind, authn, token_hash, account_id, host, scopes,
		    created_at, expires_at, idle_expires_at, rt_key_sealed, dpop_jkt, client_hash, device_platform)
		VALUES ('dv_' || encode($1, 'hex'), 'device', 'mailbox_password', $1, $2, 'mail.example.test',
		    $3, $4, $4, $4::timestamptz + interval '90 days', $1, 'jkt', $1, 'ios')
		RETURNING id`, secret, acct.ID, scopes, r.clock.now()).Scan(&p.sessionID); err != nil {
		r.t.Fatalf("inserting a device session: %v", err)
	}
	info := session.Info{ID: "dv_test", SessionID: p.sessionID, Kind: session.KindDevice,
		PrincipalAccountID: acct.ID, Host: "mail.example.test"}.WithScopes(scopes...)
	p.info = &info
	return p
}

// living subscribes a phone of another account, whose notifications the service
// goes on taking: each call of the result is one it took now.
func (r *rig) living() (takes func()) {
	r.t.Helper()
	acct := r.newAccount("living")
	p := r.phoneOf(acct)
	p.subscribed(r.endpoint("living"), func(o map[string]any) {
		cfg, _ := dig(o, "emailPush", jmap.EncodeAccountID(acct.ID)).(map[string]any)
		cfg["filter"] = nil
	})
	return func() {
		r.exec(`UPDATE push_subscriptions SET last_success_at = $2 WHERE session_id = $1`, p.sessionID, r.clock.now())
	}
}

// call makes one JMAP call as the phone and returns its arguments, or those of
// the error.
func (p *phone) call(method string, args any) map[string]any {
	p.r.t.Helper()
	if p.app != nil {
		body := marshal(map[string]any{"using": []string{jmap.CapCore, jmap.CapPush}, "methodCalls": []any{[]any{method, args, "c1"}}})
		answers, _ := p.app.call(http.MethodPost, p.app.api, string(body), http.StatusOK)["methodResponses"].([]any)
		if len(answers) != 1 {
			p.r.t.Fatalf("%d answers to one call", len(answers))
		}
		call, _ := answers[0].([]any)
		out, _ := call[1].(map[string]any)
		return out
	}
	return p.r.callAs(session.NewContext(context.Background(), p.info), method, args)
}

func (r *rig) callAs(ctx context.Context, method string, args any) map[string]any {
	r.t.Helper()
	body, err := json.Marshal(map[string]any{"using": []string{jmap.CapCore, jmap.CapPush},
		"methodCalls": []any{[]any{method, args, "c1"}}})
	if err != nil {
		r.t.Fatal(err)
	}
	caller := r.account
	if info, ok := session.FromContext(ctx); ok && info.PrincipalAccountID != caller.ID {
		if caller, err = r.st.GetAccount(ctx, info.PrincipalAccountID); err != nil {
			r.t.Fatal(err)
		}
	}
	ctx = jmap.WithCaller(ctx, jmap.Caller{AccountID: caller.ID, Email: caller.Email})
	resp, rerr := r.engine.Process(ctx, body, "state")
	if rerr != nil {
		r.t.Fatal(rerr)
	}
	var out map[string]any
	if err := json.Unmarshal(resp.MethodResponses[0].Args, &out); err != nil {
		r.t.Fatal(err)
	}
	return out
}

func (r *rig) endpoint(name string) string {
	return "https://" + serviceHost + ":" + r.push.port() + "/p/v1/" + name
}

// wanted is a create object that asks for the inbox of the rig's account.
func (p *phone) wanted(endpoint string) map[string]any {
	acct := jmap.EncodeAccountID(p.info.PrincipalAccountID)
	return map[string]any{
		"deviceClientId": "phone",
		"url":            endpoint,
		"keys":           map[string]any{"p256dh": p.keys.P256DH(), "auth": p.keys.Auth()},
		"types":          []string{},
		"emailPush": map[string]any{acct: map[string]any{
			"filter":     map[string]any{"inMailbox": mail.EncodeMailboxID(p.r.inbox.ID)},
			"properties": []string{"id", "threadId", "mailboxIds", "receivedAt", "from", "subject"},
			"urgency":    "high",
		}},
	}
}

func (p *phone) create(object map[string]any) (created, refused map[string]any) {
	p.r.t.Helper()
	out := p.call("PushSubscription/set", map[string]any{"create": map[string]any{"s1": object}})
	created, _ = dig(out, "created", "s1").(map[string]any)
	refused, _ = dig(out, "notCreated", "s1").(map[string]any)
	return created, refused
}

func (p *phone) update(id string, patch map[string]any) (refused map[string]any) {
	p.r.t.Helper()
	out := p.call("PushSubscription/set", map[string]any{"update": map[string]any{id: patch}})
	if updated, _ := out["updated"].(map[string]any); updated != nil {
		if _, ok := updated[id]; ok {
			return nil
		}
	}
	refused, _ = dig(out, "notUpdated", id).(map[string]any)
	if refused == nil {
		p.r.t.Fatalf("neither updated nor refused: %v", out)
	}
	return refused
}

func (p *phone) states() (out []string) {
	p.r.t.Helper()
	list, _ := p.call("PushSubscription/get", map[string]any{"ids": nil})["list"].([]any)
	for _, v := range list {
		out = append(out, fmt.Sprint(dig(v, "muu:state")))
	}
	return out
}

// dig walks nested objects.
func dig(v any, path ...string) any {
	for _, key := range path {
		m, _ := v.(map[string]any)
		v = m[key]
	}
	return v
}

// read decrypts what the service was sent.
func (p *phone) read(got received) map[string]any {
	p.r.t.Helper()
	if len(got.body) != webpush.BodySize {
		p.r.t.Errorf("the body is %d bytes, want %d", len(got.body), webpush.BodySize)
	}
	plain, err := p.keys.Decrypt(got.body)
	if err != nil {
		p.r.t.Fatalf("the phone cannot read it: %v", err)
	}
	var out map[string]any
	if err := json.Unmarshal(plain, &out); err != nil {
		p.r.t.Fatalf("%v in %s", err, plain)
	}
	return out
}

// subscribed creates and verifies a subscription, and forgets the traffic.
func (p *phone) subscribed(endpoint string, change ...func(map[string]any)) string {
	p.r.t.Helper()
	object := p.wanted(endpoint)
	for _, f := range change {
		f(object)
	}
	created, refused := p.create(object)
	if created == nil {
		p.r.t.Fatalf("not created: %v", refused)
	}
	id, _ := created["id"].(string)
	p.r.svc.flying.Wait()
	got := p.r.push.take()
	if len(got) != 1 {
		p.r.t.Fatalf("%d requests to verify the endpoint, want 1", len(got))
	}
	if refused := p.update(id, map[string]any{"verificationCode": p.read(got[0])["verificationCode"]}); refused != nil {
		p.r.t.Fatalf("not verified: %v", refused)
	}
	return id
}

// deliver stores a mail as an incremental pass does, and tells the service.
func (r *rig) deliver(mb store.Mailbox, subject string, change ...func(*store.NewMessage)) int64 {
	r.t.Helper()
	r.uid++
	received := r.clock.now()
	raw := fmt.Sprintf("%s-%d", subject, time.Now().UnixNano())
	msg := store.NewMessage{
		Message: store.Message{AccountID: mb.AccountID, RawSize: 1, Subject: subject, Date: received, InternalDate: &received,
			Addresses: []byte(`{"from":[{"name":"Ana Pérez","email":"ana@example.test"}]}`)},
		State: store.MessageState{AccountID: mb.AccountID, MailboxID: mb.ID, UID: r.uid, UIDValidity: 1},
	}
	for _, f := range change {
		f(&msg)
	}
	if msg.Message.RawSHA256 == nil {
		msg.Message.RawSHA256 = r.blob(raw)
	}
	var hooks []store.InsertHook
	if r.svc.Wanted(mb.AccountID) {
		hooks = append(hooks, store.InsertHook{
			Run: func(ctx context.Context, tx pgx.Tx, ids []int64) error {
				return r.svc.Hold(ctx, tx, msg.State.MailboxID, ids, max(1, r.passSize))
			},
			Failed: func(err error) { r.svc.HoldFailed(mb.AccountID, err) },
		})
	}
	ids, err := r.st.InsertMessages(context.Background(), []store.NewMessage{msg}, hooks...)
	if err != nil {
		r.t.Fatal(err)
	}
	if _, err := r.st.AssignThreads(context.Background(), mb.AccountID, ids, []store.ThreadCandidate{{
		MessageID: msg.Message.MessageID, References: msg.Message.ReferencesIDs, Subject: msg.Message.Subject}}); err != nil {
		r.t.Fatal(err)
	}
	// The database keeps the real time, the service the test's.
	r.exec(`UPDATE push_candidates SET created_at = $2 WHERE message_id = $1`, ids[0], r.clock.now())
	r.svc.Ready(ids)
	return ids[0]
}

func (r *rig) blob(content string) []byte {
	r.t.Helper()
	h := sha256.Sum256([]byte(content))
	r.exec(`INSERT INTO blobs (sha256, size, refcount) VALUES ($1, 1, 1) ON CONFLICT DO NOTHING`, h[:])
	return h[:]
}

// round runs the service until it has nothing left to do, and returns what the
// push service was sent.
func (r *rig) round() []received {
	r.t.Helper()
	for range 20 {
		r.svc.round(context.Background())
		r.svc.flying.Wait()
		select {
		case <-r.svc.wake:
		default:
			return r.push.take()
		}
	}
	r.t.Fatal("the service never settles")
	return nil
}

// subjects lists the subjects a notification shows, in order.
func subjects(notice map[string]any) (out []string) {
	list, _ := notice["emails"].([]any)
	for _, e := range list {
		out = append(out, fmt.Sprint(dig(e, "subject")))
	}
	return out
}

// told is round for one phone: the subjects of all it was told.
func (p *phone) told() (out []string) {
	p.r.t.Helper()
	for _, got := range p.r.round() {
		out = append(out, subjects(p.read(got))...)
	}
	return out
}

func expect(t *testing.T, what string, got []string, want ...string) {
	t.Helper()
	if !slices.Equal(got, want) {
		t.Errorf("%s: told %q, want %q", what, got, want)
	}
}

func mustContain(t *testing.T, text string, parts ...string) {
	t.Helper()
	for _, part := range parts {
		if !strings.Contains(text, part) {
			t.Errorf("%q is not in %s", part, text)
		}
	}
}
