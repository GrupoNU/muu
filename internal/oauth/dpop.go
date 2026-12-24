package oauth

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"math/big"
	"net/url"
	"strings"
	"time"
)

// DPoP proofs (RFC 9449 §4): a JWT the app signs for each request with a key
// that never leaves the phone, which makes a stolen token useless to whoever
// does not have the phone.
//
// Checking one takes two steps, because the second needs to know whose proof it
// should be. CheckProof answers "is this a fresh proof, for this very request?".
// The caller then compares the key with the one the code or the session is bound
// to, the token with the one presented, and only then has Replays remember it:
// in that order nobody can make this server remember anything without holding a
// key it already knows.

const (
	// maxProofLen bounds the header. One of the app's is about 600 bytes.
	maxProofLen = 4096

	// The length of a jti: 96 random bits, the least RFC 9449 §4.2 suggests,
	// are 16 characters.
	minJTILen = 16
	maxJTILen = 64

	// proofClockSkew is how far iat may be from this server's clock. The nonce
	// is what keeps a proof fresh; this only finds a phone whose clock is wrong
	// enough to trouble it elsewhere.
	proofClockSkew = 15 * time.Minute
)

// Why a proof is refused. ErrProof covers everything that generating another
// proof fixes; what exactly was wrong goes wrapped with it, in fixed words, for
// a debug log.
var (
	ErrProof = errors.New("oauth: the DPoP proof is not valid")
	// ErrProofNonce asks for another proof with the nonce the server gives.
	ErrProofNonce = errors.New("oauth: the DPoP proof needs a current nonce")
	// ErrProofClock is an iat too far from this server's clock.
	ErrProofClock = errors.New("oauth: the DPoP proof is dated too far from now")
)

func badProof(why string) error { return fmt.Errorf("%w: %s", ErrProof, why) }

// Proof is a checked proof: signed by the key with this thumbprint, for the
// request it came with, with a nonce of this server's.
type Proof struct {
	// Thumbprint is the RFC 7638 SHA-256 thumbprint of the key.
	Thumbprint string

	ath   string
	jti   [sha256.Size]byte
	epoch int64
}

// ForToken reports whether the proof was made for the access token with this
// SHA-256 (RFC 9449 §4.3, point 12).
func (p Proof) ForToken(hash []byte) bool { return p.ath == b64.EncodeToString(hash) }

type proofHeader struct {
	Type string                     `json:"typ"`
	Alg  string                     `json:"alg"`
	JWK  map[string]json.RawMessage `json:"jwk"`
	Crit json.RawMessage            `json:"crit"`
}

type proofClaims struct {
	ID     string   `json:"jti"`
	Method string   `json:"htm"`
	URI    string   `json:"htu"`
	Issued *float64 `json:"iat"`
	Nonce  string   `json:"nonce"`
	Token  string   `json:"ath"`
}

// CheckProof checks the DPoP headers of a request against RFC 9449 §4.3, as far
// as that does not depend on who should have signed. method and uri are the
// request's; uri comes from the server's own configuration, never from what a
// proxy says the scheme was.
func CheckProof(headers []string, method, uri string, nonces *Nonces, now time.Time) (Proof, error) {
	if len(headers) != 1 {
		return Proof{}, badProof(fmt.Sprintf("%d DPoP headers", len(headers)))
	}
	raw := headers[0]
	if len(raw) > maxProofLen {
		return Proof{}, badProof("too long")
	}
	parts := strings.Split(raw, ".")
	if len(parts) != 3 {
		return Proof{}, badProof("not a JWT")
	}
	var h proofHeader
	var c proofClaims
	if !decodeSegment(parts[0], &h) || !decodeSegment(parts[1], &c) {
		return Proof{}, badProof("not a JWT")
	}
	switch {
	case h.Type != "dpop+jwt":
		return Proof{}, badProof("typ")
	case h.Alg != "ES256":
		return Proof{}, badProof("alg")
	case h.Crit != nil:
		// RFC 7515 §4.1.11: an extension not understood must not be ignored.
		return Proof{}, badProof("crit")
	}
	key, thumbprint, err := proofKey(h.JWK)
	if err != nil {
		return Proof{}, err
	}
	// JWS signs with R and S side by side (RFC 7518 §3.4), not in ASN.1.
	sig, err := b64.DecodeString(parts[2])
	if err != nil || len(sig) != 64 {
		return Proof{}, badProof("signature")
	}
	digest := sha256.Sum256([]byte(raw[:len(parts[0])+1+len(parts[1])]))
	if !ecdsa.Verify(key, digest[:], new(big.Int).SetBytes(sig[:32]), new(big.Int).SetBytes(sig[32:])) {
		return Proof{}, badProof("signature")
	}

	want, ok := normalizeURI(uri)
	if got, valid := normalizeURI(c.URI); !ok || !valid || got != want {
		return Proof{}, badProof("htu")
	}
	switch {
	case c.Method != method:
		return Proof{}, badProof("htm")
	case c.Issued == nil:
		return Proof{}, badProof("iat")
	case len(c.ID) < minJTILen || len(c.ID) > maxJTILen:
		return Proof{}, badProof("jti")
	}
	epoch, ok := nonces.check(c.Nonce, now)
	if !ok {
		return Proof{}, ErrProofNonce
	}
	if math.Abs(*c.Issued-float64(now.Unix())) > proofClockSkew.Seconds() {
		return Proof{}, ErrProofClock
	}
	return Proof{Thumbprint: thumbprint, ath: c.Token, jti: sha256.Sum256([]byte(c.ID)), epoch: epoch}, nil
}

