// Command muu-relay carries notifications from Muu servers to phones: it
// receives standard Web Push and hands it to Apple. It cannot read what it
// carries and keeps no list of devices (docs/specs/L2-push.md §10,
// internal/relay).
//
// Most operators do not need it: the publisher of a phone app runs one, because
// the push keys belong to the app. Whoever builds their own app runs their own.
//
// It speaks plain HTTP and expects a TLS proxy in front. That proxy must not log
// request paths or client addresses either: a path IS a device's endpoint.
//
// # Configuration
//
//	RELAY_PUBLIC_URL                https origin devices and servers use (required)
//	RELAY_SEAL_KEYS_FILE            "kid:key" per line; the first seals, all open (required)
//	RELAY_MAC_KEY_FILE              key for revocation tokens (required)
//	RELAY_REVOCATIONS_FILE          the revocation list; created if missing (required)
//	RELAY_APNS_TEAM_ID              Apple team id (required)
//	RELAY_APNS_KEY_ID               id of the APNs key (required)
//	RELAY_APNS_KEY_FILE             the .p8 file (required)
//	RELAY_APNS_TOPICS               app bundle ids, comma separated (required)
//	RELAY_APNS_SECONDARY_KEY_ID     a second APNs key, used when Apple refuses the
//	RELAY_APNS_SECONDARY_KEY_FILE   first: for rotation, or one key per environment
//	RELAY_ADDR                      listening address (default ":8080")
//	RELAY_ENDPOINT_LIFETIME         how long an endpoint works (default "2160h")
//	RELAY_MAX_BODY                  largest message, in bytes (default 2048)
//	RELAY_DENY_KEYS_FILE            blocked VAPID keys or fingerprints, one per line
//	RELAY_TRUSTED_PROXIES           networks whose X-Forwarded-For is believed
//
// Keys are 32 random bytes in base64 (openssl rand -base64 32). They are read
// from files only: no variable holds one. Files are read at startup, so a
// change needs a restart, which loses nothing but in-memory quotas.
//
// A RELAY_ variable this binary does not know is an error, not a surprise.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"log/slog"
	"net"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/GrupoNU/muu/internal/relay"
	"github.com/GrupoNU/muu/internal/version"
)

func main() {
	showVersion := flag.Bool("version", false, "print version information and exit")
	flag.Parse()
	if *showVersion {
		v := version.Get()
		fmt.Printf("muu-relay %s (commit %s, built %s, %s)\n", v.Version, v.Commit, v.Date, v.Go)
		return
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	err := run(ctx, os.Environ(), os.Stderr, nil)
	stop()
	if err != nil {
		fmt.Fprintf(os.Stderr, "muu-relay: %v\n", err)
		os.Exit(1)
	}
}

// run is main with its surroundings injected. ready, if set, is told the
// listening address.
func run(ctx context.Context, environ []string, logs io.Writer, ready func(net.Addr)) error {
	// The standard logger is where net/http writes what it was given no other
	// place for, and those messages quote peers and responses.
	log.SetOutput(io.Discard)

	cfg, err := loadConfig(environ)
	if err != nil {
		return err
	}
	logger := slog.New(slog.NewJSONHandler(logs, nil))

	revocations, err := relay.OpenRevocations(cfg.revocationsFile, time.Now())
	if err != nil {
		return err
	}
	defer func() { _ = revocations.Close() }()

	apns, err := relay.NewAPNs(relay.APNsOptions{TeamID: cfg.apnsTeam, Keys: cfg.apnsKeys, Logger: logger})
	if err != nil {
		return err
	}
	server, err := relay.NewServer(relay.Options{
		PublicURL:        cfg.publicURL,
		Sealer:           cfg.sealer,
		MACKey:           cfg.macKey,
		Revocations:      revocations,
		Providers:        map[relay.Platform]relay.Provider{relay.PlatformAPNs: apns, relay.PlatformAPNsSandbox: apns},
		Apps:             map[relay.Platform][]string{relay.PlatformAPNs: cfg.apnsTopics, relay.PlatformAPNsSandbox: cfg.apnsTopics},
		Denied:           cfg.denied,
		TrustedProxies:   cfg.trustedProxies,
		EndpointLifetime: cfg.endpointLifetime,
		MaxBody:          cfg.maxBody,
		Logger:           logger,
	})
	if err != nil {
		return err
	}

	ln, err := new(net.ListenConfig).Listen(ctx, "tcp", cfg.addr)
	if err != nil {
		return fmt.Errorf("listening: %w", err)
	}
	build := version.Get()
	logger.Info("muu-relay is running", "version", build.Version, "commit", build.Commit,
		"apps", strings.Join(cfg.apnsTopics, ","), "apns_keys", len(cfg.apnsKeys))
	if len(cfg.trustedProxies) == 0 {
		logger.Warn("RELAY_TRUSTED_PROXIES is empty: behind a proxy, every client shares one registration quota")
	}
	if ready != nil {
		ready(ln.Addr())
	}
	err = server.Serve(ctx, ln)
	logger.Info("shutdown complete")
	return err
}

var errHTTP2Debug = errors.New("GODEBUG=http2debug prints request headers, tokens included; unset it")
