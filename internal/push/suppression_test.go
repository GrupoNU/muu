package push

import (
	"context"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/GrupoNU/muu/internal/jmap"
	"github.com/GrupoNU/muu/internal/store"
)

// The rows of L2-push §7.2 that look at more than the mail itself. S-1 and S-8
// are also tested in internal/sync, where they are decided; S-2 to S-5 and S-11
// in deliver_test.go. S-9 is part of S-8.

func addressed(to, cc string) func(*store.NewMessage) {
	return func(m *store.NewMessage) {
		m.Message.Addresses = fmt.Appendf(nil, `{"from":[{"name":"Ana","email":"ana@example.test"}],"to":[{"email":%q}],"cc":[{"email":%q}]}`, to, cc)
	}
}

func inThread(id string, refs ...string) func(*store.NewMessage) {
	return func(m *store.NewMessage) { m.Message.MessageID, m.Message.ReferencesIDs = id, refs }
}

// mute silences the conversation of a message.
func (r *rig) mute(messageID int64) {
	r.t.Helper()
	m, err := r.st.GetMessage(r.t.Context(), messageID)
	if err != nil {
		r.t.Fatal(err)
	}
	thread, err := r.st.EnsureThreadRowFor(r.t.Context(), r.account.ID, m.ThreadID)
	if err == nil {
		err = r.st.SetMute(r.t.Context(), r.account.ID, thread.ID, true)
	}
	if err != nil {
		r.t.Fatal(err)
	}
}

// The archiver is not running here, which is what its MOVE failing looks like:
// the reply is in the inbox, and stays quiet all the same.
func TestS6RepliesInAMutedConversation(t *testing.T) {
	r := newRig(t)
	p := r.phone()
	p.subscribed(r.endpoint("one"))
	first := r.deliver(r.inbox, "Lunch?", inThread("root@example.test"), addressed("list@example.test", "b@example.test"))
	expect(t, "before it is muted", p.told(), "Lunch?")
	r.mute(first)
	reply := inThread("r1@example.test", "root@example.test")
	expect(t, "S-6", tellSubject(p, r, r.inbox, "Re: Lunch?", reply, addressed("list@example.test", "b@example.test")))
	expect(t, "S-6, named in Cc", tellSubject(p, r, r.inbox, "Re: Lunch? You", inThread("r2@example.test", "root@example.test"),
		addressed("list@example.test", strings.ToUpper(r.account.Email))), "Re: Lunch? You")
	expect(t, "another conversation", tellSubject(p, r, r.inbox, "Dinner?", inThread("x@example.test"), addressed("list@example.test", "")), "Dinner?")

	// Muted while the notification waits.
	r.push.status(503)
	id := r.deliver(r.inbox, "Breakfast?", inThread("y@example.test"), addressed("list@example.test", ""))
	r.round()
	r.mute(id)
	r.push.status(201)
	r.clock.advance(time.Minute)
	expect(t, "S-6, muted meanwhile", p.told())
}

// Before its conversation is known a reply looks like the start of one.
func TestS6IsNotAskedBeforeThreading(t *testing.T) {
	r := newRig(t)
	p := r.phone()
	p.subscribed(r.endpoint("one"))
	r.mute(r.deliver(r.inbox, "Lunch?", inThread("root@example.test"), addressed("list@example.test", "")))
	p.told()
	id := r.deliver(r.inbox, "Re: Lunch?", inThread("r1@example.test", "root@example.test"), addressed("list@example.test", ""))
	// Back to the instant between the insert and the threading.
	r.exec(`UPDATE messages SET thread_id = id WHERE id = $1`, id)
	r.svc.mu.Lock()
	r.svc.arrived = nil
	r.svc.mu.Unlock()
	expect(t, "while it is held", p.told())
}

func TestS7OneSOwnCopy(t *testing.T) {
	r := newRig(t)
	p := r.phone()
	p.subscribed(r.endpoint("one"))
	n := 0
	try := func(from string, sent *time.Time, sameID bool) []string {
		n++
		id := fmt.Sprintf("m%d@example.test", n)
		mail := r.deliver(r.mailbox(r.account, "Sent", store.RoleSent), "The sent one")
		if sent != nil {
			intent := id
			if !sameID {
				intent = "other-" + id
			}
			r.exec(`INSERT INTO intents (account_id, kind, payload, not_before, email_id, message_rfc_id, state, accepted_at)
			        VALUES ($1, 'send', '{}', now(), $2, $3, 'done', $4)`, r.account.ID, mail, intent, *sent)
		}
		return tellSubject(p, r, r.inbox, "To myself", func(m *store.NewMessage) {
			m.Message.MessageID = id
			m.Message.Addresses = fmt.Appendf(nil, `{"from":[{"email":%q}]}`, from)
		})
	}
	now, before := r.clock.now(), r.clock.now().Add(-11*time.Minute)
	expect(t, "S-7, all three", try(r.account.Email, &now, true))
	expect(t, "S-7, sent from another client", try(r.account.Email, nil, true), "To myself")
	expect(t, "S-7, another Message-ID", try(r.account.Email, &now, false), "To myself")
	expect(t, "S-7, long ago", try(r.account.Email, &before, true), "To myself")
	// A stranger who knows a Message-ID of the user's silences nothing.
	expect(t, "S-7, a stranger's mail with it", try("mallory@example.test", &now, true), "To myself")

	r.exec(`INSERT INTO identities (account_id, email) VALUES ($1, 'Alias@example.test')`, r.account.ID)
	expect(t, "S-7, an identity", try("alias@example.test", &now, true))
}

