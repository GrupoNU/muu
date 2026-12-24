package jmaphttp

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"maps"
	"net"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/GrupoNU/muu/internal/oauth"
	"github.com/GrupoNU/muu/internal/session"
)

// The gate of device sessions (docs/specs/L2-device-sessions.md §11, S8): the real
// muud and muuctl, behind the real edge, against a real PostgreSQL and a real Mailcow
// with its Dovecot and Postfix, all of them thrown away afterwards. Nothing in it is a
// double.
//
// It is skipped unless MUU_LIVE_DIR is set. tools/livegate builds everything it needs
// and runs it; docs/runbooks/device-session-live-check.md says what it leaves for a
// person with a phone.
//
// It CREATES AND DELETES mailboxes and changes passwords. It only talks to the
// Mailcow it is given, and refuses one that has any domain but its own.

const (
	liveDomain = "example.test"
	liveHost   = "webmail.example.test"
	liveIssuer = "https://" + liveHost
)

// live is the whole installation.
type live struct {
	dir, api, key, readKey string
	roots                  *x509.CertPool
	web                    *http.Client
	db                     *pgx.Conn
	mailcow                *wire
	env                    map[string]string
	muud                   *exec.Cmd
	log                    *os.File
}

// wire is the way to Mailcow's API, which can be cut, as when Mailcow is down.
type wire struct {
	net.Listener
	cut atomic.Bool
}

func openWire(t *testing.T, to string) *wire {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	w := &wire{Listener: l}
	t.Cleanup(func() { _ = l.Close() })
	go func() {
		for {
			in, err := l.Accept()
			if err != nil {
				return
			}
			go func() {
				defer func() { _ = in.Close() }()
				if w.cut.Load() {
					return
				}
				out, err := net.Dial("tcp", to)
				if err != nil {
					return
				}
				defer func() { _ = out.Close() }()
				var wg sync.WaitGroup
				wg.Add(2)
				pipe := func(a, b net.Conn) { defer wg.Done(); _, _ = io.Copy(a, b); _ = a.Close(); _ = b.Close() }
				go pipe(in, out)
				go pipe(out, in)
				for !w.cut.Load() {
					if _, err := in.Write(nil); err != nil {
						return
					}
					time.Sleep(50 * time.Millisecond)
				}
			}()
		}
	}()
	return w
}

func liveFile(t *testing.T, dir, name string) string {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(dir, name))
	if err != nil {
		t.Fatal(err)
	}
	return strings.TrimSpace(string(raw))
}

func newLive(t *testing.T) *live {
	t.Helper()
	dir := os.Getenv("MUU_LIVE_DIR")
	if dir == "" {
		t.Skip("the gate against a real Mailcow: see tools/livegate")
	}
	l := &live{dir: dir, api: "https://nginx-mailcow/api/v1/", key: liveFile(t, dir, "api-key"), readKey: liveFile(t, dir, "api-key-read"), roots: x509.NewCertPool()}
	if !l.roots.AppendCertsFromPEM([]byte(liveFile(t, dir, "tls/ca.crt"))) {
		t.Fatal("no CA")
	}
	tr := &http.Transport{TLSClientConfig: &tls.Config{RootCAs: l.roots, MinVersion: tls.VersionTLS12}}
	l.web = &http.Client{Transport: tr, CheckRedirect: noRedirects, Timeout: time.Minute}
	dsn := liveFile(t, dir, "dsn")
	db, err := pgx.Connect(context.Background(), dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close(context.Background()) })
	l.db = db
	if l.log, err = os.Create(filepath.Join(dir, "muud.log")); err != nil {
		t.Fatal(err)
	}
	l.mailcow = openWire(t, "nginx-mailcow:443")

	var domains []struct {
		Name string `json:"domain_name"`
	}
	mustJSON(t, l.ask(t, "get/domain/all", nil), &domains)
	if len(domains) != 1 || domains[0].Name != liveDomain {
		t.Fatalf("this Mailcow serves %+v: it is not a throwaway one", domains)
	}

	blobs := t.TempDir()
	l.env = map[string]string{
		"MUU_DATABASE_URL": dsn, "MUU_MIGRATE_ON_START": "1", "MUU_MASTER_KEY": masterKey(t, 1), "SSL_CERT_FILE": filepath.Join(dir, "tls/ca.crt"),
		"MUU_JMAP_ENABLED": "1", "MUU_JMAP_ADDR": ":8620", "MUU_JMAP_EXTERNAL_URL": liveIssuer, "MUU_HTTP_ADDR": "127.0.0.1:8080",
		"MUU_JMAP_IMAP_HOST": "dovecot-mailcow", "MUU_IMAP_HOST": "dovecot-mailcow", "MUU_JMAP_IMAP_SERVER_NAME": "mail.example.test", "MUU_IMAP_SERVER_NAME": "mail.example.test",
		"MUU_SIEVE_HOST": "dovecot-mailcow", "MUU_SMTP_HOST": "postfix-mailcow", "MUU_SMTP_SERVER_NAME": "mail.example.test",
		"MUU_SYNC_ENABLED": "1", "MUU_SYNC_WATCHER": "1", "MUU_BLOB_ROOT": blobs, "MUU_BRANDING_DIR": t.TempDir(), "MUU_TRUSTED_PROXIES": liveFile(t, dir, "network"),
		"MUU_MAILCOW_BASE_URL": "https://" + l.mailcow.Addr().String() + "/api/v1", "MUU_MAILCOW_WRITE_KEY": l.key, "MUU_MAILCOW_API_KEY": l.key,
		"MUU_MAILCOW_HOST_HEADER": "mail.example.test", "MUU_MAILCOW_TLS_SERVER_NAME": "mail.example.test",
		"MUU_OAUTH": "1", "MUU_OAUTH_ACCESS_TTL": "10m", "MUU_LOG_LEVEL": "debug", "MUU_CREDENTIAL_CHECK_INTERVAL": "1m",
	}
	t.Cleanup(func() { l.stop(syscall.SIGTERM) })
	l.start(t)
	return l
}

