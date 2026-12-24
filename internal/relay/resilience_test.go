package relay

import (
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/GrupoNU/muu/internal/webpush"
)

// ---------------------------------------------------------------------------
// One party must not be able to silence another
// ---------------------------------------------------------------------------

// server is another Muu server, with endpoints for a device of its own making.
func (r *rig) as(s *sender, change ...func(*registration)) (endpoint string, push func(string, ...func(*http.Request)) int) {
	r.t.Helper()
	key, err := webpush.ParsePublicKey(s.PublicKey())
	if err != nil {
		r.t.Fatal(err)
	}
	endpoint = r.sealed(append([]func(*registration){func(g *registration) { g.vapidKey = key }}, change...)...)
	return endpoint, func(target string, headers ...func(*http.Request)) int {
		return r.push(target, append([]func(*http.Request){setHeader("Authorization", s.sign(r.claims(time.Hour)))}, headers...)...).Code
	}
}

// Whoever knows somebody's device token can register it. That
// lets them show the fallback text; it must not let them use up the budget of the
// person's own server.
func TestAStrangerCannotSilenceTheOwnersServer(t *testing.T) {
	r := newRig(t)
	for range 4 { // four servers of the stranger's, each spending all it is given
		stranger := newSender(t)
		_, push := r.as(stranger)
		for range 200 {
			endpoint, _ := r.as(stranger)
			if push(endpoint) != http.StatusCreated {
				break
			}
		}
	}
	shown := r.provider.calls()
	if shown > 2*240 {
		t.Errorf("four strangers showed %d notifications in an hour", shown)
	}
	// The owner's mail still arrives, more of it than muud ever sends (§9.3).
	delivered := 0
	for range 100 {
		if r.push(r.sealed()).Code != http.StatusCreated {
			break
		}
		delivered++
	}
	if delivered < 40 {
		t.Errorf("the owner's server got %d notifications through, want at least the 40 an hour muud sends", delivered)
	}

	// And its registrations: a phone has to be able to renew.
	for i := range 40 {
		r.registerAs(fmt.Sprintf("198.51.100.%d:1", i+1), PlatformAPNs, testDevice, newSender(t).PublicKey())
	}
	expect(t, "the owner renews", r.registerAs(testPeer, PlatformAPNs, testDevice, r.signer.PublicKey()), http.StatusOK, "")
}

// The accounts of one phone share what Apple allows it: "two or three per hour".
func TestAccountsShareTheSilentBudget(t *testing.T) {
	silent := setHeader("Urgency", "low")
	slot := func(n byte) func(*registration) { return func(g *registration) { g.slot = n } }
	spend := func(r *rig, n byte) (sent int) {
		for range 20 {
			if r.push(r.sealed(slot(n)), silent).Code != http.StatusCreated {
				break
			}
			sent++
		}
		return sent
	}

	r := newRig(t)
	if got := spend(r, 0); got != 3 {
		t.Errorf("an account alone sent %d, want all three", got)
	}
	if got := spend(r, 1); got != 0 {
		t.Errorf("a fourth silent notification in an hour: %d", got)
	}
	// From here on the relay knows there are two, and keeps a part for each, no
	// matter which one comes first or how insistently.
	for hour := range 5 {
		r.now = r.now.Add(time.Hour)
		if first, second := spend(r, 0), spend(r, 1); first != 2 || second != 1 {
			t.Errorf("hour %d: the first account sent %d and the second %d, want 2 and 1", hour, first, second)
		}
	}
	for range 3 {
		r.now = r.now.Add(time.Hour)
		spend(r, 2)
	}
	r.now = r.now.Add(time.Hour)
	if a, b, c := spend(r, 0), spend(r, 1), spend(r, 2); a != 1 || b != 1 || c != 1 {
		t.Errorf("three accounts sent %d, %d and %d, want one each", a, b, c)
	}
	r.now = r.now.Add(25 * time.Hour)
	if got := spend(r, 0); got != 3 {
		t.Errorf("a day after the others left, the account that stayed sent %d", got)
	}

	// FCM has room for all four.
	r = newRig(t)
	android := func(n byte) func(*registration) {
		return func(g *registration) { g.platform, g.token, g.slot = PlatformFCM, testDroid, n }
	}
	for range 2 {
		r.now = r.now.Add(time.Hour)
		for n := range byte(slots) {
			sent := 0
			for range 20 {
				if r.push(r.sealed(android(n)), silent).Code != http.StatusCreated {
					break
				}
				sent++
			}
			if r.now.Equal(testStart.Add(2*time.Hour)) && sent != 3 {
				t.Errorf("slot %d sent %d, want 3 of the 12", n, sent)
			}
		}
	}
}

