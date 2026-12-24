package push

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"log/slog"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/GrupoNU/muu/internal/blob"
	"github.com/GrupoNU/muu/internal/imap"
	"github.com/GrupoNU/muu/internal/jmap"
	"github.com/GrupoNU/muu/internal/jmap/mail"
	"github.com/GrupoNU/muu/internal/relay"
	"github.com/GrupoNU/muu/internal/session"
	"github.com/GrupoNU/muu/internal/store"
	syncengine "github.com/GrupoNU/muu/internal/sync"
	"github.com/GrupoNU/muu/internal/webpush"
)

// Milestone 2 (docs/specs/L2-push.md §18): a mail that arrives becomes a
// notification a phone can read. The phone signs in the way an app does, and the
// last thing it hears is that it was signed out.
//
// Everything of ours is the real thing: the sign-in and the JMAP server, the sync
// engine with its watcher, this service, the relay and its APNs client. What is
// not: Dovecot, Mailcow and Apple.
//
// The relay's APNs client is unmodified too, so it calls Apple by name. This
// process has a proxy in its environment, which the relay honors and which leads
// to the fake; and a certificate authority that vouches for it. The proxy
// connects nowhere else, which also shows that muud does not use it.

const appleHost = "api.sandbox.push.apple.com"

// fake is what TestMain prepared, or nil where it cannot be done.
var fake *fakeApple

func TestMain(m *testing.M) {
	// Go reads SSL_CERT_FILE on Linux, once, and so with the proxy.
	if runtime.GOOS == "linux" {
		dir, err := os.MkdirTemp("", "push")
		if err != nil {
			panic(err)
		}
		fake = newFakeApple(dir)
		code := m.Run()
		_ = os.RemoveAll(dir)
		os.Exit(code)
	}
	os.Exit(m.Run())
}

type fakeApple struct {
	authority *x509.Certificate
	key       *ecdsa.PrivateKey

	mu       sync.Mutex
	bodies   [][]byte
	problems []string
}

func must[T any](v T, err error) T {
	if err != nil {
		panic(err)
	}
	return v
}

func newFakeApple(dir string) *fakeApple {
	a := &fakeApple{key: must(ecdsa.GenerateKey(elliptic.P256(), rand.Reader))}
	template := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "Test authority"},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour), IsCA: true, BasicConstraintsValid: true,
		KeyUsage: x509.KeyUsageCertSign}
	der := must(x509.CreateCertificate(rand.Reader, template, template, a.key.Public(), a.key))
	a.authority = must(x509.ParseCertificate(der))
	roots := filepath.Join(dir, "roots.pem")
	if err := os.WriteFile(roots, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), 0o600); err != nil {
		panic(err)
	}

	apple := httptest.NewUnstartedServer(http.HandlerFunc(a.serve))
	apple.EnableHTTP2 = true
	apple.TLS = &tls.Config{MinVersion: tls.VersionTLS12, Certificates: []tls.Certificate{a.certificate(appleHost)}}
	apple.StartTLS()

	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodConnect || r.Host != appleHost+":443" {
			a.problem("the proxy was asked for " + r.Method + " " + r.Host)
			http.Error(w, "no", http.StatusForbidden)
			return
		}
		there, err := net.Dial("tcp", apple.Listener.Addr().String())
		if err != nil {
			a.problem(err.Error())
			return
		}
		here, _, err := http.NewResponseController(w).Hijack()
		if err != nil {
			a.problem(err.Error())
			return
		}
		_, _ = io.WriteString(here, "HTTP/1.1 200 OK\r\n\r\n")
		go func() { _, _ = io.Copy(there, here); _ = there.Close() }()
		go func() { _, _ = io.Copy(here, there); _ = here.Close() }()
	}))
	for name, value := range map[string]string{"SSL_CERT_FILE": roots, "HTTPS_PROXY": proxy.URL, "NO_PROXY": "", "no_proxy": ""} {
		if err := os.Setenv(name, value); err != nil {
			panic(err)
		}
	}
	return a
}

