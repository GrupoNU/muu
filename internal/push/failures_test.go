package push

import (
	"context"
	"fmt"
	"net/http"
	"slices"
	"testing"
	"time"

	"github.com/GrupoNU/muu/internal/jmap"
	"github.com/GrupoNU/muu/internal/session"
	"github.com/GrupoNU/muu/internal/store"
)

// What happens when a request does not go through (L2-push §8.3, §8.4).

func answers(status int, code string, header ...string) func(received) (int, map[string]string, string) {
	h := map[string]string{}
	for i := 0; i+1 < len(header); i += 2 {
		h[header[i]] = header[i+1]
	}
	return func(received) (int, map[string]string, string) { return status, h, `{"code":"` + code + `"}` }
}

// answerFor answers by endpoint, and accepts the rest.
func (r *rig) answerFor(byPath map[string]func(received) (int, map[string]string, string)) {
	r.push.answer(func(got received) (int, map[string]string, string) {
		if f := byPath[got.path]; f != nil {
			return f(got)
		}
		return http.StatusCreated, nil, ""
	})
}

func paths(got []received) (out []string) {
	for _, g := range got {
		out = append(out, g.path[len("/p/v1/"):])
	}
	slices.Sort(out)
	return out
}

// phones subscribes n devices of the rig's account, at endpoints 0 to n-1.
func (r *rig) phones(n int) (out []*phone) {
	r.t.Helper()
	for i := range n {
		p := r.phone()
		p.subscribed(r.endpoint(fmt.Sprint(i)))
		out = append(out, p)
	}
	return out
}

// open reports whether the breaker of the test's push service is open.
func (r *rig) open() bool {
	r.svc.origins.mu.Lock()
	defer r.svc.origins.mu.Unlock()
	for _, o := range r.svc.origins.list {
		if r.clock.now().Before(o.until) {
			return true
		}
	}
	return false
}

// P-20: a limit of one subscription is that subscription's.
func TestARateLimitHoldsBackOnlyItsSubscription(t *testing.T) {
	r := newRig(t)
	r.phones(3)
	limited := map[string]func(received) (int, map[string]string, string){
		"/p/v1/0": answers(429, "relay.rate_limited", "Retry-After", "600")}
	r.answerFor(limited)
	for i := range 7 {
		r.deliver(r.inbox, fmt.Sprint("Mail ", i))
		want := []string{"1", "2"}
		if i == 0 {
			want = []string{"0", "1", "2"}
		}
		if got := paths(r.round()); !slices.Equal(got, want) {
			t.Errorf("mail %d went to %v, want %v", i, got, want)
		}
	}
	if r.open() {
		t.Error("a subscription's limit opened the breaker")
	}

	// The installation's own limit is everybody's.
	limited["/p/v1/0"] = answers(429, "relay.rate_limited_key", "Retry-After", "30")
	r.clock.advance(10 * time.Minute)
	r.svc.origins.max = 1 // one after the other, to see that the second does not leave
	r.svc.origins.list = map[string]*origin{}
	if got := paths(r.round()); !slices.Equal(got, []string{"0"}) {
		t.Errorf("with the key's limit: %v, want only the one that was told", got)
	}
	r.deliver(r.inbox, "Everybody waits")
	if got := r.round(); len(got) != 0 || !r.open() {
		t.Errorf("%d requests while the installation is held back", len(got))
	}
	if n := r.count(`SELECT count(*) FROM push_subscriptions WHERE failure_streak > 0 AND failing_since > $1`, r.clock.now().Add(-time.Minute)); n != 0 {
		t.Errorf("%d subscriptions are blamed for it", n)
	}
	r.answerFor(nil)
	r.clock.advance(31 * time.Second)
	for range 5 { // one at a time after a pause
		r.round()
		r.clock.advance(crowded)
	}
	if n := r.count(`SELECT count(*) FROM push_pending`); n != 0 {
		t.Errorf("%d never sent", n)
	}
}

