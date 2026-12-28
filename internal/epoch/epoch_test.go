package epoch

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/GrupoNU/muu/internal/store"
)

// fakeStore is a store whose disk can be put back.
type fakeStore struct {
	e       store.Epoch
	marks   map[string]int64
	renewed int
	from    int64 // the LastID of the last renewal
	err     error
}

func (f *fakeStore) Epoch(context.Context) (store.Epoch, error) { return f.e, f.err }

func (f *fakeStore) ChangeMarks(context.Context) (map[string]int64, error) {
	out := map[string]int64{}
	for k, v := range f.marks {
		out[k] = v
	}
	return out, f.err
}

func (f *fakeStore) RenewEpoch(_ context.Context, r store.Renewal) (string, error) {
	f.renewed++
	f.from = r.LastID
	f.e = store.Epoch{Epoch: f.e.Epoch + "'", Renewals: max(f.e.Renewals, r.Renewals) + 1, AccountsCreated: f.e.AccountsCreated}
	return f.e.Epoch, nil
}

func (f *fakeStore) copy() fakeStore {
	c := *f
	c.marks, _ = f.ChangeMarks(context.Background())
	return c
}

func bench(t *testing.T) (*fakeStore, *Guard, *bytes.Buffer, string) {
	t.Helper()
	st := &fakeStore{e: store.Epoch{Epoch: "a", AccountsCreated: 2}, marks: map[string]int64{"1/mail": 10, "2/mail": 5}}
	dir := filepath.Join(t.TempDir(), "blobs")
	var log bytes.Buffer
	return st, New(st, dir, slog.New(slog.NewTextHandler(&log, nil))), &log, filepath.Join(dir, FileName)
}

func check(t *testing.T, g *Guard) {
	t.Helper()
	if err := g.Check(t.Context()); err != nil {
		t.Fatal(err)
	}
}

// The table of docs/specs/L2-exact-changes.md §6.2.
func TestWhoNotices(t *testing.T) {
	for _, tc := range []struct {
		name string
		// happens between two checks. put replaces the file.
		happens func(st *fakeStore, put func(string))
		renews  bool
	}{
		{"nothing", func(*fakeStore, func(string)) {}, false},
		{"mail arrives", func(st *fakeStore, _ func(string)) { st.marks["1/mail"] = 11 }, false},
		{"an account is deleted", func(st *fakeStore, _ func(string)) { delete(st.marks, "2/mail") }, false},
		{"an account is created", func(st *fakeStore, _ func(string)) { st.marks["3/mail"] = 0; st.e.AccountsCreated++ }, false},
		{"the disk goes back", func(st *fakeStore, _ func(string)) { st.marks["2/mail"] = 4 }, true},
		{"and mail arrives in another account", func(st *fakeStore, _ func(string)) { st.marks["2/mail"], st.marks["1/mail"] = 4, 99 }, true},
		{"the disk goes back to before an account", func(st *fakeStore, _ func(string)) { delete(st.marks, "2/mail"); st.e.AccountsCreated = 1 }, true},
		{"the database is another one", func(st *fakeStore, _ func(string)) { st.e.Moved = true }, true},
		{"the disk goes back to before a renewal", func(_ *fakeStore, put func(string)) {
			put(`{"epoch":"b","renewals":3,"marks":{}}`)
		}, true},
		{"renewed by hand", func(st *fakeStore, _ func(string)) { st.e.Epoch, st.e.Renewals = "z", 1 }, false},
		{"renewed by hand after the disk went back", func(st *fakeStore, _ func(string)) {
			st.e.Epoch, st.e.Renewals, st.marks["2/mail"] = "z", 1, 1
		}, false},
		{"the file is lost", func(_ *fakeStore, put func(string)) { put("") }, false},
		{"the file is cut in half", func(_ *fakeStore, put func(string)) { put(`{"epoch":"a","marks":{"1/ma`) }, false},
		{"the file is late", func(_ *fakeStore, put func(string)) {
			put(`{"epoch":"a","accountsCreated":1,"marks":{"1/mail":3}}`)
		}, false},
		{"the file is of another store", func(_ *fakeStore, put func(string)) {
			put(`{"epoch":"other","accountsCreated":50,"marks":{"1/mail":1000}}`)
		}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			st, g, _, path := bench(t)
			check(t, g)
			tc.happens(st, func(content string) {
				if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
					t.Fatal(err)
				}
			})
			check(t, g)
			if (st.renewed > 0) != tc.renews {
				t.Errorf("renewed %d times, want it to be %v", st.renewed, tc.renews)
			}
			// Whatever it was, it is settled, and the file says what is.
			before := st.renewed
			st.e.Moved = false
			check(t, g)
			if st.renewed != before {
				t.Error("it goes on renewing")
			}
			raw, err := os.ReadFile(path) //nolint:gosec // a file of this test
			if err != nil {
				t.Fatal(err)
			}
			var a anchor
			if err := json.Unmarshal(raw, &a); err != nil || a.Epoch != st.e.Epoch || a.Renewals != st.e.Renewals {
				t.Errorf("the file says %s (%v), and the store is %+v", raw, err, st.e)
			}
		})
	}
}

// The same copy put back twice has to give two epochs.
func TestTheSameCopyTwice(t *testing.T) {
	st, g, _, _ := bench(t)
	backup := st.copy()
	for range 3 {
		st.marks["1/mail"] += 7
		check(t, g)
		renewals := st.e.Renewals
		*st = backup.copy()
		check(t, g)
		if st.e.Renewals <= renewals {
			t.Errorf("renewed %d times, and it had been %d: the next copy would not be told from this one", st.e.Renewals, renewals)
		}
	}
}

// The ids given after the copy was made are known only here.
func TestARenewalKnowsTheLastID(t *testing.T) {
	st, g, _, _ := bench(t)
	backup := st.copy()
	st.marks["1/mail"], st.e.LastID = 11, 5000
	check(t, g)
	*st = backup.copy()
	st.e.LastID = 40
	check(t, g)
	if st.renewed != 1 || st.from != 5000 {
		t.Errorf("renewed %d times, from id %d, want once and from 5000", st.renewed, st.from)
	}
}

// A file that cannot be written is said once, and the server goes on.
func TestAnAnchorThatCannotBeWritten(t *testing.T) {
	st, g, log, path := bench(t)
	if err := os.WriteFile(filepath.Dir(path), nil, 0o600); err != nil { // a file where the directory goes
		t.Fatal(err)
	}
	for range 3 {
		check(t, g)
	}
	if n := strings.Count(log.String(), "cannot be written"); n != 1 {
		t.Errorf("said %d times:\n%s", n, log)
	}
	if st.renewed != 0 {
		t.Error("renewed without a reason")
	}
	if err := os.Remove(filepath.Dir(path)); err != nil {
		t.Fatal(err)
	}
	check(t, g)
	if _, err := os.Stat(path); err != nil {
		t.Error("and it is written when it can be again:", err)
	}
}

func TestADatabaseThatIsAwayIsAnError(t *testing.T) {
	st, g, _, path := bench(t)
	st.err = errors.New("away")
	if err := g.Check(t.Context()); err == nil {
		t.Error("no error")
	}
	if _, err := os.Stat(path); err == nil {
		t.Error("the file was written with nothing to say")
	}
}