func masterKey(t *testing.T, id int) string {
	t.Helper()
	raw := make([]byte, 32)
	if _, err := rand.Read(raw); err != nil {
		t.Fatal(err)
	}
	return fmt.Sprintf("%d:%s", id, base64.StdEncoding.EncodeToString(raw))
}

func (l *live) environ() []string {
	out := []string{"PATH=" + os.Getenv("PATH"), "HOME=/tmp"}
	for _, k := range slices.Sorted(maps.Keys(l.env)) {
		out = append(out, k+"="+l.env[k])
	}
	return out
}

func (l *live) start(t *testing.T) {
	t.Helper()
	l.muud = exec.Command(filepath.Join(l.dir, "bin/muud")) // #nosec G204 -- the program under test
	l.muud.Env, l.muud.Stdout, l.muud.Stderr = l.environ(), l.log, l.log
	if err := l.muud.Start(); err != nil {
		t.Fatal(err)
	}
	l.until(t, "muud to serve", 2*time.Minute, func() bool {
		resp, err := l.web.Get(liveIssuer + "/branding")
		if err != nil {
			return false
		}
		_ = resp.Body.Close()
		return resp.StatusCode == http.StatusOK
	})
}

func (l *live) stop(sig syscall.Signal) {
	if l.muud != nil {
		_ = l.muud.Process.Signal(sig)
		_ = l.muud.Wait()
		l.muud = nil
	}
}

// restart is what forgets every answer kept in memory, and every nonce.
func (l *live) restart(t *testing.T, sig syscall.Signal) {
	t.Helper()
	l.stop(sig)
	l.start(t)
}

// fresh gives a scenario a muud that has just started. All the phones here are at one
// address, and the limits of each address and mailbox are part of what runs.
func (l *live) fresh(run func(t *testing.T)) func(t *testing.T) {
	return func(t *testing.T) {
		l.restart(t, syscall.SIGTERM)
		run(t)
	}
}

func (l *live) until(t *testing.T, what string, limit time.Duration, ok func() bool) {
	t.Helper()
	for end := time.Now().Add(limit); !ok(); time.Sleep(300 * time.Millisecond) {
		if time.Now().After(end) {
			t.Fatalf("waited %s for %s", limit, what)
		}
	}
}

// muuctl runs one command, with something typed.
func (l *live) muuctl(t *testing.T, typed string, args ...string) string {
	t.Helper()
	c := exec.Command(filepath.Join(l.dir, "bin/muuctl"), args...) // #nosec G204 -- the program under test
	c.Env, c.Stdin = l.environ(), strings.NewReader(typed)
	out, err := c.CombinedOutput()
	if err != nil {
		t.Fatalf("muuctl %s: %v\n%s", strings.Join(args, " "), err, out)
	}
	return string(out)
}

// ask calls Mailcow's API as its administrator does, without muud in between.
func (l *live) ask(t *testing.T, path string, body any) []byte {
	t.Helper()
	return l.askWith(t, l.key, path, body)
}

func (l *live) askWith(t *testing.T, key, path string, body any) []byte {
	t.Helper()
	method, sent := http.MethodGet, []byte(nil)
	if body != nil {
		method = http.MethodPost
		sent, _ = json.Marshal(body)
	}
	r, err := http.NewRequestWithContext(t.Context(), method, l.api+path, bytes.NewReader(sent))
	if err != nil {
		t.Fatal(err)
	}
	r.Host = "mail.example.test"
	r.Header.Set("X-API-Key", key)
	r.Header.Set("Content-Type", "application/json")
	c := &http.Client{Timeout: time.Minute, Transport: &http.Transport{TLSClientConfig: &tls.Config{RootCAs: l.roots, ServerName: "mail.example.test", MinVersion: tls.VersionTLS12}}}
	resp, err := c.Do(r)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = resp.Body.Close() }()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	if body != nil && !strings.Contains(string(raw), `"type":"success"`) {
		t.Fatalf("Mailcow, %s: %s", path, raw)
	}
	return raw
}