// Two passes store the same mail at the same time, and two evaluations run.
func TestS8TwoPassesAtOnceTellOnce(t *testing.T) {
	r := newRig(t)
	p := r.phone()
	p.subscribed(r.endpoint("one"))
	for i := range 5 {
		same := func(m *store.NewMessage) { m.Message.RawSHA256 = r.blob(fmt.Sprint("content ", i)) }
		r.deliver(r.inbox, "Twice", same)
		r.deliver(r.inbox, "Twice", same)
		r.exec(`UPDATE push_candidates SET state = 'ready'`)
		var wg sync.WaitGroup
		for range 2 {
			wg.Go(func() {
				if _, err := r.st.EvaluatePushCandidates(context.Background(), 1, r.clock.now(), r.svc.isNews); err != nil {
					t.Error(err)
				}
			})
		}
		wg.Wait()
		expect(t, "S-8", p.told(), "Twice")
	}
}

// summary checks that one notification shows one mail and counts the others.
func (p *phone) summary(what, subject string, omitted int) {
	p.r.t.Helper()
	got := p.r.round()
	if len(got) != 1 {
		p.r.t.Errorf("%s: %d notifications, want 1", what, len(got))
		return
	}
	n := p.read(got[0])
	expect(p.r.t, what, subjects(n), subject)
	if n["muu:omitted"] != float64(omitted) {
		p.r.t.Errorf("%s: %v omitted, want %d", what, n["muu:omitted"], omitted)
	}
	if left := p.r.count(`SELECT count(*) FROM push_pending`); left != 0 {
		p.r.t.Errorf("%s: %d left in the queue", what, left)
	}
}

func TestS10LateMailIsJoined(t *testing.T) {
	r := newRig(t)
	p := r.phone()
	p.subscribed(r.endpoint("one"))
	for i := range 6 { // from two hours ago to one
		r.deliver(r.inbox, fmt.Sprint("Late ", i), func(m *store.NewMessage) {
			at := r.clock.now().Add(-2*time.Hour + time.Duration(i)*12*time.Minute)
			m.Message.InternalDate = &at
		})
	}
	if got := r.round(); len(got) != 0 {
		t.Errorf("%d notifications while it is still coming in", len(got))
	}
	r.clock.advance(joinedQuiet + time.Second)
	p.summary("S-10", "Late 5", 5)
	expect(t, "S-10, a fresh one", tellSubject(p, r, r.inbox, "Now"), "Now")
}

func TestS12BulkIsJoined(t *testing.T) {
	r := newRig(t)
	p := r.phone()
	p.subscribed(r.endpoint("one"))
	r.passSize = 21
	for i := range 21 {
		r.deliver(r.inbox, fmt.Sprint("Bulk ", i))
		if i == 10 { // a batch is stored, the next one is not yet
			if got := r.round(); len(got) != 0 {
				t.Errorf("%d notifications in the middle of a pass", len(got))
			}
		}
	}
	r.passSize = 0
	r.clock.advance(joinedQuiet + time.Second)
	p.summary("S-12", "Bulk 20", 20)

	// One less is not bulk.
	r.passSize = 20
	r.deliver(r.inbox, "Twenty")
	expect(t, "S-12, at the threshold", p.told(), "Twenty")
	// It does not wait for ever for a source that never stops.
	r.passSize = 1000
	r.deliver(r.inbox, "Endless")
	r.exec(`UPDATE push_candidates SET created_at = created_at - interval '2 minutes'`)
	r.deliver(r.inbox, "Endless too")
	p.summary("S-12, still coming", "Endless too", 1)
}

func TestS13AnAccountOutOfServiceIsQuiet(t *testing.T) {
	r := newRig(t)
	p := r.phone()
	p.subscribed(r.endpoint("one"))
	for _, set := range []string{"suspended = true", "state = 'disabled'", "deleting_since = now()"} {
		r.exec(`UPDATE accounts SET `+set+` WHERE id = $1`, r.account.ID)
		expect(t, "S-13 "+set, tellSubject(p, r, r.inbox, "Hello"))
		r.exec(`UPDATE accounts SET suspended = false, state = 'active', deleting_since = NULL WHERE id = $1`, r.account.ID)
	}
	expect(t, "back in service", tellSubject(p, r, r.inbox, "Hello"), "Hello")
}

// The budget holds back and joins; it loses nothing.
func TestS15TheBudgetJoinsAndLosesNothing(t *testing.T) {
	r := newRig(t)
	p, q := r.phone(), r.phone()
	p.subscribed(r.endpoint("busy"))
	q.subscribed(r.endpoint("quiet"), func(o map[string]any) {
		cfg, _ := dig(o, "emailPush", jmap.EncodeAccountID(r.account.ID)).(map[string]any)
		cfg["filter"] = map[string]any{"operator": "OR", "conditions": []any{}}
	})
	var told []string
	for i := range 14 {
		told = append(told, tellSubject(p, r, r.inbox, fmt.Sprint(i))...)
	}
	if len(told) != 10 {
		t.Errorf("S-15: %d told at once, want 10", len(told))
	}
	r.clock.advance(90 * time.Second)
	expect(t, "S-15, a minute and a half later", p.told(), "13", "12", "11", "10")
}