func TestSlotReachesThePlatform(t *testing.T) {
	r := newRig(t)
	two := 2
	body := fmt.Sprintf(`{"platform":"fcm","app":%q,"token":%q,"vapidKey":%q,"slot":%d}`, testApp, testDroid, r.signer.PublicKey(), two)
	w := r.do(httptest.NewRequest(http.MethodPost, pathRegistrations, strings.NewReader(body)))
	if w.Code != http.StatusOK {
		t.Fatalf("%d %s", w.Code, w.Body)
	}
	endpoint := strings.SplitN(strings.SplitN(w.Body.String(), `"endpoint":"`, 2)[1], `"`, 2)[0]
	expect(t, "push", r.push(endpoint), http.StatusCreated, "")
	if got := r.provider.got[0]; got.Slot != 2 || got.Sender == "" {
		t.Errorf("slot %d, sender known: %v", got.Slot, got.Sender != "")
	}
}

// ---------------------------------------------------------------------------
// A relay that lost a key must not make servers destroy their subscriptions
// ---------------------------------------------------------------------------

func TestLostKeyIsTheRelaysFaultAndARetiredOneIsNot(t *testing.T) {
	first, second := randomKey(t), randomKey(t)
	issuedBy := func(ring string) (*rig, string) {
		r := newRig(t, func(o *Options) { o.Sealer = newSealer(t, ring) })
		return r, r.sealed()
	}
	issuer, endpoint := issuedBy("k1:" + first)

	for name, tc := range map[string]struct {
		ring   string
		status int
		code   string
	}{
		"the key is there":           {"k2:" + second + "\nk1:" + first, 201, ""},
		"its line was lost":          {"k2:" + second, 503, codeUnavailable},
		"another key under its name": {"k1:" + second, 503, codeUnavailable},
		"it was retired":             {"k2:" + second + "\nretired:k1", 404, codeEndpointUnknown},
	} {
		r, _ := issuedBy(tc.ring)
		r.signer = issuer.signer
		w := r.push(endpoint)
		expect(t, name, w, tc.status, tc.code)
		if tc.status == 503 {
			if w.Header().Get("Retry-After") != "900" {
				t.Errorf("%s: Retry-After = %s", name, w.Header().Get("Retry-After"))
			}
			r.push(endpoint)
			if n := strings.Count(r.log.String(), "seal key"); n != 1 {
				t.Errorf("%s: %d log lines, want 1: %s", name, n, r.log)
			}
			expect(t, name+", revoking", r.unregister(endpoint, "x"), 503, codeUnavailable)
		}
		if r.provider.calls() != map[bool]int{true: 1}[tc.status == 201] {
			t.Errorf("%s: %d calls to the platform", name, r.provider.calls())
		}
	}
	for _, bad := range []string{"k1:" + first + "\nretired:k1", "retired:k1", "k1:" + first + "\nretired:"} {
		if _, err := ParseSealKeys(bad); err == nil {
			t.Errorf("%.12q accepted", bad)
		}
	}
}

