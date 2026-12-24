package authn

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/binary"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"sync"
	"time"

	"github.com/GrupoNU/muu/internal/mailcow"
	"github.com/GrupoNU/muu/internal/store"
)

// SeenKeyLabel is the crypto.Keyring.Derive label of the key behind the memory
// of app passwords. The key follows the primary master key: after a rotation
// the rows written before match nothing and expire on their own.
const SeenKeyLabel = "signin-seen-v1"

const (
	// MaxCompared bounds the comparisons of one classification. A mailbox with
	// more app passwords than this is Unverifiable unless one of the first
	// ones matches.
	MaxCompared = 50

	// DefaultSeenTTL is how long an app password is remembered after it was
	// last typed (MUU_SIGNIN_SEEN_TTL).
	DefaultSeenTTL = 30 * 24 * time.Hour

	// MinSeenTTL is the least an operator may set. A memory of minutes would
	// let someone hold a stolen app password and try it at a steady pace until
	// one attempt falls right after its deletion.
	MinSeenTTL = 24 * time.Hour

	// answerTTL is how long one secret's answer is reused.
	answerTTL = time.Minute

	// listTimeout bounds the API call. A person is waiting for the login
	// form, so it is far below the client's own timeout.
	listTimeout = 5 * time.Second

	// storeTimeout bounds each read or write of the memory.
	storeTimeout = 3 * time.Second

	// comparisonSlots is how many classifications compare hashes at once in
	// the process, and slotTimeout how long one waits for its turn: long
	// enough for every open tab to sign in again after a restart.
	comparisonSlots = 2
	slotTimeout     = 30 * time.Second

	// maxAnswers bounds the answers kept in memory.
	maxAnswers = 1024
)

// ErrBusy means the comparisons already running left no room in time. It is
// an error and not an Unverifiable answer because load is something a caller
// can cause: it must never buy more than waiting would.
var ErrBusy = errors.New("authn: too many sign-ins being classified; retry")

// Kind is what a secret turned out to be.
type Kind int

const (
	// Unverifiable means it could not be established. The zero value.
	Unverifiable Kind = iota
	// MailboxPassword matches none of the mailbox's app passwords.
	MailboxPassword
	// AppPassword is, or recently was, one of them.
	AppPassword
)

// Classification is the answer for one secret.
type Classification struct {
	Kind Kind

	// AppPasswordID is Mailcow's id, for AppPassword.
	AppPasswordID int64
	// Sufficient reports, for AppPassword, that it is active and carries every
	// protocol Muu will use on its behalf: IMAP, SMTP and Sieve.
	Sufficient bool
	// Remembered marks an AppPassword known from memory and not from the list.
	Remembered bool
	// Own marks the app password Muu minted for itself. It is never
	// Sufficient: nobody is meant to know it, let alone type it.
	Own bool

	// Reason says why, for Unverifiable. For logs.
	Reason string
}

// The results a classification is counted under, the closed label set of
// muu_signin_classification_total.
const (
	ResultMailboxPassword  = "mailbox_password"
	ResultAppPassword      = "app_password"
	ResultAppPasswordScope = "app_password_scope"
	ResultRemembered       = "remembered"
	ResultUnverifiable     = "unverifiable"
)

// Result is the metric label of the classification.
func (c Classification) Result() string {
	switch {
	case c.Kind == MailboxPassword:
		return ResultMailboxPassword
	case c.Kind != AppPassword:
		return ResultUnverifiable
	case c.Remembered:
		return ResultRemembered
	case c.Sufficient:
		return ResultAppPassword
	default:
		return ResultAppPasswordScope
	}
}

// Subject is the mailbox a secret was typed for.
type Subject struct {
	AccountID int64
	Mailbox   string
	// Since is when Muu began to serve the mailbox, for Examine. Zero is
	// unknown.
	Since time.Time
}

// Mailcow is the slice of the API client the classifier needs.
// *mailcow.Client satisfies it.
type Mailcow interface {
	ListAppPasswords(ctx context.Context, mailbox string) ([]mailcow.AppPassword, error)
	GetMailbox(ctx context.Context, mailbox string) (mailcow.Mailbox, error)
}

