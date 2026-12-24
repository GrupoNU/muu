package oauth

import (
	"net/url"
	"slices"
	"strings"

	"github.com/GrupoNU/muu/internal/session"
)

// Authorization errors (RFC 6749 §4.1.2.1, RFC 8707 §2).
const (
	ErrInvalidRequest          = "invalid_request"
	ErrUnsupportedResponseType = "unsupported_response_type"
	ErrInvalidScope            = "invalid_scope"
	ErrInvalidTarget           = "invalid_target"
	ErrAccessDenied            = "access_denied"
)

const (
	maxStateLen = 1024
	// MaxAddressLen is the longest mail address (RFC 5321 §4.5.3.1.3).
	MaxAddressLen = 254
)

// Request is a validated authorization request: what the sign-in page shows
// and what the code will be bound to.
type Request struct {
	// OwnScheme says that its redirect has the scheme of Muu's app, which any app
	// can declare; ClientName is what it calls itself.
	OwnScheme      bool     `json:"o,omitempty"`
	ClientName     string   `json:"n"`
	ClientHash     []byte   `json:"h"`
	RedirectURI    string   `json:"r"`
	State          string   `json:"s"`
	Scopes         []string `json:"c"`
	CodeChallenge  string   `json:"p"`
	DPoPThumbprint string   `json:"j"`

	// DeviceName and DevicePlatform are shown, never believed.
	DeviceName     string `json:"d,omitempty"`
	DevicePlatform string `json:"f"`

	// LoginHint only fills the form once.
	LoginHint string `json:"-"`
}

// RequestError is a refused authorization request.
//
// RedirectURI is empty when the request named no client, or no redirect of
// that client: then there is nowhere to send an error to, and the person is
// told instead (RFC 6749 §4.1.2.1).
type RequestError struct {
	Code        string
	RedirectURI string
	State       string
}

func (e *RequestError) Error() string { return "authorization request refused: " + e.Code }

// ParseRequest validates the query of an authorization request (profile §5.1
// and §5.4) for the server whose one resource is given. A refusal is a
// *RequestError.
func ParseRequest(rawQuery, resource string, clients *Clients) (Request, error) {
	nowhere := &RequestError{Code: ErrInvalidRequest}
	q, err := url.ParseQuery(rawQuery)
	if err != nil {
		return Request{}, nowhere
	}

	// Who is asking and where to answer. Until both are settled nothing may be
	// sent anywhere.
	client, err := clients.Open(only(q, "client_id"))
	if err != nil {
		return Request{}, nowhere
	}
	redirect := only(q, "redirect_uri")
	if !redirectAllowed(client.RedirectURIs, redirect) || isLoopback(redirect) && !clients.policy.Loopback {
		return Request{}, nowhere
	}
	hash, err := client.Hash()
	if err != nil {
		return Request{}, err
	}

	r := Request{
		OwnScheme:      clients.OwnScheme(client),
		ClientName:     client.Name,
		ClientHash:     hash,
		RedirectURI:    redirect,
		Scopes:         keepScopes(strings.Fields(q.Get("scope"))),
		CodeChallenge:  q.Get("code_challenge"),
		DPoPThumbprint: q.Get("dpop_jkt"),
		DeviceName:     CleanName(q.Get("device_name")),
		DevicePlatform: platform(q.Get("device_platform")),
		LoginHint:      CleanText(q.Get("login_hint"), MaxAddressLen),
	}
	if s := only(q, "state"); len(s) <= maxStateLen {
		r.State = s
	}
	if code := r.problem(q, client, resource); code != "" {
		return Request{}, &RequestError{Code: code, RedirectURI: redirect, State: r.State}
	}
	return r, nil
}

// problem is the error code of what is wrong with a request whose redirect is
// good, or "".
func (r Request) problem(q url.Values, client Client, resource string) string {
	// Any parameter twice, known or not, except resource (profile §5.4).
	for name, values := range q {
		if len(values) > 1 && name != "resource" {
			return ErrInvalidRequest
		}
	}
	switch q.Get("response_type") {
	case "code":
	case "":
		return ErrInvalidRequest
	default:
		return ErrUnsupportedResponseType
	}
	if r.State == "" || q.Get("code_challenge_method") != "S256" ||
		!isSHA256(r.CodeChallenge) || !isSHA256(r.DPoPThumbprint) {
		return ErrInvalidRequest
	}
	// The profile lets a server do without resource; this one needs it (spec
	// A-S22), and has exactly one.
	resources := q["resource"]
	if len(resources) == 0 || slices.ContainsFunc(resources, func(v string) bool { return v != resource }) {
		return ErrInvalidTarget
	}
	// "This MUST be a subset of the scopes registered" (profile §5.1).
	for _, scope := range strings.Fields(q.Get("scope")) {
		if !slices.Contains(client.Scopes, scope) {
			return ErrInvalidScope
		}
	}
	if !slices.Contains(r.Scopes, session.ScopeMail) {
		return ErrInvalidScope
	}
	return ""
}

// only is the value of a parameter that is there exactly once.
func only(q url.Values, name string) string {
	if v := q[name]; len(v) == 1 {
		return v[0]
	}
	return ""
}

// isSHA256 reports whether s is a base64url SHA-256: what an S256 code
// challenge (RFC 7636 §4.2) and a key thumbprint (RFC 9449 §10) are.
func isSHA256(s string) bool {
	raw, err := b64.DecodeString(s)
	return err == nil && len(raw) == 32 && len(s) == 43
}

func platform(s string) string {
	switch s {
	case "ios", "android":
		return s
	}
	return "unknown"
}

// ErrorRedirect is where the app learns that there will be no code
// (RFC 6749 §4.1.2.1, RFC 9207 §2). uri must come from a validated Request or
// from a RequestError.
func ErrorRedirect(uri, issuer, code, state string) string {
	return addQuery(uri, url.Values{"error": {code}}, issuer, state)
}

// CodeRedirect is where the app receives its code.
func CodeRedirect(uri, issuer, code, state string) string {
	return addQuery(uri, url.Values{"code": {code}}, issuer, state)
}

// addQuery keeps the query the URI was registered with (RFC 6749 §3.1.2). It
// joins text instead of re-encoding a parsed URL, so that what comes back is
// the registered URI, byte for byte, plus the answer.
func addQuery(uri string, v url.Values, issuer, state string) string {
	v.Set("iss", issuer)
	if state != "" {
		v.Set("state", state)
	}
	sep := "?"
	if strings.Contains(uri, "?") {
		sep = "&"
	}
	return uri + sep + v.Encode()
}
