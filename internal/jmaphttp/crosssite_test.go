package jmaphttp

import (
	"maps"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/GrupoNU/muu/internal/oauth"
)

// guardedRoutes are the routes behind the mailbox authenticator that are not a read.
func guardedRoutes(s *Server) map[string]route {
	out := map[string]route{}
	for _, rt := range s.routes() {
		if rt.public || rt.serviceScope != "" || (rt.method == http.MethodGet && !rt.sameOrigin) {
			continue
		}
		out[rt.method+" "+rt.pattern] = rt
	}
	return out
}

// TestEveryWriteDeclaresItsBody pins what each route that changes something takes. A
// new one is refused to other sites whatever is written here; what fails is nobody
// having said what it takes.
func TestEveryWriteDeclaresItsBody(t *testing.T) {
	t.Parallel()
	want := map[string]bodyKind{
		"POST " + PathAPI:                  bodyJSONOwn,
		"POST " + PathUpload:               bodyAny,
		"POST " + PathToken:                bodyJSON,
		"POST " + PathTokenRevoke:          bodyJSON,
		"POST " + PathImageProxySign:       bodyJSON,
		"PUT " + PathBrandingAdminBrand:    bodyNone,
		"PUT " + PathBrandingAdminAsset:    bodyNone,
		"DELETE " + PathBrandingAdminAsset: bodyNone,
		"POST " + PathBrandingAdminReset:   bodyNone,
		"GET " + PathDevices:               bodyNone,
		"POST " + PathDeviceRevoke:         bodyJSON,
		"POST " + PathDevicesOthers:        bodyJSON,

		"POST " + oauth.PathPairing:                   bodyJSON,
		"GET " + oauth.PathPairing + "/{id}":          bodyNone,
		"POST " + oauth.PathPairing + "/{id}/approve": bodyJSON,
	}
	s, _, _, _ := newTestServer(t, nil)
	got := map[string]bodyKind{}
	for name, rt := range guardedRoutes(s) {
		got[name] = rt.body
	}
	if !maps.Equal(got, want) {
		t.Errorf("bodies by route:\n got %v\nwant %v", got, want)
	}
}

// ask makes one authenticated request, and reports its status and whether it was
// turned away for where it comes from.
func ask(s *Server, rt route, header map[string]string) (status int, foreign bool) {
	path := strings.NewReplacer("{accountId}", "a1", "{kind}", "logo", "{asset}", "logo").Replace(rt.pattern)
	r := httptest.NewRequest(rt.method, path, strings.NewReader("{}"))
	r.Host = "mail.example.com"
	r.SetBasicAuth("user@example.com", testPassword)
	r.Header.Set("Content-Type", "application/json")
	for name, value := range header {
		r.Header.Set(name, value)
	}
	w := httptest.NewRecorder()
	s.Handler().ServeHTTP(w, r)
	return w.Code, w.Code == http.StatusForbidden && strings.Contains(w.Body.String(), "another site")
}

// Audit of S6, M-2, mutation: a route without the check. A browser that was once
// given the password in its own dialog adds it to what any page sends.
func TestOtherSitesCannotAct(t *testing.T) {
	t.Parallel()
	const here = "https://mail.example.com"
	for _, tc := range []struct {
		name    string
		origins []string
		header  map[string]string
		foreign bool
	}{
		// Mail clients of other people's, which say nothing of the sort.
		{"a mail client", nil, nil, false},
		{"the webmail", nil, map[string]string{"Origin": here, "Sec-Fetch-Site": "same-origin"}, false},
		{"the webmail, behind the edge", nil, map[string]string{"Origin": here, "X-Forwarded-Proto": "https"}, false},
		{"a development server", nil, map[string]string{"Origin": "http://mail.example.com"}, false},
		{"another site", nil, map[string]string{"Origin": "https://evil.test", "Sec-Fetch-Site": "cross-site"}, true},
		{"an old browser", nil, map[string]string{"Origin": "https://evil.test"}, true},
		{"one that hides the origin", nil, map[string]string{"Origin": "null"}, true},
		{"one that only says how", nil, map[string]string{"Sec-Fetch-Site": "cross-site"}, true},
		{"a neighbor", nil, map[string]string{"Sec-Fetch-Site": "same-site"}, true},
		{"a name that begins like ours", nil, map[string]string{"Origin": here + ".evil.test"}, true},
		{"another port", nil, map[string]string{"Origin": here + ":8443"}, true},
		{"this host without TLS", nil, map[string]string{"Origin": "http://mail.example.com", "X-Forwarded-Proto": "https"}, true},
		{"one the operator listed", []string{testOrigin}, map[string]string{"Origin": testOrigin, "Sec-Fetch-Site": "cross-site"}, false},
		{"one the operator did not", []string{testOrigin}, map[string]string{"Origin": "https://evil.test"}, true},
	} {
		s, _, _, _ := newTestServer(t, func(c *Config) { c.AllowedOrigins = tc.origins })
		for name, rt := range guardedRoutes(s) {
			if isOAuthPath(rt.pattern) {
				continue // devices_test.go
			}
			if status, foreign := ask(s, rt, tc.header); foreign != tc.foreign || status == http.StatusUnsupportedMediaType {
				t.Errorf("%s, %s: %d, turned away: %t, want %t", tc.name, name, status, foreign, tc.foreign)
			}
		}
	}
	// "*" is for pages that bring their own credential, and a form does not.
	s, _, _, _ := newTestServer(t, func(c *Config) { c.AllowedOrigins = []string{"*"} })
	for name, rt := range guardedRoutes(s) {
		if isOAuthPath(rt.pattern) {
			continue
		}
		_, foreign := ask(s, rt, map[string]string{"Origin": "https://client.test", "Sec-Fetch-Site": "cross-site"})
		if want := name == "POST "+PathBrandingAdminReset; foreign != want {
			t.Errorf("anybody allowed, %s: turned away: %t, want %t", name, foreign, want)
		}
	}
}

// What a form can send is not JSON.
func TestJSONRoutesAskForTheType(t *testing.T) {
	t.Parallel()
	s, _, _, _ := newTestServer(t, nil)
	for name, rt := range guardedRoutes(s) {
		if (rt.body != bodyJSON && rt.body != bodyJSONOwn) || isOAuthPath(rt.pattern) {
			continue // the last ones, in devices_test.go
		}
		for _, contentType := range []string{"text/plain", "application/x-www-form-urlencoded", ""} {
			if status, _ := ask(s, rt, map[string]string{"Content-Type": contentType}); status != http.StatusUnsupportedMediaType {
				t.Errorf("%s as %q: %d", name, contentType, status)
			}
		}
		if status, _ := ask(s, rt, map[string]string{"Content-Type": "application/json; charset=utf-8"}); status == http.StatusUnsupportedMediaType {
			t.Errorf("%s refuses JSON", name)
		}
	}
	if status, _ := ask(s, guardedRoutes(s)["POST "+PathUpload], map[string]string{"Content-Type": "message/rfc822"}); status == http.StatusUnsupportedMediaType {
		t.Error("an upload has to be of a type")
	}
}

// Reads are left alone: another site cannot read the answer.
func TestReadsAreNotGuarded(t *testing.T) {
	t.Parallel()
	s, _, _, _ := newTestServer(t, nil)
	w := doReq(s, http.MethodGet, PathWellKnown, "", true, map[string]string{"Origin": "https://evil.test", "Sec-Fetch-Site": "cross-site"})
	if w.Code != http.StatusOK {
		t.Errorf("%d", w.Code)
	}
}
