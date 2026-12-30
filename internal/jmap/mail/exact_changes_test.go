package mail_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math/rand/v2"
	"os"
	"reflect"
	"slices"
	"strconv"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/GrupoNU/muu/internal/jmap"
	"github.com/GrupoNU/muu/internal/jmap/mail"
	"github.com/GrupoNU/muu/internal/store"
)

// The property of docs/specs/L2-exact-changes.md §1, over a real PostgreSQL:
//
//	A client that follows newState hears of every committed change, whatever the
//	transactions do and whatever the size of its pages.
//
// It is checked as a client lives it. Several of them copy the account while
// others write to it, each asks /changes again and again from the last newState
// with pages of random size, and fetches the ids it hears of and nothing else.
// When the writers are done, every copy has to be the account.
//
// The seed is in the log; MUU_TEST_SEED repeats a run.

// noWriter is a write path nobody walks: the registrar asks for one.
type noWriter struct{ mail.EmailWriter }

var followedTypes = []string{"Email", "Mailbox", "Thread", "EmailSubmission", "Identity", "Prefs"}

// follower speaks to the server for one account, from any goroutine.
type follower struct {
	f      *fixture
	engine *jmap.Engine
}

func newFollower(t *testing.T, f *fixture) *follower {
	t.Helper()
	submissions, err := mail.NewSubmissionAdapter(f.store, nil)
	if err != nil {
		t.Fatal(err)
	}
	f.deps.Submissions = submissions
	f.deps.Writer = noWriter{}
	registry := jmap.NewRegistry()
	mail.RegisterGetMethods(registry, f.deps)
	mail.RegisterQueryMethods(registry, f.deps)
	mail.RegisterSubmissionMethods(registry, f.deps)
	mail.RegisterPrefsMethods(registry, f.deps)
	return &follower{f: f, engine: jmap.NewEngine(registry, jmap.DefaultLimits(),
		[]string{jmap.CapCore, jmap.CapMail, jmap.CapSubmission, jmap.CapPrefs}, nil)}
}

func (c *follower) call(method string, args map[string]any) (map[string]any, error) {
	args["accountId"] = c.f.accountID()
	body, err := json.Marshal(map[string]any{
		"using":       []string{jmap.CapCore, jmap.CapMail, jmap.CapSubmission, jmap.CapPrefs},
		"methodCalls": []any{[]any{method, args, "c"}},
	})
	if err != nil {
		return nil, err
	}
	resp, rerr := c.engine.Process(c.f.callerCtx(), body, "s")
	if rerr != nil {
		return nil, fmt.Errorf("%s: %w", method, rerr)
	}
	var out map[string]any
	if err := json.Unmarshal(resp.MethodResponses[0].Args, &out); err != nil {
		return nil, err
	}
	if resp.MethodResponses[0].Name == "error" {
		return nil, fmt.Errorf("%s: %s", method, resp.MethodResponses[0].Args)
	}
	return out, nil
}

// everyID lists the ids an account has of a type. JMAP has no such question for
// threads and emails, so the test asks the tables.
func (c *follower) everyID(ctx context.Context, typ string) ([]string, error) {
	var q string
	encode := mail.EncodeEmailID
	switch typ {
	case "Email":
		q = `SELECT message_id FROM message_state WHERE account_id = $1`
	case "Thread":
		q, encode = `SELECT DISTINCT thread_id FROM messages WHERE account_id = $1`, mail.EncodeThreadID
	case "Mailbox":
		q, encode = `SELECT id FROM mailboxes WHERE account_id = $1`, mail.EncodeMailboxID
	case "EmailSubmission":
		q, encode = `SELECT id FROM intents WHERE account_id = $1 AND kind = 'send'`, mail.EncodeSubmissionID
	default:
		return nil, nil // null: all of them
	}
	rows, err := c.f.store.Pool().Query(ctx, q, c.f.account.ID)
	if err != nil {
		return nil, err
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[int64])
	out := make([]string, 0, len(ids))
	for _, id := range ids {
		out = append(out, encode(id))
	}
	return out, err
}

