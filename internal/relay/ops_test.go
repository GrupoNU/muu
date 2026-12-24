package relay

import (
	"context"
	"io"
	"net"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"
)

func scrape(t *testing.T, s *Server) string {
	t.Helper()
	var b strings.Builder
	if err := s.events.registry.Write(&b); err != nil {
		t.Fatal(err)
	}
	return b.String()
}

func TestMetrics(t *testing.T) {
	r := newRig(t)
	reg := r.registered(PlatformAPNs, testDevice)
	expect(t, "accepted", r.push(reg.Endpoint), http.StatusCreated, "")
	r.provider.result = Result{Outcome: InvalidToken, Reason: "BadDeviceToken"}
	expect(t, "bad token", r.push(r.sealed()), http.StatusGone, codeDeviceGone)
	r.provider.result = Result{Outcome: Unavailable, Reason: "ServiceUnavailable", RetryAfter: apnsServerErrorRetry}
	another := func(g *registration) { g.token = strings.Repeat("bb", 32) } // the first is now known to be dead
	expect(t, "Apple down", r.push(r.sealed(another)), http.StatusServiceUnavailable, codeUnavailable)
	r.provider.result = Result{}
	expect(t, "unknown", r.push(testOrigin+"/p/v1/x"), http.StatusNotFound, codeEndpointUnknown)
	pushUntilRefused(r, 5, func(int) string { return r.sealed(another) }, setHeader("Urgency", "low"))
	r.registerAs(testPeer, PlatformAPNs, "zz", r.signer.PublicKey())
	r.registerAs(testPeer, "a platform the client made up", testDevice, r.signer.PublicKey())
	expect(t, "revoke", r.unregister(reg.Endpoint, reg.RevokeToken), http.StatusNoContent, "")

	got := scrape(t, r.server)
	for _, want := range []string{
		`relay_requests_total{result="accepted"} 4`,
		`relay_requests_total{result="device_gone"} 1`,
		`relay_requests_total{result="unavailable"} 1`,
		`relay_requests_total{result="endpoint_unknown"} 1`,
		`relay_requests_total{result="rate_limited"} 1`,
		`relay_provider_requests_total{provider="apns",reason="",result="accepted"} 4`,
		`relay_provider_requests_total{provider="apns",reason="BadDeviceToken",result="invalid_token"} 1`,
		// The count that will tell whether Apple's fifteen minutes cost much.
		`relay_provider_requests_total{provider="apns",reason="ServiceUnavailable",result="unavailable"} 1`,
		`relay_provider_latency_seconds_count{provider="apns"} 6`,
		`relay_rate_limited_total{scope="device_silent"} 1`,
		`relay_registrations_total{platform="apns",result="ok"} 1`,
		`relay_registrations_total{platform="apns",result="bad_request"} 1`,
		`relay_registrations_total{platform="unknown",result="bad_request"} 1`,
		`relay_revocations 1`,
		`relay_provider_token_age_seconds{provider="fcm"} 90`,
		`relay_build_info{`,
	} {
		if !strings.Contains(got, want) {
			t.Errorf("the scrape lacks %s", want)
		}
	}
	if strings.Contains(got, "made up") || strings.Contains(got, testDevice) {
		t.Error("a label came from a request")
	}
	if t.Failed() {
		t.Log(got)
	}
}

// Every label value the relay can produce is on a list somewhere in the code. A
// new one has to be added here on purpose.
func TestMetricLabelsAreClosedSets(t *testing.T) {
	e := newEvents()
	e.registered("made up", "ok")
	e.registered(PlatformFCM, "ok")
	var b strings.Builder
	if err := e.registry.Write(&b); err != nil {
		t.Fatal(err)
	}
	var platforms []string
	for _, m := range regexp.MustCompile(`platform="([^"]*)"`).FindAllStringSubmatch(b.String(), -1) {
		platforms = append(platforms, m[1])
	}
	slices.Sort(platforms)
	if !slices.Equal(platforms, []string{"fcm", "unknown"}) {
		t.Errorf("platforms = %v", platforms)
	}
	for o := Accepted; o <= Rejected; o++ {
		if o.String() == "unknown" {
			t.Errorf("outcome %d has no name", o)
		}
	}
}

