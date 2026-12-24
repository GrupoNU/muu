package jmaphttp

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/GrupoNU/muu/internal/branding"
	"github.com/GrupoNU/muu/internal/oauth"
)

// Discovery (docs/specs/L2-device-sessions.md §5.18 and §11, S7).

type fakeDomains struct {
	mu    sync.Mutex
	with  []string
	asked []string
	err   error
}

func (f *fakeDomains) HasAccountInDomain(_ context.Context, domain string) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.asked = append(f.asked, domain)
	return slices.Contains(f.with, domain), f.err
}

type discoveryCounter struct{ got []string }

func (c *discoveryCounter) IncDiscovery(status string) { c.got = append(c.got, status) }

type discoveryFixture struct {
	*oauthFixture
	domains *fakeDomains
	counter *discoveryCounter
}

// newDiscoveryFixture is an installation where mail.example.test declares
// example.test, mail.other.test declares other.test, webmail.example.test
// declares nothing, and there is a mailbox at free.test.
func newDiscoveryFixture(t *testing.T, mutate func(*Config)) *discoveryFixture {
	t.Helper()
	fx := &discoveryFixture{domains: &fakeDomains{with: []string{"free.test"}}, counter: &discoveryCounter{}}
	fx.oauthFixture = newOAuthFixture(t, func(c *Config, _ *AuthConfig) {
		writeBrandFile(t, c.BrandingDir, "mail.other.test", branding.File{Name: "Other", Domains: []string{"other.test"}})
		c.OAuth.Discovery = &DiscoveryConfig{Directory: fx.domains, Recorder: fx.counter}
		if mutate != nil {
			mutate(c)
		}
	})
	return fx
}

func (fx *discoveryFixture) ask(host, domain string) *httptest.ResponseRecorder {
	return fx.get(host, oauth.PathDiscovery+"?"+url.Values{"domain": {domain}}.Encode())
}

// The first mutation of S7: "here" where another host declares the domain.
func TestDiscoveryRespectsBinding(t *testing.T) {
	t.Parallel()
	const generic = "webmail.example.test"
	here := func(domain, host string) string {
		return `{"domain":"` + domain + `","status":"here","issuer":"https://` + host +
			`","jmapSessionUrl":"https://` + host + `/.well-known/jmap"}`
	}
	fx := newDiscoveryFixture(t, nil)
	// Mailboxes of a declared domain do not open another door to it.
	fx.domains.with = append(fx.domains.with, "example.test", "other.test")
	for _, c := range []struct{ host, domain, want string }{
		{oaHost, "example.test", here("example.test", oaHost)},
		{oaHost, " Example.TEST. ", here("example.test", oaHost)},
		{oaHost, "other.test", `{"domain":"other.test","status":"elsewhere","origin":"https://mail.other.test"}`},
		{generic, "example.test", `{"domain":"example.test","status":"elsewhere","origin":"https://mail.example.test"}`},
		// A host that declares domains serves no other, whoever has a mailbox.
		{oaHost, "free.test", `{"domain":"free.test","status":"unknown"}`},
		{generic, "free.test", here("free.test", generic)},
		{generic, "nobody.test", `{"domain":"nobody.test","status":"unknown"}`},
		// Neither above nor below a declared domain.
		{oaHost, "sub.example.test", `{"domain":"sub.example.test","status":"unknown"}`},
	} {
		w := fx.ask(c.host, c.domain)
		if got := strings.TrimSpace(w.Body.String()); w.Code != http.StatusOK || got != c.want {
			t.Errorf("%s about %s: %d %s\nwant %s", c.host, c.domain, w.Code, got, c.want)
		}
		if h := w.Header(); h.Get("Cache-Control") != "no-store" || h.Get("Vary") != "Host" {
			t.Errorf("%s about %s: %v", c.host, c.domain, h)
		}
	}
	if slices.Contains(fx.domains.asked, "example.test") || slices.Contains(fx.domains.asked, "other.test") {
		t.Errorf("a declared domain was looked up: %v", fx.domains.asked)
	}
	if got := strings.Join(fx.counter.got, ","); got != "here,here,elsewhere,elsewhere,unknown,here,unknown,unknown" {
		t.Errorf("counted %s", got)
	}
}

// Two hosts that declare one domain: neither may be promised, nor named.
func TestDiscoveryOfAConflict(t *testing.T) {
	t.Parallel()
	fx := newDiscoveryFixture(t, func(c *Config) {
		// By hand: the writer refuses to create it.
		dir := filepath.Join(c.BrandingDir, "mail.twin.test")
		if err := os.MkdirAll(dir, 0o750); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "branding.json"), []byte(`{"name":"Twin","domains":["example.test"]}`), 0o600); err != nil {
			t.Fatal(err)
		}
	})
	fx.domains.with = []string{"example.test"}
	for _, host := range []string{oaHost, "mail.twin.test", "webmail.example.test"} {
		w := fx.ask(host, "example.test")
		if got := strings.TrimSpace(w.Body.String()); got != `{"domain":"example.test","status":"unknown"}` {
			t.Errorf("%s: %d %s", host, w.Code, got)
		}
	}
}

