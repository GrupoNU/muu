package authn

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"golang.org/x/crypto/bcrypt"

	"github.com/GrupoNU/muu/internal/mailcow"
	"github.com/GrupoNU/muu/internal/store"
)

// E2 (docs/specs/L2-device-sessions.md §5.19, §11). The secrets are drawn at
// random for each run.
var (
	theAppPassword     = rand.Text()
	theMailboxPassword = rand.Text()
	otherAppPassword   = rand.Text()
	muusOwnSecret      = rand.Text()
)

const muusOwnID = 1

var subject = Subject{AccountID: 7, Mailbox: "user@example.test"}

func bcryptHash(t *testing.T, secret string) string {
	t.Helper()
	h, err := bcrypt.GenerateFromPassword([]byte(secret), bcrypt.MinCost)
	if err != nil {
		t.Fatal(err)
	}
	return "{BLF-CRYPT}$2y$" + strings.TrimPrefix(string(h), "$2a$")
}

func ssha256Hash(secret string) string {
	sum := sha256.Sum256([]byte(secret + "salt"))
	return "{SSHA256}" + base64.StdEncoding.EncodeToString(append(sum[:], "salt"...))
}

type protocols struct{ imap, smtp, sieve, active int }

var (
	allThree = protocols{1, 1, 1, 1}
	imapOnly = protocols{1, 0, 0, 1}
)

// row decodes an app password the way the API delivers one, which is the only
// way a hash can enter it.
func row(t *testing.T, id int64, hash string, p protocols) mailcow.AppPassword {
	t.Helper()
	raw, err := json.Marshal(map[string]any{
		"id": id, "name": "phone", "mailbox": subject.Mailbox, "password": hash,
		"active": p.active, "imap_access": p.imap, "smtp_access": p.smtp, "sieve_access": p.sieve,
	})
	if err != nil {
		t.Fatal(err)
	}
	var a mailcow.AppPassword
	if err := json.Unmarshal(raw, &a); err != nil {
		t.Fatal(err)
	}
	return a
}

// fakeMailcow lists rows and, last, the app password Muu runs the mailbox on,
// as every healthy answer does. bare leaves that one out.
type fakeMailcow struct {
	mu    sync.Mutex
	rows  []mailcow.AppPassword
	own   mailcow.AppPassword
	bare  bool
	err   error
	lists int
	// hang blocks the listing until its context ends.
	hang bool
	// marker and markerErr answer GetMailbox.
	marker    string
	markerErr error
}

func (f *fakeMailcow) GetMailbox(_ context.Context, mailbox string) (mailcow.Mailbox, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	m := mailcow.Mailbox{Username: mailbox}
	m.Attributes.PasswordUpdate = mailcow.FlexText(f.marker)
	return m, f.markerErr
}

func (f *fakeMailcow) ListAppPasswords(ctx context.Context, _ string) ([]mailcow.AppPassword, error) {
	f.mu.Lock()
	f.lists++
	rows, err, hang := slices.Clone(f.rows), f.err, f.hang
	if !f.bare {
		rows = append(rows, f.own)
	}
	f.mu.Unlock()
	if hang {
		<-ctx.Done()
	}
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	return rows, err
}

func (f *fakeMailcow) set(rows ...mailcow.AppPassword) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.rows, f.err, f.bare = rows, nil, false
}

// lie makes the next answers show rows and nothing else.
func (f *fakeMailcow) lie(rows ...mailcow.AppPassword) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.rows, f.err, f.bare = rows, nil, true
}

func (f *fakeMailcow) fail(err error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.err = err
}

type fakeSeen struct {
	mu      sync.Mutex
	rows    map[string]store.SigninSeen
	readErr error
}

func newFakeSeen() *fakeSeen { return &fakeSeen{rows: map[string]store.SigninSeen{}} }

func seenKey(id int64, mac []byte) string { return fmt.Sprintf("%d/%x", id, mac) }

func (f *fakeSeen) RecordSigninSeen(_ context.Context, r store.SigninSeen) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	k := seenKey(r.AccountID, r.SecretMAC)
	r.FirstSeenAt = r.LastSeenAt
	if old, ok := f.rows[k]; ok {
		r.FirstSeenAt = old.FirstSeenAt
	}
	f.rows[k] = r
	return nil
}