// fetch puts what the server says of ids into copied. nil asks for everything.
func (c *follower) fetch(typ string, ids []string, copied map[string]any) (string, error) {
	args := map[string]any{"ids": ids}
	if ids == nil {
		args["ids"] = nil
	}
	if typ == "Email" {
		args["properties"] = []string{"id", "threadId", "mailboxIds", "keywords", "blobId"}
	}
	got, err := c.call(typ+"/get", args)
	if err != nil {
		return "", err
	}
	for _, id := range ids {
		delete(copied, id)
	}
	list, _ := got["list"].([]any)
	for _, o := range list {
		obj, _ := o.(map[string]any)
		if id, ok := obj["id"].(string); ok && (typ != "Thread" || !emptyThread(obj)) {
			copied[id] = obj
		}
	}
	state, _ := got["state"].(string)
	return state, nil
}

func emptyThread(obj map[string]any) bool {
	ids, _ := obj["emailIds"].([]any)
	return len(ids) == 0
}

// replica is one client's copy of the account and where it is in it.
type replica struct {
	c      *follower
	rng    *rand.Rand
	states map[string]string
	copied map[string]map[string]any

	tooMany error // the last page larger than what was asked for
}

// start copies the account, state first, while others write to it.
func (r *replica) start(ctx context.Context) error {
	r.states, r.copied = map[string]string{}, map[string]map[string]any{}
	for _, typ := range followedTypes {
		r.copied[typ] = map[string]any{}
		none := []string{}
		if typ == "Identity" || typ == "Prefs" {
			none = nil
		}
		state, err := r.c.fetch(typ, none, r.copied[typ])
		if err != nil {
			return err
		}
		r.states[typ] = state
		ids, err := r.c.everyID(ctx, typ)
		if err != nil {
			return err
		}
		if _, err := r.c.fetch(typ, ids, r.copied[typ]); err != nil {
			return err
		}
	}
	return nil
}

// follow asks for what changed, page after page, until there is no more.
func (r *replica) follow(typ string) error {
	for range 10000 {
		most := []int{1, 2, 3, 7, 50, 500}[r.rng.IntN(6)]
		got, err := r.c.call(typ+"/changes", map[string]any{"sinceState": r.states[typ], "maxChanges": most})
		if err != nil {
			return err
		}
		var again []string
		heard := 0
		for _, kind := range []string{"created", "updated", "destroyed"} {
			ids, _ := got[kind].([]any)
			heard += len(ids)
			for _, id := range ids {
				s, _ := id.(string)
				if kind == "destroyed" {
					delete(r.copied[typ], s)
				} else {
					again = append(again, s)
				}
			}
		}
		if heard > most {
			r.tooMany = fmt.Errorf("%s/changes told of %d, at most %d were asked for", typ, heard, most)
		}
		if len(again) > 0 {
			if _, err := r.c.fetch(typ, again, r.copied[typ]); err != nil {
				return err
			}
		}
		next, _ := got["newState"].(string)
		if got["hasMoreChanges"] != true {
			r.states[typ] = next
			return nil
		}
		if next == r.states[typ] {
			return fmt.Errorf("%s/changes says there is more and does not advance", typ)
		}
		r.states[typ] = next
	}
	return fmt.Errorf("%s/changes never ends", typ)
}

// writer does to the account what the sync engine, other clients and the outbox
// do, in transactions that overlap.
type writer struct {
	f   *fixture
	rng *rand.Rand
	uid int64
}

func (w *writer) some(ctx context.Context, q string, n int) []int64 {
	rows, err := w.f.store.Pool().Query(ctx, q+` ORDER BY random() LIMIT $2`, w.f.account.ID, n)
	if err != nil {
		return nil
	}
	ids, _ := pgx.CollectRows(rows, pgx.RowTo[int64])
	return ids
}

