package relay

import (
	"bytes"
	"fmt"
	"net/http"
	"net/netip"
	"strconv"
	"strings"
	"testing"
	"time"
)

// pushUntilRefused pushes until something other than 201 comes back.
func pushUntilRefused(r *rig, attempts int, endpoint func(int) string, change ...func(*http.Request)) (int, *responseInfo) {
	for i := range attempts {
		w := r.push(endpoint(i), change...)
		if w.Code != http.StatusCreated {
			wait, _ := strconv.Atoi(w.Header().Get("Retry-After"))
			return i, &responseInfo{w.Code, w.Body.String(), time.Duration(wait) * time.Second}
		}
	}
	return attempts, nil
}

type responseInfo struct {
	status int
	body   string
	wait   time.Duration
}

func same(endpoint string) func(int) string { return func(int) string { return endpoint } }

// The budget is the account's: registering again and again does not multiply it.
func TestVisiblePerAccount(t *testing.T) {
	r := newRig(t)
	n, refused := pushUntilRefused(r, 30, func(int) string { return r.sealed() })
	if n != 12 || refused == nil || !strings.Contains(refused.body, `"relay.rate_limited"`) {
		t.Fatalf("burst of %d, then %+v; want 12 and relay.rate_limited", n, refused)
	}
	if refused.wait != 80*time.Second {
		t.Errorf("Retry-After = %s, want the 80 s one notification takes to refill", refused.wait)
	}
	expect(t, "another account of the device", r.push(r.sealed(func(g *registration) { g.slot = 1 })), http.StatusCreated, "")
	expect(t, "another device", r.push(r.sealed(func(g *registration) { g.token = strings.Repeat("ab", 32) })), http.StatusCreated, "")
}

func TestRetryAfterIsHonest(t *testing.T) {
	r := newRig(t)
	endpoint := r.sealed()
	_, refused := pushUntilRefused(r, 30, same(endpoint))
	r.now = r.now.Add(refused.wait)
	if w := r.push(endpoint); w.Code != http.StatusCreated {
		t.Errorf("came back after Retry-After and got %d", w.Code)
	}
	if w := r.push(endpoint); w.Code != http.StatusTooManyRequests {
		t.Errorf("a second one at once got %d", w.Code)
	}
}

func TestSilentLimits(t *testing.T) {
	silent := setHeader("Urgency", "low")
	r := newRig(t)
	fcm := r.sealed(func(g *registration) { g.platform = PlatformFCM })
	if n, _ := pushUntilRefused(r, 30, same(fcm), silent); n != 12 {
		t.Errorf("%d silent to FCM, want 12 an hour", n)
	}
	// The budget is the device's, however many accounts registered it.
	if n, _ := pushUntilRefused(r, 30, func(int) string { return r.sealed() }, silent); n != 3 {
		t.Errorf("%d silent to one APNs device, want 3 an hour", n)
	}
	if n, _ := pushUntilRefused(r, 30, func(int) string {
		return r.sealed(func(g *registration) { g.platform, g.token = PlatformFCM, strings.Repeat("b", 40) })
	}, silent); n != 12 {
		t.Errorf("%d silent to one FCM device, want 12 an hour", n)
	}
	expect(t, "visible after silent ran out", r.push(r.sealed()), http.StatusCreated, "")
}

func TestPerKeyLimitHasItsOwnCodeAndLogsOnlyAFingerprint(t *testing.T) {
	r := newRig(t)
	n, refused := pushUntilRefused(r, 400, func(i int) string {
		return r.sealed(func(g *registration) { g.token = fmt.Sprintf("%064x", i) })
	})
	if n != 300 || refused == nil || !strings.Contains(refused.body, `"relay.rate_limited_key"`) {
		t.Fatalf("%d requests from one key, then %+v; want 300 and relay.rate_limited_key", n, refused)
	}
	r.push(r.sealed()) // over it twice, reported once
	if got := strings.Count(r.log.String(), "key_fingerprint"); got != 1 {
		t.Errorf("%d reports of the same key, want 1:\n%s", got, r.log)
	}
	if strings.Contains(r.log.String(), r.signer.PublicKey()) {
		t.Error("the whole key was logged")
	}
	other := newSender(t)
	r.signer = other
	expect(t, "another server", r.push(r.sealed()), http.StatusCreated, "")
}

// Junk tokens cost the relay its connection to Apple. The address that sends
// them is paused; its key is not blocked, since that key is every user's of that
// server.
func TestInvalidTokensPauseTheAddressNotTheKey(t *testing.T) {
	r := newRig(t)
	r.provider.result = Result{Outcome: InvalidToken, Reason: "BadDeviceToken"}
	for i := range 101 {
		w := r.push(r.sealed(func(g *registration) { g.token = fmt.Sprintf("%064x", i+1) }))
		expect(t, fmt.Sprintf("invalid token %d", i), w, http.StatusGone, codeDeviceGone)
	}
	w := r.push(r.sealed())
	expect(t, "over the limit", w, http.StatusTooManyRequests, codeRateLimitedKey)
	if got := w.Header().Get("Retry-After"); got != "600" {
		t.Errorf("Retry-After = %s, want ten minutes", got)
	}
	r.provider.result = Result{}
	expect(t, "same key, another address", r.push(r.sealed(), from("198.51.100.7:1")), http.StatusCreated, "")
	r.now = r.now.Add(invalidTokenPause)
	expect(t, "after the pause", r.push(r.sealed()), http.StatusCreated, "")
	if strings.Contains(r.log.String(), "192.0.2.10") {
		t.Error("the address was logged")
	}
}

