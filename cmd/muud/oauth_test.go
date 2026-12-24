package main

import (
	"bytes"
	"testing"
	"time"

	"github.com/GrupoNU/muu/internal/config"
	"github.com/GrupoNU/muu/internal/crypto"
	"github.com/GrupoNU/muu/internal/jmaphttp"
	"github.com/GrupoNU/muu/internal/metrics"
	"github.com/GrupoNU/muu/internal/store"
)

func TestOAuthResultConstantsAgree(t *testing.T) {
	for _, p := range [][2]string{
		{jmaphttp.OAuthResultOK, metrics.OAuthOK},
		{jmaphttp.OAuthResultInvalidCredentials, metrics.OAuthInvalidCredentials},
		{jmaphttp.OAuthResultRateLimited, metrics.OAuthRateLimited},
		{jmaphttp.OAuthResultAccount, metrics.OAuthAccount},
		{jmaphttp.OAuthResultAppPassword, metrics.OAuthAppPassword},
		{jmaphttp.OAuthResultUnverifiable, metrics.OAuthUnverifiable},
		{jmaphttp.OAuthResultClientInvalid, metrics.OAuthClientInvalid},
		{jmaphttp.OAuthResultBackend, metrics.OAuthBackend},
		{jmaphttp.OAuthGrantCode, metrics.OAuthGrantCode},
		{jmaphttp.OAuthGrantRefresh, metrics.OAuthGrantRefresh},
		{jmaphttp.OAuthGrantOther, metrics.OAuthGrantOther},
		{jmaphttp.OAuthResultInvalid, metrics.OAuthInvalid},
		{jmaphttp.OAuthResultReuse, metrics.OAuthReuse},
		{jmaphttp.OAuthResultDPoP, metrics.OAuthDPoP},
		{jmaphttp.OAuthResultRetry, metrics.OAuthRetry},
		{jmaphttp.OAuthResultRevoked, metrics.OAuthRevoked},
		{jmaphttp.RefreshReuseReplaced, metrics.RefreshReuseReplaced},
		{jmaphttp.RefreshReuseRetries, metrics.RefreshReuseRetries},
		{jmaphttp.CheckPassword, metrics.CheckPassword},
		{jmaphttp.CheckAppPassword, metrics.CheckAppPassword},
		{jmaphttp.CheckUnchanged, metrics.CheckUnchanged},
		{jmaphttp.CheckChanged, metrics.CheckChanged},
		{jmaphttp.CheckUnknown, metrics.CheckUnknown},
		{jmaphttp.DPoPAtToken, metrics.DPoPAtToken},
		{jmaphttp.DPoPAtResource, metrics.DPoPAtResource},
		{jmaphttp.DPoPResultOK, metrics.DPoPOK},
		{jmaphttp.DPoPResultNonce, metrics.DPoPNonce},
		{jmaphttp.DPoPResultReplay, metrics.DPoPReplay},
		{jmaphttp.DPoPResultInvalid, metrics.DPoPInvalid},
		{jmaphttp.DPoPResultKeyMismatch, metrics.DPoPKeyMismatch},
		{jmaphttp.DPoPResultSkew, metrics.DPoPSkew},
		{jmaphttp.DPoPResultFull, metrics.DPoPFull},
		{jmaphttp.DiscoveryHere, metrics.DiscoveryHere},
		{jmaphttp.DiscoveryElsewhere, metrics.DiscoveryElsewhere},
		{jmaphttp.DiscoveryUnknown, metrics.DiscoveryUnknown},
		{jmaphttp.DiscoveryMalformed, metrics.DiscoveryMalformed},
		{jmaphttp.DiscoveryRateLimited, metrics.DiscoveryRateLimited},
		{jmaphttp.DiscoveryBackend, metrics.DiscoveryBackend},
	} {
		if p[0] != p[1] {
			t.Errorf("jmaphttp has %q, metrics has %q", p[0], p[1])
		}
	}
}

func TestOAuthWiring(t *testing.T) {
	k, err := crypto.NewKey(1, bytes.Repeat([]byte{7}, crypto.KeySize))
	if err != nil {
		t.Fatal(err)
	}
	kr, err := crypto.NewKeyring(k)
	if err != nil {
		t.Fatal(err)
	}
	if off, err := buildOAuthConfig(config.OAuthConfig{}, &store.Store{}, kr, nil, nil); off != nil || err != nil {
		t.Errorf("off by default: %+v %v", off, err)
	}
	on, err := buildOAuthConfig(config.OAuthConfig{Enabled: true, AccessTTL: 20 * time.Minute}, &store.Store{}, kr, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	// A typed nil in either would be taken for the real thing.
	if on.Classifier != nil || on.Standing != nil || on.Recorder != nil || on.Discovery != nil {
		t.Errorf("%+v", on)
	}
	if on.Sealer == nil || on.AccessTTL != 20*time.Minute {
		t.Errorf("%+v", on)
	}
	on, err = buildOAuthConfig(config.OAuthConfig{Enabled: true, Discovery: true}, &store.Store{}, kr, nil, nil)
	if err != nil || on.Discovery == nil || on.Discovery.Directory == nil || on.Discovery.Recorder != nil {
		t.Errorf("%+v %v", on, err)
	}
	if bytes.Equal(on.ClientKey, on.TransactionKey) || len(on.ClientKey) != 32 {
		t.Error("one key for two purposes")
	}
}