// OwnCredential is the credential Muu itself runs an account on.
type OwnCredential struct {
	// ID is Mailcow's id of it, 0 when it was never resolved (an app password
	// an operator registered by hand).
	ID int64
	// Minted reports that Muu made it, so that no person knows it.
	Minted bool
	// Secret is its plaintext, to recognize it. It is compared and dropped.
	Secret string
}

// OwnCredentials looks up what Muu runs an account on.
type OwnCredentials interface {
	OwnCredential(ctx context.Context, accountID int64) (OwnCredential, error)
}

// SeenStore is the memory of app passwords (migration 0017). *store.Store
// satisfies it.
type SeenStore interface {
	RecordSigninSeen(ctx context.Context, r store.SigninSeen) error
	TouchSigninSeen(ctx context.Context, accountID int64, mac []byte, now time.Time, unlisted bool) error
	LookupSigninSeen(ctx context.Context, accountID int64, mac []byte, since time.Time) (store.SigninSeen, error)
	PurgeSigninSeen(ctx context.Context, before time.Time) (int64, error)
}

// Config configures New. Mailcow, Own, Seen and SeenKey are required.
type Config struct {
	Mailcow Mailcow
	Own     OwnCredentials
	Seen    SeenStore
	// SeenKey is Keyring.Derive(SeenKeyLabel).
	SeenKey []byte
	// SeenTTL is zero for DefaultSeenTTL.
	SeenTTL time.Duration
	Logger  *slog.Logger

	now func() time.Time
}

// Classifier is safe for concurrent use.
type Classifier struct {
	mailcow Mailcow
	own     OwnCredentials
	seen    SeenStore
	key     []byte
	ttl     time.Duration
	log     *slog.Logger
	now     func() time.Time

	slots    chan struct{}
	slotWait time.Duration
	listWait time.Duration

	mu      sync.Mutex
	answers map[[sha256.Size]byte]answer
	// ownIDs remembers which listed app password an unresolved credential
	// turned out to be, so that it is compared once and not at every sign-in.
	ownIDs map[int64]int64
	// standings are the answers of Standing (standing.go).
	standings map[standingKey]standingAnswer
}

type answer struct {
	c       Classification
	expires time.Time
}

// New builds a Classifier.
func New(cfg Config) (*Classifier, error) {
	if cfg.Mailcow == nil || cfg.Own == nil || cfg.Seen == nil {
		return nil, errors.New("authn: Config requires Mailcow, Own and Seen")
	}
	if len(cfg.SeenKey) < sha256.Size {
		return nil, errors.New("authn: Config requires a 32-byte SeenKey")
	}
	if cfg.SeenTTL == 0 {
		cfg.SeenTTL = DefaultSeenTTL
	}
	if cfg.SeenTTL < MinSeenTTL {
		return nil, fmt.Errorf("authn: app passwords must be remembered for at least %s, got %s", MinSeenTTL, cfg.SeenTTL)
	}
	if cfg.Logger == nil {
		cfg.Logger = slog.Default()
	}
	if cfg.now == nil {
		cfg.now = time.Now
	}
	return &Classifier{
		mailcow:  cfg.Mailcow,
		own:      cfg.Own,
		seen:     cfg.Seen,
		key:      cfg.SeenKey,
		ttl:      cfg.SeenTTL,
		log:      cfg.Logger,
		now:      cfg.now,
		slots:    make(chan struct{}, comparisonSlots),
		slotWait: slotTimeout,
		listWait: listTimeout,
		answers:  make(map[[sha256.Size]byte]answer),
		ownIDs:   make(map[int64]int64),

		standings: make(map[standingKey]standingAnswer),
	}, nil
}

// Answered returns the answer already kept for a secret, if there is one: a
// Classify that would cost nothing.
func (c *Classifier) Answered(who Subject, secret string) (Classification, bool) {
	return c.answered(c.mac(who.AccountID, secret))
}