const (
	liveMail    = `SELECT message_id FROM message_state WHERE account_id = $1 AND deleted_at IS NULL`
	someFolder  = `SELECT id FROM mailboxes WHERE account_id = $1 AND selectable`
	ownFolder   = `SELECT id FROM mailboxes WHERE account_id = $1 AND role IS NULL`
	someSending = `SELECT id FROM intents WHERE account_id = $1 AND kind = 'send'`
)

func (w *writer) step(ctx context.Context) error {
	st := w.f.store
	switch w.rng.IntN(13) {
	case 0, 1: // another client marks a selection
		var up []store.FlagUpdate
		ids := w.some(ctx, liveMail, 1+w.rng.IntN(12))
		slices.Sort(ids)
		for _, id := range ids {
			up = append(up, store.FlagUpdate{MessageID: id, Flags: store.Flags(w.rng.IntN(4))})
		}
		return st.UpdateFlags(ctx, up)
	case 2: // a move
		to := w.some(ctx, someFolder, 1)
		ids := w.some(ctx, liveMail, 1+w.rng.IntN(4))
		if len(to) == 0 {
			return nil
		}
		slices.Sort(ids)
		uids := make([]int64, len(ids))
		for i := range uids {
			uids[i] = w.nextUID()
		}
		// Sometimes the watcher has stored one of them there already.
		if w.rng.IntN(2) == 0 && len(ids) > 0 {
			if there, err := w.arrive(ctx, to[0], 1); err != nil {
				return err
			} else if s, err := st.GetMessageState(ctx, there[0]); err == nil && s.MailboxID == to[0] {
				uids[0] = s.UID
			}
		}
		return st.MoveMessages(ctx, ids, to[0], 1, uids)
	case 3: // an expunge, and sometimes it was a move after all
		if dead := w.some(ctx, `SELECT message_id FROM message_state WHERE account_id = $1 AND deleted_at IS NOT NULL`, 1); len(dead) > 0 && w.rng.IntN(4) == 0 {
			to := w.some(ctx, someFolder, 1)
			if len(to) == 0 {
				return nil
			}
			return st.MoveMessages(ctx, dead, to[0], 1, []int64{w.nextUID()})
		}
		for _, id := range w.some(ctx, liveMail, 1+w.rng.IntN(2)) {
			s, err := st.GetMessageState(ctx, id)
			if err != nil {
				return err
			}
			if err := st.MarkDeleted(ctx, s.MailboxID, s.UIDValidity, []int64{s.UID}); err != nil {
				return err
			}
		}
		return nil
	case 4, 5, 6: // new mail, that answers old mail, or a parent that comes late
		return w.deliver(ctx, 1+w.rng.IntN(6))
	case 7: // a transaction that takes its time, and may be undone
		ids := w.some(ctx, liveMail, 1)
		if len(ids) == 0 {
			return nil
		}
		tx, err := st.Pool().Begin(ctx)
		if err != nil {
			return err
		}
		defer func() { _ = tx.Rollback(ctx) }()
		if _, err := tx.Exec(ctx, `UPDATE message_state SET flags = flags # 8, updated_at = now() WHERE message_id = $1`, ids[0]); err != nil {
			return err
		}
		time.Sleep(time.Duration(w.rng.IntN(15)) * time.Millisecond)
		if w.rng.IntN(4) == 0 {
			return nil
		}
		return tx.Commit(ctx)
	case 8: // a folder more, or another name
		name := fmt.Sprintf("f%d", w.rng.IntN(1_000_000))
		if own := w.some(ctx, ownFolder, 1); len(own) > 0 && w.rng.IntN(2) == 0 {
			_, err := st.RenameMailbox(ctx, w.f.account.ID, own[0], name)
			return err
		}
		_, err := st.UpsertMailbox(ctx, store.Mailbox{AccountID: w.f.account.ID, Name: name, Subscribed: true, Selectable: true})
		return err
	case 9: // a folder less
		own := w.some(ctx, ownFolder, 1)
		if len(own) == 0 {
			return nil
		}
		if _, err := st.TombstoneMailbox(ctx, own[0]); err != nil {
			return err
		}
		return st.DeleteMailbox(ctx, own[0])
	case 10: // the outbox
		ids := w.some(ctx, liveMail, 1)
		if len(ids) > 0 && w.rng.IntN(2) == 0 {
			_, err := st.EnqueueSendIntent(ctx, w.f.account.ID, ids[0], fmt.Sprintf("%d@example.com", w.nextUID()), nil, time.Now().Add(-time.Second))
			return err
		}
		if w.rng.IntN(2) == 0 {
			_, err := st.ClaimDueSendIntents(ctx, w.f.account.ID, 3)
			return err
		}
		sending := w.some(ctx, someSending, 1)
		if len(sending) == 0 {
			return nil
		}
		if w.rng.IntN(2) == 0 {
			return st.MarkSendIntentAppended(ctx, sending[0])
		}
		_, err := st.DestroySendIntent(ctx, w.f.account.ID, sending[0])
		return err
	case 11:
		id, err := st.DefaultIdentity(ctx, w.f.account.ID)
		if err != nil {
			return err
		}
		name := strconv.Itoa(w.rng.IntN(1000))
		_, err = st.UpdateIdentity(ctx, w.f.account.ID, id.ID, store.IdentityUpdate{Name: &name})
		return err
	default:
		rec, err := st.GetPrefs(ctx, w.f.account.ID)
		if err != nil {
			return err
		}
		rec.Prefs.UndoSendSeconds = []int{5, 10, 20, 30}[w.rng.IntN(4)]
		_, err = st.PutPrefs(ctx, w.f.account.ID, rec.Prefs)
		return err
	}
}