func (a *fakeApple) certificate(host string) tls.Certificate {
	key := must(ecdsa.GenerateKey(elliptic.P256(), rand.Reader))
	template := &x509.Certificate{SerialNumber: big.NewInt(time.Now().UnixNano()), DNSNames: []string{host},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour),
		KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}}
	return tls.Certificate{Certificate: [][]byte{must(x509.CreateCertificate(rand.Reader, template, a.authority, key.Public(), a.key))}, PrivateKey: key}
}

func (a *fakeApple) problem(text string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.problems = append(a.problems, text)
}

func (a *fakeApple) serve(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	if r.ProtoMajor != 2 || r.URL.Path != "/3/device/"+testDevice || r.Header.Get("Apns-Push-Type") != "alert" {
		a.problem("Apple was sent " + r.Proto + " " + r.URL.Path)
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	a.bodies = append(a.bodies, body)
	w.WriteHeader(http.StatusOK)
}

// wait returns the encrypted message of the next notification Apple is handed.
func (a *fakeApple) wait(t *testing.T) []byte {
	t.Helper()
	for deadline := time.Now().Add(15 * time.Second); time.Now().Before(deadline); time.Sleep(2 * time.Millisecond) {
		a.mu.Lock()
		if len(a.bodies) > 0 {
			body := a.bodies[0]
			a.bodies = a.bodies[1:]
			a.mu.Unlock()
			var payload struct {
				APS struct {
					Alert map[string]string `json:"alert"`
				} `json:"aps"`
				Muu struct{ M string } `json:"muu"`
			}
			if err := json.Unmarshal(body, &payload); err != nil {
				t.Fatal(err)
			}
			if payload.APS.Alert["title-loc-key"] == "" {
				t.Errorf("no filler alert in %s", body)
			}
			sealed, err := base64.RawURLEncoding.DecodeString(payload.Muu.M)
			if err != nil {
				t.Fatal(err)
			}
			return sealed
		}
		a.mu.Unlock()
	}
	t.Fatal("nothing reached Apple")
	return nil
}

func (a *fakeApple) quiet(t *testing.T, during time.Duration) {
	t.Helper()
	time.Sleep(during)
	a.mu.Lock()
	defer a.mu.Unlock()
	if len(a.bodies) > 0 {
		t.Errorf("%d notifications nobody expected", len(a.bodies))
		a.bodies = nil
	}
}

const testApp = "com.example.muu"

var testDevice = strings.Repeat("00fc13ad", 8)

// startRelay runs the real relay, delivering to Apple by name.
func startRelay(t *testing.T, log io.Writer) *httptest.Server {
	t.Helper()
	server := httptest.NewUnstartedServer(nil)
	server.TLS = &tls.Config{MinVersion: tls.VersionTLS12, Certificates: []tls.Certificate{fake.certificate(serviceHost)}}
	logger := slog.New(slog.NewJSONHandler(log, nil))
	apns := must(relay.NewAPNs(relay.APNsOptions{TeamID: "TEAM000000",
		Keys: []relay.APNsKey{{ID: "KEYONE0000", Key: must(webpush.GenerateKey())}}, Logger: logger}))
	revocations := must(relay.OpenRevocations(filepath.Join(t.TempDir(), "revocations"), time.Now()))
	t.Cleanup(func() { _ = revocations.Close() })
	material := make([]byte, 32)
	_, _ = rand.Read(material)
	_, port, _ := net.SplitHostPort(server.Listener.Addr().String())
	handler := must(relay.NewServer(relay.Options{
		PublicURL: "https://" + serviceHost + ":" + port, Logger: logger, MACKey: material, Revocations: revocations,
		Sealer:    must(relay.ParseSealKeys("k1:" + base64.StdEncoding.EncodeToString(material))),
		Providers: map[relay.Platform]relay.Provider{relay.PlatformAPNsSandbox: apns},
		Apps:      map[relay.Platform][]string{relay.PlatformAPNsSandbox: {testApp}},
	}))
	server.Config.Handler = handler
	server.EnableHTTP2 = true
	server.StartTLS()
	t.Cleanup(server.Close)
	return server
}

// mailServer is an IMAP server with one folder, as much of it as the sync engine
// uses to notice and fetch a mail.
type mailServer struct {
	mu     sync.Mutex
	mails  [][]byte
	dates  []time.Time
	events []chan imap.Event
}

func (m *mailServer) deliver(raw string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.mails = append(m.mails, []byte(strings.ReplaceAll(raw, "\n", "\r\n")))
	m.dates = append(m.dates, time.Now())
	for _, ch := range m.events {
		ch <- imap.Event{Kind: imap.EventMailboxChanged, Mailbox: "INBOX", At: time.Now()}
	}
}

func (m *mailServer) watched() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return len(m.events)
}

