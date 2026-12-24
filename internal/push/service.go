package push

import (
	"context"
	"crypto/ecdsa"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/netip"
	"runtime/debug"
	"slices"
	"strconv"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/GrupoNU/muu/internal/crypto"
	"github.com/GrupoNU/muu/internal/jmap"
	"github.com/GrupoNU/muu/internal/jmap/mail"
	"github.com/GrupoNU/muu/internal/session"
	"github.com/GrupoNU/muu/internal/store"
	syncengine "github.com/GrupoNU/muu/internal/sync"
	"github.com/GrupoNU/muu/internal/webpush"
)

// The two content policies (L2-push §6.8).
const (
	// ContentSummary sends the sender and the subject, encrypted.
	ContentSummary = "summary"
	// ContentNone sends neither: the phone can only say how many.
	ContentNone = "none"
)

const (
	// roundInterval is the safety net under the signals that start a round, and
	// how late a change made by another process is noticed.
	roundInterval = 5 * time.Second
	sweepInterval = time.Minute

	// pendingLifetime is how long a subscription may go unverified.
	pendingLifetime = 15 * time.Minute
	// alertedMemory is how long what was told is remembered.
	alertedMemory = 7 * 24 * time.Hour

	// maxPerSession is one subscription, and its replacement while an app
	// renews it.
	maxPerSession = 2

	// longestWait is more than anything here is ever made to wait.
	longestWait = 25 * time.Hour

	evaluateBatch = 200
	// maxArrived bounds the messages waiting to be released.
	maxArrived = 10_000
)

// Options configures a Service. Everything without a default is required.
type Options struct {
	Store   *store.Store
	Keyring *crypto.Keyring
	// Sessions says who is still signed in. It is asked before every request.
	Sessions session.Directory
	// Mail reads the state string and the counters, the same Email/get and
	// Mailbox/get answer with. *mail.Adapter satisfies it.
	Mail interface {
		EmailState(ctx context.Context, accountID int64) (string, error)
		MailboxesByID(ctx context.Context, accountID int64, ids []int64) ([]mail.MailboxRow, error)
	}

	Allow Allowlist
	// Content is ContentSummary or ContentNone.
	Content string
	// AlertTTL is how long a push service may hold a notification for a phone
	// that is off.
	AlertTTL time.Duration
	// SilentTTL is the same for a counter.
	SilentTTL time.Duration
	// SilentInterval is how long a change waits before its counter is sent, and
	// so the least time between two.
	SilentInterval time.Duration
	// CatchUpMaxAge is the age past which a mail is not worth telling about.
	CatchUpMaxAge time.Duration
	// FreshWindow is the age past which mails are joined in one notification.
	FreshWindow time.Duration
	// BulkThreshold is how many messages at once are joined in one.
	BulkThreshold int
	SendTimeout   time.Duration
	// DeadAfter is how long a subscription may fail without a pause before it is
	// destroyed.
	DeadAfter time.Duration
	// Workers is how many notifications may be on their way at once.
	Workers int
	// MaxPerAccount bounds the subscriptions of an account.
	MaxPerAccount int

	Logger *slog.Logger
	// ClockDoubtful reports that the clock may be wrong by days (clockguard).
	// Meanwhile what is there is still told, and nothing is given up, expired or
	// destroyed. Nil is never.
	ClockDoubtful func() bool
	// Recorder may be nil.
	Recorder Recorder
	Now      func() time.Time

	lookup func(context.Context, string) ([]netip.Addr, error) // tests only
}