func decodeSegment(segment string, into any) bool {
	raw, err := b64.DecodeString(segment)
	return err == nil && json.Unmarshal(raw, into) == nil
}

// privateMembers are the ones that make a JWK more than a public key
// (RFC 7518 §6.2.2, §6.3.2, §6.4.1). RFC 9449 §4.2: "It MUST NOT contain a
// private key". An app that sends its own has lost it already.
var privateMembers = []string{"d", "p", "q", "dp", "dq", "qi", "oth", "k"}

// proofKey reads the P-256 public key of a proof and its thumbprint.
func proofKey(jwk map[string]json.RawMessage) (*ecdsa.PublicKey, string, error) {
	for _, name := range privateMembers {
		if _, ok := jwk[name]; ok {
			return nil, "", badProof("jwk has a private key")
		}
	}
	member := func(name string) string {
		var s string
		_ = json.Unmarshal(jwk[name], &s) // absent or not a string: "", which no check below accepts
		return s
	}
	if member("kty") != "EC" || member("crv") != "P-256" {
		return nil, "", badProof("jwk is not a P-256 key")
	}
	x, errX := b64.DecodeString(member("x"))
	y, errY := b64.DecodeString(member("y"))
	// Always full length, leading zeros included (RFC 7518 §6.2.1.2).
	if errX != nil || errY != nil || len(x) != 32 || len(y) != 32 {
		return nil, "", badProof("jwk coordinates")
	}
	point := append(append([]byte{4}, x...), y...)
	key, err := ecdsa.ParseUncompressedPublicKey(elliptic.P256(), point)
	if err != nil {
		return nil, "", badProof("jwk is not a point of the curve")
	}
	// RFC 7638 §3.2: the required members, in this order, without spaces.
	sum := sha256.Sum256([]byte(`{"crv":"P-256","kty":"EC","x":"` + b64.EncodeToString(x) + `","y":"` + b64.EncodeToString(y) + `"}`))
	return key, b64.EncodeToString(sum[:]), nil
}

// normalizeURI is an http or https URI in the one form equal ones share, after
// RFC 3986 §6.2.2 and §6.2.3, without query and fragment (RFC 9449 §4.3).
func normalizeURI(s string) (string, bool) {
	u, err := url.Parse(s)
	if err != nil || u.Hostname() == "" || u.User != nil || (u.Scheme != "https" && u.Scheme != "http") {
		return "", false
	}
	host := strings.ToLower(u.Hostname())
	if strings.Contains(host, ":") {
		host = "[" + host + "]" // Hostname takes the brackets of an IPv6 address off
	}
	if port := u.Port(); port != "" && port != map[string]string{"https": "443", "http": "80"}[u.Scheme] {
		host += ":" + port
	}
	// Resolving a reference removes its dot segments.
	path := (&url.URL{}).ResolveReference(u).EscapedPath()
	if path == "" {
		path = "/"
	}
	return u.Scheme + "://" + host + normalizeEscapes(path), true
}

// normalizeEscapes writes percent triplets the one way RFC 3986 §6.2.2 prefers:
// upper case, and none for a character that needs none.
func normalizeEscapes(path string) string {
	var b strings.Builder
	for i := 0; i < len(path); i++ {
		if path[i] != '%' || i+2 >= len(path) {
			b.WriteByte(path[i])
			continue
		}
		triplet := strings.ToUpper(path[i : i+3])
		c, err := url.PathUnescape(triplet)
		if err == nil && len(c) == 1 && unreserved(c[0]) {
			triplet = c
		}
		b.WriteString(triplet)
		i += 2
	}
	return b.String()
}

// unreserved is RFC 3986 §2.3.
func unreserved(c byte) bool {
	return c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || strings.IndexByte("-._~", c) >= 0
}
