package push

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/GrupoNU/muu/internal/jmap"
	"github.com/GrupoNU/muu/internal/jmap/mail"
	"github.com/GrupoNU/muu/internal/session"
	"github.com/GrupoNU/muu/internal/store"
)

// MuuNotice and the end of a session (L2-push §6.5, §7.3, §12 C-6 and C-10).

// noticed makes a subscription ask for notices, of these kinds or of all.
func (r *rig) noticed(kinds ...string) func(map[string]any) {
	return func(o map[string]any) {
		var list any
		if len(kinds) > 0 {
			list = kinds
		}
		o["muuNotices"] = map[string]any{jmap.EncodeAccountID(r.account.ID): map[string]any{"kinds": list}}
	}
}

// A snoozed mail that comes back is told once, as what it is, read or not.
func TestReturnedMailIsToldOnce(t *testing.T) {
	r := newRig(t)
	p := r.phone()
	p.subscribed(r.endpoint("one"), r.noticed(), r.counted)
	raw := r.blob("the same bytes")
	first := r.deliver(r.inbox, "Quote", func(m *store.NewMessage) { m.Message.RawSHA256 = raw })
	expect(t, "the delivery", p.told(), "Quote")
	r.exec(`UPDATE messages SET created_at = created_at - interval '1 hour' WHERE id = $1`, first)
	r.exec(`UPDATE message_state SET deleted_at = now() WHERE message_id = $1`, first)

	r.clock.advance(time.Hour)
	back := r.deliver(r.inbox, "Quote", func(m *store.NewMessage) { m.Message.RawSHA256 = raw; m.State.Flags = store.FlagSeen })
	r.svc.MailReturned(t.Context(), r.account.ID, back)
	got := r.round()
	if len(got) != 1 {
		t.Fatalf("%d notifications of a mail that came back, want 1", len(got))
	}
	if h := got[0].header; h.Get("Urgency") != "high" || h.Get("TTL") != "172800" || h.Get("Topic") != "" {
		t.Errorf("headers = %v", h)
	}
	n := p.read(got[0])
	if n["@type"] != "MuuNotice" || n["kind"] != "mail.returned" || n["accountId"] != jmap.EncodeAccountID(r.account.ID) ||
		n["muu:seq"] != 2.0 || dig(n, "emails") == nil || n["submissionId"] != nil || n["deviceId"] != nil {
		t.Errorf("notice = %v", n)
	}
	expect(t, "the mail that returned", subjects(n), "Quote")
	if e, _ := n["emails"].([]any); dig(e[0], "id") != mail.EncodeEmailID(back) || dig(e[0], "from") == nil {
		t.Errorf("emails = %v", e)
	}

	// Gone again before it left.
	r.svc.MailReturned(t.Context(), r.account.ID, back)
	r.exec(`UPDATE message_state SET deleted_at = now() WHERE message_id = $1`, back)
	if got := r.round(); len(got) != 0 || r.count(`SELECT count(*) FROM push_pending`) != 0 {
		t.Error("told of a mail that is not there")
	}
}

// Without emailPush there are no properties to go by; without the subject
// allowed, none leaves.
func TestReturnedMailWithoutEmailPush(t *testing.T) {
	for _, content := range []string{ContentSummary, ContentNone} {
		t.Run(content, func(t *testing.T) {
			r := newRig(t, func(o *Options) { o.Content = content })
			p := r.phone()
			p.subscribed(r.endpoint("one"), r.noticed("mail.returned"), func(o map[string]any) { delete(o, "emailPush") })
			back := r.deliver(r.inbox, strings.Repeat("Long subject ", 500))
			r.svc.MailReturned(t.Context(), r.account.ID, back)
			got := r.round()
			if len(got) != 1 {
				t.Fatalf("%d notifications", len(got))
			}
			list, _ := p.read(got[0])["emails"].([]any)
			if len(list) != 1 || dig(list[0], "id") != mail.EncodeEmailID(back) || dig(list[0], "threadId") == nil ||
				(dig(list[0], "subject") == nil) != (content == ContentNone) {
				t.Errorf("emails = %v", list)
			}
		})
	}
}