func (f *fakeSeen) TouchSigninSeen(_ context.Context, id int64, mac []byte, now time.Time, unlisted bool) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	k := seenKey(id, mac)
	r, ok := f.rows[k]
	if !ok {
		return nil
	}
	r.LastSeenAt = now
	if unlisted && r.UnlistedSince == nil {
		r.UnlistedSince = &now
	}
	f.rows[k] = r
	return nil
}

// only returns the single remembered row.
func (f *fakeSeen) only(t *testing.T) store.SigninSeen {
	t.Helper()
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.rows) != 1 {
		t.Fatalf("%d remembered rows, want 1", len(f.rows))
	}
	for _, r := range f.rows {
		return r
	}
	return store.SigninSeen{}
}

type fakeOwn struct {
	mu   sync.Mutex
	cred OwnCredential
	err  error
}

func (f *fakeOwn) OwnCredential(context.Context, int64) (OwnCredential, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.cred, f.err
}

func (f *fakeSeen) LookupSigninSeen(_ context.Context, id int64, mac []byte, since time.Time) (store.SigninSeen, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.readErr != nil {
		return store.SigninSeen{}, f.readErr
	}
	r, ok := f.rows[seenKey(id, mac)]
	if !ok || r.LastSeenAt.Before(since) {
		return store.SigninSeen{}, store.ErrNotFound
	}
	return r, nil
}

func (f *fakeSeen) PurgeSigninSeen(_ context.Context, before time.Time) (int64, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var n int64
	for k, r := range f.rows {
		if r.LastSeenAt.Before(before) {
			delete(f.rows, k)
			n++
		}
	}
	return n, nil
}

type clock struct {
	mu sync.Mutex
	t  time.Time
}

func (c *clock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.t
}

func (c *clock) Advance(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.t = c.t.Add(d)
}

type fixture struct {
	c    *Classifier
	own  *fakeOwn
	mc   *fakeMailcow
	seen *fakeSeen
	clk  *clock
	logs *bytes.Buffer
}

func seenKeyBytes(b byte) []byte { return bytes.Repeat([]byte{b}, 32) }

func newFixture(t *testing.T, rows ...mailcow.AppPassword) *fixture {
	t.Helper()
	fx := &fixture{
		own:  &fakeOwn{cred: OwnCredential{ID: muusOwnID, Minted: true, Secret: muusOwnSecret}},
		mc:   &fakeMailcow{rows: rows, own: row(t, muusOwnID, ssha256Hash(muusOwnSecret), allThree)},
		seen: newFakeSeen(),
		clk:  &clock{t: time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)},
		logs: &bytes.Buffer{},
	}
	fx.c = fx.build(t, 1)
	return fx
}

// build makes a classifier over the same Mailcow and store: a restart.
func (fx *fixture) build(t *testing.T, key byte) *Classifier {
	t.Helper()
	c, err := New(Config{
		Mailcow: fx.mc, Own: fx.own, Seen: fx.seen, SeenKey: seenKeyBytes(key), now: fx.clk.Now,
		Logger: slog.New(slog.NewTextHandler(fx.logs, &slog.HandlerOptions{Level: slog.LevelDebug})),
	})
	if err != nil {
		t.Fatal(err)
	}
	return c
}

func (fx *fixture) classify(t *testing.T, secret string) Classification {
	t.Helper()
	got, err := fx.c.Classify(t.Context(), subject, secret)
	if err != nil {
		t.Fatal(err)
	}
	return got
}

