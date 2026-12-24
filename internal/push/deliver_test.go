package push

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/GrupoNU/muu/internal/jmap"
	"github.com/GrupoNU/muu/internal/jmap/mail"
	"github.com/GrupoNU/muu/internal/session"
	"github.com/GrupoNU/muu/internal/store"
)

// From a stored mail to a phone (docs/specs/L2-push.md §6 to §8).

func TestAMailIsToldOnce(t *testing.T) {
	r := newRig(t)
	p := r.phone()
	p.subscribed(r.endpoint("one"))
	if !r.svc.Wanted(r.account.ID) {
		t.Fatal("the account is not followed")
	}
	id := r.deliver(r.inbox, "Presupuesto revisado")
	got := r.round()
	if len(got) != 1 {
		t.Fatalf("%d requests, want 1", len(got))
	}
	h := got[0].header
	if h.Get("TTL") != "172800" || h.Get("Urgency") != "high" || h.Get("Topic") != "" || h.Get("Content-Type") != "application/json" {
		t.Errorf("headers = %v", h)
	}
	notice := p.read(got[0])
	want := map[string]any{"id": mail.EncodeEmailID(id), "threadId": mail.EncodeThreadID(id),
		"mailboxIds": map[string]any{mail.EncodeMailboxID(r.inbox.ID): true}, "receivedAt": r.clock.now().Format(time.RFC3339),
		"from":    []any{map[string]any{"name": "Ana Pérez", "email": "ana@example.test"}},
		"subject": "Presupuesto revisado"}
	emails, _ := notice["emails"].([]any)
	if len(emails) != 1 || fmt.Sprint(emails[0]) != fmt.Sprint(want) {
		t.Errorf("emails = %v\nwant    %v", emails, want)
	}
	if notice["@type"] != "EmailPush" || notice["accountId"] != jmap.EncodeAccountID(r.account.ID) || notice["muu:seq"] != 1.0 ||
		notice["muu:omitted"] != 0.0 || notice["emailCount"] != nil || notice["state"] == "" {
		t.Errorf("notice = %v", notice)
	}
	if r.count(`SELECT count(*) FROM push_pending`) != 0 || r.count(`SELECT count(*) FROM push_alerted WHERE message_id = $1`, id) != 1 {
		t.Error("the queue does not match what was accepted")
	}
	if got := r.round(); len(got) != 0 {
		t.Errorf("%d more requests for the same mail", len(got))
	}
	expect(t, "a second mail", tellNumber(p, r, "Otro"), "Otro 2")
}

func tellNumber(p *phone, r *rig, subject string) (out []string) {
	r.deliver(r.inbox, subject)
	for _, got := range r.round() {
		n := p.read(got)
		out = append(out, fmt.Sprintf("%s %v", strings.Join(subjects(n), ","), n["muu:seq"]))
	}
	return out
}