// The format freezes when the first app ships, but not for good: a second one is
// served beside it, and an endpoint of a version newer than the relay (after going
// back to an older release) is not declared dead.
func TestCapsuleVersionsCoexist(t *testing.T) {
	r := newRig(t)
	old := r.sealed()
	reg, err := r.server.opts.Sealer.open("v1", strings.TrimPrefix(old, testOrigin+pathDelivery))
	if err != nil {
		t.Fatal(err)
	}
	capsule, err := r.server.opts.Sealer.seal("v2", reg)
	if err != nil {
		t.Fatal(err)
	}
	next := testOrigin + "/p/v2/" + capsule
	expect(t, "from a newer relay", r.push(next), http.StatusServiceUnavailable, codeUnavailable)

	capsuleFormats["v2"] = parseRegistration
	defer delete(capsuleFormats, "v2")
	expect(t, "the new version", r.push(next), http.StatusCreated, "")
	expect(t, "the old one beside it", r.push(old), http.StatusCreated, "")
	expect(t, "one presented as the other", r.push(strings.Replace(old, "/v1/", "/v2/", 1)), http.StatusNotFound, codeEndpointUnknown)
}

// ---------------------------------------------------------------------------
// A platform that hangs
// ---------------------------------------------------------------------------

func TestAHungPlatformDoesNotUseUpTheOthersPlaces(t *testing.T) {
	limits := DefaultLimits()
	limits.Concurrent = 2
	hung := &fakeProvider{}
	release := make(chan struct{})
	entered := make(chan struct{}, 2)
	hung.hook = func() { entered <- struct{}{}; <-release }
	r := newRig(t, func(o *Options) {
		o.Limits = limits
		o.Providers = map[Platform]Provider{PlatformFCM: hung, PlatformAPNs: o.Providers[PlatformAPNs]}
	})
	android := func(g *registration) { g.platform, g.token = PlatformFCM, testDroid }
	for range 2 {
		endpoint := r.sealed(android)
		go func() { _ = r.push(endpoint) }()
		<-entered
	}
	expect(t, "a third to the hung one", r.push(r.sealed(android)), http.StatusServiceUnavailable, codeUnavailable)
	expect(t, "the healthy one", r.push(r.sealed()), http.StatusCreated, "")
	close(release)
}

// A sender that hangs up is not a platform that does not answer.
func TestASenderThatHangsUpDoesNotCancelTheDelivery(t *testing.T) {
	r := newRig(t)
	var state error
	r.server.opts.Providers[PlatformAPNs] = providerFunc(func(ctx context.Context, _ Notification) Result {
		state = ctx.Err()
		if _, bounded := ctx.Deadline(); !bounded {
			t.Error("the delivery has no deadline")
		}
		return Result{}
	})
	r.push(r.sealed(), func(req *http.Request) {
		ctx, cancel := context.WithCancel(req.Context())
		cancel()
		*req = *req.WithContext(ctx)
	})
	if state != nil {
		t.Errorf("the platform's request was canceled: %v", state)
	}
}

// blackHole forwards TCP until it is told to swallow everything without closing,
// which is what a firewall that forgot a connection does.
type blackHole struct {
	net.Listener
	opened atomic.Int64
	dead   atomic.Int64 // connections up to this one are holes
}

func newBlackHole(t *testing.T, target string) *blackHole {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	h := &blackHole{Listener: ln}
	go func() {
		for {
			near, err := ln.Accept()
			if err != nil {
				return
			}
			id := h.opened.Add(1)
			far, err := net.Dial("tcp", target)
			if err != nil {
				_ = near.Close()
				continue
			}
			pipe := func(to, from net.Conn) {
				buf := make([]byte, 32<<10)
				for {
					n, err := from.Read(buf)
					if err != nil {
						_ = to.Close()
						return
					}
					if id > h.dead.Load() {
						_, _ = to.Write(buf[:n])
					}
				}
			}
			go pipe(near, far)
			go pipe(far, near)
		}
	}()
	return h
}