func TestMetricsListenerNeedsItsToken(t *testing.T) {
	r := newRig(t)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	ctx, stop := context.WithCancel(t.Context())
	done := make(chan error)
	go func() { done <- r.server.ServeMetrics(ctx, ln, "scrape-me") }()
	for _, tc := range []struct {
		path, authorization string
		status              int
	}{
		{"/metrics", "Bearer scrape-me", 200},
		{"/metrics", "Bearer scrape", 401},
		{"/metrics", "", 401},
		{"/v1/status", "Bearer scrape-me", 404},
	} {
		req, err := http.NewRequest(http.MethodGet, "http://"+ln.Addr().String()+tc.path, http.NoBody)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", tc.authorization)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		body, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode != tc.status || strings.Contains(string(body), "relay_") != (tc.status == 200) {
			t.Errorf("%s with %q = %d, %d bytes", tc.path, tc.authorization, resp.StatusCode, len(body))
		}
	}
	stop()
	if err := <-done; err != nil {
		t.Error(err)
	}
	// And the public listener does not have it at all.
	req, _ := http.NewRequest(http.MethodGet, "http://relay/metrics", http.NoBody)
	req.Header.Set("Authorization", "Bearer scrape-me")
	expect(t, "public /metrics", r.do(req), http.StatusNotFound, codeEndpointUnknown)
}

func TestSunsetIsAnnouncedEverywhere(t *testing.T) {
	day := time.Date(2027, time.December, 31, 0, 0, 0, 0, time.UTC)
	const header = "Fri, 31 Dec 2027 00:00:00 GMT" // RFC 8594: an HTTP date
	r := newRig(t, func(o *Options) { o.Sunset = day })
	get := func(path string) *http.Request {
		req, err := http.NewRequest(http.MethodGet, "http://relay"+path, http.NoBody)
		if err != nil {
			t.Fatal(err)
		}
		return req
	}
	status := r.do(get(pathStatus))
	if !strings.Contains(status.Body.String(), `"sunset":"2027-12-31T00:00:00Z"`) {
		t.Errorf("status = %s", status.Body)
	}
	for name, got := range map[string]string{
		"status":       status.Header().Get("Sunset"),
		"accepted":     r.push(r.sealed()).Header().Get("Sunset"),
		"refused":      r.push(testOrigin + "/p/v1/x").Header().Get("Sunset"),
		"registration": r.registerAs(testPeer, PlatformAPNs, testDevice, r.signer.PublicKey()).Header().Get("Sunset"),
	} {
		if got != header {
			t.Errorf("%s: Sunset = %q", name, got)
		}
	}
	if got := scrape(t, r.server); !strings.Contains(got, "relay_sunset_timestamp_seconds 1830211200") &&
		!strings.Contains(got, "relay_sunset_timestamp_seconds 1.8302112e+09") {
		t.Error("the metric does not carry the date")
	}

	r = newRig(t)
	w := r.do(get(pathStatus))
	if w.Header().Get("Sunset") != "" || strings.Contains(w.Body.String(), "sunset") {
		t.Error("a relay that is staying announces a sunset")
	}
}

// The documented recipe: the first 32 hexadecimal characters of the SHA-256 of
// the uncompressed key. The expected value comes from sha256sum.
func TestVAPIDFingerprintIsReproducible(t *testing.T) {
	key := append([]byte{4}, make([]byte, 64)...)
	if got := fingerprint(key); got != "59ef1a5a00f35b1a722da56ca70b52a7" {
		t.Errorf("fingerprint = %s", got)
	}
}
