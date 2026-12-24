package jmaphttp

import (
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"
)

// queryCapabilities is every query parameter whose VALUE is an access
// capability somewhere in muud: whoever reads it off a log line holds the
// access it grants. A new one belongs here in the same change that introduces
// it, and the test below then forces the public edge to redact it.
var queryCapabilities = map[string]string{
	TokenQueryParam: "push/blob token (token.go), 10-minute TTL", // secret-guard:allow — describes a query parameter, not a secret
	"sig":           "signed mailbox-export URL (admin_accounts_handlers.go handleExportDownload): the whole mailbox for 24 h, no login",
	"token":         "forwarding-verification token (forwarding.go)", // secret-guard:allow — describes a query parameter, not a secret
}

// queryPersonal is every query parameter that says who somebody is. No access
// is lost if it is read, but a log is not the place for it.
var queryPersonal = map[string]string{
	"login_hint":  "the address of whoever is signing in (oauth.go)",
	"device_name": "the name of their phone (oauth.go)",
}

// headersNeverLogged are the fields of the log entry the edge drops, spelled as
// Caddy spells them: Go's canonical header names.
var headersNeverLogged = map[string]string{
	"resp_headers>Location": "the redirect of an app's sign-in carries the authorization code",
	"request>headers>Dpop":  "a proof of possession, good for as long as its nonce",
}

// caddyfiles are the edge configurations that write an access log: the
// generic one baked into the muu-web release image, plus any private
// deployment overlay in the checkout (deploy/<name>/Caddyfile*; those
// directories are git-ignored, so an operator's own edge config is pinned too).
//
// deploy/relay is left out: that edge is muu-relay's, not muud's, and it writes
// no access log at all (internal/relay, TestExampleProxyLogsNoRequest).
func caddyfiles(t *testing.T) []string {
	t.Helper()
	overlays, err := filepath.Glob("../../deploy/*/Caddyfile*")
	if err != nil {
		t.Fatal(err)
	}
	overlays = slices.DeleteFunc(overlays, func(path string) bool {
		return filepath.Base(filepath.Dir(path)) == "relay"
	})
	return append([]string{"../../deploy/Caddyfile"}, overlays...)
}

// TestCaddyAccessLogRedactsEveryQueryCapability pins the edge's access log
// against the code (security audit 2026-12-15, AUTH-5: the export `sig` was
// written to disk in clear because the filter only knew the push/blob
// tokens), in every Caddyfile that ships.
func TestCaddyAccessLogRedactsEveryQueryCapability(t *testing.T) {
	for _, path := range caddyfiles(t) {
		t.Run(path, func(t *testing.T) {
			raw, err := os.ReadFile(path) // #nosec G304 -- fixed test fixture paths
			if err != nil {
				t.Fatalf("reading %s: %v", path, err)
			}
			text := strings.ReplaceAll(string(raw), "\r\n", "\n")

			block := regexp.MustCompile(`(?s)request>uri query \{\n(.*?)\n\s*\}`).FindStringSubmatch(text)
			if block == nil {
				t.Fatal("the access log has no `request>uri query` filter")
			}
			redacted := map[string]bool{}
			for _, m := range regexp.MustCompile(`(?m)^\s*replace\s+(\S+)\s+REDACTED\s*$`).FindAllStringSubmatch(block[1], -1) {
				redacted[m[1]] = true
			}
			for _, params := range []map[string]string{queryCapabilities, queryPersonal} {
				for param, what := range params {
					if !redacted[param] {
						t.Errorf("query parameter %q (%s) reaches the access log unredacted", param, what)
					}
				}
			}
			for field, what := range headersNeverLogged {
				if !regexp.MustCompile(`(?m)^\s*` + regexp.QuoteMeta(field) + ` delete$`).MatchString(text) {
					t.Errorf("%s reaches the access log: %s", field, what)
				}
			}
		})
	}
}
