package oauth

import (
	"crypto/hmac"
	"encoding/binary"
	"net/url"
	"slices"
	"strings"

	"github.com/GrupoNU/muu/internal/session"
)

// Refreshing (docs/specs/L2-device-sessions.md §5.8; profile §6.4).
//
// Every refresh gives another refresh token, so that a copy of an old one
// betrays itself when it is used. The difficulty is that answers get lost: an
// app that never received the new token comes back with the old one, and looks
// just like the thief. What tells them apart is whether the new tokens were ever
// used.
//
// The rules are here, without a database: given what a session remembers and the
// generation somebody presents, what happens. The caller holds the row locked
// from reading it to writing what comes out.

// Codes of a refused refresh (spec §6.3).
const (
	CodeTokenInvalid    = "token_invalid" // #nosec G101 -- a code, not a credential
	CodeRefreshReuse    = "refresh_reuse"
	CodeSessionRevoked  = "session_revoked"
	CodeSessionExpired  = "session_expired"
	CodeScopeNotGranted = "scope_not_granted"
)

// maxRetryStreak is how many rotations in a row may each need their answer
// repeated (rule R6). Three lost answers one after another is more than bad luck:
// it is what somebody who refreshes just before the phone each time looks like.
const maxRetryStreak = 3

// Rotation is what a session remembers of its refresh tokens.
type Rotation struct {
	// Generation is that of the newest refresh token.
	Generation uint32
	// Confirmed says that whoever holds the newest tokens has used them, so the
	// answer that carried them arrived.
	Confirmed bool
	// Retried says that that answer had to be repeated, and Streak how many
	// generations in a row it had to be.
	Retried bool
	Streak  int
}

// Step is what presenting a refresh token leads to.
type Step int

const (
	// StepUnknown is for a generation never given (R0). The zero value, so that a case
	// nobody thought of gives nothing.
	StepUnknown Step = iota
	// StepAdvance is for the newest token (R1).
	StepAdvance
	// StepRepeat is for the one before it when nobody used the newest: the answer
	// was lost (R2).
	StepRepeat
	// StepReuse is for one that was replaced and whose replacement is in use (R4).
	StepReuse
)

// Judge says what a token of a generation leads to.
func (r Rotation) Judge(generation uint32) Step {
	switch {
	case generation > r.Generation:
		return StepUnknown
	case generation == r.Generation:
		return StepAdvance
	case generation+1 == r.Generation && !r.Confirmed:
		return StepRepeat
	}
	return StepReuse
}

// Advance is the rotation after giving a new generation. ok is false when too
// many in a row had their answer repeated, and the session must end (R6).
func (r Rotation) Advance() (next Rotation, ok bool) {
	next = Rotation{Generation: r.Generation + 1}
	if r.Retried {
		next.Streak = r.Streak + 1
	}
	return next, next.Streak < maxRetryStreak
}

// Repeat is the rotation after giving the newest generation once more.
func (r Rotation) Repeat() Rotation {
	r.Retried = true
	return r
}

// PresentedToken is a refresh token as somebody sent it: whose it says it is, to
// be believed only once VerifiedBy.
type PresentedToken struct {
	Device     session.DeviceID
	Generation uint32
	token      string
}

// ParseRefreshToken reads the form of a refresh token.
func ParseRefreshToken(s string) (PresentedToken, bool) {
	body, ok := strings.CutPrefix(s, refreshTokenPrefix)
	raw, err := b64.DecodeString(body)
	if !ok || err != nil || len(raw) != deviceIDLen+4+refreshKeyLen {
		return PresentedToken{}, false
	}
	return PresentedToken{
		Device:     session.DeviceID(deviceIDPrefix + b64.EncodeToString(raw[:deviceIDLen])),
		Generation: binary.BigEndian.Uint32(raw[deviceIDLen:]),
		token:      s,
	}, true
}

// VerifiedBy reports whether the token was made with the session's key.
func (p PresentedToken) VerifiedBy(key []byte) bool {
	want, err := RefreshToken(key, p.Device, p.Generation)
	return err == nil && hmac.Equal([]byte(want), []byte(p.token))
}

// Refresh is a well-formed refresh request. Only the token is settled when it is
// parsed; the rest is judged with Problem, because a token that was replaced has
// to be noticed before anything else is looked at (profile §6.4).
type Refresh struct {
	Token    PresentedToken
	problem  *TokenError
	clientID string
	scopes   []string
}

// ParseRefresh reads the form of a refresh request (profile §6.3) for the server
// whose one resource is given. A refusal is a *TokenError.
func ParseRefresh(form url.Values, resource string) (Refresh, error) {
	if len(form["refresh_token"]) != 1 {
		return Refresh{}, malformed("refresh_token is required, once")
	}
	token, ok := ParseRefreshToken(form.Get("refresh_token"))
	if !ok {
		return Refresh{}, &TokenError{Code: ErrInvalidGrant, MuuCode: CodeTokenInvalid, Description: "not a refresh token of this server"}
	}
	r := Refresh{Token: token, clientID: form.Get("client_id"), scopes: strings.Fields(form.Get("scope"))}
	r.problem = repeated(form)
	if r.problem == nil && r.clientID == "" {
		r.problem = &TokenError{Code: ErrInvalidRequest, MuuCode: CodeMalformed, Description: "client_id is required"}
	}
	if r.problem == nil {
		r.problem = checkResource(form, resource)
	}
	return r, nil
}

// Problem is what is wrong with the rest of the request, or nil: its form, a
// client that is not the session's, a scope the session was not granted.
func (r Refresh) Problem(clients *Clients, clientHash []byte, granted []string) *TokenError {
	if r.problem != nil {
		return r.problem
	}
	client, err := clients.Open(r.clientID)
	if err != nil {
		return unknownClient()
	}
	if hash, err := client.Hash(); err != nil || !hmac.Equal(hash, clientHash) {
		// RFC 6749 §5.2: "or was issued to another client".
		return &TokenError{Code: ErrInvalidGrant, MuuCode: CodeTokenInvalid, Description: "the token is another registration's"}
	}
	if slices.ContainsFunc(r.scopes, func(s string) bool { return !slices.Contains(granted, s) }) {
		return &TokenError{Code: ErrInvalidScope, MuuCode: CodeScopeNotGranted, Description: "scope was not granted to this session"}
	}
	return nil
}

func unknownClient() *TokenError {
	return &TokenError{Code: ErrInvalidClient, MuuCode: CodeClientUnknown, Description: "register again"}
}

// repeated refuses a parameter sent twice, known or not (RFC 6749 §3.2), except
// resource (RFC 8707 §2.2).
func repeated(form url.Values) *TokenError {
	for name, values := range form {
		if len(values) > 1 && name != "resource" {
			return &TokenError{Code: ErrInvalidRequest, MuuCode: CodeMalformed, Description: "a parameter is repeated"}
		}
	}
	return nil
}

func checkResource(form url.Values, resource string) *TokenError {
	for _, r := range form["resource"] {
		if r != resource {
			return &TokenError{Code: ErrInvalidTarget, MuuCode: CodeResourceNotHere, Description: "resource is not this server's"}
		}
	}
	return nil
}