func (w *writer) nextUID() int64 { w.uid++; return w.uid }

func (w *writer) deliver(ctx context.Context, n int) error {
	to := w.some(ctx, someFolder, 1)
	if len(to) == 0 {
		return nil
	}
	_, err := w.arrive(ctx, to[0], n)
	return err
}

func (w *writer) arrive(ctx context.Context, to int64, n int) ([]int64, error) {
	msgs := make([]store.NewMessage, n)
	candidates := make([]store.ThreadCandidate, n)
	for i := range msgs {
		// A small world of Message-IDs: most mail has relatives, before or after it.
		self, parent := w.rng.IntN(400), w.rng.IntN(400)
		candidates[i] = store.ThreadCandidate{
			MessageID:  fmt.Sprintf("%d.%d@example.com", self, w.f.account.ID),
			References: []string{fmt.Sprintf("%d.%d@example.com", parent, w.f.account.ID)},
		}
		msgs[i] = store.NewMessage{
			Message: store.Message{
				AccountID: w.f.account.ID, RawSHA256: w.f.sharedBlob, RawSize: 1, Date: time.Now(),
				MessageID: candidates[i].MessageID, ReferencesIDs: candidates[i].References, Subject: "s",
			},
			State: store.MessageState{AccountID: w.f.account.ID, MailboxID: to, UID: w.nextUID(), UIDValidity: 1},
		}
	}
	ids, err := w.f.store.InsertMessages(ctx, msgs)
	if err != nil {
		return nil, err
	}
	_, err = w.f.store.AssignThreads(ctx, w.f.account.ID, ids, candidates)
	return ids, err
}

// expected is what two writers that meet may answer: the engine meets the same,
// and tries again.
func expected(err error) bool {
	var twice *store.AlreadySubmittedError
	var pg *pgconn.PgError
	if errors.As(err, &twice) {
		return true
	}
	if errors.As(err, &pg) {
		if pg.ConstraintName == "message_state_mbox_uid_key" {
			return false
		}
		return pg.Code == "40P01" || pg.Code == "23503" || pg.Code == "23505"
	}
	return errors.Is(err, store.ErrNotFound) || errors.Is(err, store.ErrSubmissionNotCancelable)
}