// The first half records what Go 1.27 does by itself, which is
// nothing: if it ever fails, net/http has learned to do this and platformClient
// can go.
func TestDeadConnectionIsReplaced(t *testing.T) {
	r := newAPNsRig(t, testKeyOne)
	hole := newBlackHole(t, r.apple.Listener.Addr().String())
	client := r.keys[0].clients[PlatformAPNs]
	transport, ok := client.Transport.(*http.Transport)
	if !ok {
		t.Fatal("unexpected transport")
	}
	dial := transport.DialContext
	transport.DialContext = func(ctx context.Context, network, _ string) (net.Conn, error) {
		// The rig's own redirection ignores the address, so this goes under it.
		conn, err := new(net.Dialer).DialContext(ctx, network, hole.Addr().String())
		if err != nil {
			return dial(ctx, network, "")
		}
		tracked := &trackedConn{Conn: conn, client: client}
		client.mu.Lock()
		defer client.mu.Unlock()
		client.conns[tracked] = struct{}{}
		return tracked, nil
	}
	push := func() Result {
		ctx, cancel := context.WithTimeout(t.Context(), 300*time.Millisecond)
		defer cancel()
		return r.Push(ctx, testNotification(ClassVisible))
	}
	if got := push(); got.Outcome != Accepted {
		t.Fatalf("%+v", got)
	}

	// By itself: every request goes down the same hole.
	hole.dead.Store(hole.opened.Load())
	bare := func() error {
		ctx, cancel := context.WithTimeout(t.Context(), 200*time.Millisecond)
		defer cancel()
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, apnsProduction+"/3/device/x", http.NoBody)
		if err != nil {
			t.Fatal(err)
		}
		resp, err := client.Do(req)
		if err == nil {
			_, _ = io.Copy(io.Discard, resp.Body)
			_ = resp.Body.Close()
		}
		return err
	}
	for range 4 {
		if bare() == nil {
			t.Fatal("net/http replaced a dead connection by itself: platformClient is no longer needed")
		}
	}
	if n := hole.opened.Load(); n != 1 {
		t.Fatalf("%d connections were opened, want the dead one alone", n)
	}

	// With the relay watching: two go unanswered and the third is delivered.
	for range silencesBeforeReset {
		if got := push(); got.Outcome != Unavailable || got.Reason != "timeout" {
			t.Fatalf("%+v", got)
		}
	}
	if got := push(); got.Outcome != Accepted {
		t.Errorf("after %d silences: %+v", silencesBeforeReset, got)
	}
}

// ---------------------------------------------------------------------------
// Junk tokens, and addresses that are nobody's
// ---------------------------------------------------------------------------

func TestADisownedTokenIsAskedAboutOnce(t *testing.T) {
	r := newRig(t, func(o *Options) { o.Apps[PlatformAPNs] = []string{testApp, "com.example.other"} })
	r.provider.result = Result{Outcome: InvalidToken, Reason: "DeviceTokenNotForTopic"}
	wrongApp := func(g *registration) { g.app = "com.example.other" }
	for range 5 {
		expect(t, "junk", r.push(r.sealed(wrongApp)), http.StatusGone, codeDeviceGone)
	}
	if n := r.provider.calls(); n != 1 {
		t.Errorf("the platform was asked %d times about one token", n)
	}
	// The same token under its own app is a good one.
	r.provider.result = Result{}
	expect(t, "the token's own app", r.push(r.sealed()), http.StatusCreated, "")
	r.now = r.now.Add(deadTokenMemory)
	expect(t, "an hour later", r.push(r.sealed(wrongApp)), http.StatusCreated, "")
}

// A flood of junk from many addresses. What is held off is what floods are made
// of, endpoints made today; phones that were already there notice nothing.
func TestAFloodOfJunkHoldsOffOnlyYoungEndpoints(t *testing.T) {
	r := newRig(t)
	junk := func(i int) *httptest.ResponseRecorder {
		s := newSender(t)
		r.signer = s
		return r.push(r.sealed(func(g *registration) { g.token = fmt.Sprintf("%064x", i+1) }),
			from(fmt.Sprintf("198.51.%d.%d:1", 100+i/250, i%250+1)))
	}
	owner := r.signer
	r.provider.result = Result{Outcome: InvalidToken, Reason: "BadDeviceToken"}
	for i := range 301 {
		junk(i)
	}
	r.signer = owner
	r.provider.result = Result{}
	settled := func(g *registration) {
		g.token, g.issued = strings.Repeat("cc", 32), r.now.Add(-youngEndpoint)
	}
	fresh := func(g *registration) { g.token = strings.Repeat("dd", 32) }
	expect(t, "a phone from yesterday", r.push(r.sealed(settled)), http.StatusCreated, "")
	expect(t, "one from today", r.push(r.sealed(fresh)), http.StatusTooManyRequests, codeRateLimited)
	r.now = r.now.Add(caution)
	expect(t, "once it is over", r.push(r.sealed(fresh)), http.StatusCreated, "")
}