// Classify says what a secret is. Call it only for a secret Dovecot has just
// accepted. The only error is ErrBusy; everything that merely prevents an
// answer is Unverifiable.
//
// The work is detached from the caller's cancellation on purpose. A client
// that hangs up mid-request would otherwise turn its own answer into
// Unverifiable, which on the Basic path is worth as much as the mailbox
// password.
func (c *Classifier) Classify(ctx context.Context, who Subject, secret string) (Classification, error) {
	mac := c.mac(who.AccountID, secret)
	if got, ok := c.answered(mac); ok {
		return got, nil
	}
	got, err := c.classify(context.WithoutCancel(ctx), who, secret, mac)
	if err != nil {
		return Classification{}, err
	}
	if got.Kind == Unverifiable {
		c.log.Warn("sign-in: could not tell whether the secret is an app password",
			"account_id", who.AccountID, "reason", got.Reason)
	}
	c.keep(mac, got)
	return got, nil
}

func (c *Classifier) classify(ctx context.Context, who Subject, secret string, mac [sha256.Size]byte) (Classification, error) {
	own, ownErr := c.ownCredential(ctx, who)
	if ownErr == nil && own.Minted && subtle.ConstantTimeCompare([]byte(own.Secret), []byte(secret)) == 1 {
		// Before anything that can fail: Muu knows its own credential whether
		// or not Mailcow answers.
		c.remember(ctx, who, mac, own.ID, false)
		return Classification{Kind: AppPassword, AppPasswordID: own.ID, Own: true}, nil
	}

	rows, listErr := c.list(ctx, who.Mailbox)
	if listErr != nil {
		return c.fromMemory(ctx, who, mac, "the Mailcow API did not list the app passwords: "+listErr.Error()), nil //nolint:nilerr // not listing is an answer (Unverifiable, with the reason), not a failure to answer
	}

	got, err := c.compare(rows, secret, who, own, ownErr)
	if err != nil {
		return Classification{}, err
	}
	if m := got.match; m != nil {
		mine := own.Minted && m.ID == own.ID
		ok := sufficient(*m) && !mine
		c.remember(ctx, who, mac, m.ID, ok)
		return Classification{Kind: AppPassword, AppPasswordID: m.ID, Sufficient: ok, Own: mine}, nil
	}
	if !got.credible {
		return c.fromMemory(ctx, who, mac, "the list Mailcow gave does not contain the app password Muu itself "+
			"runs this mailbox on, so what is missing from it proves nothing"), nil
	}

	r, err := c.recall(ctx, who, mac)
	switch {
	case err == nil:
		for _, row := range got.unsettled {
			if row.ID == r.AppPasswordID {
				// Still there, only impossible to compare: its row says what
				// it can do.
				c.touch(ctx, who, mac, false)
				return Classification{Kind: AppPassword, AppPasswordID: row.ID, Sufficient: sufficient(row), Remembered: true}, nil
			}
		}
		// Deleted, or given another secret: it can do nothing any more. That
		// Dovecot accepted it means nothing, however long ago it went: while
		// its backend fails, Dovecot answers from expired cache entries of any
		// age (auth-request.c, "Falling back to expired data from cache").
		c.touch(ctx, who, mac, true)
		return Classification{Kind: AppPassword, AppPasswordID: r.AppPasswordID, Remembered: true}, nil
	case !errors.Is(err, store.ErrNotFound):
		return Classification{Reason: "the memory of app passwords could not be read: " + err.Error()}, nil
	case len(got.unsettled) > 0:
		return Classification{Reason: fmt.Sprintf("%d of the mailbox's %d app passwords could not be compared "+
			"(more than %d of them, or a hash scheme Muu does not verify)", len(got.unsettled), len(rows), MaxCompared)}, nil
	}
	return Classification{Kind: MailboxPassword}, nil
}

// fromMemory answers when the list cannot: a known app password keeps what it
// was last found to carry, unless it had already gone; anything else is
// Unverifiable.
func (c *Classifier) fromMemory(ctx context.Context, who Subject, mac [sha256.Size]byte, reason string) Classification {
	r, err := c.recall(ctx, who, mac)
	if err != nil {
		return Classification{Reason: reason}
	}
	c.touch(ctx, who, mac, false)
	return Classification{
		Kind: AppPassword, AppPasswordID: r.AppPasswordID,
		Sufficient: r.Sufficient && r.UnlistedSince == nil, Remembered: true,
	}
}

