// Package epoch notices that the store is not the one it was: restored from a
// copy, moved, or gone back in time (docs/specs/L2-exact-changes.md §6).
//
// A store that went back says of its changes and its messages things that are
// not true for a client that saw what came after. The database knows by itself
// when it was restored from a dump or recovered to a point in time (migration
// 0021, muu_store_identity). A copy of its disk it cannot know: every byte is as
// it was. For that there is an anchor outside of it, a file next to the blobs
// with the last numbers that were seen, which can only be higher than those of
// the database if the database went back.
package epoch

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
	"time"

	"github.com/GrupoNU/muu/internal/store"
)

// FileName is the anchor's name, in the directory of the blobs.
const FileName = "epoch.json"

// Every is how often the anchor is compared and written. It is also how much
// can pass between the last thing it saw and a copy being put back.
const Every = 30 * time.Second

// Store is what the guard asks of the store. *store.Store is one.
type Store interface {
	Epoch(ctx context.Context) (store.Epoch, error)
	ChangeMarks(ctx context.Context) (map[string]int64, error)
	RenewEpoch(ctx context.Context, r store.Renewal) (string, error)
}

// anchor is the content of the file.
type anchor struct {
	Epoch           string           `json:"epoch"`
	Renewals        int64            `json:"renewals"`
	AccountsCreated int64            `json:"accountsCreated"`
	Marks           map[string]int64 `json:"marks"`
	// LastID is not compared: PostgreSQL may forget in a crash an id that it gave
	// to somebody who did not get to use it. It is where a renewal goes from.
	LastID int64 `json:"lastId"`
}

// Guard compares the store with the anchor.
type Guard struct {
	store Store
	path  string
	log   *slog.Logger

	failing bool // the last write of the file failed, and it was said
}

// New builds a Guard whose anchor is in dir.
func New(st Store, dir string, log *slog.Logger) *Guard {
	return &Guard{store: st, path: filepath.Join(dir, FileName), log: log}
}

// Check compares once, renews the epoch if the store is not the one it was, and
// writes the anchor. An error is of the database: what happens to the file is
// logged, and never stops anything.
func (g *Guard) Check(ctx context.Context) error {
	seen, read := g.read()

	// The marks after the epoch: they only grow, so what is written down is
	// never higher than what the store has.
	now, err := g.store.Epoch(ctx)
	if err != nil {
		return err
	}
	marks, err := g.store.ChangeMarks(ctx)
	if err != nil {
		return err
	}
	why := ""
	if now.Moved {
		why = "the database is not the one the epoch began in: restored from a dump, recovered, or moved"
	} else if read {
		why = wentBack(seen, now, marks)
	}
	if why != "" {
		epoch, err := g.store.RenewEpoch(ctx, store.Renewal{Was: now.Epoch, Renewals: seen.Renewals, LastID: seen.LastID})
		if err != nil {
			return err
		}
		g.log.Warn("the store has a new epoch: clients will compare their copy of the mail",
			"why", why, "was", now.Epoch, "now", epoch)
		if now, err = g.store.Epoch(ctx); err != nil {
			return err
		}
	}

	want := anchor{Epoch: now.Epoch, Renewals: now.Renewals, AccountsCreated: now.AccountsCreated, Marks: marks, LastID: now.LastID}
	err = g.write(want)
	if err != nil && !g.failing {
		g.log.Warn("the epoch's anchor cannot be written; until it can, a copy of the disk that is put back "+
			"goes unnoticed unless somebody runs `muuctl epoch renew`", "path", g.path, "error", err)
	}
	g.failing = err != nil
	return nil
}

// Run checks until ctx ends. The database being away for a while is not news:
// whoever serves with it says so.
func (g *Guard) Run(ctx context.Context) {
	tick := time.NewTicker(Every)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
			if err := g.Check(ctx); err != nil && ctx.Err() == nil {
				g.log.Debug("the epoch of the store could not be checked", "error", err)
			}
		}
	}
}

// wentBack says why the store is older than the anchor, or nothing.
//
// Everything here is "the anchor knows more". An anchor that knows less is late,
// or came back with a backup, and proves nothing.
func wentBack(seen anchor, now store.Epoch, marks map[string]int64) string {
	switch {
	case seen.Renewals > now.Renewals:
		return "its epoch was renewed after this copy of the database was made"
	case seen.Epoch != now.Epoch && seen.Renewals == now.Renewals:
		// Its epoch did not come from the one of the anchor: another database
		// took the place of the one that was here. One from before there were
		// epochs, restored and migrated, looks like this and like nothing else.
		return "it is not the store that was here"
	case seen.Epoch != now.Epoch:
		return "" // renewed by hand since
	case seen.AccountsCreated > now.AccountsCreated:
		return "the database does not know of accounts that it had created"
	}
	for key, mark := range seen.Marks {
		// One that is missing is an account that was deleted.
		if have, ok := marks[key]; ok && have < mark {
			return fmt.Sprintf("the changes of account %s go up to %d, and had gone up to %d", key, have, mark)
		}
	}
	return ""
}

func (g *Guard) read() (anchor, bool) {
	raw, err := os.ReadFile(g.path)
	if err != nil {
		if !errors.Is(err, fs.ErrNotExist) {
			g.log.Warn("the epoch's anchor cannot be read", "path", g.path, "error", err)
		}
		return anchor{}, false
	}
	var a anchor
	if err := json.Unmarshal(raw, &a); err != nil || a.Epoch == "" {
		g.log.Warn("the epoch's anchor is damaged, and is written again", "path", g.path, "error", err)
		return anchor{}, false
	}
	return a, true
}

// write replaces the file at once: one cut in half would be one lost.
func (g *Guard) write(a anchor) (err error) {
	raw, err := json.Marshal(a)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(g.path), 0o750); err != nil {
		return err
	}
	f, err := os.CreateTemp(filepath.Dir(g.path), FileName+".*")
	if err != nil {
		return err
	}
	defer func() {
		if err != nil {
			_ = os.Remove(f.Name())
		}
	}()
	if _, err = f.Write(raw); err == nil {
		err = f.Sync()
	}
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		return err
	}
	return os.Rename(f.Name(), g.path)
}