// Service is server push. It is the sync engine's ArrivalRecorder, the
// sessions' RevocationHook, and the PushSubscription methods.
type Service struct {
	opts   Options
	log    *slog.Logger
	client *http.Client

	origins *origins

	creationsPerSession *window
	creationsPerAccount *window
	verificationsPer    *window // by service and by account
	// failedVerifications are the service's failures, by service, and
	// refusedVerifications the client's, by account.
	failedVerifications  *window
	refusedVerifications *window
	// destroyed counts the subscriptions destroyed on their service's word.
	destroyed *window

	mu sync.RWMutex
	// interests are the accounts somebody wants to hear about, and changed those
	// whose counters may have moved.
	interests map[int64]store.PushInterest
	changed   map[int64]bool
	active    *vapidKey
	keys      map[int64]*vapidKey
	// sunsets are the retirements that services have announced.
	sunsets map[string]time.Time
	// arrived are the messages the sync engine has finished with.
	arrived []int64

	wake  chan struct{}
	slots chan struct{}
	// finalSlots are for the last notices of ended sessions.
	finalSlots chan struct{}
	cancel     context.CancelFunc
	done       chan struct{}
	flying     sync.WaitGroup
}

var (
	_ syncengine.ArrivalRecorder = (*Service)(nil)
	_ session.RevocationHook     = (*Service)(nil)
	_ session.NoticeSink         = (*Service)(nil)
)

// vapidKey is an application server key ready to sign.
type vapidKey struct {
	id     int64
	signer *webpush.Signer
}

// New prepares the service: it makes the installation's application server key
// if there is none and learns which accounts are followed. Nothing is sent until
// Start.
func New(ctx context.Context, opts Options) (*Service, error) {
	if opts.Store == nil || opts.Keyring == nil || opts.Sessions == nil || opts.Mail == nil || opts.Logger == nil {
		return nil, errors.New("push: a store, a keyring, a session directory, a mail reader and a logger are required")
	}
	if opts.Content != ContentSummary && opts.Content != ContentNone {
		return nil, fmt.Errorf("push: unknown content policy %q", opts.Content)
	}
	if opts.AlertTTL <= 0 || opts.SilentTTL <= 0 || opts.SilentInterval <= 0 || opts.CatchUpMaxAge <= 0 || opts.FreshWindow <= 0 || opts.BulkThreshold <= 0 || opts.DeadAfter <= 0 || opts.SendTimeout <= 0 || opts.Workers <= 0 || opts.MaxPerAccount <= 0 {
		return nil, errors.New("push: every limit must be positive")
	}
	if opts.Now == nil {
		opts.Now = time.Now
	}
	if opts.ClockDoubtful == nil {
		opts.ClockDoubtful = func() bool { return false }
	}
	if opts.Recorder == nil {
		opts.Recorder = nopRecorder{}
	}
	s := &Service{
		opts:   opts,
		log:    opts.Logger,
		client: newHTTPClient(opts.Allow, opts.SendTimeout, opts.lookup),

		origins: newOrigins(opts.Workers),

		// L2-push §9.3.
		creationsPerSession: newWindow(5, time.Hour),
		creationsPerAccount: newWindow(20, time.Hour),
		verificationsPer:    newWindow(30, time.Minute),
		failedVerifications: newWindow(60, time.Hour),
		// Ours: the spec counted these with the others, and then a few accounts
		// could stop everybody's subscriptions.
		refusedVerifications: newWindow(10, time.Hour),
		destroyed:            newWindow(1<<20, disownedMemory),

		interests:  map[int64]store.PushInterest{},
		changed:    map[int64]bool{},
		keys:       map[int64]*vapidKey{},
		sunsets:    map[string]time.Time{},
		wake:       make(chan struct{}, 1),
		slots:      make(chan struct{}, opts.Workers),
		finalSlots: make(chan struct{}, maxFinals),
		done:       make(chan struct{}),
	}
	if err := s.ensureKey(ctx); err != nil {
		return nil, err
	}
	if err := s.refresh(ctx); err != nil {
		return nil, err
	}
	return s, nil
}

// Start begins delivering.
func (s *Service) Start() {
	ctx, cancel := context.WithCancel(context.Background())
	s.cancel = cancel
	go s.run(ctx)
}

// Stop ends the loop and waits for the requests in flight, up to ctx. What is
// queued stays queued.
func (s *Service) Stop(ctx context.Context) {
	if s == nil || s.cancel == nil {
		return
	}
	s.cancel()
	finished := make(chan struct{})
	go func() {
		<-s.done
		s.flying.Wait()
		close(finished)
	}()
	select {
	case <-finished:
	case <-ctx.Done():
		s.log.Warn("push: stopping with requests in flight")
	}
	s.client.CloseIdleConnections()
}