func TestFollowingNewStateHearsOfEveryChange(t *testing.T) {
	seed := uint64(time.Now().UnixNano())
	if s := os.Getenv("MUU_TEST_SEED"); s != "" {
		n, err := strconv.ParseUint(s, 10, 64)
		if err != nil {
			t.Fatal(err)
		}
		seed = n
	}
	rounds := 3
	if n, err := strconv.Atoi(os.Getenv("MUU_TEST_ROUNDS")); err == nil {
		rounds = n
	}
	for round := range rounds {
		s := seed + uint64(round) //nolint:gosec // a small count
		t.Run(strconv.FormatUint(s, 10), func(t *testing.T) { followOnce(t, s) })
	}
}

func followOnce(t *testing.T, seed uint64) {
	f := newFixture(t)
	server := newFollower(t, f)
	ctx := f.ctx
	f.seedShared(t)
	if _, err := f.store.EnsureDefaultIdentity(ctx, f.account.ID); err != nil {
		t.Fatal(err)
	}
	first := &writer{f: f, rng: rand.New(rand.NewPCG(seed, 0))}
	for range 8 {
		if err := first.deliver(ctx, 6); err != nil {
			t.Fatal(err)
		}
	}

	const writers, clients, steps = 6, 4, 60
	writing, stop := context.WithCancel(ctx)
	var wrote, followed sync.WaitGroup
	for i := range writers {
		wrote.Add(1)
		go func() {
			defer wrote.Done()
			w := &writer{f: f, rng: rand.New(rand.NewPCG(seed, uint64(i+1))), uid: int64(i+1) * 1_000_000}
			for range steps {
				if err := w.step(ctx); err != nil && !expected(err) {
					t.Errorf("writer: %v", err)
				}
			}
		}()
	}
	replicas := make([]*replica, clients)
	for i := range replicas {
		r := &replica{c: server, rng: rand.New(rand.NewPCG(seed, uint64(100+i)))}
		replicas[i] = r
		followed.Add(1)
		go func() {
			defer followed.Done()
			time.Sleep(time.Duration(r.rng.IntN(60)) * time.Millisecond)
			if err := r.start(ctx); err != nil {
				t.Errorf("client %d: %v", i, err)
				return
			}
			for writing.Err() == nil {
				if err := r.follow(followedTypes[r.rng.IntN(len(followedTypes))]); err != nil {
					t.Errorf("client %d: %v", i, err)
					return
				}
			}
			for _, typ := range followedTypes {
				if err := r.follow(typ); err != nil {
					t.Errorf("client %d: %v", i, err)
				}
			}
		}()
	}
	wrote.Wait()
	stop()
	followed.Wait()
	for i, r := range replicas {
		if r.tooMany != nil {
			t.Errorf("client %d: %v", i, r.tooMany)
		}
	}

	for _, typ := range followedTypes {
		ids, err := server.everyID(ctx, typ)
		if err != nil {
			t.Fatal(err)
		}
		truth := map[string]any{}
		if _, err := server.fetch(typ, ids, truth); err != nil {
			t.Fatal(err)
		}
		if len(truth) == 0 {
			t.Errorf("there is no %s to compare", typ)
		}
		for i, r := range replicas {
			missing, stale, ghosts := 0, 0, 0
			for id, want := range truth {
				if have, ok := r.copied[typ][id]; !ok {
					missing++
				} else if !reflect.DeepEqual(have, want) {
					stale++
				}
			}
			for id := range r.copied[typ] {
				if _, ok := truth[id]; !ok {
					ghosts++
				}
			}
			if missing+stale+ghosts > 0 {
				t.Errorf("client %d, %s: of %d on the server, %d missing and %d stale; %d the server does not have",
					i, typ, len(truth), missing, stale, ghosts)
			}
		}
	}
}