// mailClient is one connection to it. A method it does not have is a nil
// pointer, and a failed test.
type mailClient struct {
	imap.Client
	m *mailServer
}

func (c mailClient) Close() error                    { return nil }
func (c mailClient) Capabilities() imap.Capabilities { return imap.Capabilities{} }

func (c mailClient) info() imap.MailboxInfo {
	n := len(c.m.mails)
	return imap.MailboxInfo{Name: "INBOX", Delimiter: "/", Role: imap.RoleInbox, Subscribed: true, HasStatus: true,
		NumMessages: uint32(n), UIDNext: imap.UID(n + 1), UIDValidity: 7, HighestModSeq: imap.ModSeq(n + 1)}
}

func (c mailClient) ListMailboxes(context.Context) ([]imap.MailboxInfo, error) {
	c.m.mu.Lock()
	defer c.m.mu.Unlock()
	return []imap.MailboxInfo{c.info()}, nil
}

func (c mailClient) StatusMailbox(context.Context, string) (imap.MailboxInfo, error) {
	c.m.mu.Lock()
	defer c.m.mu.Unlock()
	return c.info(), nil
}

func (c mailClient) SelectQResync(context.Context, string, uint32, imap.ModSeq) (imap.SelectResult, error) {
	c.m.mu.Lock()
	defer c.m.mu.Unlock()
	i := c.info()
	return imap.SelectResult{UIDValidity: i.UIDValidity, HighestModSeq: i.HighestModSeq, UIDNext: i.UIDNext, NumMessages: i.NumMessages}, nil
}

func (c mailClient) FetchChanges(context.Context, imap.ModSeq) (imap.ChangeIter, error) {
	return &mails{}, nil
}

func (c mailClient) FetchMessages(_ context.Context, uids []imap.UID, spec imap.FetchSpec) (imap.MessageIter, error) {
	c.m.mu.Lock()
	defer c.m.mu.Unlock()
	it := &mails{}
	for _, uid := range uids {
		if int(uid) > len(c.m.mails) {
			continue
		}
		msg := &imap.Message{UID: uid, ModSeq: imap.ModSeq(uid), InternalDate: c.m.dates[uid-1], Size: int64(len(c.m.mails[uid-1]))}
		if spec.Body {
			msg.Body = bytes.NewReader(c.m.mails[uid-1])
		}
		it.left = append(it.left, msg)
	}
	return it, nil
}

func (c mailClient) Watch(ctx context.Context, _ imap.WatchSpec) (<-chan imap.Event, error) {
	ch := make(chan imap.Event, 64)
	c.m.mu.Lock()
	defer c.m.mu.Unlock()
	c.m.events = append(c.m.events, ch)
	go func() {
		<-ctx.Done()
		c.m.mu.Lock()
		defer c.m.mu.Unlock()
		c.m.events = slices.DeleteFunc(c.m.events, func(x chan imap.Event) bool { return x == ch })
		close(ch)
	}()
	return ch, nil
}

type mails struct{ left []*imap.Message }

