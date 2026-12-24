package oauth

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"net/url"
	"slices"
	"strings"

	"github.com/GrupoNU/muu/internal/session"
)

// ClientKeyLabel is the crypto.Keyring.Derive label of the key client ids are
// sealed with. After a rotation of the master key the old ids stop opening and
// each app registers again (profile §4.5).
const ClientKeyLabel = "oauth-client-v1"

// clientIDPrefix versions the format.
const clientIDPrefix = "mc1_"

const (
	// maxClientPlain bounds the accepted metadata, and so the client_id that
	// travels in a URL.
	maxClientPlain = 2048
	// MaxNameRunes is how much of an app's or a device's name is kept.
	MaxNameRunes = 40

	maxRedirectURIs = 5
	maxIDRunes      = 128
	maxURILen       = 256
)

// Scopes are the scopes this server grants to an app, in the order it lists
// them (spec §5.11). Brand administration is not among them: no app gets it.
var Scopes = []string{session.ScopeMail, session.ScopeDevices, session.ScopePush}

// Client is an accepted registration. It says what a program calls itself, not
// who it is.
type Client struct {
	Name            string   `json:"client_name"`
	RedirectURIs    []string `json:"redirect_uris"`
	Scopes          []string `json:"scope"`
	SoftwareID      string   `json:"software_id,omitempty"`
	SoftwareVersion string   `json:"software_version,omitempty"`
	ClientURI       string   `json:"client_uri,omitempty"`
	TOSURI          string   `json:"tos_uri,omitempty"`
	PolicyURI       string   `json:"policy_uri,omitempty"`
}

// Hash identifies the registration beyond one client_id: the same app that
// registers again after a key rotation has the same hash. The version is left
// out, as the profile leaves it out of "the same registration" (§4.3):
// otherwise an app that updated itself in the meantime would lose its session.
func (c Client) Hash() ([]byte, error) {
	c.SoftwareVersion = ""
	plain, err := json.Marshal(c)
	if err != nil {
		return nil, fmt.Errorf("oauth: encoding a registration: %w", err)
	}
	sum := sha256.Sum256(plain)
	return sum[:], nil
}

// Registration errors (RFC 7591 §3.2.2) with the muu_code of spec §6.3.
const (
	ErrInvalidRedirectURI    = "invalid_redirect_uri"
	ErrInvalidClientMetadata = "invalid_client_metadata"

	CodeRedirectNotAllowed = "redirect_not_allowed"
	CodeMetadataInvalid    = "metadata_invalid"
	CodeDPoPRequired       = "dpop_required"
)

// RegistrationError is a refused registration.
type RegistrationError struct {
	// Code is the RFC 7591 error and MuuCode Muu's finer one.
	Code    string
	MuuCode string
	// Description is for the client's developer. Fixed text, never what was
	// sent.
	Description string
}

func (e *RegistrationError) Error() string { return e.Code + ": " + e.Description }

func badMetadata(description string) error {
	return &RegistrationError{Code: ErrInvalidClientMetadata, MuuCode: CodeMetadataInvalid, Description: description}
}

// Clients issues and opens client ids.
type Clients struct{ s sealer }

// NewClients builds one from the key derived under ClientKeyLabel.
func NewClients(key []byte) (*Clients, error) {
	s, err := newSealer(key, clientIDPrefix)
	if err != nil {
		return nil, err
	}
	return &Clients{s: s}, nil
}

// registration is the request body (RFC 7591 §2). Unknown members are ignored
// (profile §4.3), logo_uri among them: it is never shown.
type registration struct {
	RedirectURIs    []string `json:"redirect_uris"`
	AuthMethod      string   `json:"token_endpoint_auth_method"`
	GrantTypes      []string `json:"grant_types"`
	ResponseTypes   []string `json:"response_types"`
	Scope           string   `json:"scope"`
	ClientName      string   `json:"client_name"`
	DPoP            bool     `json:"dpop_bound_access_tokens"`
	SoftwareID      string   `json:"software_id"`
	SoftwareVersion string   `json:"software_version"`
	ClientURI       string   `json:"client_uri"`
	TOSURI          string   `json:"tos_uri"`
	PolicyURI       string   `json:"policy_uri"`
}

