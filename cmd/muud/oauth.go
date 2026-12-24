package main

import (
	"fmt"

	"github.com/GrupoNU/muu/internal/authn"
	"github.com/GrupoNU/muu/internal/config"
	"github.com/GrupoNU/muu/internal/crypto"
	"github.com/GrupoNU/muu/internal/jmaphttp"
	"github.com/GrupoNU/muu/internal/metrics"
	"github.com/GrupoNU/muu/internal/oauth"
)

// buildOAuthConfig assembles the sign-in for native apps
// (docs/specs/L2-device-sessions.md), or nil when it is off.
func buildOAuthConfig(cfg config.OAuthConfig, st jmaphttp.OAuthStore, keyring *crypto.Keyring,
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
		Store:             st,
		ClientKey:         clientKey,
		TransactionKey:    transactionKey,
		Sealer:            keyring,
		AccessTTL:         cfg.AccessTTL,
		Hosts:             cfg.Hosts,
		LimitUnverified:   cfg.LimitUnverified,
		DevicesPerAccount: cfg.DevicesPerAccount,
		FailureFloor:      cfg.FailureFloor,
		AllowLoopback:     cfg.AllowLoopback,
		AllowHTTP:         cfg.AllowHTTP,
	}
	// Never a typed nil inside an interface: nil must keep meaning "none".
	if classifier != nil {
		out.Classifier = classifier
	}
	if m != nil {
		out.Recorder = m
	}
	return out, nil
}

var (
	_ jmaphttp.OAuthRecorder  = (*metrics.Metrics)(nil)
	_ jmaphttp.SecretExaminer = (*authn.Classifier)(nil)
)
