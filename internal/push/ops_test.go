package push

import (
	"fmt"
	"maps"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/GrupoNU/muu/internal/session"
	"github.com/GrupoNU/muu/internal/store"
)

// What is measured and written down (L2-push §15).

// audit lists what was written about an address, oldest first.
func (r *rig) audit(address string) (out []string) {
	r.t.Helper()
	lines, err := r.st.ListAudit(r.t.Context(), address, 0)
	if err != nil {
		r.t.Fatal(err)
	}
	for _, l := range slices.Backward(lines) {
		if !strings.HasPrefix(l.Note, "device dv_") || !strings.HasSuffix(l.Note, ", service test") || l.Result != "ok" || l.ActorID != "push" {
			r.t.Errorf("line = %+v", l)
		}
		out = append(out, strings.TrimSpace(l.Action+" "+l.Reason))
	}
	return out
}

// Every way a subscription can end is audited and counted, by its reason. A new
// one that forgets has to go through the statement that does not.
func TestEveryEndIsAudited(t *testing.T) {
	const existed = "push.subscribe push.verify "
	for name, c := range map[string]struct {
		end  func(r *rig, p *phone, id string)
		want string
	}{
		"client": {func(_ *rig, p *phone, id string) {
			p.call("PushSubscription/set", map[string]any{"destroy": []string{id}})
		}, "client"},
		"session":    {func(_ *rig, p *phone, _ string) { p.revoke(session.ReasonPasswordChanged, false) }, "session:password_changed"},
		"new reason": {func(_ *rig, p *phone, _ string) { p.revoke("next century's", false) }, "session:unknown"},
		"told":       {func(r *rig, p *phone, _ string) { p.revoke(session.ReasonUserRevoked, false); r.round() }, "session:user_revoked"},
		"told too late": {func(r *rig, p *phone, _ string) {
			p.revoke(session.ReasonAdminRevoked, false)
			gone, err := r.st.SweepClosingPush(r.t.Context(), r.clock.now())
			if err != nil {
				r.t.Error(err)
			}
			r.svc.destroyedFor(gone)
		}, "session:admin_revoked"},
		"while push was off": {func(r *rig, p *phone, _ string) {
			r.exec(`UPDATE sessions SET revoked_at = now(), hook_done_at = now(), revoked_reason = 'idle_expired' WHERE id = $1`, p.sessionID)
			r.svc.sweep(r.t.Context())
		}, "session:idle_expired"},
		"expired": {func(r *rig, _ *phone, _ string) {
			r.exec(`UPDATE push_subscriptions SET expires_at = $1`, r.clock.now())
			r.svc.sweep(r.t.Context())
		}, "expired"},
		"gone": {func(r *rig, _ *phone, _ string) {
			takes := r.living()
			r.push.status(410)
			r.deliver(r.inbox, "One")
			r.round()
			r.clock.advance(time.Hour)
			takes()
			r.round()
		}, "gone"},
		"wrong key": {func(r *rig, _ *phone, _ string) {
			takes := r.living()
			r.push.answer(answers(403, codeKeyMismatch))
			r.deliver(r.inbox, "One")
			r.round()
			r.clock.advance(time.Hour)
			takes()
			r.round()
		}, "key_mismatch"},
	} {
		t.Run(name, func(t *testing.T) {
			r := newRig(t)
			p := r.phone()
			id := p.subscribed(r.endpoint("one"))
			c.end(r, p, id)
			if n := r.count(`SELECT count(*) FROM push_subscriptions WHERE address = $1`, r.account.Email); n != 0 {
				t.Fatal("the subscription is still there")
			}
			if got := strings.Join(r.audit(r.account.Email), " "); got != existed+"push.destroy "+c.want {
				t.Errorf("audit = %q, want the reason %q", got, c.want)
			}
			if got := r.recorder.take(); got["destroyed "+c.want] != 1 || got["verified ok"] == 0 {
				t.Errorf("counted %v", got)
			}
		})
	}

	t.Run("wrong codes", func(t *testing.T) {
		r := newRig(t)
		p := r.phone()
		created, _ := p.create(p.wanted(r.endpoint("one")))
		r.svc.flying.Wait()
		for range maxVerifyAttempts {
			p.update(fmt.Sprint(created["id"]), map[string]any{"verificationCode": "no"})
		}
		if got := strings.Join(r.audit(r.account.Email), " "); got != "push.subscribe push.destroy verify_failed" {
			t.Errorf("audit = %q", got)
		}
		if got := r.recorder.take(); got["destroyed verify_failed"] != 1 || got["verified wrong_code"] != maxVerifyAttempts {
			t.Errorf("counted %v", got)
		}
	})
	t.Run("rotation", func(t *testing.T) {
		r := newRig(t)
		r.phone().subscribed(r.endpoint("one"))
		if n, err := RotateKey(t.Context(), r.st, r.keyring); err != nil || n != 1 {
			t.Fatalf("destroyed %d, %v", n, err)
		}
		if got := strings.Join(r.audit(r.account.Email), " "); got != existed+"push.destroy vapid_rotated" {
			t.Errorf("audit = %q", got)
		}
		if n := r.count(`SELECT count(*) FROM account_audit WHERE action = 'push.vapid.rotate' AND at > now() - interval '1 minute' AND note = 'subscriptions destroyed: 1'`); n == 0 {
			t.Error("the rotation is not in the audit")
		}
	})
}