// AC 1: the case table.
func TestClassify(t *testing.T) {
	t.Parallel()
	// many builds rows for a list of n, Muu's own included.
	many := func(n int, last mailcow.AppPassword) []mailcow.AppPassword {
		h := ssha256Hash("TEST-filler")
		rows := make([]mailcow.AppPassword, 0, n)
		for i := range n - 2 {
			rows = append(rows, row(t, int64(100+i), h, allThree))
		}
		return append(rows, last)
	}
	const foreign = "{SHA512-CRYPT}$6$salt$whatever"
	cases := []struct {
		name   string
		rows   []mailcow.AppPassword
		listEr error
		secret string
		want   string
		wantID int64
	}{
		{"bcrypt, all three protocols", []mailcow.AppPassword{row(t, 3, bcryptHash(t, theAppPassword), allThree)}, nil, theAppPassword, ResultAppPassword, 3},
		{"SSHA256", []mailcow.AppPassword{row(t, 4, ssha256Hash(theAppPassword), allThree)}, nil, theAppPassword, ResultAppPassword, 4},
		{"the second of two", []mailcow.AppPassword{row(t, 3, bcryptHash(t, otherAppPassword), allThree), row(t, 5, bcryptHash(t, theAppPassword), allThree)}, nil, theAppPassword, ResultAppPassword, 5},
		{"IMAP only", []mailcow.AppPassword{row(t, 3, bcryptHash(t, theAppPassword), imapOnly)}, nil, theAppPassword, ResultAppPasswordScope, 3},
		{"no Sieve", []mailcow.AppPassword{row(t, 3, bcryptHash(t, theAppPassword), protocols{1, 1, 0, 1})}, nil, theAppPassword, ResultAppPasswordScope, 3},
		{"switched off", []mailcow.AppPassword{row(t, 3, bcryptHash(t, theAppPassword), protocols{1, 1, 1, 0})}, nil, theAppPassword, ResultAppPasswordScope, 3},
		{"the mailbox password", []mailcow.AppPassword{row(t, 3, bcryptHash(t, theAppPassword), allThree)}, nil, theMailboxPassword, ResultMailboxPassword, 0},
		{"no app passwords but Muu's", nil, nil, theMailboxPassword, ResultMailboxPassword, 0},
		{"the API is down", nil, errors.New("connection refused"), theMailboxPassword, ResultUnverifiable, 0},
		{"a hash of an unknown scheme", []mailcow.AppPassword{row(t, 3, foreign, allThree)}, nil, theMailboxPassword, ResultUnverifiable, 0},
		{"a row with no hash", []mailcow.AppPassword{row(t, 3, "", allThree)}, nil, theMailboxPassword, ResultUnverifiable, 0},
		{"a match settles it whatever else is unknown", []mailcow.AppPassword{row(t, 2, foreign, allThree), row(t, 3, bcryptHash(t, theAppPassword), imapOnly)}, nil, theAppPassword, ResultAppPasswordScope, 3},
		{"exactly 50", many(50, row(t, 9, ssha256Hash(theAppPassword), imapOnly)), nil, theAppPassword, ResultAppPasswordScope, 9},
		{"50, none of them", many(50, row(t, 9, ssha256Hash(theAppPassword), imapOnly)), nil, theMailboxPassword, ResultMailboxPassword, 0},
		{"more than 50, one of the first matches", append(many(51, row(t, 9, ssha256Hash(theAppPassword), imapOnly)), row(t, 10, ssha256Hash(otherAppPassword), allThree)), nil, theAppPassword, ResultAppPasswordScope, 9},
		{"more than 50, none of the first matches", many(52, row(t, 9, ssha256Hash(theAppPassword), imapOnly)), nil, theAppPassword, ResultUnverifiable, 0},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			fx := newFixture(t, tc.rows...)
			fx.mc.err = tc.listEr
			got := fx.classify(t, tc.secret)
			if got.Result() != tc.want || got.AppPasswordID != tc.wantID {
				t.Errorf("got %+v (%s), want %s id %d", got, got.Result(), tc.want, tc.wantID)
			}
			if got.Kind == Unverifiable && got.Reason == "" {
				t.Error("unverifiable without a reason")
			}
		})
	}
}