// §7.2, S-2 to S-5, S-8 and S-11: judged when the mail arrives and again when
// the notification leaves.
func TestSuppressed(t *testing.T) {
	r := newRig(t)
	p := r.phone()
	p.subscribed(r.endpoint("everything"), func(o map[string]any) {
		cfg, _ := dig(o, "emailPush", jmap.EncodeAccountID(r.account.ID)).(map[string]any)
		cfg["filter"] = nil // every folder, as the draft has it
	})
	lists := r.mailbox(r.account, "Lists", store.RoleNone)
	expect(t, "another folder", tellSubject(p, r, lists, "In lists"), "In lists")
	for name, role := range map[string]store.MailboxRole{"Junk": store.RoleJunk, "Trash": store.RoleTrash,
		"Drafts": store.RoleDrafts, "Sent": store.RoleSent, mail.SnoozeMailboxName: store.RoleNone} {
		expect(t, "S-3 "+name, tellSubject(p, r, r.mailbox(r.account, name, role), "In "+name))
	}
	seen := func(m *store.NewMessage) { m.State.Flags = store.FlagSeen }
	expect(t, "S-4 already read", tellSubject(p, r, r.inbox, "Read", seen))
	expect(t, "S-11 yesterday's", tellSubject(p, r, r.inbox, "Old", func(m *store.NewMessage) {
		at := r.clock.now().Add(-24*time.Hour - time.Minute)
		m.Message.InternalDate = &at
	}))

	// What happens between the queue and the request.
	for what, change := range map[string]string{
		"S-4 read meanwhile":     `UPDATE message_state SET flags = 1 WHERE message_id = $1`,
		"S-5 deleted meanwhile":  `UPDATE message_state SET deleted_at = now() WHERE message_id = $1`,
		"S-5 the row is gone":    `DELETE FROM messages WHERE id = $1`,
		"S-3 filed as junk":      `UPDATE message_state SET mailbox_id = (SELECT id FROM mailboxes WHERE account_id = message_state.account_id AND role = 'junk') WHERE message_id = $1`,
		"S-13 account suspended": `UPDATE accounts SET suspended = true WHERE id = (SELECT account_id FROM messages WHERE id = $1)`,
	} {
		r.push.status(503)
		id := r.deliver(r.inbox, what)
		if r.round(); r.count(`SELECT count(*) FROM push_pending`) != 1 {
			t.Fatalf("%s: not queued, so this proves nothing", what)
		}
		r.exec(change, id)
		r.push.status(201)
		r.clock.advance(time.Hour)
		expect(t, what, p.told())
		if n := r.count(`SELECT count(*) FROM push_pending`); n != 0 {
			t.Errorf("%s: %d left in the queue", what, n)
		}
		r.exec(`UPDATE accounts SET suspended = false WHERE id = $1`, r.account.ID)
	}
	expect(t, "afterwards", tellSubject(p, r, r.inbox, "Still working"), "Still working")
}

func tellSubject(p *phone, r *rig, mb store.Mailbox, subject string, change ...func(*store.NewMessage)) []string {
	r.deliver(mb, subject, change...)
	return p.told()
}

func TestTheFilterDecidesWhichCopyIsTold(t *testing.T) {
	r := newRig(t)
	p := r.phone()
	p.subscribed(r.endpoint("inbox-only"))
	lists := r.mailbox(r.account, "Lists", store.RoleNone)
	expect(t, "S-2 another folder", tellSubject(p, r, lists, "In lists"))

	// One delivery in two folders, the other one stored first (§7.1).
	same := func(m *store.NewMessage) { m.Message.RawSHA256 = r.blob("one delivery") }
	r.deliver(lists, "Copy", same)
	expect(t, "S-8 the first copy", p.told())
	expect(t, "S-8 the inbox's copy", tellSubject(p, r, r.inbox, "Copy", same), "Copy")
	expect(t, "S-8 one more", tellSubject(p, r, r.inbox, "Copy", same))
	r.exec(`UPDATE messages SET created_at = created_at - interval '3 minutes'`)
	r.exec(`DELETE FROM push_alerted`)
	expect(t, "S-8 moved to the inbox later", tellSubject(p, r, r.inbox, "Copy", same))
}

// S-14: the session is asked about before every request, and not only when the
// hook has had its turn.
func TestS14NothingIsSentOnceTheSessionIsOver(t *testing.T) {
	r := newRig(t)
	p := r.phone()
	p.subscribed(r.endpoint("one"))
	r.exec(`UPDATE sessions SET revoked_at = $2, revoked_reason = 'user_revoked' WHERE id = $1`, p.sessionID, r.clock.now())
	expect(t, "a revoked session", tellSubject(p, r, r.inbox, "Too late"))
	r.clock.advance(time.Hour)
	expect(t, "an hour later", p.told())

	// Not even between two requests of one round.
	q := r.phone()
	q.subscribed(r.endpoint("two"))
	r.exec(`DELETE FROM push_subscriptions WHERE session_id = $1`, p.sessionID)
	r.push.answer(func(received) (int, map[string]string, string) {
		r.exec(`UPDATE sessions SET revoked_at = $2 WHERE id = $1`, q.sessionID, r.clock.now())
		return 201, nil, ""
	})
	for i := range 20 {
		r.deliver(r.inbox, fmt.Sprintf("%d %s", i, strings.Repeat("x", 200)))
	}
	if got := r.round(); len(got) != 1 {
		t.Errorf("%d requests, want only the one before the session ended", len(got))
	}
}

