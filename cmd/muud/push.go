package main

import (
	"context"
	"fmt"
	"log/slog"
	"time"

	"github.com/GrupoNU/muu/internal/blob"
	"github.com/GrupoNU/muu/internal/clockguard"
	"github.com/GrupoNU/muu/internal/config"
	"github.com/GrupoNU/muu/internal/crypto"
	"github.com/GrupoNU/muu/internal/jmap"
	"github.com/GrupoNU/muu/internal/jmap/mail"
	"github.com/GrupoNU/muu/internal/jmaphttp"
	"github.com/GrupoNU/muu/internal/metrics"
	"github.com/GrupoNU/muu/internal/push"
	"github.com/GrupoNU/muu/internal/session"
	"github.com/GrupoNU/muu/internal/store"
	syncengine "github.com/GrupoNU/muu/internal/sync"
)

// Server push's wiring (docs/specs/L2-push.md). It sits between the other two
// components: the sync engine tells it what arrived, and the JMAP server lets
// phones subscribe. nil is push off, and every method below then answers what
// the daemon did before push existed.

type pushComponents struct {
	clock *clockguard.Guard
	store *store.Store
	svc   *push.Service
}

// startPush prepares push, or returns nil when it is off.
//
// A setting that makes no sense stops the daemon, like any other. Anything else
// that goes wrong does not: it is logged, and the mail is served without push.
func startPush(ctx context.Context, cfg config.Config, logger *slog.Logger, m *metrics.Metrics) (*pushComponents, error) {
	if !cfg.Push.Enabled {
		return nil, nil //nolint:nilnil // "disabled" is a valid, non-error outcome
	}
	allow, err := push.ParseAllow(cfg.Push.Allow)
	if err != nil {
		return nil, fmt.Errorf("MUU_PUSH_ALLOW: %w", err)
	}
	keyring, err := crypto.LoadKeyring()
	if err != nil {
		return nil, fmt.Errorf("loading the master keyring for push: %w", err)
	}
	comp, err := buildPush(ctx, cfg, allow, keyring, logger, m)
	if err != nil {
		logger.Error("server push could not start; the daemon goes on without it", "error", err)
		return nil, nil //nolint:nilnil // as if it were off
	}

	// The one line that says whom this server may now talk to (§9.1).
	logger.Info("server push is on: muud may connect to these hosts to deliver notifications",
		"hosts", allow.Hosts(), "private", allow.PrivateServices(), "content", cfg.Push.Content)
	if len(allow) == 0 {
		logger.Warn("server push has no push service to use; no device will be able to subscribe",
			"hint", "this version does not name the publisher's relay yet: set MUU_PUSH_ALLOW=name=host")
	}
	if !cfg.Sync.Enabled || !cfg.Sync.WatcherEnabled {
		logger.Warn("server push is on and the push watcher is off: notifications will be late, or never come",
			"hint", "MUU_SYNC_ENABLED=1 and MUU_SYNC_WATCHER=1")
	}
	return comp, nil
}

func buildPush(ctx context.Context, cfg config.Config, allow push.Allowlist, keyring *crypto.Keyring, logger *slog.Logger, m *metrics.Metrics) (*pushComponents, error) {
	st, err := store.Open(ctx, store.Config{DSN: cfg.DatabaseURL})
	if err != nil {
		return nil, fmt.Errorf("opening store for push: %w", err)
	}
	lastTrace, err := st.ClockTrace(ctx)
	if err != nil {
		st.Close()
		return nil, err
	}
	comp := &pushComponents{store: st, clock: clockguard.New(lastTrace, logger)}
	blobs, err := blob.New(blob.Config{Root: cfg.Sync.BlobRoot, Pool: st.Pool()})
	if err != nil {
		st.Close()
		return nil, err
	}
	// Only for the state strings and the counters, which must be the ones
	// Email/get and Mailbox/get answer with.
	states, err := mail.NewAdapter(st, blobs)
	if err != nil {
		st.Close()
		return nil, err
	}
	opts := push.Options{
		Store: st, Keyring: keyring, Sessions: store.SessionDirectory{Store: st}, Mail: states,
		Allow: allow, Content: cfg.Push.Content, AlertTTL: cfg.Push.AlertTTL,
		SilentTTL: cfg.Push.SilentTTL, SilentInterval: cfg.Push.SilentInterval, CatchUpMaxAge: cfg.Push.CatchUpMaxAge,
		FreshWindow: cfg.Push.FreshWindow, BulkThreshold: cfg.Push.BulkThreshold,
		SendTimeout: cfg.Push.SendTimeout, DeadAfter: cfg.Push.DeadAfter, Workers: cfg.Push.Workers,
		// Each device may have a subscription and, while it renews it, another.
		MaxPerAccount: 2 * cfg.JMAP.OAuth.DevicesPerAccount,
		Logger:        logger,
		ClockDoubtful: comp.clock.Doubtful,
	}
	var measured *metrics.Push
	if m != nil {
		measured = m.NewPush(allow.Services())
		opts.Recorder = measured
	}
	if comp.svc, err = push.New(ctx, opts); err != nil {
		st.Close()
		return nil, err
	}
	if measured != nil {
		measured.Collect(pushSources(comp.svc, st, logger))
	}
	return comp, nil
}

