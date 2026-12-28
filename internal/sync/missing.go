package sync

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"log/slog"
	"time"

	"github.com/GrupoNU/muu/internal/imap"
	"github.com/GrupoNU/muu/internal/store"
)

// Folders that another mail program deleted or renamed.
//
// A LIST says it only by what is not in it, and what is not in it may also be
// there: a mail store that is not mounted, a namespace that is configured wrong.
// So a folder goes only when
//
//   - the LIST was whole, and shows the INBOX that Muu knows (theInbox);
//   - it was missing in one of at least missingFor before;
//   - and the server says, asked for it by its name, that there is no such folder.
//
// Dovecot without its mail store says all of that: it makes an empty INBOX, and
// there is no other folder. The INBOX that it makes is another, with its own
// UIDVALIDITY, and Muu knows that one as well as soon as it read it. So a folder
// that was last seen with another INBOX waits for much longer (missingElsewhere),
// and somebody notices before.
//
// Mail in Muu is a copy, and that is what goes. What points to the folder:
//
//   - A scheduled message whose draft was in it still leaves: the message and its
//     bytes stay, marked as deleted.
//   - What sleeps and came from it wakes into the inbox (originMailbox). If the
//     folder was renamed, into the folder.
//   - A label is a keyword of each message, and goes with them.
//
// One that was renamed keeps its row, and with it the JMAP id and all its mail,
// if it can be recognized (sameFolder). Otherwise it is one folder that went and
// another that came, and the new one is downloaded.

const (
	// missingFor is how long a folder has to be missing before it goes. The
	// reconciler looks every 15 minutes, but a connection that drops and comes
	// back looks at once: two looks of the same minute are one.
	missingFor = 5 * time.Minute

	// missingElsewhere is the same when the INBOX is not the one that was there
	// with the folder: a mail store that is not mounted, or a mailbox that was
	// made again.
	missingElsewhere = 7 * 24 * time.Hour

	// sampleSize is how many messages are read to recognize a folder.
	sampleSize = 5
)

// theInbox returns the UIDVALIDITY of the INBOX, if a LIST shows the one that Muu
// knows, and 0 otherwise.
func theInbox(stored []store.Mailbox, infos []imap.MailboxInfo) int64 {
	for _, info := range infos {
		if !equalFoldASCII(info.Name, "INBOX") || !info.HasStatus {
			continue
		}
		for _, row := range stored {
			if equalFoldASCII(row.Name, "INBOX") {
				if row.UIDValidityOrZero() == uidValidityToDB(info.UIDValidity) {
					return row.UIDValidityOrZero()
				}
				return 0
			}
		}
	}
	return 0
}

// followRenames gives to each folder that is missing the new name that it has on
// the server, if there is one and it can be told. stored is brought up to date.
func (s *Syncer) followRenames(ctx context.Context, stored []store.Mailbox, infos []imap.MailboxInfo, log *slog.Logger) error {
	known := map[string]bool{}
	for _, row := range stored {
		known[row.Name] = true
	}
	listed := map[string]bool{}
	for _, info := range infos {
		listed[info.Name] = true
	}
	for _, info := range infos {
		if known[info.Name] || info.NoSelect || !info.HasStatus {
			continue
		}
		var same []int
		for i, row := range stored {
			if listed[row.Name] || row.UIDValidity == nil || uidValidityFromDB(*row.UIDValidity) != info.UIDValidity {
				continue
			}
			ok, err := s.sameFolder(ctx, row, info)
			if err != nil {
				return fmt.Errorf("comparing %q with %q: %w", row.Name, info.Name, err)
			}
			if ok {
				same = append(same, i)
			}
		}
		if len(same) != 1 {
			continue
		}
		row := &stored[same[0]]
		done, err := s.store.FollowRename(ctx, *row, info.Name)
		if err != nil {
			return err
		}
		if done {
			log.Info("a folder was renamed by another program", "mailbox_id", row.ID, "from", row.Name, "to", info.Name)
			row.Name = info.Name // so that no other can be taken for it
			s.opts.Broker.Notify(row.AccountID)
		}
	}
	return nil
}

