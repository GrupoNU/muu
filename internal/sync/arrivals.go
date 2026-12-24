package sync

import (
	"context"

	"github.com/jackc/pgx/v5"

	"github.com/GrupoNU/muu/internal/store"
)

// ArrivalRecorder is told about new mail, for server push (docs/specs/L2-push.md
// §7.1, §8.1). internal/push implements it.
//
// It hears only of what an incremental pass stores. That is structural, not a
// filter of the recorder's: the initial sync, the backfill, a folder found
// later and the resync after a UIDVALIDITY change run under other phases, and
// ten thousand old messages must never look like ten thousand arrivals.
//
// The sync does not depend on it. No method may block on anything but the
// transaction it is given.
type ArrivalRecorder interface {
	// Wanted reports whether anybody would be told about this account's mail.
	// It is asked once per batch and answers from memory.
	Wanted(accountID int64) bool
	// Hold records the messages in the transaction that stores them, before
	// they have a conversation. It runs in a savepoint (store.InsertHook).
	// passSize is how many messages the pass found in the folder.
	Hold(ctx context.Context, tx pgx.Tx, mailboxID int64, messageIDs []int64, passSize int) error
	// HoldFailed is told that the mail was stored and Hold's work was not.
	HoldFailed(accountID int64, err error)
	// Ready says that messages given to Hold now have their conversation, and
	// that a muted one has been archived if it could be.
	Ready(messageIDs []int64)
}

// arrivalHooks are what the insert of one batch must also do; none, for any
// phase but the incremental one.
func (s *Syncer) arrivalHooks(phase Phase, accountID, mailboxID int64, passSize int) []store.InsertHook {
	if phase != PhaseIncremental || s.opts.Arrivals == nil || !s.opts.Arrivals.Wanted(accountID) {
		return nil
	}
	return []store.InsertHook{{
		Run: func(ctx context.Context, tx pgx.Tx, ids []int64) error {
			return s.opts.Arrivals.Hold(ctx, tx, mailboxID, ids, passSize)
		},
		Failed: func(err error) { s.opts.Arrivals.HoldFailed(accountID, err) },
	}}
}