// The client's own limit holds from the instant it names, swept or not.
func TestNothingIsSentPastTheClientsExpiry(t *testing.T) {
	r := newRig(t)
	p := r.phone()
	p.subscribed(r.endpoint("one"), func(o map[string]any) {
		o["expires"] = r.clock.now().Add(time.Hour).Truncate(time.Second).Format(time.RFC3339)
	})
	expect(t, "before", tellSubject(p, r, r.inbox, "In time"), "In time")
	r.clock.advance(time.Hour)
	expect(t, "after", tellSubject(p, r, r.inbox, "Too late"))
}

// §12, C-6: the hook destroys the subscriptions itself. The cascade would not:
// a revoked session's row stays.
func TestRevocationHookDestroysSubscriptions(t *testing.T) {
	r := newRig(t)
	p, q := r.phone(), r.phone()
	p.subscribed(r.endpoint("one"))
	q.subscribed(r.endpoint("two"))
	r.push.status(503)
	r.deliver(r.inbox, "Waiting")
	r.round()
	if _, err := r.st.RevokeSessions(t.Context(), store.SessionFilter{ID: p.sessionID}, session.ReasonUserRevoked, false, r.clock.now()); err != nil {
		t.Fatal(err)
	}
	pending, err := r.st.PendingRevocations(t.Context(), p.sessionID-1, 1)
	if err != nil || len(pending) != 1 {
		t.Fatalf("pending = %v, %v", pending, err)
	}
	for range 2 { // at least once
		start := time.Now()
		if err := r.svc.DeviceRevoked(t.Context(), pending[0]); err != nil {
			t.Fatal(err)
		}
		if took := time.Since(start); took > time.Second {
			t.Errorf("the hook took %s", took)
		}
	}
	if n := r.count(`SELECT count(*) FROM push_pending WHERE notice_kind = 'session.revoked'`); n != 1 {
		t.Errorf("%d last notices, want 1", n)
	}
	r.push.take()
	r.push.answer(nil)
	if got := r.round(); len(got) != 1 || p.read(got[0])["kind"] != "session.revoked" {
		t.Errorf("%d requests, want the last notice", len(got))
	}
	if n := r.count(`SELECT count(*) FROM push_subscriptions WHERE session_id = $1`, p.sessionID); n != 0 {
		t.Error("the subscription of the ended session is still there")
	}
	if n := r.count(`SELECT count(*) FROM push_pending`); n != 1 {
		t.Errorf("%d queued, want only the other phone's", n)
	}
	r.exec(`ALTER TABLE push_subscriptions RENAME TO push_subscriptions_gone`)
	t.Cleanup(func() { r.exec(`ALTER TABLE push_subscriptions_gone RENAME TO push_subscriptions`) })
	if r.svc.DeviceRevoked(t.Context(), pending[0]) == nil {
		t.Error("the hook accepted a revocation it could not act on")
	}
}

// A session that stops reaching an account stops hearing of it, and only of it.
func TestAnAccountTheSessionLostIsForgotten(t *testing.T) {
	r := newRig(t)
	p := r.phone()
	p.subscribed(r.endpoint("one"))
	r.svc.opts.Sessions = reachless{r.directory}
	expect(t, "without the account", tellSubject(p, r, r.inbox, "Not yours"))
	if n := r.count(`SELECT count(*) FROM push_subscriptions WHERE email_push = '{}'`); n != 1 {
		t.Error("the subscription still mentions the account")
	}
	if n := r.count(`SELECT count(*) FROM push_pending`); n != 0 {
		t.Errorf("%d still queued", n)
	}
}

// reachless is a directory where every session is alive and reaches nothing.
type reachless struct{ store.SessionDirectory }

func (reachless) DevicesOfAccount(context.Context, int64) ([]session.Info, error) { return nil, nil }

