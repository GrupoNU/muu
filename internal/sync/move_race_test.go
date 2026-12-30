package sync

import (
	"context"
	"testing"
	"time"

	"github.com/GrupoNU/muu/internal/imap"
	"github.com/GrupoNU/muu/internal/store"
)

// The watcher hears of a write of ours as soon as Dovecot has done it, and may
// store the message where it is now before the write is reflected.

// newRaceEnv is a writeEnv whose executor can append, with a Snoozed folder.
func newRaceEnv(t *testing.T) *writeEnv {
	t.Helper()
	e := newWriteEnv(t, 4)
	e.srv.addMailbox(SnoozeMailboxName, "", 400)
	if _, err := e.syncer.Run(t.Context(), e.account); err != nil {
		t.Fatal(err)
	}
	exec, err := NewWriteExecutor(e.store, ConnectorFunc(
		func(context.Context, store.Account, int) ([]imap.Client, error) { return e.srv.clients(1), nil }),
		WriteOptions{Logger: e.logger, Blobs: e.blobs})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(exec.Close)
	e.exec = exec
	return e
}

func (e *writeEnv) folder(t *testing.T, name string) store.Mailbox {
	t.Helper()
	mb, err := e.store.GetMailboxByName(t.Context(), e.account.ID, name)
	if err != nil {
		t.Fatal(err)
	}
	return mb
}

// liveIn is the ids of the live messages of a folder.
func (e *writeEnv) liveIn(t *testing.T, name string) []int64 {
	t.Helper()
	return e.live(t, e.folder(t, name).ID)
}

func TestAMoveThatTheWatcherSawFirst(t *testing.T) {
	for name, watcher := range map[string]func(t *testing.T, e *writeEnv){
		"where it went": func(t *testing.T, e *writeEnv) { e.pass(t, "Archive") },
		"on both sides": func(t *testing.T, e *writeEnv) { e.pass(t, "INBOX"); e.pass(t, "Archive") },
	} {
		t.Run(name, func(t *testing.T) {
			e := newRaceEnv(t)
			ctx := t.Context()
			id := e.stateByUID(t, "INBOX", 3).MessageID
			if _, err := e.exec.ApplyFlagChange(ctx, e.account.ID, id, FlagChange{Add: []string{"flagged", "label"}}); err != nil {
				t.Fatal(err)
			}
			before, err := e.store.GetMessage(ctx, id)
			if err != nil {
				t.Fatal(err)
			}
			row, err := e.store.ThreadRowByThreadID(ctx, e.account.ID, before.ThreadID)
			if err != nil {
				t.Fatal(err)
			}
			if err := e.store.SetMute(ctx, e.account.ID, row.ID, true); err != nil {
				t.Fatal(err)
			}

			e.srv.arrived = func(string) { watcher(t, e) }
			res, err := e.exec.ApplyMove(ctx, e.account.ID, id, e.folder(t, "Archive").ID)
			if err != nil {
				t.Fatalf("the message was moved, and the client is told: %v", err)
			}
			e.srv.arrived = nil

			if got := e.liveIn(t, "Archive"); len(got) != 1 || got[0] != id {
				t.Errorf("Archive holds %v, want only %d", got, id)
			}
			if n := len(e.liveIn(t, "INBOX")); n != 3 {
				t.Errorf("INBOX holds %d messages, want 3", n)
			}
			st, server := e.state(t, id), e.serverMessage("Archive", imap.UID(res.UID))
			if server == nil || st.UID != res.UID || st.ModSeqSeen != int64(server.modSeq) {
				t.Errorf("the row is %+v, the server has %+v", st, server)
			}
			if !st.Flags.Has(store.FlagFlagged) || !sameKeywords(st.Keywords, []string{"label"}) {
				t.Errorf("flags %v and labels %v after the move", st.Flags, st.Keywords)
			}
			after, err := e.store.GetMessage(ctx, id)
			if err != nil {
				t.Fatal(err)
			}
			if after.ThreadID != before.ThreadID {
				t.Errorf("its conversation went from %d to %d", before.ThreadID, after.ThreadID)
			}
			if muted, err := e.store.IsThreadMuted(ctx, e.account.ID, before.ThreadID); err != nil || !muted {
				t.Errorf("its conversation is not muted any more (%v)", err)
			}

			// What the watcher still hears finds nothing to do, and the message
			// can be written again.
			e.pass(t, "INBOX")
			if n := e.pass(t, "Archive").New; n != 0 {
				t.Errorf("%d messages are new to the next pass", n)
			}
			if _, err := e.exec.ApplyMove(ctx, e.account.ID, id, e.folder(t, "INBOX").ID); err != nil {
				t.Fatal(err)
			}
			if got := e.liveIn(t, "Archive"); len(got) != 0 {
				t.Errorf("Archive still holds %v", got)
			}
		})
	}
}

// Another client deletes it at once, and the watcher has heard that too: nobody
// would tell the store again.
func TestAMoveOfWhatIsGoneAlready(t *testing.T) {
	e := newRaceEnv(t)
	id := e.stateByUID(t, "INBOX", 3).MessageID
	e.srv.arrived = func(string) {
		e.pass(t, "Archive")
		e.srv.expunge("Archive", 1)
		e.pass(t, "Archive")
	}
	if _, err := e.exec.ApplyMove(t.Context(), e.account.ID, id, e.folder(t, "Archive").ID); err != nil {
		t.Fatal(err)
	}
	if got := e.liveIn(t, "Archive"); len(got) != 0 {
		t.Errorf("Archive holds %v, and the server nothing", got)
	}
}

// A snooze is a move, and its wake an append and an expunge.
func TestASnoozeThatTheWatcherSawFirst(t *testing.T) {
	e := newRaceEnv(t)
	id := e.stateByUID(t, "INBOX", 3).MessageID
	e.srv.arrived = func(mailbox string) { e.pass(t, mailbox) }

	if _, err := e.exec.ApplySnooze(t.Context(), e.account.ID, id, time.Now().Add(time.Hour)); err != nil {
		t.Fatalf("snoozing: %v", err)
	}
	if got := e.liveIn(t, SnoozeMailboxName); len(got) != 1 || got[0] != id {
		t.Errorf("Snoozed holds %v, want only %d", got, id)
	}
	woken, err := e.exec.ApplyUnsnooze(t.Context(), e.account.ID, id)
	if err != nil {
		t.Fatalf("waking: %v", err)
	}
	if n := len(e.liveIn(t, SnoozeMailboxName)); n != 0 {
		t.Errorf("Snoozed still holds %d messages", n)
	}
	if n := len(e.liveIn(t, "INBOX")); n != 4 {
		t.Errorf("INBOX holds %d messages, want 4", n)
	}
	if st := e.state(t, woken.MessageID); st.DeletedAt != nil || st.UID != woken.UID {
		t.Errorf("the wake answered with %+v", st)
	}
}

func TestAnAppendThatTheWatcherSawFirst(t *testing.T) {
	e := newRaceEnv(t)
	e.srv.arrived = func(mailbox string) { e.pass(t, mailbox) }
	got, err := e.exec.ApplyAppend(t.Context(), e.account.ID, e.folder(t, "Archive").ID, draftBytes("raced@example.test"), []string{"draft"})
	if err != nil {
		t.Fatal(err)
	}
	if live := e.liveIn(t, "Archive"); len(live) != 1 || live[0] != got.MessageID {
		t.Errorf("Archive holds %v, and the append answered %d", live, got.MessageID)
	}
}
