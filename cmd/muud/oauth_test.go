package main

import (
	"bytes"
	"testing"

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
	on, err := buildOAuthConfig(config.OAuthConfig{Enabled: true}, &store.Store{}, kr, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	// A typed nil in either would be taken for the real thing.
	if on.Classifier != nil || on.Recorder != nil {
		t.Errorf("%+v", on)
	}
	if bytes.Equal(on.ClientKey, on.TransactionKey) || len(on.ClientKey) != 32 {
		t.Error("one key for two purposes")
	}
}