// person is somebody with a mailbox.
type person struct {
	l                 *live
	address, password string
	born              time.Time
}

func (l *live) person(t *testing.T, name string) *person {
	t.Helper()
	p := &person{l: l, address: name + "@" + liveDomain, password: "A1-" + rand.Text(), born: time.Now()}
	l.ask(t, "add/mailbox", map[string]any{"local_part": name, "domain": liveDomain, "name": name, "quota": "100", "password": p.password, "password2": p.password, "active": "1"})
	l.muuctl(t, p.password+"\n", "account", "add", p.address)
	l.until(t, "muud to take the mailbox", 2*time.Minute, func() (there bool) {
		l.row(t, `SELECT EXISTS (SELECT 1 FROM mailboxes m JOIN accounts a ON a.id = m.account_id WHERE a.email = $1 AND m.role = 'inbox')`, []any{p.address}, &there)
		return there
	})
	return p
}

func (l *live) row(t *testing.T, sql string, args []any, into ...any) {
	t.Helper()
	if err := l.db.QueryRow(context.Background(), sql, args...).Scan(into...); err != nil {
		t.Fatalf("%s: %v", sql, err)
	}
}

func (l *live) exec(t *testing.T, sql string, args ...any) {
	t.Helper()
	if _, err := l.db.Exec(context.Background(), sql, args...); err != nil {
		t.Fatalf("%s: %v", sql, err)
	}
}

// phone signs in on the page with a secret, as an app does.
func (p *person) phone(t *testing.T, secret string) *testApp {
	t.Helper()
	a := p.l.app(t)
	a.signIn(p.address, secret)
	return a
}

func (l *live) app(t *testing.T) *testApp {
	t.Helper()
	a := newTestApp(t, l.web, liveIssuer, time.Now)
	// Not Muu's own: that one has no address yet (D-S1), so nobody may go by its name.
	a.name, a.redirect = "Prueba", "com.example.livegate:/oauth"
	return a
}

// onPage is what the page says to a secret that gives no session, "" if it does.
func (p *person) onPage(t *testing.T, secret string) (code string) {
	t.Helper()
	a := p.l.app(t)
	a.discover()
	a.register()
	page := a.send(a.request(http.MethodGet, a.authorizeURL(), "", nil))
	form := url.Values{"txn": {hidden(t, string(page.body))}, "username": {p.address}}
	form.Set("password", secret)
	r := a.request(http.MethodPost, a.issuer+oauth.PathAuthorize, "application/x-www-form-urlencoded", strings.NewReader(form.Encode()))
	r.Header.Set("Origin", a.issuer)
	for _, c := range (&http.Response{Header: page.header}).Cookies() {
		r.AddCookie(c)
	}
	got := a.send(r)
	if m := regexp.MustCompile(`data-code="([a-z_]+)"`).FindSubmatch(got.body); m != nil {
		return string(m[1])
	}
	if got.status != http.StatusSeeOther {
		t.Fatalf("the page: %d %s", got.status, got.body)
	}
	return ""
}

// webmail asks as the webmail does.
func (p *person) webmail(t *testing.T, method, path, body string) answer {
	t.Helper()
	a := p.l.app(t)
	r := a.request(method, liveIssuer+path, "application/json", strings.NewReader(body))
	r.SetBasicAuth(p.address, p.password)
	r.Header.Set("Origin", liveIssuer)
	r.Header.Set("Sec-Fetch-Site", "same-origin")
	return a.send(r)
}

// changePassword does it in Mailcow, where nobody tells muud.
func (p *person) changePassword(t *testing.T) (old string) {
	t.Helper()
	old, p.password = p.password, "B2-"+rand.Text()
	p.l.ask(t, "edit/mailbox", map[string]any{"items": []string{p.address}, "attr": map[string]string{"password": p.password, "password2": p.password}})
	return old
}

