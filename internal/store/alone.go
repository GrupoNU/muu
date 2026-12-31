package store

import (
	"context"
	"fmt"
)

// # Filters without words, over a whole account
//
// "Unread", "with an attachment", "starred", "since March": a person asks for them
// without naming a folder nor a word, and the text index does not answer. The rows
// are in message_state and their order in messages, so PostgreSQL has to choose
// between two ways, and its choice is a guess:
//
//   - walk the account from the newest message, and keep those that pass. Fast when
//     many do, and the whole account when few do;
//   - take the few that pass from a partial index, and sort them. Fast when they are
//     few, and all of them, with their messages, for each page when they are many.
//
// It guesses that the flags of an account have nothing to do with the account. In one
// of 100,000 messages where nothing was ever read it took the second way: 940 ms for
// a page that the first gives in 8 (migration 0028 has the numbers). So they are counted
// first, up to a bound, in an index that has them and nothing else, and the way is
// written into the statement instead of left to be chosen.

// fewEnough is how many messages are sorted at most to give one page: 25,000 took
// 125 ms. Past it the account is walked, and what costs then is how much there is
// before the first that passes: 25,000 unread that are the oldest of 200,000 took
// 940 ms that way, which is why the bound is not lower.
const fewEnough = 50_000

// brief is the time a page over a whole account may take without words to search for,
// counting included: Store.patience. These run on the pool that everything else waits
// for. Past it PostgreSQL is told to stop, and the caller gets
// context.DeadlineExceeded, which a client hears as serverUnavailable: try again.
func (s *Store) brief(ctx context.Context) (context.Context, context.CancelFunc) {
	return context.WithTimeout(ctx, s.patience)
}

// The two sources of a list of this kind. `$1` is the account in every statement of
// this package. OFFSET 0 keeps PostgreSQL from taking them apart: it is a way of its
// own to say that this part is computed as written.
const (
	joinedSource = `messages m
		  JOIN message_state ms ON ms.message_id = m.id`
	walkSource = `messages m
		  CROSS JOIN LATERAL (SELECT * FROM message_state s WHERE s.message_id = m.id OFFSET 0) ms`
	fewSource = `(SELECT * FROM message_state s
		         WHERE s.account_id = $1 AND s.deleted_at IS NULL AND %s OFFSET 0) ms
		  JOIN messages m ON m.id = ms.message_id`
)

// The flags with a partial index, as migrations 0002 and 0028 spell them: an index of
// this kind only serves a query that repeats its condition.
const (
	unreadIndexed  = "(s.flags & 1) = 0"
	flaggedIndexed = "(s.flags & 4) = 4"
)

// aloneSource writes the FROM of an account-wide list that has filters and no words.
// Without any that this file is about, it is the join every other list has.
func (s *Store) aloneSource(ctx context.Context, accountID int64, unread bool, dated bool, n Narrowing) (string, error) {
	flagged := n.FlagsAll.Has(FlagFlagged)
	for _, one := range []struct {
		asked     bool
		condition string
	}{{flagged, flaggedIndexed}, {unread, unreadIndexed}} {
		if !one.asked {
			continue
		}
		var found int
		err := s.pool.QueryRow(ctx, `
			SELECT count(*) FROM (
			  SELECT 1 FROM message_state s
			   WHERE s.account_id = $1 AND s.deleted_at IS NULL AND `+one.condition+`
			   LIMIT $2) few`, accountID, fewEnough+1).Scan(&found)
		if err != nil {
			return "", fmt.Errorf("counting what a filter finds: %w", err)
		}
		if found <= fewEnough {
			return fmt.Sprintf(fewSource, one.condition), nil
		}
	}
	if unread || flagged || dated || n.HasAttachment != nil {
		return walkSource, nil
	}
	return joinedSource, nil
}