// Register validates a registration request (profile §4.1 to §4.3) and returns
// what was accepted and its client_id. A refusal is a *RegistrationError.
func (cs *Clients) Register(body []byte) (Client, string, error) {
	var req registration
	if err := json.Unmarshal(body, &req); err != nil {
		return Client{}, "", badMetadata("the body must be one JSON object with the types RFC 7591 gives")
	}
	c, err := req.accept()
	if err != nil {
		return Client{}, "", err
	}
	plain, err := json.Marshal(c)
	if err != nil {
		return Client{}, "", fmt.Errorf("oauth: encoding a registration: %w", err)
	}
	if len(plain) > maxClientPlain {
		return Client{}, "", badMetadata("the registration is too long")
	}
	id, err := cs.s.seal(plain)
	if err != nil {
		return Client{}, "", err
	}
	return c, id, nil
}

func (r registration) accept() (Client, error) {
	var c Client
	if len(r.RedirectURIs) == 0 || len(r.RedirectURIs) > maxRedirectURIs {
		return Client{}, badMetadata("redirect_uris must have between one and five entries")
	}
	for _, uri := range r.RedirectURIs {
		if checkRedirect(uri) != nil {
			return Client{}, &RegistrationError{
				Code: ErrInvalidRedirectURI, MuuCode: CodeRedirectNotAllowed,
				Description: "a redirect URI must use a private-use scheme in reverse domain notation, or " +
					"http://127.0.0.1/ or http://[::1]/ without a port",
			}
		}
		if !slices.Contains(c.RedirectURIs, uri) {
			c.RedirectURIs = append(c.RedirectURIs, uri)
		}
	}

	switch {
	case r.AuthMethod != "none":
		return Client{}, badMetadata("token_endpoint_auth_method must be none")
	case !slices.Contains(r.GrantTypes, "authorization_code") || !slices.Contains(r.GrantTypes, "refresh_token"):
		return Client{}, badMetadata("grant_types must include authorization_code and refresh_token")
	case !slices.Contains(r.ResponseTypes, "code"):
		return Client{}, badMetadata("response_types must include code")
	case !r.DPoP:
		// A declared deviation from the profile (spec §2.2-9).
		return Client{}, &RegistrationError{
			Code: ErrInvalidClientMetadata, MuuCode: CodeDPoPRequired,
			Description: "this server only issues DPoP-bound tokens: dpop_bound_access_tokens must be true",
		}
	}

	c.Scopes = keepScopes(strings.Fields(r.Scope))
	if !slices.Contains(c.Scopes, session.ScopeMail) {
		// Every other scope adds to this one; without it a token opens nothing.
		return Client{}, badMetadata("scope must include " + session.ScopeMail)
	}
	if c.Name = CleanText(r.ClientName, MaxNameRunes); c.Name == "" {
		return Client{}, badMetadata("client_name is required")
	}
	c.SoftwareID = CleanText(r.SoftwareID, maxIDRunes)
	c.SoftwareVersion = CleanText(r.SoftwareVersion, MaxNameRunes)
	for _, u := range []string{r.ClientURI, r.TOSURI, r.PolicyURI} {
		if u != "" && !httpsURL(u) {
			return Client{}, badMetadata("client_uri, tos_uri and policy_uri must be https URLs")
		}
	}
	c.ClientURI, c.TOSURI, c.PolicyURI = r.ClientURI, r.TOSURI, r.PolicyURI
	return c, nil
}

// keepScopes returns the scopes of asked this server has, in its own order.
func keepScopes(asked []string) []string {
	var out []string
	for _, scope := range Scopes {
		if slices.Contains(asked, scope) {
			out = append(out, scope)
		}
	}
	return out
}

// Open returns the registration behind a client_id.
func (cs *Clients) Open(id string) (Client, error) {
	plain, err := cs.s.open(id)
	if err != nil {
		return Client{}, err
	}
	var c Client
	if err := json.Unmarshal(plain, &c); err != nil {
		return Client{}, errSealed
	}
	return c, nil
}

// httpsURL is only a check: no such URL is ever fetched (profile §9).
func httpsURL(s string) bool {
	if len(s) > maxURILen || !uriCharacters(s) {
		return false
	}
	u, err := url.Parse(s)
	return err == nil && u.Scheme == "https" && u.Host != "" && u.User == nil
}