func TestFailedSendIsTold(t *testing.T) {
	r := newRig(t)
	p, q, other := r.phone(), r.phone(), r.phone()
	p.subscribed(r.endpoint("one"), r.noticed())
	q.subscribed(r.endpoint("two"), r.noticed("mail.returned"))
	other.subscribed(r.endpoint("three")) // no notices at all
	r.svc.SendFailed(t.Context(), r.account.ID, 77)
	got := r.round()
	if len(got) != 1 || !strings.HasSuffix(got[0].path, "/one") {
		t.Fatalf("%d notifications, want one for who asked", len(got))
	}
	if n := p.read(got[0]); n["kind"] != "send.failed" || n["submissionId"] != mail.EncodeSubmissionID(77) || n["emails"] != nil {
		t.Errorf("notice = %v", n)
	}
	if n := r.count(`SELECT count(*) FROM push_candidates`) + r.count(`SELECT count(*) FROM push_alerted`); n != 0 {
		t.Errorf("%d rows left behind", n)
	}

	// S-13: nobody is told about an account that is suspended.
	r.svc.SendFailed(t.Context(), r.account.ID, 78)
	r.exec(`UPDATE accounts SET suspended = true WHERE id = $1`, r.account.ID)
	if got := r.round(); len(got) != 0 {
		t.Error("told about a suspended account")
	}
}

// Nobody asked: nothing is written.
func TestNoticeForNobody(t *testing.T) {
	r := newRig(t)
	r.phone().subscribed(r.endpoint("one"))
	r.svc.SendFailed(t.Context(), r.account.ID, 1)
	r.svc.MailReturned(t.Context(), r.account.ID, 1)
	if n := r.count(`SELECT count(*) FROM push_candidates`); n != 0 {
		t.Errorf("%d candidates nobody is waiting for", n)
	}
}

// The call comes through the interface M1 has.
func TestNewDeviceIsToldToTheOthers(t *testing.T) {
	r := newRig(t)
	p, fresh := r.phone(), r.phone()
	p.subscribed(r.endpoint("old"), r.noticed())
	fresh.subscribed(r.endpoint("new"), r.noticed())
	var sink session.NoticeSink = r.svc
	data := json.RawMessage(`{"deviceId":"dv_0123456789abcdef","name":"Ana's phone"}`)
	if err := sink.Enqueue(t.Context(), r.account.ID, fresh.sessionID, "device.added", data); err != nil {
		t.Fatal(err)
	}
	got := r.round()
	if len(got) != 1 || !strings.HasSuffix(got[0].path, "/old") {
		t.Fatalf("%d notifications, want one for the other device", len(got))
	}
	if n := p.read(got[0]); n["kind"] != "device.added" || n["deviceId"] != "dv_0123456789abcdef" || len(n) != 5 {
		t.Errorf("notice = %v", n)
	}

	for kind, data := range map[string]string{"session.revoked": `{"deviceId":"dv_1"}`, "x": `{"deviceId":"dv_1"}`, "device.added": `{"deviceId":"Ana's phone"}`} {
		if err := sink.Enqueue(t.Context(), r.account.ID, 0, kind, json.RawMessage(data)); err == nil {
			t.Errorf("%s with %s was accepted", kind, data)
		}
	}
	// A broken table is an error for the caller to log, and soon.
	r.exec(`ALTER TABLE push_candidates RENAME TO push_candidates_gone`)
	t.Cleanup(func() { r.exec(`ALTER TABLE push_candidates_gone RENAME TO push_candidates`) })
	if sink.Enqueue(t.Context(), r.account.ID, 0, "device.added", json.RawMessage(`{"deviceId":"dv_1"}`)) == nil {
		t.Error("a notice that was not recorded is no error")
	}
}

// A notice obeys the budget and the session like any other, waits its turn, and
// is repeated under its number.
func TestNoticesObeyTheRules(t *testing.T) {
	r := newRig(t)
	p := r.phone()
	p.subscribed(r.endpoint("one"), r.noticed())
	r.push.status(503)
	r.svc.SendFailed(t.Context(), r.account.ID, 1)
	if got := r.round(); len(got) != 1 {
		t.Fatalf("%d requests", len(got))
	}
	r.push.answer(nil)
	r.clock.advance(time.Minute)
	if got := r.round(); len(got) != 1 || p.read(got[0])["muu:seq"] != 1.0 {
		t.Errorf("%d requests, want the same notice again", len(got))
	}
	r.exec(`UPDATE push_subscriptions SET visible_budget_at = $1`, r.clock.now().Add(time.Hour))
	r.svc.SendFailed(t.Context(), r.account.ID, 2)
	if got := r.round(); len(got) != 0 {
		t.Error("S-15 does not hold for a notice")
	}
	r.exec(`UPDATE push_subscriptions SET visible_budget_at = NULL`)
	r.exec(`UPDATE sessions SET revoked_at = now(), revoked_reason = 'x' WHERE id = $1`, p.sessionID)
	if got := r.round(); len(got) != 0 {
		t.Error("S-14 does not hold for a notice")
	}
	// Older than anybody cares.
	r.clock.advance(48 * time.Hour)
	r.svc.sweep(t.Context())
	if n := r.count(`SELECT count(*) FROM push_pending`); n != 0 {
		t.Errorf("%d notices of the day before yesterday", n)
	}
}

