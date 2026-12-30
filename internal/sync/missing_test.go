package sync

import (
	"errors"
	"fmt"
	"slices"
	"testing"
	"time"

	"github.com/GrupoNU/muu/internal/imap"
	"github.com/GrupoNU/muu/internal/store"
)

// ripen makes the folders that are missing be so for longer than missingFor.
func (e *testEnv) ripen(t *testing.T) {
	t.Helper()
	if _, err := e.store.Pool().Exec(t.Context(), `UPDATE mailboxes SET missing_since = missing_since - interval '1 hour'`); err != nil {
		t.Fatal(err)
	}
}

func (e *testEnv) folders(t *testing.T) map[string]store.Mailbox {
	t.Helper()
	rows, err := e.store.ListMailboxes(t.Context(), e.account.ID)
	if err != nil {
		t.Fatal(err)
	}
	out := map[string]store.Mailbox{}
	for _, m := range rows {
		out[m.Name] = m
	}
	return out
}

// live returns the ids of the live messages of a folder.
func (e *testEnv) live(t *testing.T, mailboxID int64) (ids []int64) {
	t.Helper()
	if err := e.store.Pool().QueryRow(t.Context(), `
		SELECT coalesce(array_agg(message_id ORDER BY message_id), '{}') FROM message_state
		 WHERE mailbox_id = $1 AND deleted_at IS NULL`, mailboxID).Scan(&ids); err != nil {
		t.Fatal(err)
	}
	return ids
}

// drop takes a folder away from the server, as another program does.
func (s *fakeServer) drop(name string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.mailboxes = slices.DeleteFunc(s.mailboxes, func(m *fakeMailbox) bool { return m.name == name })
}

// withFolder is an account that has a folder "Work" with three messages, synced.
func withFolder(t *testing.T) (*reconcilerFixture, store.Mailbox) {
	t.Helper()
	f := newReconcilerFixture(t, 2)
	f.srv.addMailbox("Work", imap.RoleNone, 500)
	seedMailboxLocked(f.srv, "Work", 3, referenceNow, "Work")
	f.reconcile(t)
	return f, f.folders(t)["Work"]
}

func TestAFolderThatAnotherProgramDeletedGoes(t *testing.T) {
	f, work := withFolder(t)
	ids := f.live(t, work.ID)
	if len(ids) != 3 {
		t.Fatalf("the folder has %v", ids)
	}
	f.srv.drop("Work")
	for range 2 {
		if res := f.reconcile(t); res.Repaired != 0 || res.Unrepaired != 1 {
			t.Errorf("while it waits: %d repaired, %d not", res.Repaired, res.Unrepaired)
		}
		if got := f.live(t, work.ID); len(got) != 3 || f.folders(t)["Work"].ID != work.ID {
			t.Fatalf("it went at once: %v", got)
		}
	}
	f.ripen(t)
	if res := f.reconcile(t); res.Repaired != 1 || res.Unrepaired != 0 {
		t.Errorf("when it goes: %d repaired, %d not", res.Repaired, res.Unrepaired)
	}
	if _, there := f.folders(t)["Work"]; there || len(f.live(t, work.ID)) != 0 {
		t.Error("it is still there")
	}
	if len(f.folders(t)) != 1 || len(f.live(t, f.folders(t)["INBOX"].ID)) != 2 {
		t.Error("the inbox lost something")
	}
	// A scheduled message leaves from its draft: the bytes are still held.
	var held int
	if err := f.store.Pool().QueryRow(t.Context(), `
		SELECT count(*) FROM messages m JOIN blobs b ON b.sha256 = m.raw_sha256
		 WHERE m.id = ANY($1) AND b.refcount > 0`, ids).Scan(&held); err != nil || held != 3 {
		t.Errorf("of 3 deleted messages, %d still have their bytes: %v", held, err)
	}
	if res := f.reconcile(t); res.Diverged != 0 {
		t.Errorf("afterwards something is still wrong: %+v", res.Divergences)
	}
}

