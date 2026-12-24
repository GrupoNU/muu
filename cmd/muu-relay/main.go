// Command muu-relay carries notifications from Muu servers to phones: it
// receives standard Web Push and hands it to Apple or Google. It cannot read
// what it carries and keeps no list of devices (docs/specs/L2-push.md §10,
// internal/relay).
//
// Most operators do not need it: the publisher of a phone app runs one, because
// the push keys belong to the app. Whoever builds their own app runs their own.
//
// It speaks plain HTTP and expects a TLS proxy in front. That proxy must not log
// request paths or client addresses either: a path IS a device's endpoint.
// deploy/relay/ has an example that does not, and the guide to run it.
//
// # Configuration
//
//	RELAY_PUBLIC_URL                https origin devices and servers use (required)
//	RELAY_SEAL_KEYS_FILE            "kid:key" per line; the first seals, all open;
//	                                "retired:kid" for a key given up (required)
//	RELAY_MAC_KEY_FILE              key for revocation tokens (required)
//	RELAY_REVOCATIONS_FILE          the revocation list; created if missing (required).
//	                                Its directory also keeps the names of the seal
//	                                keys used so far, to notice a lost one
//	RELAY_ADDR                      listening address (default ":8080")
//	RELAY_ENDPOINT_LIFETIME         how long an endpoint works (default "2160h")
//	RELAY_MAX_BODY                  largest message, in bytes (default 2048)
//	RELAY_DENY_KEYS_FILE            blocked VAPID keys or fingerprints, one per line
//	RELAY_TRUSTED_PROXIES           networks whose X-Forwarded-For is believed
//	RELAY_SUNSET                    announced retirement date, like 2027-12-31
//	RELAY_METRICS_ADDR              listening address of GET /metrics (default: none);
//	                                never expose it
//	RELAY_METRICS_TOKEN_FILE        bearer token it demands, at least 32 characters
//
// At least one platform:
//
//	RELAY_APNS_TEAM_ID              Apple team id
//	RELAY_APNS_KEYS                 "key id:.p8 file", comma separated, up to four.
//	                                Which key serves which environment is found out
//	RELAY_APNS_TOPICS               app bundle ids, comma separated
//
//	RELAY_FCM_PROJECT_ID            Firebase project id
//	RELAY_FCM_CREDENTIALS_FILE      service account key file (JSON)
//	RELAY_FCM_PACKAGES              app package names, comma separated
//	RELAY_FCM_SECONDARY_CREDENTIALS_FILE  a second one, for rotation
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
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/GrupoNU/muu/internal/relay"
	"github.com/GrupoNU/muu/internal/version"
)

