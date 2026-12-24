package push

import (
	"testing"
	"time"

	"github.com/GrupoNU/muu/internal/store"
)

// A clock that jumps months ahead (internal/clockguard).

// rows is all there is to lose.
func (r *rig) rows() (subscriptions, queued, told int) {
	return r.count(`SELECT count(*) FROM push_subscriptions`), r.count(`SELECT count(*) FROM push_pending`), r.count(`SELECT count(*) FROM push_alerted`)
}

func TestNothingIsLostWhileTheClockIsInDoubt(t *testing.T) {
	r := newRig(t)
	p, half := r.phone(), r.phone()
	expires := r.clock.now().Add(30 * 24 * time.Hour)
	p.subscribed(r.endpoint("one"), r.noticed())
	r.exec(`UPDATE push_subscriptions SET expires_at = $1`, expires)
	half.create(half.wanted(r.endpoint("two"))) // not proved yet
	r.svc.flying.Wait()
	r.push.take()
	one := r.deliver(r.inbox, "Told")
	r.round()
	r.push.status(503)
	r.deliver(r.inbox, "Waiting")
	r.svc.SendFailed(t.Context(), r.account.ID, 1)
	r.round()
	r.push.take()
	r.read(one) // or it would be remembered anyway
	// The sessions live on, as the sign-in keeps them; what is tried is push.
	r.exec(`UPDATE sessions SET expires_at = $1, idle_expires_at = $1 WHERE id IN ($2, $3)`,
		r.clock.now().Add(1000*24*time.Hour), p.sessionID, half.sessionID)
	subs, queued, told := r.rows()
	if subs != 2 || queued != 2 || told != 1 {
		t.Fatalf("%d, %d, %d: this would prove nothing", subs, queued, told)
	}

	const jump = 90 * 24 * time.Hour
	r.inDoubt = true
	r.clock.advance(jump)
	for _, a := range []struct {
		status int
		code   string
	}{{410, ""}, {404, ""}, {403, codeKeyMismatch}, {503, ""}, {400, ""}} {
		r.exec(`UPDATE push_subscriptions SET expires_at = NULL, not_found_at = $1, failing_since = $1, last_failure_at = $2, failure_streak = 50 WHERE state = 'active'`,
			r.clock.now().Add(-2*jump), r.clock.now())
		r.push.answer(answers(a.status, a.code))
		for range maxRejections + suspendAfter + 1 {
			r.svc.sweep(t.Context())
			r.svc.sweepClosing(t.Context())
			r.round()
			r.clock.advance(time.Hour)
		}
		if s, q, a2 := r.rows(); s != subs || q != queued || a2 != told {
			t.Fatalf("after %d: %d subscriptions, %d queued, %d told; want %d, %d, %d", a.status, s, q, a2, subs, queued, told)
		}
	}
	r.exec(`UPDATE push_subscriptions SET expires_at = $1 WHERE state = 'active'`, expires)
	r.svc.sweep(t.Context())
	if s, _, _ := r.rows(); s != subs {
		t.Error("a subscription expired by a clock nobody believes")
	}

	// The clock is put right, and what waited for a day that never came is told.
	r.clock.advance(-r.clock.now().Sub(expires.Add(time.Hour - 30*24*time.Hour)))
	r.inDoubt = false
	r.push.answer(nil)
	r.exec(`UPDATE push_subscriptions SET created_at = $1 WHERE state = 'pending'`, r.clock.now())
	r.svc.sweep(t.Context())
	got := r.round()
	r.clock.advance(joinedQuiet + time.Second)
	got = append(got, r.round()...)
	kinds := map[any]int{}
	for _, g := range got {
		kinds[p.read(g)["@type"]]++
	}
	if kinds["MuuNotice"] != 1 || kinds["EmailPush"] != 1 {
		t.Errorf("then told %v, want the mail and the notice", kinds)
	}
}

// What the person decides holds with any clock.
func TestAClockInDoubtKeepsNobodySubscribed(t *testing.T) {
	r := newRig(t)
	r.inDoubt = true
	p, q := r.phone(), r.phone()
	id := p.subscribed(r.endpoint("one"))
	q.subscribed(r.endpoint("two"))
	p.call("PushSubscription/set", map[string]any{"destroy": []string{id}})
	q.revoke("user_revoked", false)
	r.round()
	if n := r.count(`SELECT count(*) FROM push_subscriptions`); n != 0 {
		t.Errorf("%d subscriptions left", n)
	}
}

// An old mail is told, and not dropped, while nobody knows what is old.
func TestNothingIsOldWhileTheClockIsInDoubt(t *testing.T) {
	r := newRig(t)
	p := r.phone()
	p.subscribed(r.endpoint("one"))
	old := func(m *store.NewMessage) {
		at := r.clock.now().Add(-90 * 24 * time.Hour)
		m.Message.InternalDate = &at
	}
	r.deliver(r.inbox, "Believed", old)
	expect(t, "with a good clock", p.told())
	r.inDoubt = true
	r.deliver(r.inbox, "In doubt", old)
	r.clock.advance(joinedQuiet + time.Second)
	expect(t, "with a doubtful one", p.told(), "In doubt")
}

// What is kept in memory is healed as well.
func TestMemoryForgetsAClockThatWasAhead(t *testing.T) {
	t.Parallel()
	now := time.Now()
	ahead := now.Add(90 * 24 * time.Hour)
	o := newOrigins(1)
	o.admit("https://relay.example.test", ahead)
	o.done("https://relay.example.test", 1, originFull, time.Hour, ahead)
	if ok, _ := o.admit("https://relay.example.test", now); !ok {
		t.Error("a service is paused for months")
	}
	w := newWindow(1, time.Hour)
	w.add("relay", ahead)
	if w.full("relay", now) {
		t.Error("a limit counts what has not happened yet")
	}
}

func TestWhatIsAskedWithTheClockInDoubtIsNotHeldAgainstAnyone(t *testing.T) {
	r := newRig(t)
	p, q := r.phone(), r.phone()
	p.subscribed(r.endpoint("one"))
	r.inDoubt = true
	r.push.status(410)
	r.deliver(r.inbox, "One")
	r.round()
	if n := r.count(`SELECT count(*) FROM push_subscriptions WHERE not_found_at IS NOT NULL`); n != 0 {
		t.Error("a word was noted with a date nobody believes")
	}
	// The service may be refusing a signature that is dated months ahead.
	r.push.status(401)
	q.create(q.wanted(r.endpoint("two")))
	r.svc.flying.Wait()
	if n := r.count(`SELECT count(*) FROM push_subscriptions WHERE state = 'pending'`); n != 1 {
		t.Error("a new subscription was destroyed for what may be the clock's fault")
	}
	// The clock jumps between the end of a session and its last notice.
	r.push.answer(nil)
	r.push.take()
	p.revoke("user_revoked", false)
	r.clock.advance(90 * 24 * time.Hour)
	r.svc.sweepClosing(t.Context())
	if got := r.round(); len(got) != 1 || p.read(got[0])["kind"] != "session.revoked" {
		t.Errorf("%d requests, want the last notice", len(got))
	}
}