func TestAnswers(t *testing.T) {
	r := newRig(t)
	p := r.phone()
	exists := func() bool { return len(p.states()) == 1 }
	takes := r.living()

	p.subscribed(r.endpoint("one"))
	// A phone that is gone lingers ten minutes and no more.
	r.push.status(410)
	if r.deliver(r.inbox, "Gone"); len(r.round()) != 1 || !exists() {
		t.Error("the first 410 destroyed the subscription")
	}
	r.clock.advance(9 * time.Minute)
	if len(r.round()) != 0 {
		t.Error("asked again before the ten minutes")
	}
	r.clock.advance(time.Minute)
	takes()
	if len(r.round()) != 1 || exists() {
		t.Error("the second 410 does not destroy the subscription")
	}

	// A 404 can be the relay's own fault, and what is destroyed stays so until
	// its owner opens the app: twice, an hour apart.
	r.push.status(201)
	p.subscribed(r.endpoint("two"))
	r.push.status(404)
	if r.deliver(r.inbox, "Missing"); len(r.round()) != 1 || !exists() {
		t.Error("the first 404 destroyed the subscription")
	}
	r.clock.advance(59 * time.Minute)
	if len(r.round()) != 0 {
		t.Error("asked again before the hour")
	}
	r.clock.advance(time.Minute)
	takes()
	if len(r.round()) != 1 || exists() {
		t.Error("the second 404 does not destroy the subscription")
	}

	// Anything else waits, for as long as it is told to, and loses nothing.
	for _, c := range []struct {
		status int
		header map[string]string
		wait   time.Duration
	}{
		{503, nil, 6 * time.Second},
		{429, map[string]string{"Retry-After": "120"}, 120 * time.Second},
		{429, map[string]string{"Retry-After": "999999"}, time.Hour},
		{403, nil, 72 * time.Second},
		{302, map[string]string{"Location": r.endpoint("elsewhere")}, 6 * time.Second},
		{500, nil, 6 * time.Minute},
		{400, nil, 6 * time.Second},
	} {
		what := fmt.Sprint(c.status, c.header)
		r.clock.advance(24 * time.Hour) // the creations of an hour are limited
		r.push.status(201)
		r.exec(`DELETE FROM push_subscriptions`)
		p.subscribed(r.endpoint(fmt.Sprint(c.status)))
		r.push.answer(func(received) (int, map[string]string, string) { return c.status, c.header, `{"code":"relay.x"}` })
		r.exec(`UPDATE push_subscriptions SET failure_streak = $1`,
			map[time.Duration]int{72 * time.Second: 2, 6 * time.Minute: 3}[c.wait])
		r.deliver(r.inbox, what)
		want := 1
		if c.status == 403 {
			want = 2 // once more with a new token
		}
		if got := r.round(); len(got) != want {
			t.Errorf("%s: %d requests, want %d and no redirect followed", what, len(got), want)
		}
		if got := r.round(); len(got) != 0 {
			t.Errorf("%s: tried again at once", what)
		}
		r.push.status(201)
		r.clock.advance(c.wait)
		got := r.round()
		if len(got) != 1 {
			t.Errorf("%s: %d requests after %s, want 1", what, len(got), c.wait)
			continue
		}
		if n := p.read(got[0]); n["muu:seq"] != 1.0 || !slices.Equal(subjects(n), []string{what}) {
			t.Errorf("%s: then told %v", what, n)
		}
	}
}