// What does not show the mail store that Muu knows says nothing about a folder.
func TestAFolderIsNotDeletedOnADoubt(t *testing.T) {
	for name, doubt := range map[string]func(s *fakeServer){
		"the LIST fails":                     func(s *fakeServer) { s.listErr = errors.New("connection lost") },
		"the LIST is empty":                  func(s *fakeServer) { s.mailboxes = nil },
		"the LIST has no INBOX":              func(s *fakeServer) { s.mailboxes = s.mailboxes[1:] },
		"the INBOX is another":               func(s *fakeServer) { s.mailboxes[0].uidValidity++ },
		"the server cannot tell of the name": func(s *fakeServer) { s.statusErr = errors.New("NO [SERVERBUG] Internal error") },
	} {
		t.Run(name, func(t *testing.T) {
			f, work := withFolder(t)
			f.srv.addMailbox("Other", imap.RoleNone, 600)
			f.srv.drop("Work")
			look := func() { _, _ = f.syncer.discover(t.Context(), f.account, f.logger) }
			look()
			f.ripen(t)
			doubt(f.srv)
			look()
			look()
			if f.folders(t)["Work"].ID != work.ID || len(f.live(t, work.ID)) != 3 {
				t.Fatal("it was deleted")
			}
		})
	}
	// What Dovecot 2.3 does without its mail store: it makes a new INBOX, and
	// denies every other folder.
	t.Run("the mail store is not mounted, for hours", func(t *testing.T) {
		f, work := withFolder(t)
		was := f.srv.mailboxes
		f.srv.mailboxes = nil
		f.srv.addMailbox("INBOX", imap.RoleInbox, 9000)
		for range 4 {
			f.reconcile(t)
			f.ripen(t)
		}
		if f.folders(t)["Work"].ID != work.ID || len(f.live(t, work.ID)) != 3 {
			t.Fatal("the folder was deleted")
		}
		f.srv.mailboxes = was
		f.reconcile(t)
		if got := f.live(t, work.ID); f.folders(t)["Work"].ID != work.ID || len(got) != 3 {
			t.Errorf("mounted again, the folder has %v", got)
		}
		// Without coming back it goes in the end.
		f.srv.drop("Work")
		f.reconcile(t)
		if _, err := f.store.Pool().Exec(t.Context(), `UPDATE mailboxes SET seen_with = 1, missing_since = missing_since - interval '8 days'`); err != nil {
			t.Fatal(err)
		}
		f.reconcile(t)
		if _, there := f.folders(t)["Work"]; there {
			t.Error("it stays for ever")
		}
	})
	t.Run("it comes back meanwhile", func(t *testing.T) {
		f, work := withFolder(t)
		box := f.srv.mailbox("Work")
		look := func() {
			t.Helper()
			if _, err := f.syncer.discover(t.Context(), f.account, f.logger); err != nil {
				t.Fatal(err)
			}
		}
		f.srv.drop("Work")
		look()
		f.ripen(t)
		f.srv.mailboxes = append(f.srv.mailboxes, box)
		look()
		f.srv.drop("Work")
		look() // it is missing since now, and not since the first time
		if f.folders(t)["Work"].ID != work.ID || len(f.live(t, work.ID)) != 3 {
			t.Error("it was deleted the first time that it was missing again")
		}
	})
}

// A renamed folder is the same one: its id, its mail, and what comes back to it.
// A first sync that is repeated has read a LIST like any other: what was not in it
// was not seen with the INBOX of now.
func TestAFirstSyncNotesOnlyTheFoldersThatItSaw(t *testing.T) {
	f, work := withFolder(t)
	if _, err := f.store.Pool().Exec(t.Context(), `UPDATE mailboxes SET seen_with = 1 WHERE account_id = $1`, f.account.ID); err != nil {
		t.Fatal(err)
	}
	f.srv.drop("Work")
	if _, err := f.syncer.Run(t.Context(), f.account); err != nil {
		t.Fatal(err)
	}
	seen := func(id int64) (with int64) {
		if err := f.store.Pool().QueryRow(t.Context(), `SELECT seen_with FROM mailboxes WHERE id = $1`, id).Scan(&with); err != nil {
			t.Fatal(err)
		}
		return with
	}
	inbox := f.folders(t)["INBOX"]
	if seen(work.ID) != 1 || seen(inbox.ID) != inbox.UIDValidityOrZero() {
		t.Errorf("the one that is missing was seen with %d, and INBOX with %d", seen(work.ID), seen(inbox.ID))
	}
}

func TestAFolderThatAnotherProgramRenamedIsTheSame(t *testing.T) {
	f, work := withFolder(t)
	f.srv.addMailbox("Work/2026", imap.RoleNone, 500) // made in the same second
	seedMailboxLocked(f.srv, "Work/2026", 2, referenceNow, "Inside")
	f.reconcile(t)
	inside := f.folders(t)["Work/2026"]
	ids := append(f.live(t, work.ID), f.live(t, inside.ID)...)
	if len(ids) != 5 {
		t.Fatalf("there are %v", ids)
	}
	if _, err := f.store.PutSnooze(t.Context(), store.Snooze{
		AccountID: f.account.ID, MessageRFCID: "asleep@example.test", WakeAt: time.Now().Add(time.Hour), OriginMailbox: "Work",
	}); err != nil {
		t.Fatal(err)
	}

	if err := f.srv.client().RenameMailbox(t.Context(), "Work", "Trabajo"); err != nil {
		t.Fatal(err)
	}
	f.srv.silentNotify = true
	f.srv.deliver("Trabajo", buildMessage(9, "Later", referenceNow, "x"), nil, referenceNow)
	if res := f.reconcile(t); res.Unrepaired != 0 || res.Repaired != res.Diverged {
		t.Errorf("the sweep says %+v", res)
	}

	now := f.folders(t)
	if len(now) != 3 || now["Trabajo"].ID != work.ID || now["Trabajo/2026"].ID != inside.ID {
		t.Fatalf("the folders are %+v", now)
	}
	got := append(f.live(t, work.ID), f.live(t, inside.ID)...)
	for _, id := range ids {
		if !slices.Contains(got, id) {
			t.Errorf("message %d is not the same any more: %v", id, got)
		}
	}
	if len(got) != 6 {
		t.Errorf("with the one that came later there are %v", got)
	}
	asleep, err := f.store.SnoozesByMessageIDs(t.Context(), f.account.ID, []string{"asleep@example.test"})
	if err != nil || asleep["asleep@example.test"].OriginMailbox != "Trabajo" {
		t.Errorf("what sleeps would wake into %q, %v", asleep["asleep@example.test"].OriginMailbox, err)
	}
}