func (s *Service) run(ctx context.Context) {
	defer close(s.done)
	ticker := time.NewTicker(roundInterval)
	defer ticker.Stop()
	var refreshed, swept time.Time
	for ctx.Err() == nil {
		s.contained("round", func() {
			// The housekeeping keeps its own time: a busy installation is woken
			// far more often than every tick.
			now := time.Now()
			if now.Sub(refreshed) >= roundInterval {
				refreshed = now
				s.warn(ctx, "refreshing failed", s.refresh(ctx))
				s.sweepClosing(ctx)
			}
			if now.Sub(swept) >= sweepInterval {
				swept = now
				s.sweep(ctx)
			}
			s.round(ctx)
		})
		select {
		case <-ctx.Done():
		case <-ticker.C:
		case <-s.wake:
		}
	}
}

// contained runs f and survives it. A daemon that serves mail does not stop
// because a notification could not be written.
func (s *Service) contained(what string, f func()) {
	defer func() {
		if v := recover(); v != nil {
			// The value may quote a mail, so only its type is logged; the stack
			// holds code locations.
			s.log.Error("push: panic", "in", what, "type", fmt.Sprintf("%T", v), "stack", string(debug.Stack()))
		}
	}()
	f()
}

func (s *Service) signal() {
	select {
	case s.wake <- struct{}{}:
	default:
	}
}

// warn logs err, if there is one and it is not only the service stopping.
func (s *Service) warn(ctx context.Context, msg string, err error, attrs ...any) {
	if err != nil && ctx.Err() == nil {
		s.log.Warn("push: "+msg, append(attrs, "error", err)...)
	}
}

// sweepClosing deletes what ended sessions left and nobody has deleted yet.
func (s *Service) sweepClosing(ctx context.Context) {
	if now := s.opts.Now(); !s.opts.ClockDoubtful() {
		ended, err := s.opts.Store.SweepClosingPush(ctx, now.Add(-closingTime))
		s.destroyedFor(ended)
		s.warn(ctx, "sweeping ended sessions failed", err)
	}
}

func (s *Service) sweep(ctx context.Context) {
	now := s.opts.Now()
	if !s.opts.ClockDoubtful() {
		s.warn(ctx, "bringing back what waits for a wrong clock failed", s.opts.Store.HealPushClocks(ctx, now, now.Add(longestWait)))
		gone, err := s.opts.Store.SweepPush(ctx, now, now.Add(-pendingLifetime), now.Add(-s.opts.CatchUpMaxAge), now.Add(-alertedMemory))
		s.destroyedFor(gone)
		s.warn(ctx, "sweeping failed", err)
	}
	for _, w := range []*window{s.creationsPerSession, s.creationsPerAccount, s.verificationsPer, s.failedVerifications, s.refusedVerifications, s.destroyed} {
		w.sweep(now)
	}
	s.origins.sweep(now)
}

// refresh reads again what another process may have changed: who is followed,
// and the application server key (muuctl can rotate it).
func (s *Service) refresh(ctx context.Context) error {
	interests, err := s.opts.Store.PushInterests(ctx)
	if err != nil {
		return err
	}
	s.mu.Lock()
	s.interests = interests
	s.mu.Unlock()
	return s.loadActiveKey(ctx)
}

// ---------------------------------------------------------------------------
// The application server key (L2-push §5.4)
// ---------------------------------------------------------------------------

func vapidAAD(publicKey string) []byte { return []byte("muu:push:vapid:" + publicKey) }

func subscriptionAAD(id int64) []byte {
	return []byte("muu:push:subscription:" + strconv.FormatInt(id, 10))
}

