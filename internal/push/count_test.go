package push

import (
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/GrupoNU/muu/internal/jmap"
	"github.com/GrupoNU/muu/internal/jmap/mail"
	"github.com/GrupoNU/muu/internal/store"
)

// The counter and what is still live (L2-push §6.4, §7.4).

// counted makes a subscription ask for the unread mails of the inbox.
func (r *rig) counted(o map[string]any) {
	o["emailCount"] = map[string]any{jmap.EncodeAccountID(r.account.ID): map[string]any{
		"mailboxId": mail.EncodeMailboxID(r.inbox.ID), "property": "unreadEmails", "urgency": "very-low"}}
}

// changed tells the service, as the broker does, and lets the wait go by.
func (r *rig) changed() []received {
	r.t.Helper()
	r.svc.Changed(r.account.ID)
	got := r.round()
	r.clock.advance(r.svc.opts.SilentInterval)
	return append(got, r.round()...)
}

func (r *rig) read(ids ...int64) {
	r.exec(`UPDATE message_state SET flags = flags | 1 WHERE message_id = ANY($1)`, ids)
}

func wireIDs(ids ...int64) string {
	out := []any{}
	for _, id := range ids {
		out = append(out, mail.EncodeEmailID(id))
	}
	return fmt.Sprint(out)
}

func TestCounterFollowsTheMailbox(t *testing.T) {
	r := newRig(t)
	p := r.phone()
	p.subscribed(r.endpoint("one"), r.counted)
	old := r.deliver(r.inbox, "From before", func(m *store.NewMessage) {
		at := r.clock.now().Add(-48 * time.Hour)
		m.Message.InternalDate = &at
	})
	one := r.deliver(r.inbox, "One")
	two := r.deliver(r.inbox, "Two")

	// The mail carries the number, and nothing silent follows it.
	got := r.round()
	if len(got) != 1 {
		t.Fatalf("%d requests", len(got))
	}
	n := p.read(got[0])
	first := dig(n, "emailCount", "updated")
	if dig(n, "emailCount", "count") != 3.0 || dig(n, "emailCount", "@type") != "EmailCount" || first == nil ||
		dig(n, "emailCount", "muu:live") != nil {
		t.Errorf("emailCount = %v", dig(n, "emailCount"))
	}
	if got := r.changed(); len(got) != 0 {
		t.Errorf("%d counters that say what the mail already said", len(got))
	}

	// Read in another client.
	r.read(one)
	r.svc.Changed(r.account.ID)
	if got := r.round(); len(got) != 0 {
		t.Error("a counter left at once")
	}
	got = r.changed()
	if len(got) != 1 {
		t.Fatalf("%d counters after a mail was read, want 1", len(got))
	}
	h := got[0].header
	if h.Get("Urgency") != "very-low" || h.Get("TTL") != "86400" || len(h.Get("Topic")) != 22 {
		t.Errorf("headers = %v", h)
	}
	c := p.read(got[0])
	if c["@type"] != "EmailCount" || c["accountId"] != jmap.EncodeAccountID(r.account.ID) || c["count"] != 2.0 ||
		fmt.Sprint(c["muu:live"]) != wireIDs(two) || c["muu:liveTruncated"] != false || c["muu:seq"] != nil ||
		fmt.Sprint(c["updated"]) <= fmt.Sprint(first) {
		t.Errorf("counter = %v", c)
	}
	// Nothing changed that the phone could tell.
	if got := r.changed(); len(got) != 0 {
		t.Errorf("%d counters without a change", len(got))
	}
	// The same number, another picture: one read, one marked unread.
	r.read(two)
	r.exec(`UPDATE message_state SET flags = 0 WHERE message_id = $1`, one)
	again := r.changed()
	if len(again) != 1 || again[0].header.Get("Topic") != h.Get("Topic") {
		t.Fatalf("%d counters, want one of the same Topic", len(again))
	}
	if c := p.read(again[0]); c["count"] != 2.0 || fmt.Sprint(c["muu:live"]) != wireIDs(one) {
		t.Errorf("counter = %v", c)
	}
	r.read(one, two, old)
	if c := p.read(r.changed()[0]); c["count"] != 0.0 || fmt.Sprint(c["muu:live"]) != "[]" {
		t.Errorf("with everything read: %v", c)
	}
}

// Read before the next mail comes: that mail must not hide that the first
// notification is out of date.
func TestAMailDoesNotHideAChange(t *testing.T) {
	r := newRig(t)
	p := r.phone()
	p.subscribed(r.endpoint("one"), r.counted)
	one := r.deliver(r.inbox, "One")
	r.round()
	r.read(one)
	two := r.deliver(r.inbox, "Two")
	if got := r.round(); len(got) != 1 || dig(p.read(got[0]), "emailCount", "count") != 1.0 {
		t.Fatalf("%d requests", len(got))
	}
	got := r.changed()
	if len(got) != 1 || fmt.Sprint(p.read(got[0])["muu:live"]) != wireIDs(two) {
		t.Errorf("%d counters: the phone still shows the first mail", len(got))
	}
}