func main() {
	showVersion := flag.Bool("version", false, "print version information and exit")
	// The image is distroless: nothing in it but this binary can probe it.
	healthCheck := flag.Bool("health", false, "ask the relay on this host for its status and exit 0 if it answers")
	flag.Parse()
	if *healthCheck {
		if err := probe(os.Getenv("RELAY_ADDR")); err != nil {
			fmt.Fprintf(os.Stderr, "muu-relay: unhealthy: %v\n", err)
			os.Exit(1)
		}
		return
	}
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

// probe asks the relay listening on addr for its status.
func probe(addr string) error {
	if addr == "" {
		addr = defaultAddr
	}
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return errors.New("RELAY_ADDR is not an address")
	}
	if ip := net.ParseIP(host); host == "" || (ip != nil && ip.IsUnspecified()) {
		host = "localhost"
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://"+net.JoinHostPort(host, port)+"/v1/status", http.NoBody) //nolint:gosec // G704: this process's own listening address
	if err != nil {
		return err
	}
	resp, err := http.DefaultClient.Do(req) //nolint:gosec // G704: as above
	if err != nil {
		return err
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("status %d", resp.StatusCode)
	}
	return nil
}

// run is main with its surroundings injected. ready, if set, is told the
// listening addresses: the relay's and the metrics', nil if there is none.
func run(ctx context.Context, environ []string, logs io.Writer, ready func(public, metrics net.Addr)) error {
	// The standard logger is where net/http writes what it was given no other
	// place for, and those messages quote peers and responses.
	log.SetOutput(io.Discard)

	cfg, err := loadConfig(environ)
	if err != nil {
		return err
	}
	logger := slog.New(slog.NewJSONHandler(logs, nil))

	// Beside the revocations, so that whoever keeps one keeps both.
	if err := cfg.sealer.RememberKeys(filepath.Join(filepath.Dir(cfg.revocationsFile), "seal-keys-seen")); err != nil {
		return err
	}
	revocations, err := relay.OpenRevocations(cfg.revocationsFile, time.Now())
	if err != nil {
		return err
	}
	defer func() { _ = revocations.Close() }()

	providers, apps, err := platforms(cfg, logger)
	if err != nil {
		return err
	}
	server, err := relay.NewServer(relay.Options{
		PublicURL:        cfg.publicURL,
		Sealer:           cfg.sealer,
		MACKey:           cfg.macKey,
		Revocations:      revocations,
		Providers:        providers,
		Apps:             apps,
		Denied:           cfg.denied,
		TrustedProxies:   cfg.trustedProxies,
		EndpointLifetime: cfg.endpointLifetime,
		MaxBody:          cfg.maxBody,
		Sunset:           cfg.sunset,
		Logger:           logger,
	})
	if err != nil {
		return err
	}

	ln, err := new(net.ListenConfig).Listen(ctx, "tcp", cfg.addr)
	if err != nil {
		return fmt.Errorf("listening: %w", err)
	}
	metricsLn, err := listenMetrics(ctx, cfg.metricsAddr)
	if err != nil {
		_ = ln.Close()
		return err
	}
	build := version.Get()
	logger.Info("muu-relay is running", "version", build.Version, "commit", build.Commit,
		"apns_apps", strings.Join(cfg.apnsTopics, ","), "apns_keys", len(cfg.apnsKeys),
		"fcm_apps", strings.Join(cfg.fcmPackages, ","), "fcm_credentials", len(cfg.fcmCredentials),
		"metrics", metricsLn != nil)
	if !cfg.sunset.IsZero() {
		logger.Warn("this relay announces its retirement", "date", cfg.sunset.Format(time.DateOnly))
	}
	if len(cfg.trustedProxies) == 0 {
		logger.Warn("RELAY_TRUSTED_PROXIES is empty: behind a proxy, every client shares one registration quota")
	}
	if ready != nil {
		var metricsAddr net.Addr
		if metricsLn != nil {
			metricsAddr = metricsLn.Addr()
		}
		ready(ln.Addr(), metricsAddr)
	}
	err = serve(ctx, server, ln, metricsLn, cfg.metricsToken)
	logger.Info("shutdown complete")
	return err
}

// platforms builds a provider for each configured platform.
func platforms(cfg config, logger *slog.Logger) (map[relay.Platform]relay.Provider, map[relay.Platform][]string, error) {
	providers, apps := map[relay.Platform]relay.Provider{}, map[relay.Platform][]string{}
	if len(cfg.apnsTopics) > 0 {
		apns, err := relay.NewAPNs(relay.APNsOptions{TeamID: cfg.apnsTeam, Keys: cfg.apnsKeys, Logger: logger})
		if err != nil {
			return nil, nil, err
		}
		for _, p := range []relay.Platform{relay.PlatformAPNs, relay.PlatformAPNsSandbox} {
			providers[p], apps[p] = apns, cfg.apnsTopics
		}
	}
	if len(cfg.fcmPackages) > 0 {
		fcm, err := relay.NewFCM(relay.FCMOptions{ProjectID: cfg.fcmProject, Credentials: cfg.fcmCredentials, Logger: logger})
		if err != nil {
			return nil, nil, err
		}
		providers[relay.PlatformFCM], apps[relay.PlatformFCM] = fcm, cfg.fcmPackages
	}
	return providers, apps, nil
}

func listenMetrics(ctx context.Context, addr string) (net.Listener, error) {
	if addr == "" {
		return nil, nil //nolint:nilnil // metrics are off
	}
	ln, err := new(net.ListenConfig).Listen(ctx, "tcp", addr)
	if err != nil {
		return nil, fmt.Errorf("listening for metrics: %w", err)
	}
	return ln, nil
}

// serve runs both listeners; either one failing stops the other.
func serve(ctx context.Context, server *relay.Server, ln, metricsLn net.Listener, token string) error {
	ctx, stop := context.WithCancel(ctx)
	defer stop()
	metricsDone := make(chan error, 1)
	if metricsLn == nil {
		metricsDone <- nil
	} else {
		go func() {
			defer stop()
			metricsDone <- server.ServeMetrics(ctx, metricsLn, token)
		}()
	}
	err := server.Serve(ctx, ln)
	stop()
	return errors.Join(err, <-metricsDone)
}

var errHTTP2Debug = errors.New("GODEBUG=http2debug prints request headers, tokens included; unset it")
