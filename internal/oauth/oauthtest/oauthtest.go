// Package oauthtest is the phone's half of DPoP (RFC 9449), for tests: a key and
// the proofs it signs. Nothing the daemon runs imports it.
//
// It is also the shortest answer to "what exactly must a client send?". Proof
// is what an app does before every request; the end-to-end tests of
// internal/jmaphttp use it to go through a whole sign-in the way an app does.
package oauthtest

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"maps"
	"testing"
	"time"
)

var b64 = base64.RawURLEncoding

// Key is an app's key. On a phone it is in the Secure Enclave or in StrongBox,
// and only signs.
type Key struct {
	t       *testing.T
	private *ecdsa.PrivateKey
}

// NewKey draws one.
func NewKey(t *testing.T) *Key {
	t.Helper()
	k, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	return &Key{t: t, private: k}
}

// JWK is the public key as a proof carries it.
func (k *Key) JWK() map[string]any {
	k.t.Helper()
	point, err := k.private.PublicKey.Bytes() // 4, X and Y
	if err != nil {
		k.t.Fatal(err)
	}
	return map[string]any{"kty": "EC", "crv": "P-256", "x": b64.EncodeToString(point[1:33]), "y": b64.EncodeToString(point[33:])}
}

// Thumbprint is what an app sends as dpop_jkt (RFC 7638).
func (k *Key) Thumbprint() string {
	k.t.Helper()
	j, err := json.Marshal(k.JWK()) // sorted and without spaces, as the RFC asks
	if err != nil {
		k.t.Fatal(err)
	}
	sum := sha256.Sum256(j)
	return b64.EncodeToString(sum[:])
}

// Claims are the claims of a proof for one request. token is the access token
// that goes with it, "" at the token endpoint; nonce is the last one the server
// gave, "" for none yet.
func Claims(method, uri, nonce, token string, now time.Time) map[string]any {
	c := map[string]any{"jti": rand.Text(), "htm": method, "htu": uri, "iat": now.Unix()}
	if nonce != "" {
		c["nonce"] = nonce
	}
	if token != "" {
		sum := sha256.Sum256([]byte(token))
		c["ath"] = b64.EncodeToString(sum[:])
	}
	return c
}

// Proof signs claims into the value of the DPoP header.
func (k *Key) Proof(claims map[string]any) string {
	return k.Sign(map[string]any{"typ": "dpop+jwt", "alg": "ES256", "jwk": k.JWK()}, claims)
}

// Sign signs any header and claims, good or bad.
func (k *Key) Sign(header, claims map[string]any) string {
	k.t.Helper()
	input := segment(k.t, header) + "." + segment(k.t, claims)
	digest := sha256.Sum256([]byte(input))
	r, s, err := ecdsa.Sign(rand.Reader, k.private, digest[:])
	if err != nil {
		k.t.Fatal(err)
	}
	sig := make([]byte, 64) // R and S side by side: JOSE, not ASN.1
	r.FillBytes(sig[:32])
	s.FillBytes(sig[32:])
	return input + "." + b64.EncodeToString(sig)
}

// SignASN1 is Sign with the signature in the form most libraries give, which
// JOSE does not accept.
func (k *Key) SignASN1(header, claims map[string]any) string {
	k.t.Helper()
	input := segment(k.t, header) + "." + segment(k.t, claims)
	digest := sha256.Sum256([]byte(input))
	sig, err := ecdsa.SignASN1(rand.Reader, k.private, digest[:])
	if err != nil {
		k.t.Fatal(err)
	}
	return input + "." + b64.EncodeToString(sig)
}

// With is a copy of claims, or of a header, with some members replaced; nil
// removes one.
func With(m map[string]any, change map[string]any) map[string]any {
	out := maps.Clone(m)
	for k, v := range change {
		if v == nil {
			delete(out, k)
		} else {
			out[k] = v
		}
	}
	return out
}

func segment(t *testing.T, v any) string {
	t.Helper()
	j, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return b64.EncodeToString(j)
}
