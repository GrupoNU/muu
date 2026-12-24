package webpush

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"net/url"
	"strings"
	"sync"
	"time"
)

// VAPID (RFC 8292). There is no JWT library here for the reason
// internal/jmaphttp/delegated_jwt.go gives: the accepted profile is one
// algorithm and two claims, and writing exactly that is smaller than auditing
// something that accepts more.

const (
	// TokenLifetime is how long a token Muu signs is valid.
	TokenLifetime = 12 * time.Hour
	// tokenRenewal is how long before expiry a cached token stops being used.
	tokenRenewal = time.Hour
	// MaxTokenLifetime is the RFC 8292 §2 limit on "exp", for verifying.
	MaxTokenLifetime = 24 * time.Hour
	// ClockTolerance is how far apart the two clocks may be when verifying.
	ClockTolerance = time.Minute

	maxCredentialsSize = 2048
	coordinateSize     = 32
)

var base64URL = base64.RawURLEncoding

// jwtHeader is the fixed protected header, in the member order of the RFC 8292
// example.
const jwtHeader = `{"typ":"JWT","alg":"ES256"}`

type vapidClaims struct {
	Audience string  `json:"aud"`
	Expiry   float64 `json:"exp"`
	// Subject is never sent (L2-push P-13): it is optional, and it would hand
	// the operator's address to every push service. It exists so that a token
	// that carries one can be read.
	Subject string `json:"sub,omitempty"`
}

// GenerateKey makes a new application server key.
func GenerateKey() (*ecdsa.PrivateKey, error) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, fmt.Errorf("webpush: generating the VAPID key: %w", err)
	}
	return key, nil
}

// Signer authenticates requests to push services as one application server. It
// is safe for concurrent use.
type Signer struct {
	key    *ecdsa.PrivateKey
	public string
	now    func() time.Time

	mu     sync.Mutex
	tokens map[string]signedToken
}

type signedToken struct {
	value  string
	expiry time.Time
}

// NewSigner returns a Signer for a P-256 key.
func NewSigner(key *ecdsa.PrivateKey) (*Signer, error) {
	if key == nil || key.Curve != elliptic.P256() {
		return nil, errors.New("webpush: a VAPID key must be a P-256 key")
	}
	point, err := key.PublicKey.Bytes()
	if err != nil {
		return nil, fmt.Errorf("webpush: encoding the VAPID public key: %w", err)
	}
	return &Signer{
		key:    key,
		public: base64URL.EncodeToString(point),
		now:    time.Now,
		tokens: make(map[string]signedToken),
	}, nil
}

// PublicKey is the application server key clients subscribe with: an
// uncompressed point, base64url.
func (s *Signer) PublicKey() string { return s.public }

// Authorization returns the Authorization header value for a request to
// endpoint. One token serves every request to an origin until an hour before it
// expires, as RFC 8292 §5 recommends; signing per message would only spend CPU
// on both ends.
func (s *Signer) Authorization(endpoint *url.URL) (string, error) {
	origin := Origin(endpoint)
	s.mu.Lock()
	defer s.mu.Unlock()

	now := s.now()
	cached, ok := s.tokens[origin]
	if !ok || now.After(cached.expiry.Add(-tokenRenewal)) {
		expiry := now.Add(TokenLifetime)
		value, err := signToken(s.key, vapidClaims{Audience: origin, Expiry: float64(expiry.Unix())})
		if err != nil {
			return "", err
		}
		cached = signedToken{value: value, expiry: expiry}
		s.tokens[origin] = cached
	}
	return "vapid t=" + cached.value + ", k=" + s.public, nil
}

// Forget drops the cached token for endpoint's origin, so that the next request
// carries a new one. It is for a push service that refused the old one, which
// is what a slow clock looks like from here.
func (s *Signer) Forget(endpoint *url.URL) {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.tokens, Origin(endpoint))
}

// Origin is the RFC 6454 serialization of u's origin: what "aud" must say.
func Origin(u *url.URL) string {
	scheme, host, port := strings.ToLower(u.Scheme), strings.ToLower(u.Hostname()), u.Port()
	if strings.Contains(host, ":") {
		host = "[" + host + "]"
	}
	if port == "" || (scheme == "https" && port == "443") || (scheme == "http" && port == "80") {
		return scheme + "://" + host
	}
	return scheme + "://" + host + ":" + port
}

func signingInput(claims vapidClaims) (string, error) {
	payload, err := json.Marshal(claims)
	if err != nil {
		return "", fmt.Errorf("webpush: encoding the VAPID claims: %w", err)
	}
	return base64URL.EncodeToString([]byte(jwtHeader)) + "." + base64URL.EncodeToString(payload), nil
}

func signToken(key *ecdsa.PrivateKey, claims vapidClaims) (string, error) {
	input, err := signingInput(claims)
	if err != nil {
		return "", err
	}
	signature, err := SignES256(key, input)
	if err != nil {
		return "", err
	}
	return input + "." + signature, nil
}

// SignES256 signs a JWS signing input (RFC 7518 §3.4): the signature is r and
// s side by side, 32 bytes each, not the ASN.1 form Go prefers.
func SignES256(key *ecdsa.PrivateKey, input string) (string, error) {
	digest := sha256.Sum256([]byte(input))
	r, s, err := ecdsa.Sign(rand.Reader, key, digest[:])
	if err != nil {
		return "", fmt.Errorf("webpush: signing: %w", err)
	}
	raw := make([]byte, 2*coordinateSize)
	r.FillBytes(raw[:coordinateSize])
	s.FillBytes(raw[coordinateSize:])
	return base64URL.EncodeToString(raw), nil
}