// AC 2: a secret once identified as an app password stays one after it is
// deleted. Dovecot can go on accepting it, and it is no longer in the list that
// would give it away.
func TestRecentlySeenAppPasswordStaysClassified(t *testing.T) {
	t.Parallel()
	fx := newFixture(t, row(t, 3, bcryptHash(t, theAppPassword), allThree))
	fx.classify(t, theAppPassword)

	fx.mc.set() // deleted
	fx.clk.Advance(answerTTL)
	got := fx.classify(t, theAppPassword)
	if got.Kind != AppPassword || !got.Remembered || got.AppPasswordID != 3 {
		t.Fatalf("a deleted app password became %+v", got)
	}
	if got.Sufficient {
		t.Error("a deleted app password still grants mail")
	}
	since := fx.clk.Now()
	if r := fx.seen.only(t); r.UnlistedSince == nil || !r.UnlistedSince.Equal(since) || !r.Sufficient {
		t.Errorf("remembered %+v; want it dated as unlisted and what it could do untouched", r)
	}
	// Time alone never makes it the mailbox password: while its backend fails,
	// Dovecot answers from expired cache entries of any age. And Mailcow not
	// answering afterwards does not bring it back.
	for range 5 {
		fx.clk.Advance(24 * time.Hour)
		if got := fx.classify(t, theAppPassword); got.Kind != AppPassword || got.Sufficient {
			t.Fatalf("days later it became %+v", got)
		}
	}
	if r := fx.seen.only(t); !r.UnlistedSince.Equal(since) {
		t.Errorf("unlisted since %v, want the first time, %v", r.UnlistedSince, since)
	}
	fx.mc.fail(errors.New("connection refused"))
	fx.clk.Advance(answerTTL)
	if got := fx.classify(t, theAppPassword); got.Kind != AppPassword || got.Sufficient {
		t.Errorf("with the API down it became %+v", got)
	}
	fx.mc.set()
	// Someone else's secret is not concerned.
	if got := fx.classify(t, theMailboxPassword); got.Kind != MailboxPassword {
		t.Errorf("the mailbox password became %+v", got)
	}
}

// The memory survives a restart: nothing of it lives in the process.
func TestSeenSecretSurvivesRestart(t *testing.T) {
	t.Parallel()
	fx := newFixture(t, row(t, 3, bcryptHash(t, theAppPassword), imapOnly))
	fx.classify(t, theAppPassword)
	fx.mc.set()
	fx.c = fx.build(t, 1)
	if got := fx.classify(t, theAppPassword); got.Kind != AppPassword {
		t.Fatalf("after a restart a deleted app password became %+v", got)
	}
	// Rotating the master key forgets, as documented: it is a new memory.
	fx.c = fx.build(t, 2)
	if got := fx.classify(t, theAppPassword); got.Kind != MailboxPassword {
		t.Errorf("after a key rotation: %+v; the documented behavior is an empty memory", got)
	}
}