func TestWhatIsCounted(t *testing.T) {
	r := newRig(t)
	p := r.phone()
	p.subscribed(r.endpoint("one"), r.counted)
	r.recorder.take()
	one := r.deliver(r.inbox, "One")
	r.deliver(r.inbox, "Read", func(m *store.NewMessage) { m.State.Flags = store.FlagSeen })
	r.round()
	r.read(one)
	r.changed()
	want := map[string]int{"sent visible test ok": 1, "latency visible": 1, "suppressed read": 1, "sent silent test ok": 1}
	if got := r.recorder.take(); !maps.Equal(got, want) {
		t.Errorf("counted %v, want %v", got, want)
	}

	for name, c := range map[string]struct {
		status int
		body   string
	}{
		"error": {500, ""}, "auth": {401, ""}, "rejected": {400, ""}, "gone": {404, ""},
		"rate_limited": {429, ""}, "rate_limited_key": {429, `{"code":"relay.rate_limited_key"}`},
	} {
		r := newRig(t)
		r.phone().subscribed(r.endpoint("one"))
		r.recorder.take()
		r.push.answer(func(received) (int, map[string]string, string) { return c.status, nil, c.body })
		r.deliver(r.inbox, name)
		r.round()
		if got := r.recorder.take(); got["sent visible test "+name] != 1 || len(got) != 1 {
			t.Errorf("%s: counted %v", name, got)
		}
	}
}

func TestPausedAndSunset(t *testing.T) {
	r := newRig(t)
	r.phone().subscribed(r.endpoint("one"))
	if got := r.svc.Paused(); len(got) != 1 || got["test"] || len(r.svc.Sunsets()) != 0 {
		t.Errorf("paused = %v, sunsets = %v", got, r.svc.Sunsets())
	}
	retires := time.Date(2030, 1, 2, 3, 4, 5, 0, time.UTC)
	r.push.answer(func(received) (int, map[string]string, string) {
		return 503, map[string]string{"Sunset": retires.Format(http.TimeFormat)}, ""
	})
	r.deliver(r.inbox, "One")
	for range breakerThreshold {
		r.round()
		r.clock.advance(time.Hour)
	}
	// The pause is over and nobody knows yet whether the service is back.
	if !r.svc.Paused()["test"] {
		t.Error("the service is not seen as failing")
	}
	if got := r.svc.Sunsets(); !got["test"].Equal(retires) {
		t.Errorf("sunsets = %v", got)
	}
	if n := strings.Count(r.log.String(), "announces its retirement"); n != 1 {
		t.Errorf("the retirement was logged %d times, want 1", n)
	}
	r.push.answer(nil)
	r.round()
	if r.svc.Paused()["test"] || len(r.svc.Sunsets()) != 0 {
		t.Error("a service that works again is still paused, or retiring")
	}
}

// "muuctl push test".
func TestTheTestNotification(t *testing.T) {
	r := newRig(t)
	p, gone, half := r.phone(), r.phone(), r.phone()
	p.subscribed(r.endpoint("one"))
	gone.subscribed(r.endpoint("two"))
	half.create(half.wanted(r.endpoint("three")))
	r.svc.flying.Wait()
	r.push.take()
	r.exec(`UPDATE sessions SET revoked_at = now() WHERE id = $1`, gone.sessionID)
	results, err := r.svc.test(t.Context(), r.account.ID)
	if err != nil || len(results) != 3 {
		t.Fatalf("results = %+v, %v", results, err)
	}
	if !results[0].Accepted || results[1].Accepted || !strings.Contains(results[1].Outcome, "not signed in") || results[2].Accepted {
		t.Errorf("results = %+v", results)
	}
	got := r.push.take()
	if len(got) != 1 {
		t.Fatalf("%d requests, want 1", len(got))
	}
	if n := p.read(got[0]); n["@type"] != "EmailPush" || n["muu:seq"] != 1.0 || subjects(n)[0] != "Test notification" {
		t.Errorf("notification = %v", n)
	}
	// The next real one follows it.
	r.deliver(r.inbox, "Real")
	if got := r.round(); len(got) == 0 || p.read(got[0])["muu:seq"] != 2.0 {
		t.Error("the next notification does not have the next number")
	}
	r.push.answer(func(received) (int, map[string]string, string) { return 404, nil, `{"code":"relay.endpoint_unknown"}` })
	if results, err = r.svc.test(t.Context(), r.account.ID); err != nil || results[0].Outcome != "refused: 404 relay.endpoint_unknown" {
		t.Errorf("results = %+v, %v", results, err)
	}
	if n := r.count(`SELECT count(*) FROM push_subscriptions WHERE state = 'active' AND not_found_at IS NULL AND failure_streak = 0`); n != 2 {
		t.Error("a test counted against the subscription")
	}
}