// pushSources reads the gauges. A database that does not answer is no number, and
// not zero.
func pushSources(svc *push.Service, st *store.Store, logger *slog.Logger) metrics.PushSources {
	read := func(what string, f func(ctx context.Context) error) bool {
		ctx, cancel := context.WithTimeout(context.Background(), scrapeCollectTimeout)
		defer cancel()
		if err := f(ctx); err != nil {
			logger.Warn("metrics: "+what+" failed", "error", err)
			return false
		}
		return true
	}
	return metrics.PushSources{
		Subscriptions: func() (samples []metrics.Sample, ok bool) {
			ok = read("counting push subscriptions", func(ctx context.Context) error {
				counts, err := st.PushSubscriptionCounts(ctx)
				for _, c := range counts {
					samples = append(samples, metrics.Sample{
						Labels: metrics.Labels{"state": c.State, "service": c.Service}, Value: float64(c.Count)})
				}
				return err
			})
			return samples, ok
		},
		Queue: func() (pending int64, oldest time.Duration, ok bool) {
			ok = read("measuring the push queue", func(ctx context.Context) error {
				n, since, err := st.PushQueue(ctx)
				if pending = n; since != nil {
					oldest = max(0, time.Since(*since))
				}
				return err
			})
			return pending, oldest, ok
		},
		Paused:  svc.Paused,
		Sunsets: svc.Sunsets,
	}
}

// clockGuard is the one push watches the clock with, or nil: one doubts for all.
func (c *pushComponents) clockGuard() *clockguard.Guard {
	if c == nil {
		return nil
	}
	return c.clock
}

// arrivals is who the sync engine tells about new mail. Never a typed nil: nil
// must keep meaning "nobody".
func (c *pushComponents) arrivals() syncengine.ArrivalRecorder {
	if c == nil {
		return nil
	}
	return c.svc
}

// hook is told about every session that ends.
func (c *pushComponents) hook() session.RevocationHook {
	if c == nil {
		return session.NopRevocationHook{}
	}
	return c.svc
}

// notices is where a new sign-in tells the other devices. The devices' sign-in
// (L2-device-sessions §7) is what calls it.
func (c *pushComponents) notices() session.NoticeSink {
	if c == nil {
		return session.NopNoticeSink{}
	}
	return c.svc
}

// mailReturned is told of each snoozed mail that comes back.
func (c *pushComponents) mailReturned() func(ctx context.Context, accountID, messageID int64) {
	if c == nil {
		return nil
	}
	return c.svc.MailReturned
}

// sendFailed is told of each submission given up.
func (c *pushComponents) sendFailed() func(ctx context.Context, accountID, submissionID int64) {
	if c == nil {
		return nil
	}
	return c.svc.SendFailed
}

// advertiser is what the Session object says about push.
func (c *pushComponents) advertiser() jmaphttp.PushAdvertiser {
	if c == nil {
		return nil
	}
	return c.svc
}

func (c *pushComponents) register(r *jmap.Registry, limits jmap.Limits) {
	if c != nil {
		c.svc.Register(r, limits)
	}
}

func (c *pushComponents) start(broker *syncengine.Broker) {
	if c != nil {
		broker.Observe(c.svc.Changed)
		c.svc.Start()
	}
}

// shutdown runs after the JMAP server's, so that nobody is subscribing any more.
func (c *pushComponents) shutdown(ctx context.Context) {
	if c == nil {
		return
	}
	c.svc.Stop(ctx)
	c.store.Close()
}