// Every attempt renews the memory; thirty days without one end it.
func TestSeenSecretIsRefreshedOnEveryAttempt(t *testing.T) {
	t.Parallel()
	fx := newFixture(t, row(t, 3, bcryptHash(t, theAppPassword), imapOnly))
	fx.classify(t, theAppPassword)
	fx.mc.set()
	for range 3 {
		fx.clk.Advance(DefaultSeenTTL - time.Hour)
		if got := fx.classify(t, theAppPassword); got.Kind != AppPassword {
			t.Fatalf("a renewed memory lapsed: %+v", got)
		}
	}
	fx.clk.Advance(DefaultSeenTTL + time.Second)
	if got := fx.classify(t, theAppPassword); got.Kind != MailboxPassword {
		t.Errorf("an expired memory still applies: %+v", got)
	}
	if len(fx.seen.rows) != 1 {
		t.Fatalf("%d rows", len(fx.seen.rows))
	}
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan struct{})
	go func() { fx.c.Run(ctx); close(done) }()
	defer func() { cancel(); <-done }()
	for range 200 {
		fx.seen.mu.Lock()
		n := len(fx.seen.rows)
		fx.seen.mu.Unlock()
		if n == 0 {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Error("the expired row was not purged")
}

// While Mailcow does not answer, a known app password keeps what it was last
// known to carry: a mailbox with 2FA has no other way in.
func TestKnownAppPasswordWhileTheAPIIsDown(t *testing.T) {
	t.Parallel()
	fx := newFixture(t,
		row(t, 3, bcryptHash(t, theAppPassword), allThree), row(t, 4, bcryptHash(t, otherAppPassword), imapOnly))
	fx.classify(t, theAppPassword)
	fx.classify(t, otherAppPassword)
	fx.mc.fail(errors.New("connection refused"))
	fx.clk.Advance(answerTTL)
	if got := fx.classify(t, theAppPassword); !got.Sufficient || !got.Remembered {
		t.Errorf("all three protocols: %+v", got)
	}
	if got := fx.classify(t, otherAppPassword); got.Kind != AppPassword || got.Sufficient {
		t.Errorf("IMAP only: %+v", got)
	}
}

// A memory that cannot be read cannot be read as "never seen".
func TestUnreadableMemoryIsUnverifiable(t *testing.T) {
	t.Parallel()
	fx := newFixture(t)
	fx.seen.readErr = errors.New("pg: connection reset")
	if got := fx.classify(t, theAppPassword); got.Kind != Unverifiable {
		t.Errorf("got %+v", got)
	}
}

// Freshness: the list is read for every new secret, so an app password
// created a moment ago is not taken for the mailbox password.
func TestSignInListsAppPasswordsFresh(t *testing.T) {
	t.Parallel()
	fx := newFixture(t)
	if got := fx.classify(t, theMailboxPassword); got.Kind != MailboxPassword {
		t.Fatalf("got %+v", got)
	}
	fx.mc.set(row(t, 3, bcryptHash(t, theAppPassword), imapOnly))
	if got := fx.classify(t, theAppPassword); got.Kind != AppPassword {
		t.Errorf("an app password created since became %+v", got)
	}
	if fx.mc.lists != 2 {
		t.Errorf("%d listings, want 2", fx.mc.lists)
	}
}

// One secret's answer is reused for a minute, and only for that secret.
func TestAnswerIsKeptAMinute(t *testing.T) {
	t.Parallel()
	fx := newFixture(t, row(t, 3, bcryptHash(t, theAppPassword), imapOnly))
	for range 5 {
		fx.classify(t, theAppPassword)
	}
	if fx.mc.lists != 1 {
		t.Errorf("%d listings for one secret, want 1", fx.mc.lists)
	}
	other := subject
	other.AccountID++
	if _, err := fx.c.Classify(t.Context(), other, theAppPassword); err != nil {
		t.Fatal(err)
	}
	fx.clk.Advance(answerTTL)
	fx.classify(t, theAppPassword)
	if fx.mc.lists != 3 {
		t.Errorf("%d listings, want 3: another account, and after a minute", fx.mc.lists)
	}
}

// A client that hangs up cannot turn its own answer into "unverifiable",
// which on the Basic path is worth as much as the mailbox password.
func TestHangingUpDoesNotChangeTheAnswer(t *testing.T) {
	t.Parallel()
	fx := newFixture(t, row(t, 3, bcryptHash(t, theAppPassword), imapOnly))
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	got, err := fx.c.Classify(ctx, subject, theAppPassword)
	if err != nil || got.Kind != AppPassword {
		t.Errorf("got %+v, %v", got, err)
	}
}

// A person waits for the form: a Mailcow that hangs costs seconds.
func TestHangingAPIIsBounded(t *testing.T) {
	t.Parallel()
	if listTimeout > 5*time.Second {
		t.Errorf("listTimeout = %s", listTimeout)
	}
	fx := newFixture(t)
	fx.mc.hang = true
	fx.c.listWait = 10 * time.Millisecond
	if got := fx.classify(t, theMailboxPassword); got.Kind != Unverifiable {
		t.Errorf("got %+v", got)
	}
}

// Cost: two classifications compare at a time. The third waits, and load never
// yields an answer, only a retry.
func TestClassifierConcurrencyIsBounded(t *testing.T) {
	t.Parallel()
	fx := newFixture(t, row(t, 3, bcryptHash(t, theAppPassword), imapOnly))
	if cap(fx.c.slots) != 2 {
		t.Fatalf("%d slots, want 2", cap(fx.c.slots))
	}
	fx.c.slotWait = 20 * time.Millisecond
	fx.c.slots <- struct{}{}
	fx.classify(t, theAppPassword) // one slot left: it works, and gives it back
	fx.clk.Advance(answerTTL)
	fx.c.slots <- struct{}{}
	if got, err := fx.c.Classify(t.Context(), subject, theAppPassword); !errors.Is(err, ErrBusy) {
		t.Fatalf("with both slots taken: %+v, %v; want ErrBusy", got, err)
	}
	<-fx.c.slots
	fx.classify(t, theAppPassword) // and ErrBusy was not kept as an answer
}

// Neither the secret nor Mailcow's hash reaches a log, whatever goes wrong.
func TestNothingSecretIsLogged(t *testing.T) {
	t.Parallel()
	hash := bcryptHash(t, theAppPassword)
	fx := newFixture(t, row(t, 3, hash, imapOnly), row(t, 4, "{SHA512-CRYPT}$6$TESTMARKER", allThree))
	fx.classify(t, theAppPassword)
	fx.classify(t, theMailboxPassword)
	fx.mc.fail(errors.New("connection refused"))
	fx.classify(t, otherAppPassword)
	out := fx.logs.String()
	if out == "" {
		t.Fatal("nothing was logged; the test proves nothing")
	}
	for _, s := range []string{theAppPassword, theMailboxPassword, otherAppPassword, hash, "TESTMARKER"} {
		if strings.Contains(out, s) {
			t.Errorf("the log contains %q:\n%s", s, out)
		}
	}
	for k := range fx.seen.rows {
		if strings.Contains(k, theAppPassword) {
			t.Error("the store received the secret")
		}
	}
}

func TestConfigIsValidated(t *testing.T) {
	t.Parallel()
	good := Config{Mailcow: &fakeMailcow{}, Own: &fakeOwn{}, Seen: newFakeSeen(), SeenKey: seenKeyBytes(1)}
	for name, mutate := range map[string]func(*Config){
		"no mailcow":         func(c *Config) { c.Mailcow = nil },
		"no own credentials": func(c *Config) { c.Own = nil },
		"no store":           func(c *Config) { c.Seen = nil },
		"no key":             func(c *Config) { c.SeenKey = nil },
		"shorter than a day": func(c *Config) { c.SeenTTL = 23 * time.Hour },
	} {
		cfg := good
		mutate(&cfg)
		if _, err := New(cfg); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
	if _, err := New(good); err != nil {
		t.Errorf("a complete config was refused: %v", err)
	}
}

// A list proves an absence only when it shows what is known to exist: the app
// password Muu itself runs the mailbox on. An empty or partial answer must
// neither cut off a healthy app password nor pass one for the mailbox
// password.
func TestAListWithoutMuusOwnProvesNothing(t *testing.T) {
	t.Parallel()
	healthy := row(t, 3, bcryptHash(t, theAppPassword), allThree)
	for name, partial := range map[string][]mailcow.AppPassword{
		"empty":   nil,
		"partial": {row(t, 4, bcryptHash(t, otherAppPassword), allThree)},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			fx := newFixture(t, healthy)
			fx.classify(t, theAppPassword)
			fx.mc.lie(partial...)
			fx.clk.Advance(answerTTL)
			if got := fx.classify(t, theAppPassword); !got.Sufficient || !got.Remembered {
				t.Errorf("a healthy app password became %+v", got)
			}
			if r := fx.seen.only(t); !r.Sufficient || r.UnlistedSince != nil {
				t.Errorf("the bad list was written down: %+v", r)
			}
			if got := fx.classify(t, theMailboxPassword); got.Kind != Unverifiable {
				t.Errorf("a secret never seen became %+v", got)
			}
			// A match needs no proof of anything else.
			fx.mc.lie(healthy)
			fx.clk.Advance(answerTTL)
			if got := fx.classify(t, theAppPassword); !got.Sufficient || got.Remembered {
				t.Errorf("a listed app password became %+v", got)
			}
		})
	}
}