// A relay that lost its key answers 404 to everybody, and one restored from an
// old copy may say 410 or that every key is wrong. That destroys nothing.
func TestManyNotFoundFromOneRelayDestroyNothing(t *testing.T) {
	r := newRig(t)
	phones := make([]*phone, 0, 20)
	inboxes := make([]store.Mailbox, 0, 20)
	for i := range 20 {
		acct := r.newAccount(fmt.Sprint(i))
		inboxes = append(inboxes, r.mailbox(acct, "INBOX", store.RoleInbox))
		p := r.phoneOf(acct)
		p.subscribed(r.endpoint(fmt.Sprint(i)), func(o map[string]any) {
			cfg, _ := dig(o, "emailPush", jmap.EncodeAccountID(acct.ID)).(map[string]any)
			cfg["filter"] = nil
		})
		phones = append(phones, p)
		r.clock.advance(2 * time.Second) // thirty verifications a minute, at most
	}
	for name, c := range map[string]struct {
		status int
		code   string
		doubt  time.Duration
	}{"404": {404, "relay.endpoint_unknown", time.Hour}, "410": {410, "relay.device_gone", 10 * time.Minute},
		"a wrong key": {403, codeKeyMismatch, 10 * time.Minute}} {
		r.exec(`UPDATE push_subscriptions SET not_found_at = NULL`)
		r.push.answer(answers(c.status, c.code))
		for _, inbox := range inboxes[:4] {
			r.deliver(inbox, name)
		}
		for try, wait := range []time.Duration{0, c.doubt, c.doubt} {
			r.clock.advance(wait)
			r.exec(`UPDATE push_subscriptions SET last_success_at = $1 WHERE not_found_at IS NULL`, r.clock.now()) // the others go on
			if got := r.round(); len(got) != 4 {
				t.Fatalf("%s, try %d: %d requests, want 4", name, try, len(got))
			}
		}
		for i, p := range phones {
			if len(p.states()) != 1 {
				t.Fatalf("%s: subscription %d was destroyed", name, i)
			}
		}
		// It comes back, and nothing was lost.
		r.push.answer(nil)
		r.clock.advance(c.doubt)
		if got := r.round(); len(got) != 4 {
			t.Errorf("%s: %d requests once the relay is back, want 4", name, len(got))
		}
	}

	// They need not come all at once: what is destroyed goes on counting.
	r.exec(`UPDATE push_subscriptions SET last_success_at = $1`, r.clock.now().Add(24*time.Hour)) // the others go on
	r.push.status(410)
	for i := range 6 {
		r.deliver(inboxes[i], "one after the other")
		r.round()
		r.clock.advance(10 * time.Minute)
		r.round()
	}
	left := 0
	for _, p := range phones {
		left += len(p.states())
	}
	if left != 17 {
		t.Errorf("%d subscriptions left, want 17: three may go, and no more", left)
	}
}

// Most installations have a phone or two. A relay that disowns all of them, with
// nobody left to say that it is the relay, is asked once a day for a week.
func TestDisowningEveryPhoneDestroysNoneForAWeek(t *testing.T) {
	for name, c := range map[string]struct {
		status, phones int
		code           string
	}{"one phone": {410, 1, ""}, "two": {404, 2, "relay.endpoint_unknown"}, "three": {403, 3, codeKeyMismatch}, "five": {410, 5, ""}} {
		t.Run(name, func(t *testing.T) {
			r := newRig(t)
			var phones []*phone
			for i := range c.phones {
				p := r.phone()
				p.subscribed(r.endpoint(fmt.Sprint(i)))
				phones = append(phones, p)
			}
			left := func() int { return r.count(`SELECT count(*) FROM push_subscriptions`) }
			r.deliver(r.inbox, "Before")
			if got := r.round(); len(got) != c.phones {
				t.Fatalf("%d requests", len(got))
			}
			r.push.answer(answers(c.status, c.code))
			start := r.clock.now()
			mail := func() {
				r.deliver(r.inbox, "Anybody there?")
				r.svc.sweep(t.Context()) // what is a day old is not told any more
			}
			mail()
			r.round()
			r.clock.advance(time.Hour)
			if got := r.round(); len(got) != c.phones {
				t.Fatalf("%d requests for the second word", len(got))
			}
			for r.clock.now().Sub(start) < 7*24*time.Hour-time.Hour {
				if left() != c.phones {
					t.Fatalf("%d subscriptions left after %s", left(), r.clock.now().Sub(start))
				}
				r.clock.advance(12 * time.Hour)
				mail()
				if got := r.round(); len(got) != 0 {
					t.Fatal("asked more than once a day")
				}
				r.clock.advance(12 * time.Hour)
				mail()
				if got := r.round(); len(got) != c.phones {
					t.Fatalf("%d requests in a day, want %d", len(got), c.phones)
				}
			}
			if left() != 0 {
				t.Errorf("%d subscriptions left after a week", left())
			}
		})
	}
}

// It was the relay, and it comes back: nobody has to open the app.
func TestTheRelayThatDisownedEveryoneComesBack(t *testing.T) {
	r := newRig(t)
	p := r.phone()
	p.subscribed(r.endpoint("one"))
	r.push.status(410)
	r.deliver(r.inbox, "One")
	r.round()
	r.clock.advance(10 * time.Minute)
	r.round()
	r.push.answer(nil)
	r.clock.advance(23 * time.Hour)
	r.deliver(r.inbox, "Two")
	r.clock.advance(time.Hour)
	expect(t, "once it is back", p.told(), "Two")
	// Its first word was withdrawn with that.
	r.push.status(410)
	r.deliver(r.inbox, "Three")
	r.round()
	if n := r.count(`SELECT count(*) FROM push_subscriptions WHERE not_found_at = $1`, r.clock.now()); n != 1 {
		t.Error("the old word still counts")
	}
}