// Muu's own rename carries them too, and those of the folders inside.
func TestARenameCarriesWhatSleeps(t *testing.T) {
	f, work := withFolder(t)
	for from, id := range map[string]string{"Work": "a@example.test", "Work/2026": "b@example.test", "Workshop": "c@example.test"} {
		if _, err := f.store.PutSnooze(t.Context(), store.Snooze{
			AccountID: f.account.ID, MessageRFCID: id, WakeAt: time.Now().Add(time.Hour), OriginMailbox: from,
		}); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := f.store.RenameMailbox(t.Context(), f.account.ID, work.ID, "Trabajo"); err != nil {
		t.Fatal(err)
	}
	asleep, err := f.store.SnoozesByMessageIDs(t.Context(), f.account.ID, []string{"a@example.test", "b@example.test", "c@example.test"})
	if err != nil {
		t.Fatal(err)
	}
	for id, want := range map[string]string{"a@example.test": "Trabajo", "b@example.test": "Trabajo/2026", "c@example.test": "Workshop"} {
		if got := asleep[id].OriginMailbox; got != want {
			t.Errorf("%s would wake into %q, want %q", id, got, want)
		}
	}
}

// If it cannot be told, one folder went and another came.
func TestAnotherFolderIsNotTakenForTheOneThatWent(t *testing.T) {
	for name, happens := range map[string]func(s *fakeServer){
		"other messages with the same numbers": func(s *fakeServer) {
			s.drop("Work")
			s.addMailbox("New", imap.RoleNone, 500)
			seedMailboxLocked(s, "New", 4, referenceNow, "Something else")
		},
		"the same messages under another UIDVALIDITY": func(s *fakeServer) {
			s.mailbox("Work").name = "New"
			s.mailbox("New").uidValidity = 501
		},
		"empty": func(s *fakeServer) {
			s.drop("Work")
			s.addMailbox("New", imap.RoleNone, 500)
		},
	} {
		t.Run(name, func(t *testing.T) {
			f, work := withFolder(t)
			happens(f.srv)
			f.reconcile(t)
			now := f.folders(t)
			if now["New"].ID == work.ID || now["New"].ID == 0 || now["Work"].ID != work.ID {
				t.Fatalf("the folders are %+v", now)
			}
			if got, want := len(f.live(t, now["New"].ID)), len(f.srv.mailbox("New").messages); got != want {
				t.Errorf("the new one has %d messages, want %d", got, want)
			}
			f.ripen(t)
			f.reconcile(t)
			if _, there := f.folders(t)["Work"]; there {
				t.Error("the old one is still there")
			}
		})
	}
}

// A folder that was deleted and has others inside stays as a name.
func TestAFolderThatIsOnlyANameLosesItsMail(t *testing.T) {
	f, work := withFolder(t)
	f.srv.addMailbox("Work/2026", imap.RoleNone, 501)
	seedMailboxLocked(f.srv, "Work/2026", 1, referenceNow, "Inside")
	f.reconcile(t)
	f.srv.mu.Lock()
	box := f.srv.mailbox("Work")
	box.noSelect, box.messages = true, nil
	f.srv.mu.Unlock()

	f.reconcile(t)
	if len(f.live(t, work.ID)) != 3 {
		t.Error("its mail went at once")
	}
	f.ripen(t)
	if res := f.reconcile(t); res.Repaired != 1 {
		t.Errorf("the sweep says %+v", res)
	}
	now := f.folders(t)
	if now["Work"].ID != work.ID || now["Work"].Selectable || len(f.live(t, work.ID)) != 0 {
		t.Errorf("it is %+v, with %v", now["Work"], f.live(t, work.ID))
	}
	if len(f.live(t, now["Work/2026"].ID)) != 1 {
		t.Error("the one inside lost its mail")
	}
	if res := f.reconcile(t); res.Diverged != 0 {
		t.Errorf("afterwards something is still wrong: %+v", res.Divergences)
	}
	// And it can be a folder again.
	f.srv.mu.Lock()
	box.noSelect, box.uidValidity = false, 900
	f.srv.mu.Unlock()
	seedMailboxLocked(f.srv, "Work", 2, referenceNow, "Again")
	f.reconcile(t)
	if got := f.live(t, work.ID); len(got) != 2 {
		t.Errorf("made again it has %v", fmt.Sprint(got))
	}
}
