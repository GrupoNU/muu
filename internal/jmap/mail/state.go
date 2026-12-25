package mail

import (
	"context"
	"strconv"
	"strings"

	"github.com/GrupoNU/muu/internal/jmap"
	"github.com/GrupoNU/muu/internal/store"
)

// The state strings of the types that announce /changes
// (docs/specs/L2-exact-changes.md §3.3):
//
//	<epoch>-<seq>              everything up to change number seq was told
//	<epoch>-<seq>-<id>-<from>  between two pages: up to id inside of that number,
//	                           for a client that began at the number from
//
// For a client they are opaque (RFC 8620 §5.1), and what /get, /changes, /set,
// the event stream and push say of a type is the same string.

// place is where a client is in the changes of an epoch.
type place struct {
	store.ChangePosition
	// from is the last number after which everything had been told. Between two
	// pages it is not Seq: what changed twice moves ahead of the page it was
	// going to be in, and whether it is new to the client is a matter of where
	// the client began.
	from int64
}

// settled is the state in which everything up to seq was told.
func settled(epoch string, seq int64) string {
	return epoch + "-" + strconv.FormatInt(seq, 10)
}

// between is the state after a page that was not the last.
func between(epoch string, last store.Change, from int64) string {
	return settled(epoch, last.ChangedSeq) + "-" + strconv.FormatInt(last.ID, 10) + "-" + strconv.FormatInt(from, 10)
}

// epochOf is the epoch a state says it is of.
func epochOf(state string) string {
	epoch, _, _ := strings.Cut(state, "-")
	return epoch
}

// placeIn reads a state back. It is false for anything that is not a state of
// this epoch, and that is what an older server's states are too: a date and a
// count. Reading those as "from the beginning" would tell a client of its whole
// mailbox as new, which looks like success and is not.
func placeIn(epoch, state string) (place, bool) {
	parts := strings.Split(state, "-")
	if len(parts) != 2 && len(parts) != 4 || parts[0] != epoch {
		return place{}, false
	}
	n := make([]int64, len(parts)-1)
	for i, part := range parts[1:] {
		var err error
		if n[i], err = strconv.ParseInt(part, 10, 64); err != nil {
			return place{}, false
		}
	}
	if len(n) == 1 {
		return place{store.ChangePosition{Seq: n[0], ID: store.WholeChange}, n[0]}, true
	}
	return place{store.ChangePosition{Seq: n[0], ID: n[1]}, n[2]}, true
}

// ChangesReader feeds the /changes methods (RFC 8620 §5.2). *store.Store is one.
type ChangesReader interface {
	// ChangesSince returns what changed after a position, oldest change first,
	// and the state it leads to, both from one snapshot.
	//
	// Oldest first is what §5.2 needs: "The server MUST NOT return a record as
	// created after a response that deems it as updated or destroyed".
	ChangesSince(ctx context.Context, accountID int64, typ store.ChangeType, after store.ChangePosition, limit int) (store.ChangeFeed, error)
}

const (
	// defaultChangesLimit is how many changes a /changes call returns when the
	// client names no maxChanges. RFC 8620 §5.2: "If not given by the client,
	// the server may choose how many to return."
	//
	// 256 is a page a client can apply in one frame while being large enough
	// that a normal sync (a few new messages, a few flag updates) completes in
	// one round trip.
	defaultChangesLimit = 256

	// maxChangesCeiling caps what a client may ask for, so one call cannot be
	// made unbounded by naming a huge maxChanges. §5.2 explicitly permits the
	// server to return fewer than requested ("The server MAY choose to return
	// fewer than this value").
	maxChangesCeiling = 4096
)

// changeState renders the state of a type, from the store.
func changeState(ctx context.Context, st *store.Store, accountID int64, typ store.ChangeType) (string, error) {
	epoch, seq, err := st.ChangeState(ctx, accountID, typ)
	if err != nil {
		return "", err
	}
	return settled(epoch, seq), nil
}

// changesOf answers a /changes request but for what only its caller knows: how
// the ids of the type are written. It returns the changes with it, and the number
// the client began at, for Mailbox/changes.
func (d *Deps) changesOf(ctx context.Context, accountID int64, typ store.ChangeType, req *changesRequest,
	wire func(int64) string) (resp *changesResponse, changes []store.Change, from int64, merr *jmap.MethodError) {
	limit := defaultChangesLimit
	if req.MaxChanges != nil {
		limit = int(min(*req.MaxChanges, uint64(maxChangesCeiling))) //nolint:gosec // capped on this line
	}

	// The epoch comes with the changes, in one read, so the question is asked
	// before it is known whether the state is of this one. A state that is not
	// begins at the end, where there is nothing to read.
	given := epochOf(req.SinceState)
	since, ok := placeIn(given, req.SinceState)
	if !ok {
		since.Seq = store.WholeChange
	}
	// One more than asked for tells whether there are more.
	feed, err := d.Changes.ChangesSince(ctx, accountID, typ, since.ChangePosition, limit+1)
	if err != nil {
		return nil, nil, 0, serverFail("reading changes", err)
	}
	if !ok || given != feed.Epoch || since.Seq > feed.Now {
		// §5.2: "The client MUST invalidate its Foo cache."
		return nil, nil, 0, jmap.NewMethodError(jmap.CodeCannotCalculateChanges).
			WithDescription("the given state is not one of this store as it is now: it is of another " +
				"epoch (a restore, a move, a version from before), of another account, or not a state; fetch again")
	}

	resp = newChangesResponse(req.AccountID, req.SinceState)
	changes = feed.Changes
	resp.NewState = settled(feed.Epoch, feed.Now)
	if len(changes) > limit {
		// §5.2: "the server SHOULD generate an update to take the client to an
		// intermediate state". It is where the last one told is, even inside of
		// a transaction, because the next page has to begin there.
		changes = changes[:limit]
		resp.HasMoreChanges = true
		resp.NewState = between(feed.Epoch, changes[limit-1], since.from)
	}
	for _, c := range changes {
		switch id := wire(c.ID); {
		case c.Destroyed:
			// Also what was created since, which §5.2 allows ("MAY include it in
			// just the 'destroyed' list"), instead of leaving it out: a client
			// may have found it in a list meanwhile, and would keep it for ever.
			resp.Destroyed = append(resp.Destroyed, id)
		case c.CreatedSeq > since.from:
			resp.Created = append(resp.Created, id)
		default:
			resp.Updated = append(resp.Updated, id)
		}
	}
	return resp, changes, since.from, nil
}