// revoke ends a phone's session as M1 does: committed first, announced after.
func (p *phone) revoke(reason string, wipe bool) {
	p.r.t.Helper()
	p.r.exec(`UPDATE sessions SET revoked_at = now(), revoked_reason = $2 WHERE id = $1`, p.sessionID, reason)
	if err := p.r.svc.DeviceRevoked(p.r.t.Context(), session.DeviceRevoked{SessionID: p.sessionID, Reason: reason, Wipe: wipe}); err != nil {
		p.r.t.Fatal(err)
	}
}

// Only the notice of the revocation is sent to a session that has ended, past
// the budget, the breaker and the clocks, and only one.
func TestOnlyRevocationNoticeBypassesLiveSessionCheck(t *testing.T) {
	r := newRig(t)
	p := r.phone()
	p.subscribed(r.endpoint("one"), r.noticed(), r.counted)
	r.deliver(r.inbox, "Not for you")
	r.svc.SendFailed(t.Context(), r.account.ID, 1)
	r.exec(`UPDATE push_subscriptions SET visible_budget_at = $1, next_visible_at = $1, count_dirty_at = to_timestamp(0)`, r.clock.now().Add(time.Hour))
	r.round()
	p.revoke(session.ReasonUserRevoked, false)
	r.deliver(r.inbox, "Nor this")
	r.svc.Changed(r.account.ID)
	got := r.round()
	if len(got) != 1 {
		t.Fatalf("%d requests to an ended session, want 1", len(got))
	}
	n := p.read(got[0])
	if n["@type"] != "MuuNotice" || n["kind"] != "session.revoked" || n["muu:seq"] != 1.0 || len(n) != 3 {
		t.Errorf("notice = %v, want nothing but the kind", n)
	}
	if h := got[0].header; h.Get("Urgency") != "high" {
		t.Errorf("headers = %v", h)
	}
	if r.count(`SELECT count(*) FROM push_subscriptions`) != 0 {
		t.Error("the subscription outlived its last notice")
	}
}

func TestWhoIsToldThatTheSessionEnded(t *testing.T) {
	for _, c := range []struct {
		reason string
		wipe   bool
		told   int
	}{
		{session.ReasonUserRevoked, false, 1},
		{session.ReasonAdminRevoked, false, 1},
		{session.ReasonUserSignedOut, false, 0},
		{session.ReasonUserSignedOut, true, 1},
		{"idle_expired", false, 0},
		{"from another century", false, 0},
	} {
		t.Run(fmt.Sprint(c.reason, c.wipe), func(t *testing.T) {
			r := newRig(t)
			p, half := r.phone(), r.phone()
			p.subscribed(r.endpoint("one"))
			half.create(half.wanted(r.endpoint("two")))
			r.svc.flying.Wait()
			r.push.take()
			p.revoke(c.reason, c.wipe)
			half.revoke(c.reason, c.wipe) // never proved its endpoint
			if got := r.round(); len(got) != c.told {
				t.Errorf("%d notices, want %d", len(got), c.told)
			}
			if n := r.count(`SELECT count(*) FROM push_subscriptions`); n != 0 {
				t.Errorf("%d subscriptions left", n)
			}
		})
	}
}

// Deleting an account ends its sessions; what is left of it must not be needed
// to say so.
func TestLastNoticeOutlivesTheAccount(t *testing.T) {
	r := newRig(t)
	boss := r.newAccount("two")
	p := r.phoneOf(boss)
	p.subscribed(r.endpoint("one"), func(o map[string]any) {
		delete(o, "emailPush")
		o["muuNotices"] = map[string]any{jmap.EncodeAccountID(boss.ID): map[string]any{"kinds": nil}}
	})
	p.revoke(session.ReasonAdminRevoked, true)
	if err := r.st.DeleteAccount(t.Context(), boss.ID, r.clock.now()); err != nil {
		t.Fatal(err)
	}
	if got := r.round(); len(got) != 1 || p.read(got[0])["accountId"] != nil {
		t.Errorf("%d notices of a deleted account's sessions, want 1", len(got))
	}
}