// changePasswordHerself does it in Mailcow's page for people, signed in with the old
// password.
func (p *person) changePasswordHerself(t *testing.T) {
	t.Helper()
	jar, _ := cookiejar.New(nil)
	tr := &http.Transport{TLSClientConfig: &tls.Config{RootCAs: p.l.roots, ServerName: "mail.example.test", MinVersion: tls.VersionTLS12}}
	c := &http.Client{Timeout: time.Minute, Jar: jar, Transport: tr}
	send := func(path string, form url.Values) string {
		t.Helper()
		method := http.MethodGet
		if form != nil {
			method = http.MethodPost
		}
		r, err := http.NewRequestWithContext(t.Context(), method, "https://nginx-mailcow/"+path, strings.NewReader(form.Encode()))
		if err != nil {
			t.Fatal(err)
		}
		if form != nil {
			r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		}
		resp, err := c.Do(r)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = resp.Body.Close() }()
		raw, err := io.ReadAll(resp.Body)
		if err != nil {
			t.Fatal(err)
		}
		return string(raw)
	}
	csrf := func(page string) string {
		m := regexp.MustCompile(`csrf_token: '([^']+)'|value="([^"]+)">'\).attr\('name', 'csrf_token'`).FindStringSubmatch(page)
		if m == nil {
			t.Fatalf("no token in Mailcow's page: %.300s", page)
		}
		return m[1] + m[2]
	}
	login := url.Values{"login_user": {p.address}, "csrf_token": {csrf(send("", nil))}}
	login.Set("pass_user", p.password)
	token := csrf(send("", login))
	next := "D4-" + rand.Text()
	attr, _ := json.Marshal(map[string]string{"user_old_pass": p.password, "user_new_pass": next, "user_new_pass2": next})
	if got := send("api/v1/edit/self", url.Values{"attr": {string(attr)}, "items": {`["` + p.address + `"]`}, "csrf_token": {token}}); !strings.Contains(got, `"type":"success"`) {
		t.Fatalf("Mailcow's page: %.500s", got)
	}
	p.password = next
}

// appPassword makes one in Mailcow and returns its secret and id.
func (p *person) appPassword(t *testing.T, name string, protocols ...string) (secret string, id int64) {
	t.Helper()
	secret = "C3-" + rand.Text()
	p.l.ask(t, "add/app-passwd", map[string]any{"active": "1", "username": p.address, "app_name": name, "app_passwd": secret, "app_passwd2": secret, "protocols": protocols})
	var rows []struct {
		ID   json.Number `json:"id"`
		Name string      `json:"name"`
	}
	mustJSON(t, p.l.ask(t, "get/app-passwd/all/"+p.address, nil), &rows)
	for _, r := range rows {
		if r.Name == name {
			id, _ = r.ID.Int64()
		}
	}
	if id == 0 {
		t.Fatalf("Mailcow does not list %s: %+v", name, rows)
	}
	return secret, id
}

// inbox reads the real mailbox, over IMAP and with the person's own password: what
// muud has in its store proves nothing about Dovecot.
func (p *person) inbox(t *testing.T, search string) (found int, text string) {
	t.Helper()
	conn, err := tls.Dial("tcp", "dovecot-mailcow:993", &tls.Config{RootCAs: p.l.roots, ServerName: "mail.example.test", MinVersion: tls.VersionTLS12})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.Close() }()
	_ = conn.SetDeadline(time.Now().Add(30 * time.Second))
	in := bufio.NewReader(conn)
	command := func(line string) string {
		if _, err := fmt.Fprintf(conn, "a %s\r\n", line); err != nil {
			t.Fatal(err)
		}
		var out strings.Builder
		for {
			s, err := in.ReadString('\n')
			if err != nil {
				t.Fatalf("IMAP: %v after %q", err, out.String())
			}
			out.WriteString(s)
			if strings.HasPrefix(s, "a ") {
				return out.String()
			}
		}
	}
	if got := command(`LOGIN "` + p.address + `" "` + p.password + `"`); !strings.Contains(got, "a OK") {
		t.Fatalf("IMAP LOGIN: %s", got)
	}
	command("EXAMINE INBOX")
	got := command("SEARCH " + search)
	line, _, _ := strings.Cut(got, "\r\n")
	ids := strings.Fields(strings.TrimPrefix(line, "* SEARCH"))
	if len(ids) > 0 {
		text = command("FETCH " + ids[len(ids)-1] + " (FLAGS BODY.PEEK[])")
	}
	return len(ids), text
}

const noticeSearch = `HEADER X-Muu-Notice new-device`

func reasonOf(a answer, t *testing.T) string {
	t.Helper()
	m := a.json(t)
	if r, ok := m["reason"].(string); ok {
		return r
	}
	r, _ := m["muu_reason"].(string)
	return r
}