// An app password an operator registered by hand has no recorded id. It is
// found in the list by its secret, once.
func TestUnresolvedOwnCredentialIsRecognizedBySecret(t *testing.T) {
	t.Parallel()
	fx := newFixture(t)
	fx.own.cred = OwnCredential{Secret: muusOwnSecret}
	if got := fx.classify(t, theMailboxPassword); got.Kind != MailboxPassword {
		t.Fatalf("got %+v", got)
	}
	if fx.c.ownIDs[subject.AccountID] != muusOwnID {
		t.Errorf("resolved ids: %v", fx.c.ownIDs)
	}
	// Not Muu's making, so the person may well be typing it: judged like any other.
	if got := fx.classify(t, muusOwnSecret); !got.Sufficient || got.Own {
		t.Errorf("an operator's app password typed at sign-in: %+v", got)
	}
	// One that is nowhere in the list proves the list incomplete.
	fx.own.cred = OwnCredential{Secret: otherAppPassword}
	fx.c = fx.build(t, 1)
	if got := fx.classify(t, theMailboxPassword); got.Kind != Unverifiable {
		t.Errorf("got %+v", got)
	}
	fx.own.err = errors.New("pg: connection reset")
	fx.clk.Advance(answerTTL)
	if got := fx.classify(t, theMailboxPassword); got.Kind != Unverifiable {
		t.Errorf("with the registry unreadable: %+v", got)
	}
}

