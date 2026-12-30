package sync

import (
	"testing"

	"github.com/GrupoNU/muu/internal/imap"
	"github.com/GrupoNU/muu/internal/store"
)

// The store has one folder of each role, and the server may say something else.
// None of it may keep the account from being read.
func TestARoleBelongsToOneFolder(t *testing.T) {
	env := newSyncedEnv(t, 1)
	holder := func() string {
		t.Helper()
		if _, err := env.syncer.discover(t.Context(), env.account, env.logger); err != nil {
			t.Fatalf("the account cannot be read: %v", err)
		}
		mb, err := env.store.GetMailboxByRole(t.Context(), env.account.ID, store.RoleTrash)
		if err != nil {
			t.Fatal(err)
		}
		return mb.Name
	}
	env.srv.addMailbox("Trash", imap.RoleTrash, 7)
	env.srv.addMailbox("Deleted Items", imap.RoleTrash, 8)
	if got := holder(); got != "Trash" {
		t.Errorf("of two, %q is the one", got)
	}
	// The other one first: it does not go from one to the other with each LIST.
	boxes := env.srv.mailboxes
	boxes[1], boxes[2] = boxes[2], boxes[1]
	if got := holder(); got != "Trash" {
		t.Errorf("listed the other way round, %q is the one", got)
	}
	env.srv.mailbox("Trash").role = imap.RoleNone
	if got := holder(); got != "Deleted Items" {
		t.Errorf("when the server takes it away from one, %q is the one", got)
	}
	// Deleted by another program, and made again under another name.
	env.srv.mailbox("Deleted Items").role = imap.RoleNone
	env.srv.addMailbox("Papelera", imap.RoleTrash, 9)
	if got := holder(); got != "Papelera" {
		t.Errorf("when a new folder has it, %q is the one", got)
	}
}
