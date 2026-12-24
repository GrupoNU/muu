package oauth

import "github.com/GrupoNU/muu/internal/session"

// The routes metadata names. They are fixed: an issuer has no path, so there
// is one of each per host.
const (
	PathServerMetadata   = "/.well-known/oauth-authorization-server"
	PathResource         = "/.well-known/jmap"
	PathResourceMetadata = "/.well-known/oauth-protected-resource" + PathResource
	PathRegister         = "/oauth/register"
	PathAuthorize        = "/oauth/authorize"
	PathRevoke           = "/oauth/revoke"
	PathToken            = "/oauth/token" // #nosec G101 -- a route, not a credential; secret-guard:allow
	PathDiscovery        = "/oauth/discovery"
	PathPairing          = "/oauth/pairing"
	PathPairingClaim     = PathPairing + "/claim"
)

// dpopAlgorithms: Secure Enclave and StrongBox are both P-256 (spec A-S4).
var dpopAlgorithms = []string{"ES256"}

// ServerMetadata is the RFC 8414 document of one issuer.
type ServerMetadata struct {
	Issuer                string   `json:"issuer"`
	AuthorizationEndpoint string   `json:"authorization_endpoint"`
	TokenEndpoint         string   `json:"token_endpoint"`
	RegistrationEndpoint  string   `json:"registration_endpoint"`
	RevocationEndpoint    string   `json:"revocation_endpoint"`
	RevocationAuthMethods []string `json:"revocation_endpoint_auth_methods_supported"`
	ResponseTypes         []string `json:"response_types_supported"`
	GrantTypes            []string `json:"grant_types_supported"`
	TokenAuthMethods      []string `json:"token_endpoint_auth_methods_supported"`
	CodeChallengeMethods  []string `json:"code_challenge_methods_supported"`
	IssParameter          bool     `json:"authorization_response_iss_parameter_supported"`
	DPoPAlgorithms        []string `json:"dpop_signing_alg_values_supported"`
	Scopes                []string `json:"scopes_supported"`
	ProtectedResources    []string `json:"protected_resources"`
	DPoPRequired          bool     `json:"muu_dpop_required"`
	// DiscoveryEndpoint is absent where the operator turned discovery off.
	DiscoveryEndpoint string `json:"muu_discovery_endpoint,omitempty"`
	// PairingEndpoint is where a phone claims a QR code. Absent where there is no
	// pairing.
	PairingEndpoint string `json:"muu_pairing_endpoint,omitempty"`
}

// NewServerMetadata describes issuer.
func NewServerMetadata(issuer string) ServerMetadata {
	return ServerMetadata{
		Issuer:                issuer,
		AuthorizationEndpoint: issuer + PathAuthorize,
		TokenEndpoint:         issuer + PathToken,
		RegistrationEndpoint:  issuer + PathRegister,
		RevocationEndpoint:    issuer + PathRevoke,
		RevocationAuthMethods: []string{"none"},
		ResponseTypes:         []string{"code"},
		GrantTypes:            []string{"authorization_code", "refresh_token"},
		TokenAuthMethods:      []string{"none"},
		CodeChallengeMethods:  []string{"S256"},
		IssParameter:          true,
		DPoPAlgorithms:        dpopAlgorithms,
		Scopes:                Scopes,
		ProtectedResources:    []string{Resource(issuer)},
		DPoPRequired:          true,
	}
}

// ResourceMetadata is the RFC 9728 document of an issuer's one resource.
type ResourceMetadata struct {
	Resource             string   `json:"resource"`
	AuthorizationServers []string `json:"authorization_servers"`
	Scopes               []string `json:"scopes_supported"`
	BearerMethods        []string `json:"bearer_methods_supported"`
	DPoPAlgorithms       []string `json:"dpop_signing_alg_values_supported"`
	DPoPRequired         bool     `json:"dpop_bound_access_tokens_required"`
	Name                 string   `json:"resource_name,omitempty"`
}

// NewResourceMetadata describes issuer's resource; name is its brand.
func NewResourceMetadata(issuer, name string) ResourceMetadata {
	return ResourceMetadata{
		Resource:             Resource(issuer),
		AuthorizationServers: []string{issuer},
		Scopes:               []string{session.ScopeMail},
		BearerMethods:        []string{"header"},
		DPoPAlgorithms:       dpopAlgorithms,
		DPoPRequired:         true,
		Name:                 name,
	}
}

// Resource is the one resource identifier of an issuer: the JMAP session URL,
// compared by equality everywhere it appears (spec A-S22).
func Resource(issuer string) string { return issuer + PathResource }

// ResourceChallenge is the WWW-Authenticate value that tells an app where to
// find all this (RFC 9449 §7.1, RFC 9728 §5.1).
func ResourceChallenge(issuer string) string {
	return `DPoP algs="ES256", resource_metadata="` + issuer + PathResourceMetadata + `"`
}
