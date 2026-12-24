package notice

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"slices"
	"time"

	"github.com/GrupoNU/muu/internal/store"
	syncengine "github.com/GrupoNU/muu/internal/sync"
)

const (
	// interval is how often what is owed is looked for, besides at each sign-in.
	interval = 30 * time.Second
	// page is how many are read at a time.
	page = 100
	// keepTrying is how long after the sign-in a notice still makes sense.
	keepTrying = 3 * 24 * time.Hour
	// attemptTimeout bounds one message.
	attemptTimeout = time.Minute

	// atOnce is how many messages a mailbox gets in groupFor. What comes after that
	// waits for the hour to pass and goes in one: whoever has the password can sign
	// in again and again, and must not be able to fill the mailbox, or bury the
	// first message.
	//
	// Except a device of an app or a platform the owner was never told of: that is
	// the one that is not theirs, more likely than not, and it does not wait. The
	// names are what a device says, so whoever changes them each time gets atMost.
	atOnce   = 3
	atMost   = 10
	groupFor = time.Hour

	firstRetry = time.Minute
	lastRetry  = time.Hour
)

// The results, which are the states of the row and the labels of
// muu_new_device_notice_total.
const (
	Sent    = "sent"
	Failed  = "failed"
	Skipped = "skipped"
)

// Store is what the worker reads and writes. *store.Store satisfies it.
type Store interface {
	PendingDeviceNotices(ctx context.Context, afterID int64, limit int) ([]store.DeviceNotice, error)
	SettleDeviceNotice(ctx context.Context, sessionID int64, state string) error
	GetMailboxByRole(ctx context.Context, accountID int64, role store.MailboxRole) (store.Mailbox, error)
	MailboxContainsMessageID(ctx context.Context, mailboxID int64, messageID string) (bool, error)
	GetPrefs(ctx context.Context, accountID int64) (store.PrefsRecord, error)
}

// Appender puts a message in a mailbox. *sync.WriteExecutor satisfies it.
type Appender interface {
	ApplyAppend(ctx context.Context, accountID, mailboxID int64, raw []byte, flags []string) (syncengine.AppendedMessage, error)
}

var (
	_ Store    = (*store.Store)(nil)
	_ Appender = (*syncengine.WriteExecutor)(nil)
)

// Config configures a Worker. Everything but Count is required.
type Config struct {
	Store    Store
	Appender Appender
	// Off settles what is owed without writing anything
	// (MUU_NEW_DEVICE_NOTICE=0), so that turning it on again does not tell of
	// what is long past.
	Off bool
	// Brand is the name a host goes by.
	Brand func(host string) string
	// Count is told each result. Optional.
	Count func(result string)
	Log   *slog.Logger
}

// Worker writes the notices that sessions were born owing.
type Worker struct {
	cfg  Config
	wake chan struct{}
	now  func() time.Time
	// retries is when each mailbox that failed is tried again, and written when the
	// latest messages to each were. In memory: after a restart all are tried at
	// once, and one that did arrive is recognized.
	retries map[int64]retry
	written map[int64][]time.Time
}

type retry struct {
	at   time.Time
	wait time.Duration
}

// New makes a Worker.
func New(cfg Config) *Worker {
	return &Worker{cfg: cfg, wake: make(chan struct{}, 1), now: time.Now, retries: map[int64]retry{}, written: map[int64][]time.Time{}}
}

// Wake has it look now. It never blocks.
func (w *Worker) Wake() {
	select {
	case w.wake <- struct{}{}:
	default:
	}
}

// Run works until ctx ends.
func (w *Worker) Run(ctx context.Context) {
	t := time.NewTicker(interval)
	defer t.Stop()
	for {
		w.pass(ctx)
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		case <-w.wake:
		}
	}
}

// pass goes once over everything that is owed. A mailbox that fails does not hold up
// the others.
func (w *Worker) pass(ctx context.Context) {
	w.forget()
	var after int64
	owedTo := map[int64][]store.DeviceNotice{}
	defer func() {
		for _, accountID := range slices.Sorted(maps.Keys(owedTo)) {
			if ctx.Err() == nil {
				w.write(ctx, accountID, owedTo[accountID])
			}
		}
	}()
	for ctx.Err() == nil {
		owed, err := w.cfg.Store.PendingDeviceNotices(ctx, after, page)
		if err != nil {
			w.warn(ctx, "reading the notices of new devices failed", err)
			return
		}
		for _, n := range owed {
			after = n.SessionID
			if w.stillOwed(ctx, n) {
				owedTo[n.AccountID] = append(owedTo[n.AccountID], n)
			}
		}
		if len(owed) < page {
			return
		}
	}
}