// ErrNoCredentials means a request does not attempt VAPID at all.
var ErrNoCredentials = errors.New("webpush: no vapid credentials")

// Credentials are the two parameters of a "vapid" Authorization header, not yet
// verified.
type Credentials struct {
	token string
	key   []byte
}

// ParseAuthorization reads an Authorization header value. It returns
// ErrNoCredentials when the header is absent or uses another scheme, and a
// different error when it is VAPID but malformed.
func ParseAuthorization(header string) (Credentials, error) {
	scheme, params, _ := strings.Cut(strings.TrimSpace(header), " ")
	if !strings.EqualFold(scheme, "vapid") {
		return Credentials{}, ErrNoCredentials
	}
	if len(params) > maxCredentialsSize {
		return Credentials{}, errors.New("webpush: the vapid credentials are too long")
	}
	var c Credentials
	for param := range strings.SplitSeq(params, ",") {
		name, value, _ := strings.Cut(strings.TrimSpace(param), "=")
		value = strings.Trim(value, `"`)
		switch name {
		case "t":
			if c.token != "" {
				return Credentials{}, errors.New("webpush: repeated vapid parameter")
			}
			c.token = value
		case "k":
			if c.key != nil {
				return Credentials{}, errors.New("webpush: repeated vapid parameter")
			}
			key, err := ParsePublicKey(value)
			if err != nil {
				return Credentials{}, err
			}
			c.key = key
		}
	}
	if c.token == "" || c.key == nil {
		return Credentials{}, errors.New("webpush: the vapid credentials need both t and k")
	}
	return c, nil
}

// ParsePublicKey reads a base64url application server key and returns its 65
// bytes, having checked that it is a point on P-256.
func ParsePublicKey(s string) ([]byte, error) {
	point, err := decodeBase64URL(s)
	if err != nil {
		return nil, errors.New("webpush: the VAPID key is not base64url")
	}
	if _, err := ecdsa.ParseUncompressedPublicKey(elliptic.P256(), point); err != nil {
		return nil, errors.New("webpush: the VAPID key is not an uncompressed P-256 point")
	}
	return point, nil
}

// Key returns the 65-byte public key the request claims to be signed with.
func (c Credentials) Key() []byte { return c.key }

// Token returns the JWT as presented.
func (c Credentials) Token() string { return c.token }

// Verify checks the token against its key: an ES256 signature, "aud" equal to
// audience, and "exp" in the future but no more than 24 hours away. It returns
// when the token stops being valid.
//
// The key itself proves nothing — anyone can make one. Whether it is the RIGHT
// key is the caller's question.
func (c Credentials) Verify(audience string, now time.Time) (time.Time, error) {
	header, rest, ok := strings.Cut(c.token, ".")
	payload, signature, ok2 := strings.Cut(rest, ".")
	if !ok || !ok2 {
		return time.Time{}, errors.New("webpush: the vapid token is not a compact JWS")
	}

	var h struct {
		Algorithm string          `json:"alg"`
		Critical  json.RawMessage `json:"crit"`
	}
	if err := decodeSegment(header, &h); err != nil {
		return time.Time{}, err
	}
	if h.Algorithm != "ES256" || h.Critical != nil {
		return time.Time{}, errors.New("webpush: the vapid token must be plain ES256")
	}

	raw, err := decodeBase64URL(signature)
	if err != nil || len(raw) != 2*coordinateSize {
		return time.Time{}, errors.New("webpush: malformed vapid signature")
	}
	public, err := ecdsa.ParseUncompressedPublicKey(elliptic.P256(), c.key)
	if err != nil {
		return time.Time{}, errors.New("webpush: the VAPID key is not a P-256 point")
	}
	digest := sha256.Sum256([]byte(header + "." + payload))
	r, s := new(big.Int).SetBytes(raw[:coordinateSize]), new(big.Int).SetBytes(raw[coordinateSize:])
	if !ecdsa.Verify(public, digest[:], r, s) {
		return time.Time{}, errors.New("webpush: the vapid signature does not verify")
	}

	var claims vapidClaims
	if err := decodeSegment(payload, &claims); err != nil {
		return time.Time{}, err
	}
	if claims.Audience != audience {
		return time.Time{}, errors.New("webpush: the vapid token is for another service")
	}
	// Compared as numbers: converting an absurd "exp" to a time could wrap
	// around into the accepted window.
	at := float64(now.Unix())
	if claims.Expiry <= at-ClockTolerance.Seconds() {
		return time.Time{}, errors.New("webpush: the vapid token has expired")
	}
	if claims.Expiry > at+(MaxTokenLifetime+ClockTolerance).Seconds() {
		return time.Time{}, errors.New("webpush: the vapid token lives too long")
	}
	return time.Unix(int64(claims.Expiry), 0).Add(ClockTolerance), nil
}

func decodeSegment(segment string, into any) error {
	raw, err := decodeBase64URL(segment)
	if err != nil {
		return errors.New("webpush: the vapid token is not base64url")
	}
	if err := json.NewDecoder(bytes.NewReader(raw)).Decode(into); err != nil {
		return errors.New("webpush: the vapid token is not JSON")
	}
	return nil
}
