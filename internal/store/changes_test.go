package store_test

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgconn"

	"github.com/GrupoNU/muu/internal/store"
)

// The numbers of the changes and the epoch, against PostgreSQL. What a client
// makes of them is in internal/jmap/mail (exact_changes_test.go).

// A page of changes comes out of the index, however many messages there are.
// The filter that names it is the kind of thing somebody tidies away.
func TestChangesComeFromTheirIndex(t *testing.T) {
	s := freshStore(t)
	ctx := t.Context()
	acct := newAccount(t, s)
	mbox := seedMailbox(t, s, acct.ID, "INBOX", store.RoleInbox)
	ids := insertN(t, s, acct.ID, mbox.ID, 2000, "changed")
	for _, id := range ids[:3] {
		if err := s.UpdateFlags(ctx, []store.FlagUpdate{{MessageID: id, Flags: store.FlagSeen}}); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := s.Pool().Exec(ctx, `ANALYZE message_state`); err != nil {
		t.Fatal(err)
	}
	_, now, err := s.ChangeState(ctx, acct.ID, store.EmailChanges)
	if err != nil {
		t.Fatal(err)
	}
	rows, err := s.Pool().Query(ctx, `EXPLAIN `+store.ChangeFeedQuery(store.EmailChanges), acct.ID, now-3, int64(store.WholeChange), 257)
	if err != nil {
		t.Fatal(err)
	}
	var plan strings.Builder
	for rows.Next() {
		var line string
		if err := rows.Scan(&line); err != nil {
			t.Fatal(err)
		}
		plan.WriteString(line + "\n")
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(plan.String(), "message_state_changed") {
		t.Errorf("the changes are not read from message_state_changed:\n%s", plan.String())
	}
}

// Large writes are several transactions, so nobody waits for all of one.
func TestALargeWriteIsSeveral(t *testing.T) {
	s := testStore(t)
	ctx := t.Context()
	acct := newAccount(t, s)
	mbox := seedMailbox(t, s, acct.ID, "INBOX", store.RoleInbox)
	ids := insertN(t, s, acct.ID, mbox.ID, 1200, "many")
	turns := func(what func() error) int64 {
		t.Helper()
		_, before, err := s.ChangeState(ctx, acct.ID, store.EmailChanges)
		if err != nil {
			t.Fatal(err)
		}
		if err := what(); err != nil {
			t.Fatal(err)
		}
		_, after, err := s.ChangeState(ctx, acct.ID, store.EmailChanges)
		if err != nil {
			t.Fatal(err)
		}
		return after - before
	}
	updates := make([]store.FlagUpdate, len(ids))
	for i, id := range ids {
		updates[i] = store.FlagUpdate{MessageID: id, Flags: store.FlagSeen}
	}
	if n := turns(func() error { return s.UpdateFlags(ctx, updates) }); n != 3 {
		t.Errorf("1200 flags took %d turns, want 3", n)
	}
	if n := turns(func() error { _, err := s.TombstoneMailbox(ctx, mbox.ID); return err }); n != 3 {
		t.Errorf("emptying a folder of 1200 took %d turns, want 3", n)
	}
	if n := countRows(t, s, "message_state", acct.ID); n != 1200 {
		t.Errorf("%d marks stay, want the 1200", n)
	}
}

// There is no foreign key any more, and the promise is the same.
func TestNoMessageEntersAFolderThatIsNotThere(t *testing.T) {
	s := testStore(t)
	ctx := t.Context()
	acct := newAccount(t, s)
	mbox := seedMailbox(t, s, acct.ID, "INBOX", store.RoleInbox)
	gone := seedMailbox(t, s, acct.ID, "Gone", store.RoleNone)
	ids := insertN(t, s, acct.ID, mbox.ID, 1, "homeless")
	if err := s.DeleteMailbox(ctx, gone.ID); err != nil {
		t.Fatal(err)
	}
	if err := s.MoveMessages(ctx, ids, gone.ID, 1, []int64{1}); err == nil {
		t.Error("a message was moved into a folder that is not there")
	}
	hash := seedBlob(t, s, "homeless")
	if _, err := s.InsertMessages(ctx, []store.NewMessage{{
		Message: store.Message{AccountID: acct.ID, RawSHA256: hash, Date: time.Now()},
		State:   store.MessageState{AccountID: acct.ID, MailboxID: gone.ID, UID: 9, UIDValidity: 1},
	}}); err == nil {
		t.Error("a message was stored in a folder that is not there")
	}
}

// An account goes with everything, also what outlives its folders.
func TestAnAccountLeavesNothing(t *testing.T) {
	s := testStore(t)
	ctx := t.Context()
	acct := newAccount(t, s)
	mbox := seedMailbox(t, s, acct.ID, "INBOX", store.RoleInbox)
	other := seedMailbox(t, s, acct.ID, "Other", store.RoleNone)
	insertN(t, s, acct.ID, mbox.ID, 3, "a")
	insertN(t, s, acct.ID, other.ID, 3, "b")
	if err := s.DeleteMailbox(ctx, other.ID); err != nil {
		t.Fatal(err)
	}
	if err := s.DeleteAccount(ctx, acct.ID, time.Now()); err != nil {
		t.Fatal(err)
	}
	for _, table := range []string{"messages", "message_state", "mailboxes", "change_counters", "mailbox_changes", "thread_changes"} {
		if n := countRows(t, s, table, acct.ID); n != 0 {
			t.Errorf("%s keeps %d rows of an account that was deleted", table, n)
		}
	}
}

// Deleting an account locks it and then all it has; whoever writes to it has to
// take them in the same order, or the two wait for each other.
func TestDeletingAnAccountMeetsItsWriters(t *testing.T) {
	s := testStore(t)
	ctx := t.Context()
	for round := range 15 {
		acct := newAccount(t, s)
		mbox := seedMailbox(t, s, acct.ID, "INBOX", store.RoleInbox)
		ids := insertN(t, s, acct.ID, mbox.ID, 20, fmt.Sprint("d", round))
		var writers sync.WaitGroup
		for what, write := range map[string]func(i int) error{
			"a folder": func(i int) error {
				_, err := s.UpsertMailbox(ctx, store.Mailbox{AccountID: acct.ID, Name: fmt.Sprint("f", i), Selectable: true})
				return err
			},
			"a flag": func(i int) error {
				return s.UpdateFlags(ctx, []store.FlagUpdate{{MessageID: ids[i%20], Flags: store.Flags(i % 2)}})
			},
			"the preferences": func(int) error { _, err := s.PutPrefs(ctx, acct.ID, store.DefaultPrefs()); return err },
			"a submission": func(i int) error {
				_, err := s.EnqueueSendIntent(ctx, acct.ID, ids[i%20], fmt.Sprint(i, "@example.com"), nil, time.Now())
				return err
			},
		} {
			writers.Add(1)
			go func() {
				defer writers.Done()
				for i := range 300 {
					err := write(i)
					var pg *pgconn.PgError
					if errors.As(err, &pg) && pg.Code == "40P01" {
						t.Errorf("%s waited for the delete, and the delete for it", what)
					}
					if err != nil {
						return // the account is gone
					}
				}
			}()
		}
		time.Sleep(time.Duration(round) * time.Millisecond)
		if err := s.DeleteAccount(ctx, acct.ID, time.Now()); err != nil {
			t.Errorf("deleting: %v", err)
		}
		writers.Wait()
	}
}

// A-5. After a renewal, and after another of the same copy, no id is one that
// was given before; and those of what is there do not change.
func TestNoIDIsGivenTwice(t *testing.T) {
	s := freshStore(t)
	ctx := t.Context()
	given := map[int64]bool{}
	acct := newAccount(t, s)
	arrive := func(n int) {
		t.Helper()
		// A folder each time: insertN numbers them from 1.
		tag := fmt.Sprint("m", len(given))
		mbox := seedMailbox(t, s, acct.ID, tag, store.RoleNone)
		for _, id := range insertN(t, s, acct.ID, mbox.ID, n, tag) {
			if given[id] {
				t.Fatalf("id %d was given twice", id)
			}
			if id <= 0 || id >= 1<<53 {
				t.Fatalf("id %d is not a number of JavaScript", id)
			}
			given[id] = true
		}
	}
	arrive(5)

	var copied int64 // where the counter was when the copy of the disk was made
	if err := s.Pool().QueryRow(ctx, `SELECT last_value FROM messages_id_seq`).Scan(&copied); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		arrive(50) // lost
		if _, err := s.Pool().Exec(ctx, `SELECT setval('messages_id_seq', $1)`, copied); err != nil {
			t.Fatal(err)
		}
		time.Sleep(1100 * time.Millisecond) // the clock counts seconds
		was, err := s.EpochID(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := s.RenewEpoch(ctx, store.Renewal{Was: was}); err != nil {
			t.Fatal(err)
		}
		arrive(5)
	}
}

// The clock of the machine that restores may be behind the one that gave the ids
// (a day, here). What was written down outside of the database is what tells.
func TestNoIDIsGivenTwiceWithTheClockBehind(t *testing.T) {
	s := freshStore(t)
	ctx := t.Context()
	acct := newAccount(t, s)
	give := func(tag string) int64 {
		t.Helper()
		return insertN(t, s, acct.ID, seedMailbox(t, s, acct.ID, tag, store.RoleNone).ID, 1, tag)[0]
	}
	if _, err := s.Pool().Exec(ctx, `SELECT setval(c, (extract(epoch FROM now())::bigint + 86400) << 20) FROM muu_id_counters() c`); err != nil {
		t.Fatal(err)
	}
	copied := give("in the copy")
	// More than the margin of a renewal, which would have been enough otherwise.
	if _, err := s.Pool().Exec(ctx, `SELECT setval('messages_id_seq', $1::bigint + (5 << 20))`, copied); err != nil {
		t.Fatal(err)
	}
	lost := give("lost")
	was, err := s.Epoch(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if was.LastID < lost {
		t.Fatalf("the last id is %d, and %d was given", was.LastID, lost)
	}
	if _, err := s.Pool().Exec(ctx, `SELECT setval(c, $1) FROM muu_id_counters() c`, copied); err != nil {
		t.Fatal(err)
	}
	if _, err := s.RenewEpoch(ctx, store.Renewal{Was: was.Epoch, LastID: was.LastID}); err != nil {
		t.Fatal(err)
	}
	if next := give("after"); next <= lost || next >= 1<<53 {
		t.Errorf("after the renewal comes id %d, and %d had been given", next, lost)
	}

	// A number that cannot be one of ours does not take the ids out of JavaScript.
	if was, err = s.Epoch(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := s.RenewEpoch(ctx, store.Renewal{Was: was.Epoch, LastID: 1 << 62}); err != nil {
		t.Fatal(err)
	}
	if next := give("damaged file"); next >= 1<<53 {
		t.Errorf("a damaged file moved the ids to %d", next)
	}
}

// Two that notice at once renew once.
func TestRenewingIsDoneOnce(t *testing.T) {
	s := freshStore(t)
	ctx := t.Context()
	was, err := s.Epoch(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if was.Moved || len(was.Epoch) != 12 {
		t.Fatalf("a new store says %+v", was)
	}
	first, err := s.RenewEpoch(ctx, store.Renewal{Was: was.Epoch, Renewals: 7})
	if err != nil {
		t.Fatal(err)
	}
	second, err := s.RenewEpoch(ctx, store.Renewal{Was: was.Epoch, Renewals: 7})
	if err != nil {
		t.Fatal(err)
	}
	now, err := s.Epoch(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if first == was.Epoch || second != first || now.Epoch != first || now.Renewals != 8 {
		t.Errorf("%s, then %s and %s; now %+v", was.Epoch, first, second, now)
	}
}

// A database that is a copy of another knows that it is not the one.
func TestACopyOfTheDatabaseKnows(t *testing.T) {
	dsn := freshDatabase(t)
	original := storeOn(t, dsn)
	was, err := original.Epoch(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	original.Close()

	u, err := url.Parse(dsn)
	if err != nil {
		t.Fatal(err)
	}
	name := strings.TrimPrefix(u.Path, "/")
	admin := openTestDB(t)
	if _, err := admin.ExecContext(t.Context(), `CREATE DATABASE `+name+`_copy TEMPLATE `+name); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_, _ = admin.ExecContext(context.Background(), `DROP DATABASE IF EXISTS `+name+`_copy WITH (FORCE)`)
	})
	u.Path += "_copy"
	restored := storeOn(t, u.String())
	now, err := restored.Epoch(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	if !now.Moved || now.Epoch != was.Epoch {
		t.Errorf("the copy says %+v of an epoch that was %s", now, was.Epoch)
	}
	if _, err := restored.RenewEpoch(t.Context(), store.Renewal{Was: now.Epoch}); err != nil {
		t.Fatal(err)
	}
	if now, err = restored.Epoch(t.Context()); err != nil || now.Moved || now.Epoch == was.Epoch {
		t.Errorf("after renewing it says %+v, %v", now, err)
	}
}

// Several flags are one statement. Each message keeps its own keywords, and the
// last word on one that comes twice is the one that counts.
func TestFlagsAreWrittenTogether(t *testing.T) {
	s := testStore(t)
	ctx := t.Context()
	acct := newAccount(t, s)
	mbox := seedMailbox(t, s, acct.ID, "INBOX", store.RoleInbox)
	ids := insertN(t, s, acct.ID, mbox.ID, 4, "together")
	odd := []string{`a"b`, `back\slash`, "ñandú, {coma}", "NULL"}
	if err := s.UpdateFlags(ctx, []store.FlagUpdate{
		{MessageID: ids[0], Flags: store.FlagSeen, Keywords: []string{"first"}, ModSeqSeen: 1},
		{MessageID: ids[1], Flags: store.FlagFlagged, Keywords: odd, ModSeqSeen: 2},
		{MessageID: ids[2], Flags: store.FlagSeen | store.FlagFlagged, ModSeqSeen: 3},
		{MessageID: ids[0], Flags: store.FlagAnswered, Keywords: []string{"last", "word"}, ModSeqSeen: 4},
		{MessageID: 1, Flags: store.FlagSeen}, // nobody's
	}); err != nil {
		t.Fatal(err)
	}
	for i, want := range []store.FlagUpdate{
		{Flags: store.FlagAnswered, Keywords: []string{"last", "word"}, ModSeqSeen: 4},
		{Flags: store.FlagFlagged, Keywords: odd, ModSeqSeen: 2},
		{Flags: store.FlagSeen | store.FlagFlagged, Keywords: []string{}, ModSeqSeen: 3},
		{Keywords: []string{}, ModSeqSeen: 3}, // as insertN left it
	} {
		got, err := s.GetMessageState(ctx, ids[i])
		if err != nil {
			t.Fatal(err)
		}
		if got.Flags != want.Flags || !slices.Equal(got.Keywords, want.Keywords) || got.ModSeqSeen != want.ModSeqSeen {
			t.Errorf("message %d has %v %q %d, want %v %q %d", i, got.Flags, got.Keywords, got.ModSeqSeen, want.Flags, want.Keywords, want.ModSeqSeen)
		}
	}
}
