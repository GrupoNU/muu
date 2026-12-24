package oauth

import (
	"bytes"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/binary"
	"fmt"
	"net/url"
	"strings"

	"github.com/GrupoNU/muu/internal/session"
)

// The token endpoint (docs/specs/L2-device-sessions.md §5.7): what an exchange
// must carry, and what it gives.

// Errors of the token endpoint (RFC 6749 §5.2, RFC 8707 §2, RFC 9449 §5 and §8)
// with the muu_code of spec §6.3.
const (
	ErrInvalidClient        = "invalid_client"
	ErrInvalidGrant         = "invalid_grant"
	ErrUnsupportedGrantType = "unsupported_grant_type"
	ErrInvalidDPoPProof     = "invalid_dpop_proof"
	ErrUseDPoPNonce         = "use_dpop_nonce"

	CodeMalformed          = "malformed"
	CodeClientUnknown      = "client_unknown"
	CodeResourceNotHere    = "resource_not_here"
	CodeInvalidCode        = "code_invalid"
	CodeAccountUnavailable = "account_unavailable"
	CodeDPoPInvalid        = "dpop_invalid"
	CodeDPoPKeyMismatch    = "dpop_key_mismatch"
	CodeClockSkew          = "clock_skew"
)

// Grant types.
const (
	GrantAuthorizationCode = "authorization_code"
	GrantRefreshToken      = "refresh_token"
)

// TokenError is a refused token request. The texts are fixed: they never repeat
// anything that was sent.
type TokenError struct {
	Code        string
	MuuCode     string
	Description string
}

func (e *TokenError) Error() string { return "token request refused: " + e.Code + " " + e.MuuCode }

func malformed(description string) error {
	return &TokenError{Code: ErrInvalidRequest, MuuCode: CodeMalformed, Description: description}
}

// Exchange is a well-formed request to exchange a code, from a client this
// server registered. Whether the code is good is still to be seen.
type Exchange struct {
	Code       string
	Client     Client
	clientHash []byte
	redirect   string
	verifier   string
}

// ParseExchange validates the form of a token request (profile §6.1) for the
// server whose one resource is given. A refusal is a *TokenError.
func ParseExchange(form url.Values, resource string, clients *Clients) (Exchange, error) {
	// Any parameter twice, known or not (RFC 6749 §3.2), except resource
	// (RFC 8707 §2.2).
	for name, values := range form {
		if len(values) > 1 && name != "resource" {
			return Exchange{}, malformed("a parameter is repeated")
		}
	}
	switch form.Get("grant_type") {
	case GrantAuthorizationCode:
	case "":
		return Exchange{}, malformed("grant_type is required")
	default:
		return Exchange{}, &TokenError{Code: ErrUnsupportedGrantType, Description: "this server cannot do that grant"}
	}
	e := Exchange{Code: form.Get("code"), redirect: form.Get("redirect_uri"), verifier: form.Get("code_verifier")}
	switch {
	case e.Code == "" || e.redirect == "" || form.Get("client_id") == "":
		return Exchange{}, malformed("code, redirect_uri and client_id are required")
	case !isVerifier(e.verifier):
		// Required whatever was registered: a private-use scheme can be claimed
		// by another app, which then gets the code (profile §6.1).
		return Exchange{}, malformed("code_verifier is required, 43 to 128 unreserved characters")
	}
	// Optional in the profile, where leaving it out asks for everything that was
	// authorized: here, the only resource there is.
	for _, r := range form["resource"] {
		if r != resource {
			return Exchange{}, &TokenError{Code: ErrInvalidTarget, MuuCode: CodeResourceNotHere, Description: "resource is not this server's"}
		}
	}
	var err error
	if e.Client, err = clients.Open(form.Get("client_id")); err != nil {
		return Exchange{}, &TokenError{Code: ErrInvalidClient, MuuCode: CodeClientUnknown, Description: "register again"}
	}
	if e.clientHash, err = e.Client.Hash(); err != nil {
		return Exchange{}, err
	}
	return e, nil
}

// Redeems reports whether the exchange is by whoever started the sign-in: the
// same registration, the same redirect, and the verifier of its challenge
// (RFC 6749 §4.1.3, RFC 7636 §4.6).
func (e Exchange) Redeems(clientHash []byte, redirectURI, challenge string) bool {
	sum := sha256.Sum256([]byte(e.verifier))
	return bytes.Equal(e.clientHash, clientHash) && e.redirect == redirectURI &&
		subtle.ConstantTimeCompare([]byte(b64.EncodeToString(sum[:])), []byte(challenge)) == 1
}

// isVerifier is RFC 7636 §4.1's `code-verifier = 43*128unreserved`.
func isVerifier(s string) bool {
	if len(s) < 43 || len(s) > 128 {
		return false
	}
	for i := range len(s) {
		if !unreserved(s[i]) {
			return false
		}
	}
	return true
}

// AccessTokenPrefix versions the format of an access token.
const AccessTokenPrefix = "mat1_"

// NewAccessToken returns 256 random bits as an access token, and the hash it is
// stored under.
func NewAccessToken() (token string, hash []byte, err error) {
	raw := make([]byte, 32)
	if _, err := rand.Read(raw); err != nil {
		return "", nil, fmt.Errorf("oauth: generating an access token: %w", err)
	}
	token = AccessTokenPrefix + b64.EncodeToString(raw)
	return token, AccessTokenHash(token), nil
}

// AccessTokenHash is what an access token is stored and looked up by. It is also
// what the ath of a proof has to be: SHA-256 of the whole token.
func AccessTokenHash(token string) []byte {
	sum := sha256.Sum256([]byte(token))
	return sum[:]
}

// IsAccessToken reports whether s has the form of one, before anything is looked
// up.
func IsAccessToken(s string) bool {
	rest, ok := strings.CutPrefix(s, AccessTokenPrefix)
	return ok && isSHA256(rest)
}

const (
	refreshTokenPrefix = "mrt1_"
	refreshKeyLen      = 32
	deviceIDPrefix     = "dv_"
	deviceIDLen        = 16
)

// NewRefreshKey draws the key a session's refresh tokens are derived from. It is
// stored sealed; the tokens are not stored at all.
func NewRefreshKey() ([]byte, error) {
	key := make([]byte, refreshKeyLen)
	if _, err := rand.Read(key); err != nil {
		return nil, fmt.Errorf("oauth: generating a refresh key: %w", err)
	}
	return key, nil
}

// RefreshToken is the refresh token of one generation of a session (spec §5.8):
// the session's id, the generation, and a MAC of both that only the session's
// key makes.
func RefreshToken(key []byte, device session.DeviceID, generation uint32) (string, error) {
	id, ok := strings.CutPrefix(string(device), deviceIDPrefix)
	sid, err := b64.DecodeString(id)
	if !ok || err != nil || len(sid) != deviceIDLen || len(key) != refreshKeyLen {
		return "", fmt.Errorf("oauth: no refresh token can be made for this session")
	}
	body := binary.BigEndian.AppendUint32(sid, generation)
	m := hmac.New(sha256.New, key)
	m.Write([]byte("rt"))
	m.Write(body)
	return refreshTokenPrefix + b64.EncodeToString(m.Sum(body)), nil
}