// Reseal moves the sealed values of the push tables to the keyring's primary
// key, for "muuctl key rotate". It returns how many it moved. Nothing is written
// if one of them cannot be opened.
func Reseal(ctx context.Context, st *store.Store, keyring *crypto.Keyring, dryRun bool) (moved int, err error) {
	err = st.ResealPush(ctx, func(kind, ref string, sealed []byte) ([]byte, error) {
		aad := vapidAAD(ref)
		if kind == "subscription" {
			id, err := strconv.ParseInt(ref, 10, 64)
			if err != nil {
				return nil, err
			}
			aad = subscriptionAAD(id)
		}
		out, changed, err := keyring.Rotate(sealed, aad)
		if err != nil {
			return nil, fmt.Errorf("push %s: %w", kind, err)
		}
		if !changed {
			return nil, nil
		}
		moved++
		if dryRun {
			return nil, nil
		}
		return out, nil
	})
	return moved, err
}

// newVAPIDKey generates a key and seals it.
func newVAPIDKey(keyring *crypto.Keyring) (store.VAPIDKey, error) {
	key, err := webpush.GenerateKey()
	if err != nil {
		return store.VAPIDKey{}, err
	}
	signer, err := webpush.NewSigner(key)
	if err != nil {
		return store.VAPIDKey{}, err
	}
	der, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		return store.VAPIDKey{}, fmt.Errorf("push: encoding the VAPID key: %w", err)
	}
	sealed, err := keyring.Seal(der, vapidAAD(signer.PublicKey()))
	if err != nil {
		return store.VAPIDKey{}, fmt.Errorf("push: sealing the VAPID key: %w", err)
	}
	return store.VAPIDKey{PublicKey: signer.PublicKey(), PrivateSealed: sealed}, nil
}

// RotateKey replaces the application server key and destroys every subscription
// (L2-push §5.4). A running daemon notices within seconds. It returns how many
// subscriptions there were.
func RotateKey(ctx context.Context, st *store.Store, keyring *crypto.Keyring) (int64, error) {
	k, err := newVAPIDKey(keyring)
	if err != nil {
		return 0, err
	}
	return st.RotateVAPIDKey(ctx, k, time.Now())
}

func (s *Service) ensureKey(ctx context.Context) error {
	_, err := s.opts.Store.ActiveVAPIDKey(ctx)
	if !errors.Is(err, store.ErrNotFound) {
		return err
	}
	k, err := newVAPIDKey(s.opts.Keyring)
	if err != nil {
		return err
	}
	return s.opts.Store.CreateFirstVAPIDKey(ctx, k, s.opts.Now())
}

func (s *Service) loadActiveKey(ctx context.Context) error {
	row, err := s.opts.Store.ActiveVAPIDKey(ctx)
	if err != nil {
		return err
	}
	s.mu.RLock()
	current := s.active
	s.mu.RUnlock()
	if current != nil && current.id == row.ID {
		return nil
	}
	key, err := s.openKey(row)
	if err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.active = key
	// A rotation leaves no subscription of the old key.
	s.keys = map[int64]*vapidKey{key.id: key}
	return nil
}

func (s *Service) openKey(row store.VAPIDKey) (*vapidKey, error) {
	der, err := s.opts.Keyring.Open(row.PrivateSealed, vapidAAD(row.PublicKey))
	if err != nil {
		return nil, fmt.Errorf("push: opening the VAPID key: %w", err)
	}
	parsed, err := x509.ParsePKCS8PrivateKey(der)
	if err != nil {
		return nil, errors.New("push: the stored VAPID key is not a PKCS#8 key")
	}
	private, ok := parsed.(*ecdsa.PrivateKey)
	if !ok {
		return nil, errors.New("push: the stored VAPID key is not an ECDSA key")
	}
	signer, err := webpush.NewSigner(private)
	if err != nil {
		return nil, err
	}
	return &vapidKey{id: row.ID, signer: signer}, nil
}

// signerOf returns the key a subscription was made with, which is the only one
// that may sign for it (RFC 9749 §4).
func (s *Service) signerOf(ctx context.Context, id int64) (*webpush.Signer, error) {
	s.mu.RLock()
	key := s.keys[id]
	s.mu.RUnlock()
	if key != nil {
		return key.signer, nil
	}
	row, err := s.opts.Store.VAPIDKeyByID(ctx, id)
	if err != nil {
		return nil, err
	}
	if key, err = s.openKey(row); err != nil {
		return nil, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.keys[id] = key
	return key.signer, nil
}

// ApplicationServerKey is the public key clients register their endpoint with.
func (s *Service) ApplicationServerKey() string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.active.signer.PublicKey()
}