func TestLive(t *testing.T) {
	l := newLive(t)
	ana := l.person(t, "ana")

	// S3, S4, S6-4: an app signs in, reads, refreshes, and the mailbox is told.
	t.Run("a phone signs in, reads its mail and refreshes", l.fresh(func(t *testing.T) {
		before, _ := ana.inbox(t, noticeSearch) // a mailbox made again keeps its mail
		a := ana.phone(t, ana.password)
		if a.tokens.Limited || a.tokens.Login != ana.address || a.tokens.JMAP != liveIssuer+"/.well-known/jmap" {
			t.Errorf("%+v", a.tokens)
		}
		s := a.get(PathWellKnown)
		wantServed(t, "the session object", s)
		if u, _ := s.json(t)["apiUrl"].(string); u != liveIssuer+PathAPI {
			t.Errorf("apiUrl %q", u)
		}
		wantServed(t, "a refresh, which asks Mailcow", a.refresh())
		wantServed(t, "and on", a.get(PathWellKnown))
		var authnKind, marker string
		l.row(t, `SELECT authn, pw_marker FROM sessions WHERE public_id = $1`, []any{a.tokens.DeviceID}, &authnKind, &marker)
		if authnKind != "mailbox_password" || !regexp.MustCompile(`^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d`).MatchString(marker) {
			t.Errorf("authn %q, Mailcow's marker %q", authnKind, marker)
		}
		l.until(t, "the message about the new device", time.Minute, func() bool { n, _ := ana.inbox(t, noticeSearch); return n == before+1 })
		_, text := ana.inbox(t, noticeSearch)
		for _, want := range []string{"Auto-Submitted: auto-generated", "no-reply@" + liveHost, "Pixel de Ana"} {
			if !strings.Contains(text, want) {
				t.Errorf("no %q in\n%s", want, text)
			}
		}
		if strings.Contains(text, `\Seen`) || strings.Contains(text, "://") {
			t.Errorf("read already, or with an address in it:\n%s", text)
		}
	}))

	// S4: muud dies and comes back. The session is there; proofs from before are not.
	t.Run("a session survives muud being killed", l.fresh(func(t *testing.T) {
		a := ana.phone(t, ana.password)
		wantServed(t, "in use", a.get(PathWellKnown))
		l.restart(t, syscall.SIGKILL)
		r := a.request(http.MethodGet, liveIssuer+PathWellKnown, "", nil)
		a.prove(r)
		if got := a.send(r); got.status != http.StatusUnauthorized || got.json(t)["code"] != "dpopNonce" {
			t.Errorf("a proof with a nonce of before: %d %s", got.status, got.body)
		}
		wantServed(t, "with a new one", a.get(PathWellKnown))
		wantServed(t, "and refreshed", a.refresh())
	}))

	// E2, S3-7, S5-3: what app passwords give, with Mailcow's own rows and hashes.
	t.Run("app passwords give what they carry, and end with themselves", l.fresh(func(t *testing.T) {
		all, id := ana.appPassword(t, "phone", "imap_access", "smtp_access", "sieve_access")
		reads, _ := ana.appPassword(t, "reader", "imap_access")
		if code := ana.onPage(t, reads); code != "app_password_scope" {
			t.Errorf("one that only reads: %s", code)
		}
		a := ana.phone(t, all)
		if !a.tokens.Limited || a.tokens.ExpiresIn != 600 {
			t.Errorf("%+v", a.tokens)
		}
		wantServed(t, "in use", a.get(PathWellKnown))
		full := ana.phone(t, ana.password)
		wantServed(t, "a full one", full.get(PathWellKnown))
		l.ask(t, "delete/app-passwd", []string{fmt.Sprint(id)})
		if got := a.refresh(); reasonOf(got, t) != session.ReasonAppPasswordRevoked || got.json(t)["muu_wipe"] != false {
			t.Errorf("after deleting it in Mailcow: %d %s", got.status, got.body)
		}
		wantServed(t, "the full one goes on", full.refresh())
		// The last thing: whoever fails waits before the next try.
		if code := ana.onPage(t, "not the password"); code != "invalid_credentials" {
			t.Errorf("a wrong one: %s", code)
		}
	}))

	// V-4b: a read-only key is enough to tell them apart.
	t.Run("a read-only key sees the hashes", l.fresh(func(t *testing.T) {
		if raw := string(l.askWith(t, l.readKey, "get/app-passwd/all/"+ana.address, nil)); !strings.Contains(raw, `"password"`) || !regexp.MustCompile(`\{[A-Z0-9-]+\}`).MatchString(raw) {
			t.Errorf("no hash in what a read-only key gets (%d bytes)", len(raw))
		}
	}))

	// S5-2, S6: the order of things in a real theft.
	t.Run("a stolen phone: new password, then erase", l.fresh(func(t *testing.T) {
		stolen, other := ana.phone(t, ana.password), ana.phone(t, ana.password)
		wantServed(t, "in use", stolen.get(PathWellKnown))
		wantServed(t, "in use", other.get(PathWellKnown))
		var before, after string
		l.row(t, `SELECT pw_marker FROM sessions WHERE public_id = $1`, []any{stolen.tokens.DeviceID}, &before)
		// What changes in the first minute of a mailbox passes for its first password
		// (authn.creationSlack), and there was none before it.
		time.Sleep(time.Until(ana.born.Add(70 * time.Second)))
		old := ana.changePassword(t)
		l.restart(t, syscall.SIGTERM) // or wait the five minutes that an answer is kept
		if got := stolen.refresh(); reasonOf(got, t) != session.ReasonPasswordChanged || got.json(t)["muu_wipe"] != false {
			t.Fatalf("%d %s", got.status, got.body)
		}
		wantDenied(t, "the other phone", other.get(PathWellKnown), http.StatusUnauthorized, "sessionRevoked")
		fresh := ana.phone(t, ana.password)
		l.row(t, `SELECT pw_marker FROM sessions WHERE public_id = $1`, []any{fresh.tokens.DeviceID}, &after)
		if before == after || !fresh.tokens.Limited {
			t.Errorf("markers %q and %q; limited for a week: %t", before, after, fresh.tokens.Limited)
		}
		// Dovecot remembers a password for five minutes. What the old one gets meanwhile
		// is a session for a week, and not a full one (§5.19).
		if code := ana.onPage(t, old); code == "" {
			t.Log("Dovecot still takes the old password")
			if again := ana.phone(t, old); !again.tokens.Limited {
				t.Error("the old password got a full session")
			}
		}

		list := listOf(t, ana.webmail(t, http.MethodGet, PathDevices, "").body)
		if !list.CanManage || !list.CanWipe {
			t.Fatalf("the webmail with the new password: %+v", list)
		}
		if got := ana.webmail(t, http.MethodPost, closing(stolen.tokens.DeviceID), `{"wipe":true}`); got.status != http.StatusNoContent {
			t.Fatalf("the order: %d %s", got.status, got.body)
		}
		if got := stolen.get(PathWellKnown); got.json(t)["wipe"] != true {
			t.Errorf("the stolen phone is told %s", got.body)
		}
		if got := other.get(PathWellKnown); got.json(t)["wipe"] != false {
			t.Errorf("the other is told %s", got.body)
		}
		wantServed(t, "the new session", fresh.get(PathWellKnown))
	}))

	// V-1: Mailcow writes the change down also when it is the person who makes it, in
	// Mailcow's own page, and that is what a phone is closed by.
	t.Run("the person changes the password in Mailcow's own page", l.fresh(func(t *testing.T) {
		time.Sleep(time.Until(ana.born.Add(70 * time.Second)))
		a := ana.phone(t, ana.password)
		wantServed(t, "in use", a.get(PathWellKnown))
		ana.changePasswordHerself(t)
		if got := a.refresh(); reasonOf(got, t) != session.ReasonPasswordChanged {
			t.Errorf("%d %s", got.status, got.body)
		}
	}))

	eva := l.person(t, "eva")

	// S5, M-1: Mailcow's API down for hours, and back.
	t.Run("Mailcow goes away and comes back", l.fresh(func(t *testing.T) {
		a := eva.phone(t, eva.password)
		wantServed(t, "in use", a.get(PathWellKnown))
		l.mailcow.cut.Store(true)
		defer l.mailcow.cut.Store(false)
		wantServed(t, "for a while", a.refresh())
		wantServed(t, "and on", a.get(PathWellKnown))
		l.exec(t, `UPDATE sessions SET credentials_checked_at = credentials_checked_at - interval '25 hours', created_at = created_at - interval '25 hours' WHERE public_id = $1`, a.tokens.DeviceID)
		wantRefusal(t, "after a day", a.refresh(), http.StatusServiceUnavailable, "temporarily_unavailable", "verification_unavailable")
		if code := eva.onPage(t, eva.password); code != "unverifiable" {
			t.Errorf("signing in meanwhile: %s", code)
		}
		l.mailcow.cut.Store(false)
		l.until(t, "the phone to go on by itself", 2*time.Minute, func() bool {
			time.Sleep(5 * time.Second)
			return a.refresh().status == http.StatusOK
		})
		wantServed(t, "and on", a.get(PathWellKnown))
	}))

	// S6: observation, and one phone closing another.
	t.Run("a new phone closes nobody until it is trusted", l.fresh(func(t *testing.T) {
		a, b := eva.phone(t, eva.password), eva.phone(t, eva.password)
		wantServed(t, "in use", a.get(PathWellKnown))
		wantServed(t, "in use", b.get(PathWellKnown))
		wantDenied(t, "at once", a.post(closing(b.tokens.DeviceID), ""), http.StatusForbidden, "insufficientScope")
		l.exec(t, `UPDATE sessions SET created_at = created_at - interval '11 minutes' WHERE public_id = $1`, a.tokens.DeviceID)
		wantServed(t, "the refresh that ends it", a.refresh())
		if got := a.post(closing(b.tokens.DeviceID), `{"wipe":true}`); got.status != http.StatusOK || got.json(t)["wipe"] != false {
			t.Errorf("%d %s", got.status, got.body)
		}
		wantDenied(t, "the other", b.get(PathWellKnown), http.StatusUnauthorized, "sessionRevoked")
	}))

	// S9.
	t.Run("a phone is added with a QR code", l.fresh(func(t *testing.T) {
		a := l.app(t)
		a.discover()
		a.register()
		var shown shownPairing
		got := eva.webmail(t, http.MethodPost, oauth.PathPairing, "{}")
		mustJSON(t, got.body, &shown)
		if got.status != http.StatusCreated {
			t.Fatalf("%d %s", got.status, got.body)
		}
		number, _ := a.scan(shown.QR)
		wantRefusal(t, "before the number", a.askToBeLetIn(), http.StatusBadRequest, "authorization_pending", "")
		if p := pairingOf(t, eva.webmail(t, http.MethodPost, oauth.PathPairing+"/"+shown.ID+"/approve", `{"matchCode":"`+number+`"}`).body); p.State != oauth.PairingApproved {
			t.Fatalf("%+v", p)
		}
		in := a.askToBeLetIn()
		if in.status != http.StatusOK {
			t.Fatalf("%d %s", in.status, in.body)
		}
		a.keep(in)
		wantServed(t, "in use", a.get(PathWellKnown))
		wantServed(t, "and refreshed", a.refresh())
		if got := ana.webmail(t, http.MethodPost, oauth.PathPairing, "{}"); got.status != http.StatusForbidden || got.json(t)["code"] != "recent_password" {
			t.Errorf("a mailbox whose password has just changed: %d %s", got.status, got.body)
		}
	}))

	// S5-4: an open stream ends with a revocation written by another process.
	t.Run("muuctl closes a phone and its stream", l.fresh(func(t *testing.T) {
		a := eva.phone(t, eva.password)
		wantServed(t, "in use", a.get(PathWellKnown))
		r := a.request(http.MethodGet, liveIssuer+PathEventSource+"?types=*&closeafter=no&ping=30", "", nil)
		a.prove(r)
		long := *l.web
		long.Timeout = 0
		stream, err := long.Do(r)
		if err != nil || stream.StatusCode != http.StatusOK {
			t.Fatalf("%v %+v", err, stream)
		}
		defer func() { _ = stream.Body.Close() }()
		ended := make(chan struct{})
		go func() { _, _ = io.Copy(io.Discard, stream.Body); close(ended) }()
		if out := l.muuctl(t, "", "session", "list", "-account", eva.address); !strings.Contains(out, a.tokens.DeviceID) {
			t.Errorf("not listed:\n%s", out)
		}
		out := l.muuctl(t, "erase\n", "session", "revoke", "-id", a.tokens.DeviceID, "-wipe")
		if !strings.Contains(out, "Ended 1 session") {
			t.Errorf("\n%s", out)
		}
		if got := a.get(PathWellKnown); got.json(t)["wipe"] != true || reasonOf(got, t) != session.ReasonAdminRevoked {
			t.Errorf("%s", got.body)
		}
		select {
		case <-ended:
		case <-time.After(45 * time.Second):
			t.Error("its stream is still open")
		}
		if out := l.muuctl(t, "", "session", "list", "-account", eva.address, "-all"); !strings.Contains(out, "told to erase") {
			t.Errorf("\n%s", out)
		}
	}))

	// S4-4.
	t.Run("the master key is rotated", l.fresh(func(t *testing.T) {
		a, over := eva.phone(t, eva.password), eva.phone(t, eva.password)
		wantServed(t, "in use", a.get(PathWellKnown))
		wantServed(t, "in use", over.get(PathWellKnown))
		l.muuctl(t, "", "session", "revoke", "-id", over.tokens.DeviceID)
		oldKey, newKey := l.env["MUU_MASTER_KEY"], masterKey(t, 2)
		l.env["MUU_MASTER_KEY"] = newKey + "," + oldKey
		l.muuctl(t, "", "key", "rotate")
		l.env["MUU_MASTER_KEY"] = newKey
		l.restart(t, syscall.SIGTERM)
		wantRefusal(t, "with its old registration", a.refresh(), http.StatusBadRequest, "invalid_client", "client_unknown")
		a.register()
		wantServed(t, "with a new one", a.refresh())
		wantServed(t, "and on", a.get(PathWellKnown))
		over.clientID = a.clientID
		if got := over.refresh(); reasonOf(got, t) != session.ReasonAdminRevoked {
			t.Errorf("one that was over: %d %s", got.status, got.body)
		}
	}))

	// S5-1, through the accounts API, with Mailcow doing its part.
	t.Run("read-only, suspended, resumed, disabled and deleted", l.fresh(func(t *testing.T) {
		out := l.muuctl(t, "", "service-account", "create", "-domain", liveDomain, "-scopes", "accounts:write")
		key := regexp.MustCompile(`(?m)^msa1_\S+$`).FindString(out)
		if key == "" {
			t.Fatal("no key")
		}
		admin := func(method, address, op string) answer {
			t.Helper()
			a, body := l.app(t), "{}"
			if method == http.MethodDelete {
				body = `{"confirm":"` + address + `"}`
			}
			r := a.request(method, liveIssuer+"/admin/accounts/"+address+op, "application/json", strings.NewReader(body))
			r.Header.Set("Authorization", "Bearer "+key)
			return a.send(r)
		}
		leo := l.person(t, "leo")
		for _, p := range []*person{eva, leo} {
			l.muuctl(t, "", "account", "manage", p.address)
		}

		a := leo.phone(t, leo.password)
		wantServed(t, "in use", a.get(PathWellKnown))
		if got := admin(http.MethodPost, leo.address, "/readonly"); got.status != http.StatusOK {
			t.Fatalf("read-only: %d %s", got.status, got.body)
		}
		s := a.get(PathWellKnown)
		wantServed(t, "read-only keeps the phone", s)
		if !strings.Contains(string(s.body), `"isReadOnly":true`) {
			t.Errorf("not said to the phone: %s", s.body)
		}
		before, _ := leo.inbox(t, noticeSearch)
		leo.phone(t, leo.password)
		l.until(t, "the message in a read-only mailbox", time.Minute, func() bool { n, _ := leo.inbox(t, noticeSearch); return n == before+1 })

		b := eva.phone(t, eva.password)
		wantServed(t, "in use", b.get(PathWellKnown))
		if got := admin(http.MethodPost, eva.address, "/suspend"); got.status != http.StatusOK {
			t.Fatalf("suspending: %d %s", got.status, got.body)
		}
		if got := b.get(PathWellKnown); reasonOf(got, t) != session.ReasonAccountSuspended || got.json(t)["wipe"] != false {
			t.Errorf("suspended: %d %s", got.status, got.body)
		}
		if got := admin(http.MethodPost, eva.address, "/resume"); got.status != http.StatusOK {
			t.Fatalf("resuming: %d %s", got.status, got.body)
		}
		l.until(t, "Dovecot to let them in again", 2*time.Minute, func() bool {
			return eva.webmail(t, http.MethodGet, PathWellKnown, "").status == http.StatusOK
		})
		c := eva.phone(t, eva.password)
		wantServed(t, "back", c.get(PathWellKnown))
		l.muuctl(t, "", "account", "disable", eva.address)
		l.until(t, "the phone of a disabled account to be closed", time.Minute, func() bool {
			return reasonOf(c.get(PathWellKnown), t) == session.ReasonAccountDisabled
		})

		if got := admin(http.MethodDelete, leo.address, ""); got.status != http.StatusOK && got.status != http.StatusAccepted && got.status != http.StatusNoContent {
			t.Fatalf("deleting: %d %s", got.status, got.body)
		}
		if got := a.get(PathWellKnown); reasonOf(got, t) != session.ReasonAccountDeleted || got.json(t)["wipe"] != true {
			t.Errorf("deleted: %d %s", got.status, got.body)
		}
	}))

	// S2, S7: what the edge serves.
	t.Run("the edge", l.fresh(func(t *testing.T) {
		a := l.app(t)
		a.discover()
		a.register()
		page := a.send(a.request(http.MethodGet, a.authorizeURL(), "", nil))
		if csp := page.header.Values("Content-Security-Policy"); len(csp) != 1 || !strings.Contains(csp[0], "form-action 'self'") || strings.Contains(string(page.body), "<script") {
			t.Errorf("the sign-in page: %q", csp)
		}
		if h := page.header.Get("Referrer-Policy"); h != "strict-origin" {
			t.Errorf("Referrer-Policy %q", h)
		}
		for path, want := range map[string]string{
			"/oauth/discovery?domain=" + liveDomain: `"status":"here"`,
			"/oauth/discovery?domain=nobody.test":   `"status":"unknown"`,
			"/pair":                                 `<div id="root">`,
		} {
			if got := a.send(a.request(http.MethodGet, liveIssuer+path, "", nil)); got.status != http.StatusOK || !strings.Contains(string(got.body), want) {
				t.Errorf("%s: %d %.200s", path, got.status, got.body)
			}
		}
		other := a.request(http.MethodGet, "https://other.example.test"+oauth.PathServerMetadata, "", nil)
		if got := a.send(other); got.status != http.StatusNotFound {
			t.Errorf("a host that is no issuer: %d", got.status)
		}
	}))

	t.Run("turned off it is as if it had never been", l.fresh(func(t *testing.T) {
		l.env["MUU_OAUTH"] = "0"
		l.restart(t, syscall.SIGTERM)
		for _, path := range []string{oauth.PathServerMetadata, oauth.PathAuthorize, PathDevices, oauth.PathDiscovery} {
			a := l.app(t)
			if got := a.send(a.request(http.MethodGet, liveIssuer+path, "", nil)); got.status != http.StatusNotFound {
				t.Errorf("%s: %d", path, got.status)
			}
		}
		if got := ana.webmail(t, http.MethodGet, PathWellKnown, ""); got.status != http.StatusOK {
			t.Errorf("the webmail: %d", got.status)
		}
	}))

	// Nothing that opens anything is in the log.
	t.Run("the log has no secrets", l.fresh(func(t *testing.T) {
		raw, err := os.ReadFile(l.log.Name())
		if err != nil {
			t.Fatal(err)
		}
		for name, pattern := range map[string]string{"an access token": `mat1_`, "a refresh token": `mrt1_`, "a password": `(A1|B2|C3|D4)-[A-Z2-7]{26}`, "a proof": `eyJ[A-Za-z0-9_-]{20,}`, "a service key": `msa1_[a-z0-9]{8,}_`} {
			if m := regexp.MustCompile(pattern).Find(raw); m != nil {
				t.Errorf("the log has %s", name)
			}
		}
		if bytes.Contains(raw, []byte("panic")) {
			t.Error("muud panicked")
		}
	}))
}