func (c *Classifier) ownCredential(ctx context.Context, who Subject) (OwnCredential, error) {
	ctx, cancel := context.WithTimeout(ctx, storeTimeout)
	defer cancel()
	own, err := c.own.OwnCredential(ctx, who.AccountID)
	if err != nil {
		c.log.Warn("sign-in: Muu's own credential could not be looked up", "account_id", who.AccountID, "error", err)
	}
	return own, err
}

// list reads the mailbox's app passwords from the API, always.
func (c *Classifier) list(ctx context.Context, mailbox string) ([]mailcow.AppPassword, error) {
	ctx, cancel := context.WithTimeout(ctx, c.listWait)
	defer cancel()
	return c.mailcow.ListAppPasswords(ctx, mailbox)
}

// comparison is what a list says about a secret.
type comparison struct {
	match *mailcow.AppPassword
	// unsettled are the rows that gave no answer: an unknown scheme, or beyond
	// MaxCompared.
	unsettled []mailcow.AppPassword
	// credible reports that the list shows the app password Muu itself runs
	// the mailbox on. Mailcow answers a key it refuses, and other trouble,
	// with an empty list; only a list that shows what is known to exist can
	// prove that something else does not. Meaningless with a match, which
	// needs no such proof.
	credible bool
}

// compare looks for the row whose hash verifies secret.
func (c *Classifier) compare(rows []mailcow.AppPassword, secret string, who Subject, own OwnCredential, ownErr error) (comparison, error) {
	if len(rows) == 0 {
		return comparison{}, nil
	}
	leave, err := c.enter()
	if err != nil {
		return comparison{}, err
	}
	defer leave()
	match, unsettled := find(rows, secret)
	if match != nil {
		return comparison{match: match}, nil
	}
	return comparison{unsettled: unsettled, credible: ownErr == nil && c.shows(rows, who, own)}, nil
}

// enter waits for one of the slots in which hashes are compared, and returns how
// to give it back.
func (c *Classifier) enter() (leave func(), err error) {
	timer := time.NewTimer(c.slotWait)
	defer timer.Stop()
	select {
	case c.slots <- struct{}{}:
		return func() { <-c.slots }, nil
	case <-timer.C:
		return nil, ErrBusy
	}
}

// find compares secret with the first MaxCompared rows.
func find(rows []mailcow.AppPassword, secret string) (match *mailcow.AppPassword, unsettled []mailcow.AppPassword) {
	for i := range rows {
		if i >= MaxCompared {
			return nil, append(unsettled, rows[i:]...)
		}
		matched, verifiable := rows[i].Matches(secret)
		if matched {
			return &rows[i], nil
		}
		if !verifiable {
			unsettled = append(unsettled, rows[i])
		}
	}
	return nil, unsettled
}

// shows reports whether the list contains the app password Muu runs the
// mailbox on: by its id, or, when nobody ever recorded the id, by its secret.
func (c *Classifier) shows(rows []mailcow.AppPassword, who Subject, own OwnCredential) bool {
	listed := func(id int64) bool {
		return id != 0 && slices.ContainsFunc(rows, func(a mailcow.AppPassword) bool { return a.ID == id })
	}
	if own.ID != 0 {
		return listed(own.ID)
	}
	c.mu.Lock()
	id := c.ownIDs[who.AccountID]
	c.mu.Unlock()
	if listed(id) {
		return true
	}
	if own.Secret == "" {
		return false
	}
	mine, _ := find(rows, own.Secret)
	if mine == nil {
		return false
	}
	c.mu.Lock()
	c.ownIDs[who.AccountID] = mine.ID
	c.mu.Unlock()
	return true
}