// With no binding at all every host lets everybody in, and still only claims
// the domains it has.
func TestDiscoveryWithoutBindings(t *testing.T) {
	t.Parallel()
	fx := newDiscoveryFixture(t, func(c *Config) { c.BrandingDir = t.TempDir() })
	for domain, status := range map[string]string{"free.test": "here", "example.test": "unknown"} {
		if w := fx.ask("webmail.example.test", domain); !strings.Contains(w.Body.String(), `"status":"`+status+`"`) {
			t.Errorf("%s: %d %s", domain, w.Code, w.Body)
		}
	}
}

// The second mutation of S7: taking an address.
func TestDiscoveryRefusesMailboxes(t *testing.T) {
	t.Parallel()
	fx := newDiscoveryFixture(t, nil)
	for _, query := range []string{
		"domain=ana%40example.test", "domain=%40example.test", "domain=ana@example.test", "domain=example.test%40",
		"", "domain=", "domain=example", "domain=*.example.test", "domain=example.test%3A443",
		"domain=https%3A%2F%2Fexample.test", "domain=example.test%00", "domain=b%C3%BCcher.test", "domain=exa_mple.test",
		"domain=example.test&domain=other.test", "domain=example.test&x=%zz", "email=ana%40example.test",
		"domain=" + strings.Repeat("a.", 130) + "test",
	} {
		w := fx.get("webmail.example.test", oauth.PathDiscovery+"?"+query)
		body := w.Body.String()
		if w.Code != http.StatusBadRequest || !strings.Contains(body, `"error":"invalid_request"`) ||
			!strings.Contains(body, `"muu_code":"malformed"`) {
			t.Errorf("%q: %d %s", query, w.Code, body)
		}
		if strings.Contains(body, "ana") {
			t.Errorf("%q came back: %s", query, body)
		}
		fx.clock.Advance(5e9) // not what this is about
	}
	if len(fx.domains.asked) != 0 {
		t.Errorf("the store was asked about %q", fx.domains.asked)
	}
	if strings.Contains(fx.logs.String(), "ana") {
		t.Error("an address reached the log")
	}
}

// Off, and on a host that is no issuer, there is nothing there.
func TestDiscoveryOffIsInvisible(t *testing.T) {
	t.Parallel()
	target := oauth.PathDiscovery + "?domain=example.test"
	check := func(name string, fx *oauthFixture, host string) {
		t.Helper()
		got, want := fx.get(host, target), fx.get(host, "/no/such/route")
		if got.Code != http.StatusNotFound || got.Body.String() != want.Body.String() || !sameHeaders(got, want) {
			t.Errorf("%s: %d %s %v", name, got.Code, got.Body, got.Header())
		}
	}
	off := newOAuthFixture(t, nil)
	check("MUU_DISCOVERY=0", off, oaHost)
	if w := off.get(oaHost, oauth.PathServerMetadata); w.Code != http.StatusOK || strings.Contains(w.Body.String(), "discovery") {
		t.Errorf("the metadata announces what is off: %s", w.Body)
	}
	check("MUU_OAUTH=0", newDiscoveryFixture(t, func(c *Config) { c.OAuth = nil }).oauthFixture, oaHost)
	on := newDiscoveryFixture(t, nil)
	check("a host nobody configured", on.oauthFixture, "evil.test")
	check("another port", on.oauthFixture, oaHost+":8443")
	if w := on.get(oaHost, oauth.PathServerMetadata); !strings.Contains(w.Body.String(),
		`"muu_discovery_endpoint":"https://mail.example.test/oauth/discovery"`) {
		t.Errorf("the metadata does not announce it: %s", w.Body)
	}
}

// A list of domains is worth trying one by one only without this. An IPv6
// client is its network, as in every other limit.
func TestDiscoveryIsLimitedPerNetwork(t *testing.T) {
	t.Parallel()
	fx := newDiscoveryFixture(t, nil)
	from := func(ip string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(http.MethodGet, oauth.PathDiscovery+"?domain=example.test", nil)
		r.Host = oaHost
		return fx.do(fromIP(r, ip))
	}
	for i := range discoveriesPerMinute {
		if w := from([]string{"2001:db8::1", "2001:db8::2"}[i%2]); w.Code != http.StatusOK {
			t.Fatalf("question %d: %d", i, w.Code)
		}
	}
	w := from("2001:db8::3")
	if w.Code != http.StatusTooManyRequests || w.Header().Get("Retry-After") == "" ||
		!strings.Contains(w.Body.String(), `"error":"rate_limited"`) {
		t.Errorf("%d %s", w.Code, w.Body)
	}
	if w := from("2001:db8:0:1::1"); w.Code != http.StatusOK {
		t.Errorf("somebody else: %d", w.Code)
	}
}

func TestDiscoveryWhenTheStoreFails(t *testing.T) {
	t.Parallel()
	fx := newDiscoveryFixture(t, nil)
	fx.domains.err = errors.New("no database")
	w := fx.ask("webmail.example.test", "free.test")
	if w.Code != http.StatusServiceUnavailable || !strings.Contains(w.Body.String(), `"muu_code":"backend_unavailable"`) {
		t.Errorf("%d %s", w.Code, w.Body)
	}
	if got := strings.Join(fx.counter.got, ","); got != DiscoveryBackend {
		t.Errorf("counted %s", got)
	}
}
