package submit

import (
	"context"
	"crypto/sha256"
	"fmt"
	"testing"
	"time"

	"github.com/GrupoNU/muu/internal/store"
)

// restored is an account whose store goes back to a backup.
type restored struct {
	*store.Store
	t            *testing.T
	acct         store.Account
	sent, drafts store.Mailbox
	uid          int64
}

func newRestored(t *testing.T) *restored {
	r := &restored{Store: pgStore(t), t: t}
	r.acct = pgAccount(t, r.Store)
	folder := func(name string, role store.MailboxRole) store.Mailbox {
		m, err := r.UpsertMailbox(t.Context(), store.Mailbox{AccountID: r.acct.ID, Name: name, Role: role, Selectable: true, BackfillState: store.BackfillComplete})
		r.must(err)
		return m
	}
	r.sent, r.drafts = folder("Sent", store.RoleSent), folder("Drafts", store.RoleDrafts)
	return r
}

func (r *restored) must(err error) {
	r.t.Helper()
	if err != nil {
		r.t.Fatal(err)
	}
}

func (r *restored) message(in store.Mailbox, msgID string) int64 {
	r.t.Helper()
	r.uid++
	sum := sha256.Sum256(fmt.Appendf(nil, "%s in %d", msgID, in.ID))
	_, err := r.Pool().Exec(r.t.Context(), `INSERT INTO blobs (sha256, size, refcount) VALUES ($1, 1, 1) ON CONFLICT DO NOTHING`, sum[:])
	r.must(err)
	got, err := r.InsertMessages(r.t.Context(), []store.NewMessage{{
		Message: store.Message{AccountID: r.acct.ID, RawSHA256: sum[:], RawSize: 1, MessageID: msgID},
		State:   store.MessageState{AccountID: r.acct.ID, MailboxID: in.ID, UID: r.uid, UIDValidity: 1},
	}})
	r.must(err)
	return got[0]
}

func (r *restored) renew() {
	r.t.Helper()
	was, err := r.EpochID(r.t.Context())
	r.must(err)
	_, err = r.RenewEpoch(r.t.Context(), store.Renewal{Was: was})
	r.must(err)
}

func (r *restored) reconciled(folders ...store.Mailbox) {
	r.t.Helper()
	for _, m := range folders {
		r.must(r.SetMailboxSyncState(r.t.Context(), m.ID, 1, 100, 1))
	}
}

func (r *restored) exec(sql string, args ...any) {
	r.t.Helper()
	_, err := r.Pool().Exec(r.t.Context(), sql, args...)
	r.must(err)
}