// Behind a proxy nobody declared, every client has the proxy's
// address. A pause on it would be a pause on everyone.
func TestAnAddressThatIsNobodysIsNotPaused(t *testing.T) {
	for name, tc := range map[string]struct {
		peer    string
		proxies []netip.Prefix
	}{
		"undeclared proxy":        {"172.18.0.5:1", nil},
		"Docker's bridge address": {"172.18.0.1:1", []netip.Prefix{netip.MustParsePrefix("172.18.0.0/16")}},
	} {
		r := newRig(t, func(o *Options) { o.TrustedProxies = tc.proxies })
		r.provider.result = Result{Outcome: InvalidToken, Reason: "BadDeviceToken"}
		for i := range 110 {
			expect(t, name, r.push(r.sealed(func(g *registration) { g.token = fmt.Sprintf("%064x", i+1) }), from(tc.peer)),
				http.StatusGone, codeDeviceGone)
		}
		r.provider.result = Result{}
		expect(t, name+", everyone else", r.push(r.sealed(), from(tc.peer)), http.StatusCreated, "")
		for i := range 15 {
			expect(t, name+", registering", r.registerAs(tc.peer, PlatformAPNs, fmt.Sprintf("%064x", i+1000), r.signer.PublicKey()), http.StatusOK, "")
		}
		if n := strings.Count(r.log.String(), "client addresses are not visible"); n != 1 {
			t.Errorf("%s: %d warnings, want 1", name, n)
		}
	}
}

func TestAnIPv6NetworkCannotRegisterForever(t *testing.T) {
	r := newRig(t)
	accepted := 0
	for i := range 300 { // each from its own /64 of one /48
		w := r.registerAs(fmt.Sprintf("[2001:db8:1:%x::1]:1", i), PlatformAPNs, fmt.Sprintf("%064x", i+1), r.signer.PublicKey())
		if w.Code == http.StatusOK {
			accepted++
		}
	}
	if accepted != 100 {
		t.Errorf("one /48 registered %d times in an hour, want 100", accepted)
	}
	if n := len(r.server.registerAddress.events); n > 100 {
		t.Errorf("%d addresses remembered for it", n)
	}
}

// Every limiter full at once, which takes 65,536 attackers for each, has to fit
// in the 512 MB the example gives the container.
func TestLimitersFitInTheContainer(t *testing.T) {
	if testing.Short() {
		t.Skip("allocates a few hundred megabytes")
	}
	heap := func() uint64 {
		runtime.GC()
		var m runtime.MemStats
		runtime.ReadMemStats(&m)
		return m.HeapAlloc
	}
	before := heap()
	r := newRig(t)
	s := r.server
	for i := range maxTracked + 10 {
		key := fmt.Sprintf("%064x", i)
		for _, l := range []*bucketLimiter{s.perKey, s.visibleEndpoint} {
			l.take(key, r.now)
		}
		for _, l := range []*windowLimiter{s.registerNetwork, s.registerAddress, s.invalidTokens, s.keyReports} {
			l.take(key, r.now)
		}
		for _, l := range []*fairLimiter{s.visibleDevice, s.silentAPNs, s.silentFCM, s.registerDevice} {
			for range 3 {
				l.take(key, key, r.now)
			}
		}
		s.paused.set(key, r.now.Add(time.Hour))
		s.dead.set(key, r.now.Add(time.Hour))
	}
	used := (heap() - before) >> 20
	t.Logf("%d MB with every limiter full", used)
	if used > 350 {
		t.Errorf("full limiters hold %d MB; the container has 512", used)
	}
	if ok, wait := s.visibleDevice.take("one more", "one more", r.now); ok || wait != saturatedRetry {
		t.Error("a full limiter still takes new keys")
	}
	s.sweep()
	runtime.KeepAlive(s)
}