// The person installed the app again: the old subscription answers 410, and the
// new one is the sign that the relay works.
func TestANewPhoneIsASignOfLife(t *testing.T) {
	r := newRig(t)
	old, fresh := r.phone(), r.phone()
	old.subscribed(r.endpoint("old"))
	r.push.answer(func(got received) (int, map[string]string, string) {
		if strings.HasSuffix(got.path, "/old") {
			return 410, nil, ""
		}
		return 201, nil, ""
	})
	r.deliver(r.inbox, "One")
	r.round()
	r.clock.advance(10 * time.Minute)
	fresh.subscribed(r.endpoint("new"))
	r.round()
	if len(old.states()) != 0 || len(fresh.states()) != 1 {
		t.Errorf("old %v, new %v", old.states(), fresh.states())
	}
}

// A process that dies after the request, or a request without an answer, may
// repeat a notification: under the same number, and with nothing new in it.
func TestRepetitionKeepsItsNumber(t *testing.T) {
	r := newRig(t)
	p := r.phone()
	p.subscribed(r.endpoint("one"))
	r.deliver(r.inbox, "First")
	r.push.answer(func(received) (int, map[string]string, string) { panic(http.ErrAbortHandler) })
	first := r.round()
	if len(first) != 1 || p.read(first[0])["muu:seq"] != 1.0 {
		t.Fatalf("first try: %d requests", len(first))
	}
	r.push.answer(nil)
	r.clock.advance(6 * time.Second)
	r.deliver(r.inbox, "Second")
	got := r.round()
	if len(got) != 2 {
		t.Fatalf("%d requests, want the repetition and the new one", len(got))
	}
	again, second := p.read(got[0]), p.read(got[1])
	if again["muu:seq"] != 1.0 || !slices.Equal(subjects(again), []string{"First"}) ||
		second["muu:seq"] != 2.0 || !slices.Equal(subjects(second), []string{"Second"}) {
		t.Errorf("told %v and then %v", again, second)
	}
}

// Many at once: whole mails, newest first, at most three notifications, and the
// rest is counted (§6.4). Then the budget (§9.3).
func TestManyMailsAreJoined(t *testing.T) {
	r := newRig(t)
	p := r.phone()
	p.subscribed(r.endpoint("one"))
	const n = 60
	for i := range n {
		r.clock.advance(time.Second)
		r.deliver(r.inbox, fmt.Sprintf("%02d %s", i, strings.Repeat("a long subject ", 10)))
	}
	got := r.round()
	if len(got) != maxPerRound {
		t.Fatalf("%d notifications, want %d", len(got), maxPerRound)
	}
	next, omitted := n-1, 0
	for i, g := range got {
		notice := p.read(g)
		for _, s := range subjects(notice) {
			if !strings.HasPrefix(s, fmt.Sprintf("%02d ", next)) {
				t.Errorf("notification %d: %q where mail %d was expected", i, s, next)
			}
			next--
		}
		o, _ := notice["muu:omitted"].(float64)
		omitted += int(o)
		if i < maxPerRound-1 && o != 0 {
			t.Errorf("notification %d already omits %v", i, o)
		}
	}
	if omitted != next+1 || omitted == 0 {
		t.Errorf("%d omitted and %d never mentioned", omitted, next+1)
	}
	if left := r.count(`SELECT count(*) FROM push_pending`); left != 0 {
		t.Errorf("%d left in the queue", left)
	}
	// Seven more, one at a time, and then one every ninety seconds that carries
	// everything since.
	sent := 0
	for i := range 12 {
		sent += len(tellSubject(p, r, r.inbox, fmt.Sprint("Extra ", i)))
	}
	if sent != 7 {
		t.Errorf("%d more notifications, want 7", sent)
	}
	r.clock.advance(90 * time.Second)
	expect(t, "when the budget allows", p.told(), "Extra 11", "Extra 10", "Extra 9", "Extra 8", "Extra 7")
}