// In seconds the subscription is gone, whatever the push service does.
func TestClosingDoesNotLast(t *testing.T) {
	r := newRig(t)
	p := r.phone()
	p.subscribed(r.endpoint("one"))
	r.push.status(503)
	p.revoke(session.ReasonUserRevoked, true)
	start := time.Now()
	r.round()
	if took := time.Since(start); took > closingTime+2*time.Second {
		t.Errorf("trying took %s", took)
	}
	if n := r.count(`SELECT count(*) FROM push_subscriptions`); n != 0 {
		t.Error("still there after its time")
	}

	// And if the process died in between.
	q := r.phone()
	r.push.answer(nil)
	q.subscribed(r.endpoint("two"))
	q.revoke(session.ReasonUserRevoked, true)
	r.exec(`DELETE FROM push_pending`)
	if _, err := r.st.SweepClosingPush(t.Context(), r.clock.now().Add(-closingTime)); err != nil {
		t.Fatal(err)
	}
	if n := r.count(`SELECT count(*) FROM push_subscriptions`); n != 1 {
		t.Error("swept before its time")
	}
	r.clock.advance(closingTime)
	if _, err := r.st.SweepClosingPush(t.Context(), r.clock.now().Add(-closingTime)); err != nil {
		t.Fatal(err)
	}
	if n := r.count(`SELECT count(*) FROM push_subscriptions`); n != 0 {
		t.Error("nobody swept it")
	}
}

// The session ends between two notifications of one delivery: the second does
// not leave, though the claim was made before.
func TestClosingStopsWhatIsUnderWay(t *testing.T) {
	r := newRig(t)
	p := r.phone()
	p.subscribed(r.endpoint("one"), r.noticed())
	r.svc.SendFailed(t.Context(), r.account.ID, 1)
	r.svc.SendFailed(t.Context(), r.account.ID, 2)
	var once sync.Once
	r.push.answer(func(received) (int, map[string]string, string) {
		once.Do(func() {
			if err := r.svc.DeviceRevoked(context.Background(), session.DeviceRevoked{SessionID: p.sessionID, Reason: session.ReasonUserRevoked}); err != nil {
				t.Error(err)
			}
		})
		return 201, nil, ""
	})
	var kinds []string
	for _, got := range r.round() {
		kinds = append(kinds, fmt.Sprint(p.read(got)["kind"]))
	}
	if !slices.Equal(kinds, []string{"send.failed", "session.revoked"}) {
		t.Errorf("sent %v", kinds)
	}
}

// Snoozed before the phone was there, and still unread: nothing but its bytes
// says that it is not a new mail. Told as returned, it is live like any other.
func TestReturnedMailNobodyWasToldAbout(t *testing.T) {
	r := newRig(t)
	raw := r.blob("bytes from before the phone")
	same := func(m *store.NewMessage) { m.Message.RawSHA256 = raw }
	first := r.deliver(r.inbox, "Quote", same)
	r.exec(`UPDATE messages SET created_at = created_at - interval '1 hour' WHERE id = $1`, first)
	r.exec(`UPDATE message_state SET deleted_at = now() WHERE message_id = $1`, first)
	p := r.phone()
	p.subscribed(r.endpoint("one"), r.noticed(), r.counted)
	back := r.deliver(r.inbox, "Quote", same)
	r.svc.MailReturned(t.Context(), r.account.ID, back)
	got := r.round()
	if len(got) != 1 || p.read(got[0])["kind"] != "mail.returned" {
		t.Fatalf("%d notifications, want only that it returned", len(got))
	}
	pictures := r.changed()
	if len(pictures) != 1 || fmt.Sprint(p.read(pictures[0])["muu:live"]) != wireIDs(back) {
		t.Errorf("%d pictures, want one with the mail that returned", len(pictures))
	}
}

// The session ends between the claim and the reading of the queue. What is in it
// by then is the last notice, which has no account and is not this delivery's to
// judge.
func TestLastNoticeSurvivesAClaimInTheMiddle(t *testing.T) {
	r := newRig(t)
	p := r.phone()
	p.subscribed(r.endpoint("one"))
	r.deliver(r.inbox, "One")
	r.push.status(503)
	r.round()
	r.push.take()
	r.push.answer(nil)
	r.clock.advance(time.Minute)
	claimed, err := r.st.ClaimPush(t.Context(), r.clock.now(), time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	p.revoke(session.ReasonUserRevoked, false)
	r.svc.deliver(t.Context(), nil, claimed)
	if got := r.push.take(); len(got) != 0 {
		t.Errorf("%d requests by a claim that is over", len(got))
	}
	// Nobody else can take it for ordinary work, either.
	if _, err := r.st.ClaimPush(t.Context(), r.clock.now().Add(time.Hour), time.Minute); !errors.Is(err, store.ErrNotFound) {
		t.Errorf("a closing subscription was claimed: %v", err)
	}
	if got := r.round(); len(got) != 1 || p.read(got[0])["kind"] != "session.revoked" {
		t.Errorf("%d requests, want the last notice", len(got))
	}
}
