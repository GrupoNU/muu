package push

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/GrupoNU/muu/internal/authn"
	"github.com/GrupoNU/muu/internal/blob"
	"github.com/GrupoNU/muu/internal/jmap"
	"github.com/GrupoNU/muu/internal/jmap/mail"
	"github.com/GrupoNU/muu/internal/jmaphttp"
	"github.com/GrupoNU/muu/internal/oauth"
	"github.com/GrupoNU/muu/internal/oauth/oauthtest"
	"github.com/GrupoNU/muu/internal/session"
	"github.com/GrupoNU/muu/internal/webpush/webpushtest"
)

// An app that signs in for real: over TLS, through the page where a person types
// their password, and with a key of its own for every request. The contract it
// follows is written out step by step in internal/jmaphttp's testApp; this one
// goes straight through it, to get to the notifications.

const (
	mailHost    = "mail.example.test"
	mailIssuer  = "https://" + mailHost
	appRedirect = "com.example.muu:/oauth/callback"
)

// mailboxes is Dovecot and Mailcow: one right answer, drawn for each run, which
// is the mailbox's own password.
type mailboxes struct{ right string }

func (m mailboxes) Validate(_ context.Context, _, typed string) (bool, error) {
	return typed == m.right, nil
}

func (m mailboxes) Reachable(context.Context) error { return nil }

func (m mailboxes) Examine(context.Context, authn.Subject, string) (authn.Evidence, error) {
	return authn.Evidence{Classification: authn.Classification{Kind: authn.MailboxPassword}}, nil
}

func (m mailboxes) Holds(context.Context, authn.Subject, int64) (bool, error) { return true, nil }

type realApp struct {
	t      *testing.T
	http   *http.Client
	key    *oauthtest.Key
	access string
	nonce  string
	// api and vapidKey are from the session object.
	api, vapidKey string
}

// signedInApp starts the JMAP server muud runs, with the rig's push in it, and
// signs an app in.
func (r *rig) signedInApp() *phone {
	r.t.Helper()
	blobs := must(blob.New(blob.Config{Root: r.t.TempDir(), Pool: r.st.Pool()}))
	deps := must(mail.NewDeps(r.st, blobs, jmap.DefaultLimits()))
	dovecot := mailboxes{right: rand.Text()}
	quiet := slog.New(slog.DiscardHandler)
	auth := must(jmaphttp.NewAuthenticator(jmaphttp.AuthConfig{Validator: dovecot, Directory: r.st, Logger: quiet,
		PerIPFailureBudget: jmaphttp.DefaultPerIPFailureBudget}))
	srv := must(jmaphttp.New(jmaphttp.Config{Logger: quiet, Blobs: deps.Blobs, State: deps.State, Sessions: r.st, Push: r.svc,
		TrustedProxies: []netip.Prefix{netip.MustParsePrefix("127.0.0.0/8")},
		OAuth: &jmaphttp.OAuthConfig{Store: r.st, Sealer: r.keyring, Classifier: dovecot, Hosts: []string{mailHost},
			ClientKey: bytes.Repeat([]byte{1}, 32), TransactionKey: bytes.Repeat([]byte{2}, 32)},
	}, auth))
	r.svc.Register(srv.Registry(), jmap.DefaultLimits())
	server := httptest.NewUnstartedServer(srv.Handler())
	server.TLS = &tls.Config{MinVersion: tls.VersionTLS12, Certificates: []tls.Certificate{fake.certificate(mailHost)}}
	server.StartTLS()
	r.t.Cleanup(server.Close)

	pool := x509.NewCertPool()
	pool.AddCert(fake.authority)
	a := &realApp{t: r.t, key: oauthtest.NewKey(r.t), http: &http.Client{
		Transport: &http.Transport{TLSClientConfig: &tls.Config{MinVersion: tls.VersionTLS12, RootCAs: pool},
			DialContext: func(ctx context.Context, network, _ string) (net.Conn, error) {
				return (&net.Dialer{}).DialContext(ctx, network, server.Listener.Addr().String())
			}},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}}
	granted := a.signIn(r.account.Email, dovecot.right)

	p := &phone{r: r, keys: webpushtest.NewReceiver(), app: a,
		info: &session.Info{PrincipalAccountID: r.account.ID}}
	if err := r.st.Pool().QueryRow(r.t.Context(), `SELECT id FROM sessions WHERE public_id = $1`, granted["muu_device_id"]).Scan(&p.sessionID); err != nil {
		r.t.Fatal(err)
	}
	a.access, _ = granted["access_token"].(string)
	object := a.call(http.MethodGet, fmt.Sprint(granted["muu_jmap_session"]), "", http.StatusOK)
	a.api = fmt.Sprint(object["apiUrl"])
	a.vapidKey = fmt.Sprint(dig(object, "capabilities", jmap.CapWebPushVAPID, "applicationServerKey"))
	return p
}

// reply is an answer already read.
type reply struct {
	StatusCode int
	Header     http.Header
}

func (a *realApp) send(r *http.Request) (reply, []byte) {
	a.t.Helper()
	resp, err := a.http.Do(r)
	if err != nil {
		a.t.Fatal(err)
	}
	defer func() { _ = resp.Body.Close() }()
	return reply{resp.StatusCode, resp.Header}, must(io.ReadAll(resp.Body))
}