func (m *mails) Close() error         { return nil }
func (m *mails) Vanished() []imap.UID { return nil }
func (m *mails) Next() (*imap.Message, error) {
	if len(m.left) == 0 {
		return nil, nil //nolint:nilnil // the interface's end of the list
	}
	out := m.left[0]
	m.left = m.left[1:]
	return out, nil
}

func TestAMailReachesAPhone(t *testing.T) {
	if fake == nil {
		t.Skip("the relay's certificates can only be faked on Linux")
	}
	relayLog := &syncBuffer{}
	relayServer := startRelay(t, relayLog)
	r := newRig(t, func(o *Options) {
		o.Allow = must(ParseAllow("relay=" + strings.Replace(relayServer.URL, "https://127.0.0.1", serviceHost, 1) + ";private"))
		o.Now = time.Now
	})
	r.svc.client = newHTTPClient(r.svc.opts.Allow, r.svc.opts.SendTimeout, thisMachine) // the system's roots, as in production
	r.svc.Start()
	t.Cleanup(func() { r.svc.Stop(context.Background()) })

	// The mailbox, with mail in it from before.
	server := &mailServer{}
	const mailText = "From: =?utf-8?q?Ana_P=C3=A9rez?= <ana@example.test>\nTo: %s\nSubject: %s\nMessage-ID: <%d@example.test>\n" +
		"Date: Thu, 24 Dec 2026 10:00:00 +0000\nContent-Type: text/plain; charset=utf-8\n\nThe text nobody but the reader sees.\n"
	send := func(subject string) {
		server.deliver(fmt.Sprintf(mailText, r.account.Email, subject, time.Now().UnixNano()))
	}
	for i := range 30 {
		send(fmt.Sprint("Old ", i))
	}

	// The phone: signs in, registers with the relay, subscribes, and proves the endpoint.
	p := r.signedInApp()
	body := must(json.Marshal(map[string]any{"platform": relay.PlatformAPNsSandbox, "app": testApp, "token": testDevice,
		"vapidKey": p.app.vapidKey, "slot": 0}))
	pool := x509.NewCertPool()
	pool.AddCert(fake.authority)
	client := &http.Client{Transport: &http.Transport{TLSClientConfig: &tls.Config{MinVersion: tls.VersionTLS12, RootCAs: pool, ServerName: serviceHost}}}
	resp, err := client.Do(must(http.NewRequestWithContext(t.Context(), http.MethodPost, relayServer.URL+"/v1/registrations", bytes.NewReader(body))))
	if err != nil {
		t.Fatal(err)
	}
	var registration struct{ Endpoint string }
	if err := json.NewDecoder(resp.Body).Decode(&registration); err != nil || resp.StatusCode != http.StatusOK {
		t.Fatalf("registering: %d, %v", resp.StatusCode, err)
	}
	_ = resp.Body.Close()

	object := p.wanted(registration.Endpoint)
	r.noticed()(object)
	created, refused := p.create(object)
	if created == nil {
		t.Fatalf("not created: %v", refused)
	}
	id, _ := created["id"].(string)
	verification := p.read(received{body: fake.wait(t)})
	if refused := p.update(id, map[string]any{"verificationCode": verification["verificationCode"]}); refused != nil {
		t.Fatal(refused)
	}

	// The sync engine, as muud runs it.
	broker := syncengine.NewBroker()
	blobs := must(blob.New(blob.Config{Root: t.TempDir(), Pool: r.st.Pool()}))
	opts := syncengine.Options{Logger: slog.New(slog.DiscardHandler), Broker: broker, Arrivals: r.svc}
	initial := must(syncengine.New(r.st, blobs, []imap.Client{mailClient{m: server}}, opts))
	if res, err := initial.Run(t.Context(), r.account); err != nil || res.RecentStored+res.BackfillStored != 30 {
		t.Fatalf("initial sync: %+v, %v", res, err)
	}
	watcher := must(syncengine.NewPushWatcher(r.st, blobs, syncengine.WatcherOptions{Options: opts,
		Connector: syncengine.ConnectorFunc(func(_ context.Context, _ store.Account, n int) ([]imap.Client, error) {
			return slices.Repeat([]imap.Client{mailClient{m: server}}, n), nil
		})}))
	ctx, stop := context.WithCancel(t.Context())
	watching := make(chan struct{})
	go func() { defer close(watching); _ = watcher.Watch(ctx, r.account) }()
	defer func() { stop(); <-watching }()
	for deadline := time.Now().Add(10 * time.Second); server.watched() == 0; time.Sleep(time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("the watcher never started")
		}
	}
	fake.quiet(t, 300*time.Millisecond) // thirty old mails, and no word of them

	const subject = "Presupuesto revisado: 20 % menos"
	start := time.Now()
	send(subject)
	notice := p.read(received{body: fake.wait(t)})
	t.Logf("from the server's event to Apple in %s", time.Since(start).Round(time.Millisecond))
	emails, _ := notice["emails"].([]any)
	if len(emails) != 1 || dig(emails[0], "subject") != subject ||
		fmt.Sprint(dig(emails[0], "from")) != "[map[email:ana@example.test name:Ana Pérez]]" ||
		notice["accountId"] != jmap.EncodeAccountID(r.account.ID) || notice["muu:seq"] != 1.0 {
		t.Errorf("the phone reads %v", notice)
	}
	if strings.Contains(fmt.Sprint(notice), "nobody but the reader") {
		t.Error("the text of the mail left the server")
	}
	// The id it carries is the one the app will open.
	emailID, _ := dig(emails[0], "id").(string)
	stored, err := mail.DecodeEmailID(emailID)
	if err != nil {
		t.Fatal(err)
	}
	if m, err := r.st.GetMessage(t.Context(), stored); err != nil || m.Subject != subject {
		t.Errorf("the notification points at %+v, %v", m, err)
	}
	fake.quiet(t, 300*time.Millisecond)

	// Push takes no place among the browser's streams (P-17).
	if n := broker.Subscribers(r.account.ID); n != 0 {
		t.Errorf("push counts as %d event streams", n)
	}

	// Signed out from another device. The revocation is committed and then
	// announced, as muud's sweep of the sessions does.
	if n, err := r.st.RevokeSessions(t.Context(), store.SessionFilter{ID: p.sessionID}, session.ReasonUserRevoked, true, time.Now()); err != nil || n != 1 {
		t.Fatalf("revoked %d, %v", n, err)
	}
	pending, err := r.st.PendingRevocations(t.Context(), p.sessionID-1, 1)
	if err != nil || len(pending) != 1 {
		t.Fatalf("pending = %+v, %v", pending, err)
	}
	if err := r.svc.DeviceRevoked(t.Context(), pending[0]); err != nil {
		t.Fatal(err)
	}
	send("Too late")
	last := p.read(received{body: fake.wait(t)})
	if last["@type"] != "MuuNotice" || last["kind"] != "session.revoked" || last["accountId"] != nil || last["muu:seq"] != 2.0 {
		t.Errorf("the last notice = %v", last)
	}
	fake.quiet(t, time.Second)
	if n := r.count(`SELECT count(*) FROM push_subscriptions`); n != 0 {
		t.Errorf("%d subscriptions outlive the session", n)
	}
	// A hint, which the server confirms when it is asked.
	if refused := p.app.call(http.MethodPost, p.app.api, `{}`, http.StatusUnauthorized); refused["code"] != "sessionRevoked" || refused["wipe"] != true {
		t.Errorf("the server says %v", refused)
	}

	for name, log := range map[string]string{"muud": r.log.String(), "the relay": relayLog.String()} {
		for _, secret := range []string{subject, "Ana", registration.Endpoint, strings.TrimPrefix(registration.Endpoint, relayServer.URL), testDevice, p.keys.Auth()} {
			if strings.Contains(log, secret) {
				t.Errorf("%s logs %q", name, secret)
			}
		}
	}
	fake.mu.Lock()
	defer fake.mu.Unlock()
	if len(fake.problems) > 0 {
		t.Error(fake.problems)
	}
}