// CheckList proves the whole chain for one mailbox, for the startup log: the
// API answers, shows Muu's own app password, and gives its hash. An error
// says what is missing; until it is fixed every sign-in is Unverifiable.
func (c *Classifier) CheckList(ctx context.Context, who Subject) error {
	own, err := c.ownCredential(ctx, who)
	if err != nil {
		return fmt.Errorf("looking up Muu's own credential: %w", err)
	}
	rows, err := c.list(ctx, who.Mailbox)
	if err != nil {
		return fmt.Errorf("listing the app passwords: %w", err)
	}
	if !slices.ContainsFunc(rows, mailcow.AppPassword.Verifiable) {
		return fmt.Errorf("none of the %d app passwords Mailcow listed came with a hash Muu can verify", len(rows))
	}
	if !c.shows(rows, who, own) {
		return errors.New("the list does not contain the app password Muu itself runs the mailbox on")
	}
	return nil
}

// sufficient reports that an app password can do, by itself, everything Muu
// would do for its holder.
func sufficient(a mailcow.AppPassword) bool {
	return a.IsActive() && len(a.Protocols()) == len(mailcow.MuuScopes())
}

// mac tags one secret of one account. The account is fixed-width, so the pair
// encodes injectively.
func (c *Classifier) mac(accountID int64, secret string) [sha256.Size]byte {
	m := hmac.New(sha256.New, c.key)
	var id [8]byte
	binary.BigEndian.PutUint64(id[:], uint64(accountID)) // #nosec G115 -- a tag, not arithmetic
	m.Write(id[:])
	m.Write([]byte(secret))
	return [sha256.Size]byte(m.Sum(nil))
}

func (c *Classifier) recall(ctx context.Context, who Subject, mac [sha256.Size]byte) (store.SigninSeen, error) {
	ctx, cancel := context.WithTimeout(ctx, storeTimeout)
	defer cancel()
	return c.seen.LookupSigninSeen(ctx, who.AccountID, mac[:], c.now().Add(-c.ttl))
}

// remember stores or renews an app password that was just found. Failing to
// write does not change the answer that was just established; it is logged
// because the next one may need it.
func (c *Classifier) remember(ctx context.Context, who Subject, mac [sha256.Size]byte, appPasswordID int64, ok bool) {
	ctx, cancel := context.WithTimeout(ctx, storeTimeout)
	defer cancel()
	c.logMemory(who, c.seen.RecordSigninSeen(ctx, store.SigninSeen{
		AccountID: who.AccountID, SecretMAC: mac[:], AppPasswordID: appPasswordID, Sufficient: ok, LastSeenAt: c.now(),
	}))
}

// touch renews one that was typed again and not found.
func (c *Classifier) touch(ctx context.Context, who Subject, mac [sha256.Size]byte, unlisted bool) {
	ctx, cancel := context.WithTimeout(ctx, storeTimeout)
	defer cancel()
	c.logMemory(who, c.seen.TouchSigninSeen(ctx, who.AccountID, mac[:], c.now(), unlisted))
}

func (c *Classifier) logMemory(who Subject, err error) {
	if err != nil {
		c.log.Error("sign-in: an app password could not be remembered", "account_id", who.AccountID, "error", err)
	}
}

func (c *Classifier) answered(mac [sha256.Size]byte) (Classification, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	a, ok := c.answers[mac]
	if !ok || !c.now().Before(a.expires) {
		return Classification{}, false
	}
	return a.c, true
}

func (c *Classifier) keep(mac [sha256.Size]byte, got Classification) {
	c.mu.Lock()
	defer c.mu.Unlock()
	now := c.now()
	if len(c.answers) >= maxAnswers {
		for k, a := range c.answers {
			if !now.Before(a.expires) {
				delete(c.answers, k)
			}
		}
		if len(c.answers) >= maxAnswers {
			clear(c.answers)
		}
	}
	c.answers[mac] = answer{c: got, expires: now.Add(answerTTL)}
}

// purgeInterval is how often Run forgets what nobody types any more.
const purgeInterval = time.Hour

// Run purges expired memories at start and every hour, until ctx ends.
func (c *Classifier) Run(ctx context.Context) {
	t := time.NewTicker(purgeInterval)
	defer t.Stop()
	for {
		if _, err := c.seen.PurgeSigninSeen(ctx, c.now().Add(-c.ttl)); err != nil && ctx.Err() == nil {
			c.log.Warn("sign-in: purging remembered app passwords failed; retrying next hour", "error", err)
		}
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}