func TestLiveIsBounded(t *testing.T) {
	r := newRig(t)
	p := r.phone()
	p.subscribed(r.endpoint("one"), r.counted)
	r.passSize = 21
	var ids []int64
	for i := range maxLive + 2 {
		ids = append(ids, r.deliver(r.inbox, fmt.Sprint(i)))
	}
	r.clock.advance(joinedQuiet + time.Second)
	r.round()
	r.read(ids[0])
	c := p.read(r.changed()[0])
	if live, _ := c["muu:live"].([]any); len(live) != maxLive || c["muu:liveTruncated"] != true || c["count"] != float64(maxLive+1) {
		t.Errorf("%d live, truncated %v, count %v", len(live), c["muu:liveTruncated"], c["count"])
	}
	r.read(ids[1])
	c = p.read(r.changed()[0])
	if live, _ := c["muu:live"].([]any); len(live) != maxLive || c["muu:liveTruncated"] != false {
		t.Errorf("%d live, truncated %v; want all forty", len(live), c["muu:liveTruncated"])
	}
}

// A counter that does not go through is sent later, as things are by then, and
// never in the way of the mail.
func TestARefusedCounterIsOwed(t *testing.T) {
	r := newRig(t)
	p := r.phone()
	p.subscribed(r.endpoint("one"), r.counted)
	ids := []int64{r.deliver(r.inbox, "One"), r.deliver(r.inbox, "Two"), r.deliver(r.inbox, "Three")}
	r.round()
	for name, answer := range map[string]func(received) (int, map[string]string, string){
		"limited": answers(429, "relay.rate_limited", "Retry-After", "1200"), "failing": answers(500, ""), "refused": answers(400, "")} {
		r.exec(`UPDATE message_state SET flags = 0 WHERE message_id = $1`, ids[0])
		r.exec(`UPDATE push_subscriptions SET last_count = '{}'`)
		r.push.answer(answer)
		if got := r.changed(); len(got) != 1 {
			t.Errorf("%s: %d counters", name, len(got))
		}
		r.read(ids[0]) // and back again below: the phone is owed the last picture
		r.push.answer(nil)
		if name != "failing" { // which holds back both classes
			expect(t, name+", the mail meanwhile", tellSubject(p, r, r.inbox, "Mail "+name), "Mail "+name)
		}
		r.clock.advance(20 * time.Minute)
		var last map[string]any
		for _, got := range r.round() {
			last = p.read(got)
		}
		if last["@type"] != "EmailCount" || slices.Contains(strings.Fields(strings.Trim(fmt.Sprint(last["muu:live"]), "[]")), mail.EncodeEmailID(ids[0])) {
			t.Errorf("%s: in the end %v", name, last)
		}
		if n := r.count(`SELECT failure_streak + rejected_streak FROM push_subscriptions`); n != 0 {
			t.Errorf("%s: %d failures left", name, n)
		}
		if got := r.changed(); len(got) != 0 {
			t.Errorf("%s: %d more", name, len(got))
		}
	}
}

func TestCountersAreOnlyForWhoAskedAndMaySee(t *testing.T) {
	r := newRig(t)
	p, q := r.phone(), r.phone()
	p.subscribed(r.endpoint("no-counter"))
	if r.svc.Changed(r.account.ID); len(r.svc.changed) != 0 {
		t.Error("an account nobody counts is noted")
	}
	q.subscribed(r.endpoint("counter"), r.counted)
	r.deliver(r.inbox, "One")
	r.exec(`UPDATE sessions SET revoked_at = now() WHERE id = $1`, q.sessionID)
	if got := paths(r.changed()); !slices.Equal(got, []string{"no-counter"}) {
		t.Errorf("requests to %v, want only the mail of the one signed in", got)
	}
}

// The phone ignores a picture that is not later than the last it has.
func TestUpdatedOnlyGrows(t *testing.T) {
	t.Parallel()
	last := time.Date(2030, 1, 2, 3, 4, 5, 678_000_000, time.UTC)
	for name, now := range map[string]time.Time{"the same instant": last, "within its millisecond": last.Add(time.Microsecond), "a clock set back": last.Add(-time.Hour)} {
		if got := after(last, now); got.Sub(last) != time.Millisecond {
			t.Errorf("%s: %s after %s", name, got, last)
		}
	}
	if got := after(last, last.Add(time.Minute)); got.Sub(last) != time.Minute {
		t.Errorf("a minute later: %s", got)
	}
}

// What the live set does not know about is said, so that the phone does not take
// it away: too many to look through. And an old one that is still unread is not
// forgotten.
func TestLiveSaysWhatItCannotKnow(t *testing.T) {
	r := newRig(t)
	p := r.phone()
	p.subscribed(r.endpoint("one"), r.counted)
	unread, read := r.deliver(r.inbox, "Unread"), r.deliver(r.inbox, "Read")
	r.round()
	r.clock.advance(8 * 24 * time.Hour)
	r.read(read)
	r.svc.sweep(t.Context())
	c := p.read(r.changed()[0])
	if fmt.Sprint(c["muu:live"]) != wireIDs(unread) || c["muu:liveTruncated"] != false {
		t.Errorf("after eight days: %v", c)
	}
	if n := r.count(`SELECT count(*) FROM push_alerted`); n != 1 {
		t.Errorf("%d told mails remembered, want only the unread one", n)
	}

	// Five hundred later ones, unread in a folder nobody is told about.
	elsewhere := r.deliver(r.mailbox(r.account, "Projects", ""), "Moved")
	r.exec(`INSERT INTO push_alerted (subscription_id, raw_sha256, account_id, message_id, alerted_at)
		SELECT s.id, sha256(convert_to(n::text, 'UTF8')), $1, $2, $3 FROM push_subscriptions s, generate_series(1, $4::int) n`,
		r.account.ID, elsewhere, r.clock.now(), alertedRead)
	c = p.read(r.changed()[0])
	if fmt.Sprint(c["muu:live"]) != "[]" || c["muu:liveTruncated"] != true {
		t.Errorf("with more than can be looked through: %v", c)
	}
}