// Nobody is meant to know the credential Muu minted for itself.
func TestMuusOwnCredentialIsRefused(t *testing.T) {
	t.Parallel()
	for name, prepare := range map[string]func(*fixture){
		"listed":           func(*fixture) {},
		"the API is down":  func(fx *fixture) { fx.mc.fail(errors.New("connection refused")) },
		"only by its hash": func(fx *fixture) { fx.own.cred.Secret = "" },
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			fx := newFixture(t)
			prepare(fx)
			if got := fx.classify(t, muusOwnSecret); got.Kind != AppPassword || got.Sufficient || !got.Own || got.AppPasswordID != muusOwnID {
				t.Errorf("got %+v", got)
			}
		})
	}
}

// Asking for a kept answer costs nothing and invents nothing.
func TestAnswered(t *testing.T) {
	t.Parallel()
	fx := newFixture(t)
	if got, ok := fx.c.Answered(subject, theMailboxPassword); ok {
		t.Errorf("an answer before any question: %+v", got)
	}
	fx.classify(t, theMailboxPassword)
	if got, ok := fx.c.Answered(subject, theMailboxPassword); !ok || got.Kind != MailboxPassword {
		t.Errorf("got %+v, %t", got, ok)
	}
	if fx.mc.lists != 1 {
		t.Errorf("%d listings", fx.mc.lists)
	}
}

// A database that hangs costs seconds, not the request.
func TestHangingMemoryIsBounded(t *testing.T) {
	t.Parallel()
	fx := newFixture(t)
	var deadlines int
	fx.c.seen = deadlineSeen{fakeSeen: fx.seen, hasDeadline: func(ok bool) {
		if ok {
			deadlines++
		} else {
			t.Error("the memory was used without a deadline")
		}
	}}
	fx.classify(t, theMailboxPassword)
	if deadlines == 0 {
		t.Error("the memory was not consulted")
	}
}

type deadlineSeen struct {
	*fakeSeen
	hasDeadline func(bool)
}

func (d deadlineSeen) LookupSigninSeen(ctx context.Context, id int64, mac []byte, since time.Time) (store.SigninSeen, error) {
	_, ok := ctx.Deadline()
	d.hasDeadline(ok)
	return d.fakeSeen.LookupSigninSeen(ctx, id, mac, since)
}

// The startup check fails for each thing that would make the protection an
// appearance.
func TestCheckList(t *testing.T) {
	t.Parallel()
	for name, tc := range map[string]struct {
		prepare func(*fixture)
		want    string
	}{
		"healthy":         {func(*fixture) {}, ""},
		"the API is down": {func(fx *fixture) { fx.mc.fail(errors.New("api access denied")) }, "api access denied"},
		"no hashes":       {func(fx *fixture) { fx.mc.lie(row(t, muusOwnID, "", allThree)) }, "hash"},
		"empty":           {func(fx *fixture) { fx.mc.lie() }, "none of the 0"},
		"without Muu's":   {func(fx *fixture) { fx.mc.lie(row(t, 9, ssha256Hash("TEST-x"), allThree)) }, "Muu itself"},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			fx := newFixture(t)
			tc.prepare(fx)
			err := fx.c.CheckList(t.Context(), subject)
			if (err == nil) != (tc.want == "") || (err != nil && !strings.Contains(err.Error(), tc.want)) {
				t.Errorf("got %v, want %q", err, tc.want)
			}
		})
	}
}