func (a *realApp) post(path, contentType, body string, header ...string) (reply, []byte) {
	a.t.Helper()
	r := must(http.NewRequestWithContext(a.t.Context(), http.MethodPost, mailIssuer+path, strings.NewReader(body)))
	r.Header.Set("Content-Type", contentType)
	for i := 0; i < len(header); i += 2 {
		r.Header.Set(header[i], header[i+1])
	}
	return a.send(r)
}

var transaction = regexp.MustCompile(`name="txn" value="([^"]+)"`)

// signIn registers the app, has a person sign in on the page, and exchanges the
// code. It returns what the token endpoint granted.
func (a *realApp) signIn(address, typed string) (granted map[string]any) {
	a.t.Helper()
	const form = "application/x-www-form-urlencoded"
	scope := strings.Join(oauth.Scopes, " ")
	var registered map[string]any
	resp, body := a.post(oauth.PathRegister, "application/json", string(marshal(map[string]any{
		"client_name": "Correo de Ana", "software_id": "6f1c2d0e", "software_version": "1.0.0", "redirect_uris": []string{appRedirect},
		"token_endpoint_auth_method": "none", "grant_types": []string{"authorization_code", "refresh_token"},
		"response_types": []string{"code"}, "scope": scope, "dpop_bound_access_tokens": true})))
	if err := json.Unmarshal(body, &registered); err != nil || resp.StatusCode != http.StatusCreated {
		a.t.Fatalf("registering: %d %s", resp.StatusCode, body)
	}

	verifier, state := rand.Text()+rand.Text(), rand.Text()
	challenge := sha256.Sum256([]byte(verifier))
	common := url.Values{"client_id": {fmt.Sprint(registered["client_id"])}, "redirect_uri": {appRedirect},
		"resource": {mailIssuer + "/.well-known/jmap"}}
	ask := url.Values{"response_type": {"code"}, "scope": {scope}, "state": {state},
		"code_challenge": {base64.RawURLEncoding.EncodeToString(challenge[:])}, "code_challenge_method": {"S256"},
		"dpop_jkt": {a.key.Thumbprint()}, "device_name": {"Ana's phone"}, "device_platform": {"ios"}}
	exchange := url.Values{"grant_type": {"authorization_code"}, "code_verifier": {verifier}}
	for k, v := range common {
		ask[k], exchange[k] = v, v
	}
	resp, body = a.send(must(http.NewRequestWithContext(a.t.Context(), http.MethodGet, mailIssuer+oauth.PathAuthorize+"?"+ask.Encode(), nil)))
	found := transaction.FindSubmatch(body)
	if found == nil {
		a.t.Fatalf("the sign-in page: %d %s", resp.StatusCode, body)
	}
	filled := url.Values{"txn": {string(found[1])}, "username": {address}}
	filled.Set("password", typed)
	var cookies []string
	for _, c := range (&http.Response{Header: resp.Header}).Cookies() {
		cookies = append(cookies, c.Name+"="+c.Value)
	}
	resp, body = a.post(oauth.PathAuthorize, form, filled.Encode(), "Origin", mailIssuer, "Cookie", strings.Join(cookies, "; "))
	back, err := url.Parse(resp.Header.Get("Location"))
	if err != nil || resp.StatusCode != http.StatusSeeOther || back.Query().Get("state") != state || back.Query().Get("code") == "" {
		a.t.Fatalf("signing in: %d %s", resp.StatusCode, body)
	}
	exchange.Set("code", back.Query().Get("code"))
	nonce := ""
	for range 2 { // the first time it is told which nonce to use
		resp, body = a.post(oauth.PathToken, form, exchange.Encode(),
			"DPoP", a.key.Proof(oauthtest.Claims(http.MethodPost, mailIssuer+oauth.PathToken, nonce, "", time.Now())))
		nonce = resp.Header.Get("DPoP-Nonce")
	}
	if err := json.Unmarshal(body, &granted); err != nil || resp.StatusCode != http.StatusOK {
		a.t.Fatalf("exchanging the code: %d %s", resp.StatusCode, body)
	}
	return granted
}

// call makes a request with the session, and expects a status.
func (a *realApp) call(method, target, body string, want int) (out map[string]any) {
	a.t.Helper()
	for {
		r := must(http.NewRequestWithContext(a.t.Context(), method, target, strings.NewReader(body)))
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("Authorization", "DPoP "+a.access)
		r.Header.Set("DPoP", a.key.Proof(oauthtest.Claims(method, target, a.nonce, a.access, time.Now())))
		resp, got := a.send(r)
		out = nil
		if err := json.Unmarshal(got, &out); err != nil {
			a.t.Fatalf("%s %s: %d %s", method, target, resp.StatusCode, got)
		}
		fresh := resp.Header.Get("DPoP-Nonce")
		again := out["code"] == "dpopNonce" && fresh != a.nonce
		if fresh != "" {
			a.nonce = fresh
		}
		if again {
			continue
		}
		if resp.StatusCode != want {
			a.t.Fatalf("%s %s: %d %s", method, target, resp.StatusCode, got)
		}
		return out
	}
}
