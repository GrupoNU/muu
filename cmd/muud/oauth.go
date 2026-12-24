package main

import (
	"fmt"
	"log/slog"

	"github.com/GrupoNU/muu/internal/authn"
	"github.com/GrupoNU/muu/internal/config"
	"github.com/GrupoNU/muu/internal/crypto"
	"github.com/GrupoNU/muu/internal/jmaphttp"
	"github.com/GrupoNU/muu/internal/metrics"
	"github.com/GrupoNU/muu/internal/notice"
	"github.com/GrupoNU/muu/internal/oauth"
)

// oauthStore is what the sign-in needs of the store.
type oauthStore interface {
	jmaphttp.OAuthStore
	jmaphttp.DomainDirectory
}

// buildOAuthConfig assembles the sign-in for native apps
// (docs/specs/L2-device-sessions.md), or nil when it is off.
func buildOAuthConfig(cfg config.OAuthConfig, st oauthStore, keyring *crypto.Keyring,
	classifier *authn.Classifier, m *metrics.Metrics) (*jmaphttp.OAuthConfig, error) {
	if !cfg.Enabled {
		return nil, nil //nolint:nilnil // "off" is the default, non-error outcome
	}
	clientKey, err := keyring.Derive(oauth.ClientKeyLabel)
	if err != nil {
		return nil, fmt.Errorf("deriving the key of the client ids: %w", err)
	}
	transactionKey, err := keyring.Derive(oauth.TransactionKeyLabel)
	if err != nil {
		return nil, fmt.Errorf("deriving the key of the sign-in page: %w", err)
	}
	out := &jmaphttp.OAuthConfig{
		Store:            st,
		ClientKey:        clientKey,
		TransactionKey:   transactionKey,
		Sealer:           keyring,
		AccessTTL:        cfg.AccessTTL,
		DeviceIdle:       cfg.DeviceIdle,
		DeviceMax:        cfg.DeviceMax,
		RecordIP:         cfg.RecordIP,
		AppPasswordGrace: cfg.AppPasswordGrace,

		KeepOnPasswordChange: cfg.KeepOnPasswordChange,

		Hosts:             cfg.Hosts,
		LimitUnverified:   cfg.LimitUnverified,
		DevicesPerAccount: cfg.DevicesPerAccount,
		AllowLoopback:     cfg.AllowLoopback,
		AllowHTTP:         cfg.AllowHTTP,
	}
	// Never a typed nil inside an interface: nil must keep meaning "none".
	if classifier != nil {
		out.Classifier, out.Standing = classifier, classifier
	}
	if cfg.Discovery {
		out.Discovery = &jmaphttp.DiscoveryConfig{Directory: st}
	}
	if m != nil {
		out.Recorder = m
		if out.Discovery != nil {
			out.Discovery.Recorder = m
		}
	}
	return out, nil
}

// newDeviceNotices is what writes to a mailbox about each new device.
func newDeviceNotices(cfg config.OAuthConfig, st notice.Store, writer notice.Appender, brand func(host string) string, m *metrics.Metrics, logger *slog.Logger) *notice.Worker {
	scheme := "https://"
	if cfg.AllowHTTP {
		scheme = "http://"
	}
	out := notice.Config{
		Store: st, Appender: writer, Off: !cfg.NewDeviceNotice, Log: logger, Brand: brand,
		// Where the web app shows them (web/src/router/routes.ts).
		ListURL: func(host string) string { return scheme + host + "/settings/account" },
	}
	if m != nil {
		out.Count = m.IncNewDeviceNotice
	}
	return notice.New(out)
}

var (
	_ jmaphttp.OAuthRecorder     = (*metrics.Metrics)(nil)
	_ jmaphttp.DiscoveryRecorder = (*metrics.Metrics)(nil)
	_ jmaphttp.SecretExaminer    = (*authn.Classifier)(nil)
)