// stillOwed settles what is not to be written, and reports the rest.
//
// It is also about a session that is over by now: whoever took everything and left
// is who this is for.
func (w *Worker) stillOwed(ctx context.Context, n store.DeviceNotice) bool {
	if w.cfg.Off || n.AccountID == 0 {
		w.settle(ctx, n, Skipped)
		return false
	}
	if w.now().Sub(n.CreatedAt) > keepTrying {
		w.cfg.Log.Error("notice: a mailbox could not be told of a new device, and will not be. Is it full?",
			"account_id", n.AccountID, "device", n.PublicID)
		w.settle(ctx, n, Failed)
		return false
	}
	return true
}

// write puts one message about everything a mailbox is owed, if it is time.
func (w *Worker) write(ctx context.Context, accountID int64, owed []store.DeviceNotice) {
	now := w.now()
	if r, ok := w.retries[accountID]; ok && now.Before(r.at) {
		return
	}
	if n := len(w.written[accountID]); n >= atMost ||
		(n >= atOnce && !slices.ContainsFunc(owed, func(n store.DeviceNotice) bool { return n.NewKind })) {
		return
	}
	attempt, cancel := context.WithTimeout(ctx, attemptTimeout)
	defer cancel()
	if err := w.put(attempt, accountID, owed, now); err != nil {
		r := w.retries[accountID]
		r.wait = min(max(2*r.wait, firstRetry), lastRetry)
		r.at = now.Add(r.wait)
		w.retries[accountID] = r
		w.warn(ctx, "a mailbox could not be told of a new device; it will be tried again", err, "account_id", accountID)
		return
	}
	delete(w.retries, accountID)
	w.written[accountID] = append(w.written[accountID], now)
	for _, n := range owed {
		w.settle(ctx, n, Sent)
	}
}

// forget drops what was written longer than groupFor ago, and the retries long due:
// those of a mailbox that is owed nothing any more.
func (w *Worker) forget() {
	now := w.now()
	for accountID, at := range w.written {
		if at = slices.DeleteFunc(at, func(t time.Time) bool { return now.Sub(t) >= groupFor }); len(at) == 0 {
			delete(w.written, accountID)
		} else {
			w.written[accountID] = at
		}
	}
	maps.DeleteFunc(w.retries, func(_ int64, r retry) bool { return now.Sub(r.at) > keepTrying })
}

func (w *Worker) put(ctx context.Context, accountID int64, owed []store.DeviceNotice, now time.Time) error {
	inbox, err := w.cfg.Store.GetMailboxByRole(ctx, accountID, store.RoleInbox)
	if err != nil {
		return fmt.Errorf("finding the inbox: %w", err)
	}
	if there, err := w.cfg.Store.MailboxContainsMessageID(ctx, inbox.ID, messageID(owed)); err != nil || there {
		return err
	}
	lang := ""
	switch p, err := w.cfg.Store.GetPrefs(ctx, accountID); {
	case err == nil:
		lang = p.Prefs.Language
	case !errors.Is(err, store.ErrPrefsUnknownVersion):
		return err
	}
	_, err = w.cfg.Appender.ApplyAppend(ctx, accountID, inbox.ID, message(owed, lang, w.cfg.Brand(owed[len(owed)-1].Host), now), nil)
	return err
}

func (w *Worker) settle(ctx context.Context, n store.DeviceNotice, state string) {
	if err := w.cfg.Store.SettleDeviceNotice(ctx, n.SessionID, state); err != nil {
		w.warn(ctx, "recording a notice failed", err, "device", n.PublicID)
		return
	}
	if w.cfg.Count != nil {
		w.cfg.Count(state)
	}
}

// warn logs a failure, unless it is only the daemon stopping.
func (w *Worker) warn(ctx context.Context, msg string, err error, attrs ...any) {
	if ctx.Err() == nil {
		w.cfg.Log.Warn("notice: "+msg, append(attrs, "error", err)...)
	}
}