// The guarantee behind every quota by key or by address: a refusal is always for
// what that very key did. However many there are, whatever they collide with, and
// whoever comes first.
func TestNobodyPaysForAnother(t *testing.T) {
	q := newQuotas(1, time.Hour) // one each, so a single unit charged to the wrong key shows
	m := newMarks()
	const keys = 5 * tableSets * tableWays
	for i := range keys {
		key := fmt.Sprint("key ", i)
		if ok, _ := q.take(key, testStart); !ok {
			t.Fatalf("%s was refused the first time it was seen", key)
		}
		if m.remaining(key, testStart) != 0 {
			t.Fatalf("%s was found marked before anyone marked it", key)
		}
		m.set(key, testStart.Add(time.Hour))
	}
	// Whoever owes most is remembered through any number of newcomers.
	q = newQuotas(300, time.Second/5)
	for range 300 {
		q.take("abuser", testStart)
	}
	for i := range keys {
		q.take(fmt.Sprint("newcomer ", i), testStart)
	}
	if ok, _ := q.take("abuser", testStart); ok {
		t.Error("a flood of new keys wiped an abuser's debt")
	}
}

// Free keys by the hundred thousand do not turn a single server away, least of
// all with the code that makes it stop sending altogether.
func TestAFloodOfKeysDoesNotRefuseAServer(t *testing.T) {
	r := newRig(t)
	for i := range 200_000 {
		r.server.perKey.take(fmt.Sprint("free key ", i), r.now)
	}
	for range 20 {
		r.signer = newSender(t)
		expect(t, "a server not seen lately", r.push(r.sealed()), http.StatusCreated, "")
	}
}

func TestDeliveriesPerAddress(t *testing.T) {
	limits := DefaultLimits()
	limits.RequestsPerAddressPerSecond = 1 // sixty at once
	limits.RequestsUnseenPerSecond = 2     // twenty at once
	r := newRig(t, func(o *Options) { o.Limits = limits })
	phone := 0
	send := func(peer string) int { // from a new key to a new phone each time
		phone++
		r.signer = newSender(t)
		w := r.push(r.sealed(func(g *registration) { g.token = fmt.Sprintf("%064x", phone) }), from(peer))
		if w.Code == http.StatusTooManyRequests && !strings.Contains(w.Body.String(), `"relay.rate_limited"`) {
			t.Fatalf("an address quota answered %s, which holds back a whole server", w.Body)
		}
		return w.Code
	}
	through := func(peer string) (n int) {
		for range 100 {
			if send(peer) != http.StatusCreated {
				return n
			}
			n++
		}
		return n
	}
	if n := through("198.51.100.1:1"); n != 60 {
		t.Errorf("one address delivered %d, want 60", n)
	}
	if n := send("198.51.100.2:1"); n != http.StatusCreated {
		t.Errorf("another address got %d", n)
	}
	// Behind a proxy nobody declared there are no addresses, and one ceiling.
	if n := through("172.18.0.5:1"); n != 20 {
		t.Errorf("addresses the relay cannot see delivered %d, want 20 together", n)
	}
}

func TestAddressKey(t *testing.T) {
	r := newRig(t, func(o *Options) {
		o.TrustedProxies = []netip.Prefix{netip.MustParsePrefix("10.0.0.0/8")}
	})
	for _, tc := range []struct{ name, peer, forwarded, want string }{
		{"direct", "192.0.2.10:1", "", "192.0.2.10"},
		{"header from a stranger", "192.0.2.10:1", "203.0.113.5", "192.0.2.10"},
		{"through the proxy", "10.0.0.2:1", "203.0.113.5", "203.0.113.5"},
		{"client-written hops", "10.0.0.2:1", "198.51.100.1, 203.0.113.5", "203.0.113.5"},
		{"two proxies", "10.0.0.2:1", "203.0.113.5, 10.0.0.3", "203.0.113.5"},
		{"unreadable", "10.0.0.2:1", "junk", ""},
		{"nobody behind the proxy", "10.0.0.2:1", "", ""},
		// Docker without IPv6: Caddy sees the bridge, which is in its own network.
		{"IPv6 through Docker's bridge", "10.0.0.2:1", "10.0.0.1", ""},
		{"one IPv6 subscriber", "[2001:db8:1:2:3::4]:1", "", "2001:db8:1:2::/64"},
		{"mapped IPv4", "[::ffff:192.0.2.10]:1", "", "192.0.2.10"},
	} {
		req := &http.Request{RemoteAddr: tc.peer, Header: http.Header{}}
		if tc.forwarded != "" {
			req.Header.Set("X-Forwarded-For", tc.forwarded)
		}
		if got := r.server.addressKey(req); got != tc.want {
			t.Errorf("%s: %s, want %s", tc.name, got, tc.want)
		}
	}
	opts := r.server.opts
	opts.TrustedProxies = []netip.Prefix{netip.MustParsePrefix("0.0.0.0/0")}
	if _, err := NewServer(opts); err == nil {
		t.Error("trusting every address was accepted")
	}
}

func TestSummaryReportsTotals(t *testing.T) {
	r := newRig(t)
	r.push(r.sealed())
	r.push(r.sealed())
	r.server.events.flush(r.server.opts.Logger)
	if !strings.Contains(r.log.String(), `"apns.visible.accepted":2`) {
		t.Errorf("log = %s", r.log)
	}
	before := bytes.Clone(r.log.Bytes())
	r.server.events.flush(r.server.opts.Logger)
	if !bytes.Equal(before, r.log.Bytes()) {
		t.Error("an idle relay still reports")
	}
}