// sameFolder tells whether the folder of row is the one that is called info.Name
// now. A server gives the same UIDVALIDITY to folders that it makes in the same
// second, so that alone does not say it: some of its messages have to have the
// same number and the same bytes. One that was deleted meanwhile says nothing.
func (s *Syncer) sameFolder(ctx context.Context, row store.Mailbox, info imap.MailboxInfo) (bool, error) {
	if row.UIDNext != nil && uidNextToDB(info.UIDNext) < *row.UIDNext {
		return false, nil
	}
	want, err := s.store.SampleOfMailbox(ctx, row, sampleSize)
	if err != nil || len(want) == 0 {
		return false, err
	}
	uids := make([]imap.UID, 0, len(want))
	for uid := range want {
		uids = append(uids, uidFromDB(uid))
	}
	seen := 0
	err = s.conns.withConn(ctx, func(c imap.Client) error {
		if _, err := c.SelectQResync(ctx, info.Name, 0, 0); err != nil {
			return err
		}
		it, err := c.FetchMessages(ctx, uids, imap.FetchSpec{Body: true})
		if err != nil {
			return err
		}
		defer func() { _ = it.Close() }()
		for {
			msg, err := it.Next()
			if err != nil {
				return err
			}
			if msg == nil {
				return it.Close()
			}
			hash, known := want[int64(msg.UID)]
			if msg.Body == nil || !known {
				continue
			}
			raw, err := readBody(msg.Body)
			if err != nil {
				return err
			}
			if sum := sha256.Sum256(raw); !bytes.Equal(sum[:], hash) {
				seen = 0
				want = nil // the rest is read, and says nothing
				continue
			}
			seen++
		}
	})
	return seen > 0, err
}

// removeMissing removes the folders that are not on the server any more, as the
// comment above says. infos is a whole LIST, and inbox the UIDVALIDITY of its INBOX.
//
// A folder can also stay as a name only, because it has others inside. The LIST
// says it (\Noselect), so nobody has to be asked, and the name stays.
func (s *Syncer) removeMissing(ctx context.Context, account store.Account, stored []store.Mailbox, infos []imap.MailboxInfo, inbox int64, log *slog.Logger) error {
	listed := map[string]imap.MailboxInfo{}
	for _, info := range infos {
		listed[info.Name] = info
	}
	missing := map[int64]store.Mailbox{}
	var ids []int64
	for _, row := range stored {
		info, there := listed[row.Name]
		if there && (!info.NoSelect || row.UIDValidity == nil) {
			continue
		}
		missing[row.ID] = row
		ids = append(ids, row.ID)
	}
	ready, err := s.store.NoteLIST(ctx, account.ID, inbox, ids, missingFor, missingElsewhere)
	if err != nil {
		return err
	}
	for _, id := range ready {
		row := missing[id]
		if _, nameOnly := listed[row.Name]; !nameOnly {
			err := s.conns.withConn(ctx, func(c imap.Client) error {
				_, err := c.StatusMailbox(ctx, row.Name)
				return err
			})
			if !errors.Is(err, imap.ErrMailboxMissing) {
				// It is there after all, or nobody can tell.
				log.Warn("a folder is not in the list of the server, which does not say that it does not exist",
					"mailbox", row.Name, "error", err)
				continue
			}
			if now, err := s.store.GetMailbox(ctx, id); errors.Is(err, store.ErrNotFound) || err == nil && now.Name != row.Name {
				continue // Muu itself deleted or renamed it meanwhile
			} else if err != nil {
				return err
			}
			n, err := s.store.TombstoneMailbox(ctx, id)
			if err != nil {
				return err
			}
			if err := s.store.DeleteMailbox(ctx, id); err != nil && !errors.Is(err, store.ErrNotFound) {
				return err
			}
			log.Info("a folder was deleted by another program", "mailbox_id", id, "mailbox", row.Name, "messages", n)
		} else {
			n, err := s.store.TombstoneMailbox(ctx, id)
			if err != nil {
				return err
			}
			// Without its counters it is not looked at again, and if a folder
			// comes back under this name it starts from nothing.
			if err := s.store.DetachMailbox(ctx, id); err != nil {
				return err
			}
			log.Info("a folder was emptied by another program, and only its name stays", "mailbox_id", id, "mailbox", row.Name, "messages", n)
		}
		s.opts.Broker.Notify(row.AccountID)
	}
	return nil
}
