package relay

import (
	"context"
	"crypto/sha256"
	"fmt"
	"hash/maphash"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"path/filepath"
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

// Whoever knows somebody's device token can register it. That lets them show the
// fallback text, up to a ceiling. It must not let them use up anything of the
// person's own server.
func TestAStrangerCannotSilenceTheOwnersServer(t *testing.T) {
	r := newRig(t)
	owner := r.signer
	expect(t, "the owner's mail in the morning", r.push(r.sealed()), http.StatusCreated, "")

	shown := 0
	for range 100 { // a hundred keys, four slots each: far more than there are places
		stranger := newSender(t)
		for slot := range byte(slots) {
			for range 20 {
				endpoint, push := r.as(stranger, func(g *registration) { g.slot = slot })
				if push(endpoint) != http.StatusCreated {
					break
				}
				shown++
			}
		}
	}
	if ceiling := 12 * (placesPerDevice + 1); shown > ceiling {
		t.Errorf("strangers showed %d at once, over the device's ceiling of %d", shown, ceiling)
	}

	// Nothing of the owner's is gone: not the burst, not the hourly rate that is
	// more than muud ever sends, and not the registrations.
	r.signer = owner
	delivered := 0
	for range 45 {
		r.now = r.now.Add(80 * time.Second)
		if r.push(r.sealed()).Code == http.StatusCreated {
			delivered++
		}
	}
	if delivered != 45 {
		t.Errorf("the owner's server got %d of 45 notifications through in an hour", delivered)
	}
	for i := range 40 {
		r.registerAs(fmt.Sprintf("198.51.100.%d:1", i+1), PlatformAPNs, testDevice, newSender(t).PublicKey())
	}
	expect(t, "the owner renews", r.registerAs(testPeer, PlatformAPNs, testDevice, r.signer.PublicKey()), http.StatusOK, "")
}

// Registrations for one device have a strict ceiling too, whoever makes them.
func TestADeviceHasACeilingOfRegistrations(t *testing.T) {
	r := newRig(t)
	accepted := 0
	for i := range 200 {
		w := r.registerAs(fmt.Sprintf("198.51.100.%d:1", i+1), PlatformAPNs, testDevice, newSender(t).PublicKey())
		if w.Code == http.StatusOK {
			accepted++
		}
	}
	if want := placesPerDevice + 4; accepted != want { // one for each place, four for the shared one
		t.Errorf("%d keys registered one device, want %d", accepted, want)
	}
}

// However many accounts, devices or keys have passed through, somebody new is
// served. There is no table to fill.
func TestNobodyIsRefusedForBeingNew(t *testing.T) {
	s := newRig(t).server
	spend := func(p *place) (bool, time.Duration) { return p.shown.take(12, 80*time.Second, testStart) }
	for i := range 100_000 { // one device under more keys than the old table held
		s.places.use("the attacker's phone", fmt.Sprint(i), testStart, spend)
	}
	for i := range 100_000 { // and as many devices
		s.places.use(fmt.Sprint("junk", i), "x", testStart, spend)
		s.silent.take(fmt.Sprint("junk", i), "x", 3, testStart)
	}
	refused := 0
	for i := range 1000 {
		if ok, _ := s.places.use(fmt.Sprint("phone", i), "its server", testStart, spend); !ok {
			refused++
		}
	}
	if refused != 0 {
		t.Errorf("%d of 1000 phones were refused their first notification", refused)
	}
	if n := len(s.places.records[maphash.String(s.places.seed, "the attacker's phone")%placeRecords]); n > placesPerDevice+1 {
		t.Errorf("one device holds %d places", n)
	}
}

// An account that has been quiet for a day gives its place to somebody new.
func TestAnIdlePlaceIsReused(t *testing.T) {
	l := newPlaceLimiter()
	spend := func(p *place) (bool, time.Duration) { return p.shown.take(1, time.Hour, testStart) }
	for i := range placesPerDevice + 1 {
		l.use("phone", fmt.Sprint(i), testStart, spend)
	}
	if ok, _ := l.use("phone", "late", testStart, spend); ok {
		t.Error("the shared place has a budget for each")
	}
	tomorrow := testStart.Add(placeMemory)
	for i := range 3 { // the shared place would do for one of them, not for three
		if ok, _ := l.use("phone", fmt.Sprint("next day ", i), tomorrow, func(p *place) (bool, time.Duration) {
			return p.shown.take(1, time.Hour, tomorrow)
		}); !ok {
			t.Error("a day later no place was free")
		}
	}
	l.sweep(testStart.Add(3 * placeMemory))
	for _, places := range l.records {
		if places != nil {
			t.Fatal("idle records are kept")
		}
	}
}

// ---------------------------------------------------------------------------
// The accounts of one phone take turns with what Apple allows it
// ---------------------------------------------------------------------------

func TestSilentCeilingAndTurns(t *testing.T) {
	r := newRig(t)
	silent := setHeader("Urgency", "low")
	ask := func(slot byte) (bool, time.Duration) {
		w := r.push(r.sealed(func(g *registration) { g.slot = slot }), silent)
		wait, _ := time.ParseDuration(w.Header().Get("Retry-After") + "s")
		return w.Code == http.StatusCreated, wait
	}

	// Alone, an account has all three.
	for i := range 3 {
		if ok, _ := ask(0); !ok {
			t.Fatalf("number %d refused", i+1)
		}
		r.now = r.now.Add(time.Minute)
	}
	if ok, wait := ask(0); ok || wait != 57*time.Minute {
		t.Errorf("a fourth in the hour: %v, told to wait %s", ok, wait)
	}
	// A second one finds nothing left, but it is next, even if the first account
	// is back before it.
	_, wait := ask(1)
	r.now = r.now.Add(wait)
	if ok, _ := ask(0); ok {
		t.Error("the account that had three went again before the one that had none")
	}
	if ok, _ := ask(1); !ok {
		t.Error("the account whose turn it was, was refused")
	}

	// An account that was removed while it waited holds the others up no longer
	// than its turn.
	for range 5 {
		ask(2)
		r.now = r.now.Add(10 * time.Second)
	}
	r.now = r.now.Add(time.Hour + turnGrace)
	if ok, _ := ask(0); !ok {
		t.Error("an account that never came back still blocks the others")
	}
}

// Four eager accounts for half a day: Apple's ceiling is never crossed, and each
// gets its quarter.
func TestFourAccountsAreServedAlike(t *testing.T) {
	l := newSilentLimiter()
	var sent []time.Time
	served := map[string]int{}
	next := map[string]time.Time{}
	accounts := []string{"a", "b", "c", "d"}
	for now := testStart; now.Before(testStart.Add(12 * time.Hour)); now = now.Add(time.Second) {
		for _, account := range accounts { // "a" is always first to ask
			if now.Before(next[account]) {
				continue
			}
			ok, wait := l.take("phone", account, 3, now)
			if !ok {
				next[account] = now.Add(wait)
				continue
			}
			served[account]++
			sent = append(sent, now)
			next[account] = now.Add(5 * time.Minute) // muud's own interval
		}
	}
	for i := 3; i < len(sent); i++ {
		if sent[i].Sub(sent[i-3]) < time.Hour {
			t.Fatalf("four silent notifications within %s", sent[i].Sub(sent[i-3]))
		}
	}
	for _, account := range accounts {
		if n := served[account]; n < 8 || n > 10 {
			t.Errorf("in twelve hours the accounts were served %v; want 8 to 10 each", served)
			break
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
			if r.log.Len() != 0 {
				t.Errorf("%s: a request nobody has authenticated wrote %s", name, r.log)
			}
			if got := scrape(t, r.server); !strings.Contains(got, "relay_unknown_seal_key_total 1") {
				t.Errorf("%s: not counted", name)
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

// The relay notices a lost key by itself, when it starts.
func TestALostSealKeyStopsTheRelayFromStarting(t *testing.T) {
	first, second := randomKey(t), randomKey(t)
	path := filepath.Join(t.TempDir(), "seal-keys-seen")
	if err := os.WriteFile(path, []byte("k\x00# nonsense\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := newSealer(t, "k1:"+first).RememberKeys(path); err == nil || !strings.Contains(err.Error(), "delete that file") {
		t.Errorf("a damaged list: %v; want the way out", err)
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	for _, step := range []struct {
		name, ring string
		ok         bool
	}{
		{"the first start", "k1:" + first, true},
		{"nothing changed", "k1:" + first, true},
		{"a rotation", "k2:" + second + "\nk1:" + first, true},
		{"the old line deleted", "k2:" + second, false},
		{"another key under its name", "k2:" + second + "\nk1:" + randomKey(t), false},
		{"an old backup of the file", "k1:" + first, false},
		{"put right", "k2:" + second + "\nk1:" + first, true},
		{"retired on purpose", "k2:" + second + "\nretired:k1", true},
	} {
		err := newSealer(t, step.ring).RememberKeys(path)
		if (err == nil) != step.ok {
			t.Errorf("%s: %v", step.name, err)
		}
		if err != nil && (strings.Contains(err.Error(), first) || !strings.Contains(err.Error(), "retired:")) {
			t.Errorf("%s: the error shows a key, or not the way out: %v", step.name, err)
		}
	}
	raw, err := os.ReadFile(path)
	if err != nil || strings.Contains(string(raw), first) || strings.Contains(string(raw), second) {
		t.Errorf("the list holds a key: %v", err)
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
		// Registering is held to a ceiling for all of them together, far over what
		// one address may do and still a ceiling.
		registered := 0
		for i := range 100 {
			if r.registerAs(tc.peer, PlatformAPNs, fmt.Sprintf("%064x", i+1000), r.signer.PublicKey()).Code == http.StatusOK {
				registered++
			}
		}
		if registered != 60 {
			t.Errorf("%s: %d registrations in a minute, want 60", name, registered)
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
}

// What the limits remember, at the capacity the documentation states and in the
// worst case an attacker could pay for.
func TestLimitersFitInTheContainer(t *testing.T) {
	if testing.Short() || raceDetector {
		t.Skip("twelve million operations, to measure memory: not with -short, nor under the race detector")
	}
	megabytes := func() uint64 {
		runtime.GC()
		var m runtime.MemStats
		runtime.ReadMemStats(&m)
		return m.HeapAlloc >> 20
	}
	before := megabytes()
	r := newRig(t)
	s := r.server
	spend := func(p *place) (bool, time.Duration) { return p.shown.take(12, 80*time.Second, r.now) }

	const phones = 1_000_000 // with a notification of each kind within the hour
	started := time.Now()
	refused := 0
	for i := range phones {
		device := fmt.Sprintf("phone %d", i)
		if ok, _ := s.places.use(device, "its server", r.now, spend); !ok {
			refused++
		}
		s.silent.take(device, "its server", 3, r.now)
	}
	t.Logf("a million phones: %d MB, %s each, %d refused", megabytes()-before, time.Since(started)/phones, refused)
	if refused > 0 {
		t.Errorf("%d of a million phones were refused a visible notification", refused)
	}

	for i := range placeRecords * 40 {
		s.places.use(fmt.Sprintf("junk %d", i), "x", r.now, spend)
	}
	for i := range 10 * tableSets * tableWays {
		key := fmt.Sprintf("%064x", i)
		for _, q := range []*quotas{s.perKey, s.perAddress, s.registerNetwork, s.registerAddress, s.invalidTokens, s.keyReports} {
			q.take(key, r.now)
		}
		for _, m := range []marks{s.paused, s.dead} {
			m.set(key, r.now.Add(time.Hour))
		}
	}
	for i := range maxRevocations {
		s.opts.Revocations.entries[sha256.Sum256(fmt.Append(nil, i))] = r.now.Add(time.Hour)
	}
	if err := s.opts.Revocations.revoke(registrationID{9}, r.now.Add(time.Hour)); err == nil {
		t.Error("a full revocation list confirmed one more")
	}
	worst := megabytes() - before
	t.Logf("everything full: %d MB", worst)
	if worst > 330 {
		t.Errorf("full limiters hold %d MB; the container has 512", worst)
	}
	runtime.KeepAlive(s)
}