// What waited in the backup may have left since. None of it leaves by itself
// before Sent was read again, and after that only what cannot have left.
func TestNothingOfABackupIsSentTwice(t *testing.T) {
	const (
		yesterday = -24 * time.Hour
		tomorrow  = 24 * time.Hour
	)
	for name, c := range map[string]struct {
		date    time.Duration // 0: sent at once
		inSent  bool          // a copy of it is there when the folders are read again
		draft   bool          // and its draft
		flight  bool          // the backup was made while it was being sent
		retried bool
		filed   bool // whoever submitted it had put it in Sent, and not in Drafts
		want    store.HeldVerdict
	}{
		"its date passed, and it is in Sent":              {date: yesterday, inSent: true, want: store.HeldLeft},
		"it was sent before its date":                     {date: tomorrow, inSent: true, draft: true, want: store.HeldLeft},
		"its date passed, and there is no trace":          {date: yesterday, draft: true, want: store.HeldUndecided},
		"its date has not come":                           {date: tomorrow, draft: true, want: store.HeldReleased},
		"its date has not come, and its draft is gone":    {date: tomorrow, want: store.HeldUndecided},
		"it has a date perhaps, and it was tried already": {date: yesterday, inSent: true, retried: true, want: store.HeldUndecided},
		"its date passed, and it was in Sent itself":      {date: yesterday, filed: true, want: store.HeldUndecided},
		"its date has not come, and it was in Sent":       {date: tomorrow, filed: true, want: store.HeldUndecided},
		"at once: the copy of the client proves nothing":  {inSent: true, want: store.HeldUndecided},
		"at once, and it is not in Sent":                  {draft: true, want: store.HeldUndecided},
		"at once, in the middle of being sent":            {inSent: true, flight: true, want: store.HeldUndecided},
		"at once, waiting to be tried again":              {inSent: true, retried: true, want: store.HeldUndecided},
		"at once, waiting to be tried again, not in Sent": {draft: true, retried: true, want: store.HeldUndecided},
	} {
		t.Run(name, func(t *testing.T) {
			r := newRestored(t)
			id := fmt.Sprintf("held-%d@example.test", time.Now().UnixNano())
			folder := r.drafts
			if c.filed {
				folder = r.sent
			}
			draft := r.message(folder, id)
			at := time.Now()
			if c.date != 0 {
				at = at.Add(c.date)
			}
			in := pgEnqueueEmail(t, r.Store, r.acct.ID, draft, id, at)
			if c.date != 0 {
				r.exec(`UPDATE intents SET created_at = now() - interval '3 days', scheduled = true WHERE id = $1`, in.ID)
			}
			if c.flight {
				r.exec(`UPDATE intents SET state = 'in_flight', attempts = 1 WHERE id = $1`, in.ID)
			}
			if c.retried {
				r.exec(`UPDATE intents SET attempts = 2, not_before = created_at + interval '10 minutes' WHERE id = $1`, in.ID)
			}
			r.reconciled(r.sent, r.drafts)

			wire := newFakeTransport()
			ob, err := NewOutbox(r.Store, wire, newFakeSent(), &fakeRaws{raw: map[int64][]byte{draft: []byte("Message-ID: <" + id + ">\r\nFrom: a@example.test\r\n\r\nx\r\n")}}, Options{})
			r.must(err)
			step := func(when string, state store.IntentState, held bool) {
				t.Helper()
				ob.recover(context.Background())
				ob.runOnce(context.Background())
				now, err := r.GetSendIntent(t.Context(), r.acct.ID, in.ID)
				r.must(err)
				if n := wire.deliveries(id); n != 0 {
					t.Fatalf("%s: it was sent %d times", when, n)
				}
				if now.State != state || (now.HeldSince != nil) != held {
					t.Fatalf("%s: it is %s and held is %v", when, now.State, now.HeldSince)
				}
			}
			r.renew()
			step("before the folders were read", store.IntentQueued, true)
			r.reconciled(r.sent)
			step("with only Sent read", store.IntentQueued, true)

			if c.inSent {
				r.message(r.sent, id)
			}
			if !c.draft {
				_, err := r.TombstoneMailbox(t.Context(), r.drafts.ID)
				r.must(err)
			}
			r.reconciled(r.sent, r.drafts)
			switch c.want {
			case store.HeldLeft:
				step("with both read", store.IntentDone, false)
			case store.HeldReleased:
				step("with both read", store.IntentQueued, false)
				if now, err := r.GetSendIntent(t.Context(), r.acct.ID, in.ID); err != nil || now.RestoredAt == nil {
					t.Errorf("it does not say that it came back: %+v, %v", now, err)
				}
				r.exec(`UPDATE intents SET not_before = now() WHERE id = $1`, in.ID)
				ob.runOnce(context.Background())
				if n := wire.deliveries(id); n != 1 {
					t.Errorf("when its date came it was sent %d times", n)
				}
			case store.HeldUndecided:
				step("with both read", store.IntentQueued, true)
				if now, err := r.GetSendIntent(t.Context(), r.acct.ID, in.ID); err != nil || !now.HeldUndecided {
					t.Errorf("it does not say so: %+v, %v", now, err)
				}
				r.reconciled(r.sent, r.drafts)
				step("much later", store.IntentQueued, true)
				if _, err := r.CancelSendIntent(t.Context(), r.acct.ID, in.ID); err != nil {
					t.Errorf("its owner cannot cancel it: %v", err)
				}
			}
		})
	}
}

// One that the server had accepted was sent. What is left of it goes on.
func TestARenewalDoesNotHoldWhatWasAccepted(t *testing.T) {
	r := newRestored(t)
	id := fmt.Sprintf("held-%d@example.test", time.Now().UnixNano())
	in := pgEnqueueEmail(t, r.Store, r.acct.ID, 7, id, time.Now())
	r.must(r.MarkSendIntentAccepted(t.Context(), in.ID, "250"))
	r.renew()
	wire := newFakeTransport()
	pgOutbox(t, r.Store, wire, id).runOnce(context.Background())
	if now, err := r.GetSendIntent(t.Context(), r.acct.ID, in.ID); err != nil || now.State != store.IntentDone || wire.deliveries(id) != 0 {
		t.Errorf("it is %s, %v, and was sent %d times", now.State, err, wire.deliveries(id))
	}
}