// To an iPhone the fourth counter of an hour is refused as a matter of course.
func TestSilentRateLimitDoesNotDelayVisible(t *testing.T) {
	r := newRig(t)
	p := r.phone()
	p.subscribed(r.endpoint("one"))
	r.deliver(r.inbox, "Waiting")
	if _, err := r.st.EvaluatePushCandidates(t.Context(), 10, r.clock.now().Add(time.Hour), r.svc.isNews); err != nil {
		t.Fatal(err)
	}
	claim, err := r.st.ClaimPush(t.Context(), r.clock.now(), time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	a := answer{status: 429, sent: true, code: "relay.rate_limited", retryAfter: time.Hour}
	if r.svc.settle(t.Context(), &claim, silent, notification{}, 0, a) {
		t.Error("the claim goes on after a refusal")
	}
	if n := r.count(`SELECT count(*) FROM push_subscriptions WHERE next_visible_at IS NULL AND next_silent_at > $1`, r.clock.now()); n != 1 {
		t.Error("the wait is not the silent class's alone")
	}
	expect(t, "the mail", p.told(), "Waiting")
}

// §10.5: Apple being down is not the relay being down.
func TestAPlatformOutageDoesNotOpenTheBreaker(t *testing.T) {
	r := newRig(t)
	r.phones(7)
	down := map[string]func(received) (int, map[string]string, string){}
	for i := range 6 {
		down[fmt.Sprint("/p/v1/", i)] = answers(503, "relay.unavailable", "Retry-After", "900")
	}
	r.answerFor(down)
	r.deliver(r.inbox, "One")
	if got := r.round(); len(got) != 7 || r.open() {
		t.Errorf("%d requests, breaker open: %v", len(got), r.open())
	}
	r.deliver(r.inbox, "Two")
	if got := paths(r.round()); !slices.Equal(got, []string{"6"}) {
		t.Errorf("requests to %v, want only the one that works", got)
	}
}

// A service that fails is asked by few and then by nobody, and probed by one.
func TestTheBreaker(t *testing.T) {
	r := newRig(t)
	r.phones(8)
	r.svc.origins.max = 1
	r.svc.origins.list = map[string]*origin{}
	for name, answer := range map[string]func(received) (int, map[string]string, string){
		"a 5xx":          answers(502, "relay.provider_error"),
		"no answer":      func(received) (int, map[string]string, string) { panic(http.ErrAbortHandler) },
		"a blocked key":  answers(403, "relay.key_blocked"),
		"a bad token":    answers(401, ""),
		"a wordless 403": func(received) (int, map[string]string, string) { return 403, nil, "nothing" },
	} {
		r.push.answer(answer)
		r.exec(`UPDATE push_subscriptions SET visible_budget_at = NULL`)
		r.deliver(r.inbox, name)
		requests := map[string]bool{}
		for range 8 {
			for _, path := range paths(r.round()) {
				requests[path] = true
			}
			r.clock.advance(crowded)
		}
		if len(requests) != breakerThreshold || !r.open() {
			t.Errorf("%s: %d subscriptions tried, breaker open: %v", name, len(requests), r.open())
		}
		r.clock.advance(breakerPause)
		if got := r.round(); len(paths(got)) == 0 || !r.open() {
			t.Errorf("%s: %d requests to probe, and open: %v; want one and open again", name, len(got), r.open())
		}
		// It comes back, and nobody lost anything.
		r.push.answer(nil)
		r.clock.advance(2 * time.Hour)
		for range 20 {
			r.round()
			r.clock.advance(crowded)
		}
		if n := r.count(`SELECT count(*) FROM push_pending`); n != 0 || r.open() {
			t.Errorf("%s: %d never sent, breaker open: %v", name, n, r.open())
		}
		if n := r.count(`SELECT count(*) FROM push_subscriptions`); n != 8 {
			t.Fatalf("%s: %d subscriptions left, want 8", name, n)
		}
	}
}

// The relay blocks this installation, or its key: nobody's mail is given up for
// that.
func TestARefusedInstallationLosesNothing(t *testing.T) {
	r := newRig(t)
	p := r.phone()
	p.subscribed(r.endpoint("one"))
	r.push.answer(answers(403, "relay.key_blocked"))
	r.deliver(r.inbox, "Blocked")
	for i := range 10 {
		if got := r.round(); len(got) != 2 {
			t.Errorf("try %d: %d requests, want one and its repetition", i, len(got))
		}
		r.clock.advance(80 * time.Minute)
	}
	if got := p.states(); !slices.Equal(got, []string{"active"}) {
		t.Errorf("states = %v", got)
	}
	r.push.answer(nil)
	p.summary("once it is allowed", "Blocked", 0)
}

func TestOriginsPauseLongerEachTime(t *testing.T) {
	t.Parallel()
	o, now := newOrigins(4), time.Now()
	fail := func() bool {
		if ok, _ := o.admit("x", now); !ok {
			t.Fatal("not admitted")
		}
		opened, _ := o.done("x", 1, originFails, 0, now)
		return opened
	}
	for i := range breakerThreshold {
		if opened := fail(); opened != (i == breakerThreshold-1) {
			t.Errorf("failure %d: opened %v", i+1, opened)
		}
	}
	for _, pause := range []time.Duration{30 * time.Second, time.Minute, 2 * time.Minute, 4 * time.Minute, 5 * time.Minute, 5 * time.Minute} {
		if ok, again := o.admit("x", now.Add(pause-time.Second)); ok || !again.Equal(now.Add(pause)) {
			t.Errorf("admitted %v before %s; again in %s", ok, pause, again.Sub(now))
		}
		if ok, _ := o.admit("y", now); !ok {
			t.Error("another origin pays for it")
		}
		o.done("y", 1, originWorks, 0, now)
		now = now.Add(pause)
		if !fail() {
			t.Error("the probe failed and it stayed open")
		}
	}
	// It works again: one at a time, then two, up to four.
	now = now.Add(breakerMaxPause)
	for want := 1; want <= 5; want++ {
		admitted := 0
		for range 6 {
			if ok, _ := o.admit("x", now); ok {
				admitted++
			}
		}
		if admitted != min(want, 4) {
			t.Errorf("after %d successes %d go at once, want %d", want-1, admitted, min(want, 4))
		}
		for i := range admitted {
			v := aboutOthers
			if i == 0 {
				v = originWorks
			}
			o.done("x", 1, v, 0, now)
		}
	}
	o.sweep(now)
	if len(o.list) != 0 {
		t.Errorf("%d origins remembered for nothing", len(o.list))
	}
}

// The two things a user can cause at will never move the breaker.
func TestKeyMismatchAndVerificationsNeverMoveTheBreaker(t *testing.T) {
	r := newRig(t)
	phones := r.phones(7)
	mismatched := map[string]func(received) (int, map[string]string, string){}
	for i := range 6 {
		mismatched[fmt.Sprint("/p/v1/", i)] = answers(403, "relay.key_mismatch")
	}
	r.answerFor(mismatched)
	r.deliver(r.inbox, "One")
	if got := r.round(); len(got) != 7 {
		t.Errorf("%d requests, want 7 and none repeated", len(got))
	}
	if r.open() {
		t.Error("key_mismatch opened the breaker")
	}

	r.exec(`DELETE FROM push_subscriptions WHERE session_id <> $1`, phones[6].sessionID)
	r.push.status(403)
	for i := range 6 {
		p := phones[i]
		if created, refused := p.create(p.wanted(r.endpoint("bad"))); created == nil {
			t.Fatal(refused)
		}
		r.svc.flying.Wait()
	}
	if n := len(r.push.take()); n != 6 || r.open() {
		t.Errorf("%d verifications, want 6 and none repeated; breaker open: %v", n, r.open())
	}
	r.push.answer(nil)
	r.deliver(r.inbox, "Two")
	expect(t, "the one that works", phones[6].told(), "Two")
}

// §5.4: with a clock two hours behind, the last tokens of each cycle arrive
// expired. The service here refuses the token it saw first.
func TestAnExpiredTokenIsReplacedAtOnce(t *testing.T) {
	r := newRig(t)
	p := r.phone()
	p.subscribed(r.endpoint("one"))
	var first string
	r.push.answer(func(got received) (int, map[string]string, string) {
		token := got.header.Get("Authorization")
		if first == "" {
			first = token
		}
		if token == first {
			return 403, nil, `{"code":"relay.vapid_invalid"}`
		}
		return 201, nil, ""
	})
	r.deliver(r.inbox, "Late clock")
	got := r.round()
	if len(got) != 2 || p.read(got[1])["muu:seq"] != 1.0 {
		t.Errorf("%d requests, want the refused one and its repetition", len(got))
	}
	if n := r.count(`SELECT count(*) FROM push_subscriptions WHERE failure_streak = 0`); n != 1 || r.open() {
		t.Error("it counts as a failure")
	}
}

// What the service will never take must not hold up what it would.
func TestARefusedNotificationDoesNotHoldTheOthers(t *testing.T) {
	r := newRig(t)
	p := r.phone()
	p.subscribed(r.endpoint("one"))
	poison := func(got received) (int, map[string]string, string) {
		if slices.Contains(subjects(p.read(got)), "Poison") {
			return 400, nil, `{"code":"relay.bad_request"}`
		}
		return 201, nil, ""
	}
	r.push.answer(poison)
	r.deliver(r.inbox, "Poison")
	if got := r.round(); len(got) != 1 {
		t.Fatalf("%d requests", len(got))
	}
	expect(t, "at once", tellSubject(p, r, r.inbox, "Innocent"), "Innocent")
	tries := 1
	for range 6 {
		r.clock.advance(2 * time.Minute)
		tries += len(p.told())
	}
	if tries != 1+maxRejections {
		t.Errorf("tried %d times, want %d", tries, 1+maxRejections)
	}
	if n := r.count(`SELECT count(*) FROM push_pending`); n != 0 {
		t.Error("it is still queued")
	}
	expect(t, "afterwards", tellSubject(p, r, r.inbox, "Innocent too"), "Innocent too")
	if got := p.states(); !slices.Equal(got, []string{"active"}) || r.open() {
		t.Errorf("states %v, breaker open: %v", got, r.open())
	}
}

func TestSuspendedComesBackByItself(t *testing.T) {
	r := newRig(t)
	p := r.phone()
	p.subscribed(r.endpoint("one"))
	r.push.status(413)
	for i := range suspendAfter {
		r.deliver(r.inbox, fmt.Sprint("Refused ", i))
		for range 1 + maxRejections {
			r.round()
			r.clock.advance(2 * time.Minute)
		}
	}
	if got := p.states(); !slices.Equal(got, []string{"suspended"}) {
		t.Fatalf("states = %v", got)
	}
	// Slower and slower, one at a time, and nothing more is given up.
	r.clock.advance(time.Hour)
	r.deliver(r.inbox, "Kept 1")
	r.deliver(r.inbox, "Kept 2")
	for _, wait := range []time.Duration{2 * time.Hour, 4 * time.Hour, 8 * time.Hour} {
		if got := r.round(); len(got) != 1 {
			t.Fatalf("%d requests while suspended, want 1", len(got))
		}
		r.clock.advance(wait - time.Minute)
		if got := r.round(); len(got) != 0 {
			t.Errorf("tried again before %s", wait)
		}
		r.clock.advance(time.Minute)
	}
	r.push.answer(nil)
	p.summary("when it works again", "Kept 2", 1)
	if got := p.states(); !slices.Equal(got, []string{"active"}) {
		t.Errorf("states = %v", got)
	}
	if got := []time.Duration{suspendedWait(5), suspendedWait(6), suspendedWait(10), suspendedWait(900)}; !slices.Equal(got,
		[]time.Duration{time.Hour, 2 * time.Hour, 24 * time.Hour, 24 * time.Hour}) {
		t.Errorf("waits = %v", got)
	}
}

// A month of failures, and not two bad moments a month apart.
func TestAnEndpointThatFailsForAMonthIsDestroyed(t *testing.T) {
	r := newRig(t)
	p, q := r.phone(), r.phone()
	p.subscribed(r.endpoint("bad"))
	q.subscribed(r.endpoint("good"))
	r.exec(`UPDATE sessions SET idle_expires_at = now() + interval '1 year' WHERE account_id = $1`, r.account.ID)
	bad := map[string]func(received) (int, map[string]string, string){"/p/v1/bad": answers(500, "")}
	failFor := func(days int) {
		for range days {
			r.deliver(r.inbox, "Daily")
			r.round()
			r.clock.advance(24 * time.Hour)
		}
	}
	exists := func() bool { return len(p.states()) == 1 }

	r.answerFor(bad)
	failFor(1)
	r.clock.advance(31 * 24 * time.Hour) // nothing to tell for a month
	failFor(1)
	if !exists() {
		t.Fatal("destroyed for two failures a month apart")
	}
	// The clock jumps ahead in the middle of a real trouble.
	failFor(12)
	r.clock.advance(40 * 24 * time.Hour)
	failFor(1)
	if !exists() {
		t.Fatal("destroyed by a clock that jumped")
	}
	failFor(28)
	if !exists() {
		t.Error("destroyed before thirty days")
	}
	failFor(2)
	if exists() {
		t.Error("still there after thirty days of failing")
	}
	if len(q.states()) != 1 {
		t.Error("the good one is gone")
	}
}

func TestARelayThatIsAwayForAMonthEndsNobody(t *testing.T) {
	r := newRig(t)
	p := r.phone()
	p.subscribed(r.endpoint("one"))
	r.push.status(500)
	for range 40 {
		r.deliver(r.inbox, "Daily")
		r.round()
		r.clock.advance(24 * time.Hour)
	}
	if len(p.states()) != 1 {
		t.Error("destroyed because the relay was away")
	}
}

// A relay that refuses everything loses nobody's mail, once it is clear that it
// refuses everything.
func TestARelayThatRefusesEverythingDiscardsNothing(t *testing.T) {
	r := newRig(t)
	phones := r.phones(6)
	r.push.answer(answers(400, "relay.bad_request"))
	r.deliver(r.inbox, "Kept")
	for range 60 {
		r.round()
		r.clock.advance(time.Minute)
	}
	if !r.svc.origins.refusing() {
		t.Error("the breaker does not know")
	}
	if n := r.count(`SELECT count(*) FROM push_pending`); n != 6 {
		t.Errorf("%d of 6 notifications kept", n)
	}
	for i, p := range phones {
		if got := p.states(); !slices.Equal(got, []string{"active"}) {
			t.Errorf("subscription %d: %v", i, got)
		}
	}
	r.push.answer(nil)
	told := 0
	for range 20 {
		r.clock.advance(time.Minute)
		told += len(r.round())
	}
	if told != 6 {
		t.Errorf("%d told once it works again, want 6", told)
	}
}

func (o *origins) refusing() bool {
	o.mu.Lock()
	defer o.mu.Unlock()
	for _, e := range o.list {
		if len(e.refused) >= breakerRefused {
			return true
		}
	}
	return false
}

// §8.4: the relay is away for two hours. One summary for each account, nothing
// twice, nothing lost.
func TestTheRelayIsAwayForTwoHours(t *testing.T) {
	r := newRig(t)
	accounts := []*phone{r.phone()}
	accounts[0].subscribed(r.endpoint("a"))
	other := r.newAccount("other")
	otherInbox := r.mailbox(other, "INBOX", store.RoleInbox)
	q := r.phoneOf(other)
	q.subscribed(r.endpoint("b"), func(o map[string]any) {
		cfg, _ := dig(o, "emailPush", jmap.EncodeAccountID(other.ID)).(map[string]any)
		cfg["filter"] = nil
	})
	r.push.CloseClientConnections()
	url := r.push.Listener.Addr().String()
	r.push.Close()

	const each = 12
	for i := range each {
		r.deliver(r.inbox, fmt.Sprint("A ", i))
		r.deliver(otherInbox, fmt.Sprint("B ", i))
		r.round()
		r.clock.advance(10 * time.Minute)
	}
	r.clock.advance(time.Hour) // the longest wait
	back := newPushServiceAt(t, url)
	r.push = back
	trust(t, r.svc, back.Server)
	told := map[string]map[string]any{}
	for range 5 {
		for _, got := range r.round() {
			who := accounts[0]
			if got.path == "/p/v1/b" {
				who = q
			}
			if told[got.path] != nil {
				t.Errorf("%s was told twice", got.path)
			}
			told[got.path] = who.read(got)
		}
		r.clock.advance(crowded)
	}
	for path, want := range map[string]string{"/p/v1/a": "A 11", "/p/v1/b": "B 11"} {
		expect(t, path, subjects(told[path]), want)
		if told[path]["muu:omitted"] != float64(each-1) || told[path]["muu:seq"] != 1.0 {
			t.Errorf("%s: %v omitted under number %v", path, told[path]["muu:omitted"], told[path]["muu:seq"])
		}
	}
	if n := r.count(`SELECT count(*) FROM push_pending`); n != 0 {
		t.Errorf("%d lost in the queue", n)
	}
}

// The process dies with a request on its way: another one sends it again, once
// the claim lapses, under the same number.
func TestRestartInTheMiddleOfARequest(t *testing.T) {
	r := newRig(t)
	p := r.phone()
	p.subscribed(r.endpoint("one"))
	r.deliver(r.inbox, "Interrupted")
	arrived, leave := make(chan struct{}), make(chan struct{})
	r.push.answer(func(received) (int, map[string]string, string) {
		close(arrived)
		<-leave
		return 201, nil, ""
	})
	r.svc.round(t.Context())
	<-arrived

	// Nothing is locked meanwhile: a session that ends is dealt with at once.
	q := r.phone()
	start := time.Now()
	if err := r.svc.DeviceRevoked(t.Context(), session.DeviceRevoked{SessionID: q.sessionID}); err != nil {
		t.Fatal(err)
	}
	r.exec(`SET lock_timeout = '1s'; UPDATE push_subscriptions SET count_dirty_at = now(); RESET lock_timeout`)
	if took := time.Since(start); took > 500*time.Millisecond {
		t.Errorf("something waited %s for the request", took)
	}

	dead := r.svc
	r.svc = r.service()
	first := r.push.take()
	r.push.answer(nil)
	if got := r.round(); len(got) != 0 {
		t.Errorf("%d requests while the claim lasts", len(got))
	}
	r.clock.advance(dead.lease() + time.Second)
	got := r.round()
	if len(first) != 1 || len(got) != 1 {
		t.Fatalf("%d and %d requests, want one of each", len(first), len(got))
	}
	a, b := p.read(first[0]), p.read(got[0])
	if a["muu:seq"] != 1.0 || b["muu:seq"] != 1.0 || !slices.Equal(subjects(a), subjects(b)) {
		t.Errorf("told %v and then %v", a, b)
	}
	close(leave)
	dead.flying.Wait()
}

// What is broken on our side is tried ever more slowly.
func TestAnInternalFailureBacksOff(t *testing.T) {
	r := newRig(t)
	p := r.phone()
	p.subscribed(r.endpoint("one"))
	r.svc.opts.Keyring = testKeyring(t, 9) // the secret does not open
	r.deliver(r.inbox, "Stuck")
	for i := range 8 {
		r.round()
		if n := r.count(`SELECT failure_streak FROM push_subscriptions`); n != i+1 {
			t.Fatalf("round %d: %d failures counted", i, n)
		}
		r.clock.advance(80 * time.Minute)
	}
	r.round()
	r.clock.advance(45 * time.Minute)
	r.round()
	if n := r.count(`SELECT failure_streak FROM push_subscriptions`); n != 9 {
		t.Errorf("tried again before the hour: %d", n)
	}
}

// What the sweep is for: nothing of push grows without end.
func TestSweepBoundsTheQueue(t *testing.T) {
	r := newRig(t)
	p, q := r.phone(), r.phone()
	p.subscribed(r.endpoint("one"))
	q.subscribed(r.endpoint("two"))
	r.push.status(500)
	r.deliver(r.inbox, "Old")
	r.round()
	r.clock.advance(23 * time.Hour)
	r.deliver(r.inbox, "Recent")
	r.round()
	r.svc.sweep(t.Context())
	if n := r.count(`SELECT count(*) FROM push_pending`); n != 4 {
		t.Errorf("%d queued, want 4", n)
	}
	r.clock.advance(time.Hour + time.Second)
	r.svc.sweep(t.Context())
	if n := r.count(`SELECT count(*) FROM push_pending`); n != 2 {
		t.Errorf("%d queued a day later, want the two recent ones", n)
	}

	// A session that ended, first with the hook still owed and then without.
	r.exec(`UPDATE sessions SET revoked_at = now() WHERE id = $1`, p.sessionID)
	r.svc.sweep(t.Context())
	if n := r.count(`SELECT count(*) FROM push_subscriptions`); n != 2 {
		t.Error("the sweep went ahead of the hook")
	}
	r.exec(`UPDATE sessions SET hook_done_at = now() WHERE id = $1`, p.sessionID)
	r.svc.sweep(t.Context())
	if n := r.count(`SELECT count(*) FROM push_subscriptions WHERE session_id = $1`, q.sessionID); n != 1 ||
		r.count(`SELECT count(*) FROM push_subscriptions`) != 1 {
		t.Error("a session that ended while push was off keeps its subscription")
	}

	for range 3 * maxArrived / 1000 {
		r.svc.Ready(make([]int64, 1000))
	}
	if len(r.svc.arrived) != maxArrived {
		t.Errorf("%d messages remembered, want %d", len(r.svc.arrived), maxArrived)
	}
}

// A subscription destroyed while its request is on its way.
func TestDestroyedInTheMiddleOfARequest(t *testing.T) {
	r := newRig(t)
	p := r.phone()
	p.subscribed(r.endpoint("one"))
	for _, status := range []int{201, 400, 500} {
		if status != 201 {
			p.subscribed(r.endpoint("one"))
		}
		r.push.answer(func(received) (int, map[string]string, string) {
			if err := r.svc.DeviceRevoked(context.Background(), session.DeviceRevoked{SessionID: p.sessionID, Reason: session.ReasonUserSignedOut}); err != nil {
				t.Error(err)
			}
			return status, nil, ""
		})
		r.deliver(r.inbox, fmt.Sprint(status))
		if got := r.round(); len(got) != 1 {
			t.Errorf("%d: %d requests", status, len(got))
		}
		r.push.answer(nil)
	}
	if n := r.count(`SELECT count(*) FROM push_alerted`); n != 0 {
		t.Errorf("%d rows of nobody's", n)
	}
}