func TestContentNoneSendsNeitherSenderNorSubject(t *testing.T) {
	r := newRig(t)
	p := r.phone()
	p.subscribed(r.endpoint("one"), func(o map[string]any) {
		cfg, _ := dig(o, "emailPush", jmap.EncodeAccountID(r.account.ID)).(map[string]any)
		cfg["properties"] = emailProperties
	})
	r.push.status(503)
	r.deliver(r.inbox, "Confidential")
	r.round()
	// The operator changes the policy: it holds for what is already queued.
	r.push.status(201)
	r.svc = r.service(func(o *Options) { o.Content = ContentNone })
	r.clock.advance(time.Minute)
	got := r.round()
	if len(got) != 1 {
		t.Fatalf("%d requests", len(got))
	}
	emails, _ := p.read(got[0])["emails"].([]any)
	email, _ := emails[0].(map[string]any)
	if len(email) != 5 || email["id"] == nil || email["threadId"] == nil || email["mailboxIds"] == nil || email["receivedAt"] == nil ||
		email["muu:redacted"] != true {
		t.Errorf("email = %v", email)
	}
}

// Nothing of a subscription or a mail reaches the log, whatever goes wrong.
func TestTheLogKeepsEveryoneSecret(t *testing.T) {
	r := newRig(t)
	p := r.phone()
	p.subscribed(r.endpoint("SECRETPATH"))
	for _, status := range []int{201, 503, 429, 403, 400, 302, 404} {
		r.push.answer(func(received) (int, map[string]string, string) {
			return status, map[string]string{"Location": r.endpoint("SECRETPATH")}, `{"code":"SECRETPATH"}`
		})
		r.deliver(r.inbox, "SECRETSUBJECT")
		r.round()
		r.clock.advance(time.Hour)
	}
	r.push.answer(func(received) (int, map[string]string, string) { panic(http.ErrAbortHandler) })
	r.deliver(r.inbox, "SECRETSUBJECT")
	r.round()
	r.push.CloseClientConnections()
	r.push.Close() // nobody listens
	r.clock.advance(2 * time.Hour)
	r.round()
	r.svc.opts.Keyring = testKeyring(t, 9) // the secret does not open
	r.clock.advance(2 * time.Hour)
	r.round()
	r.svc.HoldFailed(r.account.ID, errors.New("broken"))
	r.svc.contained("test", func() { panic("SECRETSUBJECT") })

	log := r.log.String()
	mustContain(t, log, `"answer":"503"`, `"answer":"network"`, `"code":"other"`, `"service":"test"`, "opening the subscription", "panic")
	for _, secret := range []string{"SECRET", serviceHost, "example.com", "127.0.0.1", p.keys.P256DH(), p.keys.Auth(), "ana@example.test", "Ana",
		r.svc.ApplicationServerKey(), r.account.Email} {
		if strings.Contains(log, secret) {
			t.Errorf("%q is in the log:\n%s", secret, log)
		}
	}
	if n := r.recorder.take()["candidate error"]; n != 1 {
		t.Errorf("%d candidate errors counted, want 1", n)
	}
}

// The loop itself, with nothing driven by hand.
func TestStartAndStop(t *testing.T) {
	r := newRig(t)
	p := r.phone()
	p.subscribed(r.endpoint("one"))
	r.svc.Start()
	start := time.Now()
	r.deliver(r.inbox, "By itself")
	var got []received
	for len(got) == 0 && time.Since(start) < 10*time.Second {
		time.Sleep(5 * time.Millisecond)
		got = r.push.take()
	}
	if len(got) != 1 || !slices.Equal(subjects(p.read(got[0])), []string{"By itself"}) {
		t.Fatalf("%d requests after %s", len(got), time.Since(start))
	}
	if took := time.Since(start); took > 2*time.Second {
		t.Errorf("it took %s: the signal does not work", took)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	r.svc.Stop(ctx)
	if ctx.Err() != nil {
		t.Error("it does not stop")
	}
	r.deliver(r.inbox, "Too late")
	time.Sleep(50 * time.Millisecond)
	if len(r.push.take()) != 0 {
		t.Error("it goes on after stopping")
	}
}