// SessionCapabilities are the two capabilities of the JMAP Session object
// (L2-push §5.1), by URI.
func (s *Service) SessionCapabilities() map[string]any {
	return map[string]any{
		jmap.CapWebPushVAPID: map[string]any{"applicationServerKey": s.ApplicationServerKey()},
		jmap.CapPush: map[string]any{
			"emailpushDraft":   6,
			"bodyBytes":        webpush.BodySize,
			"contentPolicy":    s.opts.Content,
			"noticeKinds":      noticeKinds,
			"stateChange":      false,
			"pushHosts":        s.opts.Allow.publicHosts(),
			"maxSubscriptions": maxPerSession,
		},
	}
}

// AccountCapability is what CapPush says about an account.
func (s *Service) AccountCapability() map[string]any {
	return map[string]any{
		"filterConditions": filterConditions,
		"maxFilterDepth":   1,
		"countProperties":  nil, // all four
		"emailProperties":  emailProperties,
	}
}

// ---------------------------------------------------------------------------
// The two contracts this service is the other half of
// ---------------------------------------------------------------------------

// Wanted implements sync.ArrivalRecorder.
func (s *Service) Wanted(accountID int64) bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.interests[accountID].Mail
}

// Hold implements sync.ArrivalRecorder.
func (s *Service) Hold(ctx context.Context, tx pgx.Tx, mailboxID int64, messageIDs []int64, passSize int) error {
	return store.HoldPushCandidates(ctx, tx, mailboxID, messageIDs, passSize)
}

// HoldFailed implements sync.ArrivalRecorder.
func (s *Service) HoldFailed(accountID int64, err error) {
	s.log.Error("push: new mail was stored but could not be recorded for notification", "account_id", accountID, "error", err)
	s.opts.Recorder.CandidateError()
}

// Ready implements sync.ArrivalRecorder. It only takes note: the statement is
// this service's to run, not the sync's to wait for.
func (s *Service) Ready(messageIDs []int64) {
	s.mu.Lock()
	// With the database away nobody empties the list. What does not fit is
	// released by its age (store.EvaluatePushCandidates).
	if len(s.arrived)+len(messageIDs) <= maxArrived {
		s.arrived = append(s.arrived, messageIDs...)
	}
	s.mu.Unlock()
	s.signal()
}

// ---------------------------------------------------------------------------
// The secret of a subscription
// ---------------------------------------------------------------------------

// secret is what is needed to reach a phone. It must not be logged, and has no
// String method that would make that look safe.
type secret struct {
	URL    string `json:"url"`
	P256DH string `json:"p256dh"`
	Auth   string `json:"auth"`
	// Topic is the seed of the silent class's Topic header (§8.2).
	Topic []byte `json:"topic"`
}

func (s *Service) seal(id int64, sec secret) ([]byte, error) {
	raw, err := json.Marshal(sec)
	if err != nil {
		return nil, errors.New("push: encoding a subscription's secret")
	}
	return s.opts.Keyring.Seal(raw, subscriptionAAD(id))
}

func (s *Service) open(p *store.PushSubscription) (secret, error) {
	raw, err := s.opts.Keyring.Open(p.SecretSealed, subscriptionAAD(p.ID))
	if err != nil {
		return secret{}, err
	}
	var sec secret
	if err := json.Unmarshal(raw, &sec); err != nil {
		return secret{}, errors.New("push: a subscription's secret does not decode")
	}
	return sec, nil
}

// reaches reports whether the session may still be told about the account
// (L2-push §5.2, §12 C-7). A session that lost the scope may not.
func (s *Service) reaches(ctx context.Context, sessionID, accountID int64) (bool, error) {
	devices, err := s.opts.Sessions.DevicesOfAccount(ctx, accountID)
	if err != nil {
		return false, err
	}
	return slices.ContainsFunc(devices, func(i session.Info) bool {
		return i.SessionID == sessionID && i.HasScope(session.ScopePush)
	}), nil
}
