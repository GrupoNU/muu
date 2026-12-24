package jmaphttp

import (
	"context"
	"net/http"
	"net/url"

	"github.com/GrupoNU/muu/internal/branding"
	"github.com/GrupoNU/muu/internal/oauth"
)

// Discovery (docs/specs/L2-device-sessions.md §5.18): a phone app that was
// given ana@example.com asks a host it has some reason to try whether it is
// where example.com signs in, before it opens anybody's password page.
//
// # What it gives away
//
// It takes a DOMAIN and never a mailbox: there is no way to ask about a person,
// and the answer is the same whatever mailboxes exist, but for a domain that no
// host declares, where it says whether there is any. Nor is there a way to ask
// for a list. What remains is that whoever guesses a domain learns that this
// Muu serves it and at which host (D-S3); the operator can refuse that with
// MUU_DISCOVERY=0.
//
// # What it does not prove
//
// Anybody can put up a server that answers "here" for every domain. The answer
// says that a host is willing; whether it is the domain's is for the app to
// establish by how it came to ask (packages/core/src/signin/discovery.ts).

// discoveriesPerMinute is per client address.
const discoveriesPerMinute = 30

// The closed set of answers. An app takes one it does not know for
// DiscoveryUnknown, so more can be added.
const (
	DiscoveryHere      = "here"
	DiscoveryElsewhere = "elsewhere"
	DiscoveryUnknown   = "unknown"
)

// The other outcomes counted by muu_discovery_total.
const (
	DiscoveryMalformed   = "malformed"
	DiscoveryRateLimited = "rate_limited"
	DiscoveryBackend     = "backend"
)

// DomainDirectory says whether any provisioned mailbox belongs to a domain.
type DomainDirectory interface {
	HasAccountInDomain(ctx context.Context, domain string) (bool, error)
}

// DiscoveryRecorder counts the answers.
type DiscoveryRecorder interface {
	// IncDiscovery counts one request; status is one of the Discovery constants.
	IncDiscovery(status string)
}

// DiscoveryConfig turns the endpoint on.
type DiscoveryConfig struct {
	Directory DomainDirectory
	// Recorder is optional.
	Recorder DiscoveryRecorder
}

type discoveryAnswer struct {
	Domain string `json:"domain"`
	Status string `json:"status"`
	// Issuer and JMAPSessionURL come with DiscoveryHere.
	Issuer         string `json:"issuer,omitempty"`
	JMAPSessionURL string `json:"jmapSessionUrl,omitempty"`
	// Origin comes with DiscoveryElsewhere.
	Origin string `json:"origin,omitempty"`
}

// handleDiscovery serves GET /oauth/discovery?domain=example.com.
func (s *Server) handleDiscovery(w http.ResponseWriter, r *http.Request, issuer string) {
	d := s.oauth.discovery
	if d == nil {
		writeGenericProblem(w, http.StatusNotFound, "not found")
		return
	}
	count := func(status string) {
		if d.Recorder != nil {
			d.Recorder.IncDiscovery(status)
		}
	}
	if ok, wait := s.oauth.discoveries.take(clientNetwork(r)); !ok {
		count(DiscoveryRateLimited)
		w.Header().Set("Retry-After", retryAfter(wait))
		writeOAuthError(w, http.StatusTooManyRequests, "rate_limited", "rate_limited", "too many questions; retry later")
		return
	}
	domain, ok := discoveryDomain(r)
	if !ok {
		count(DiscoveryMalformed)
		// Nothing of what was sent goes back or into the log: it may be somebody's
		// address.
		writeOAuthError(w, http.StatusBadRequest, "invalid_request", "malformed",
			"domain must be given once and be a mail domain: the part after the @, never an address")
		return
	}

	answer := discoveryAnswer{Domain: domain, Status: DiscoveryUnknown}
	// The very rule a sign-in here goes through (hostbinding.go), so that what is
	// promised is what happens.
	host := branding.NormalizeHost(r.Host)
	binding := s.branding.hostBinding()
	verdict := binding.Admits(host, "@"+domain)
	served := verdict.OK
	if served && binding.OwnerOf(domain) != host {
		// Nobody declares the domain, and neither does this host any: it would let
		// anyone in, so what says that the domain is served is that somebody is.
		var err error
		if served, err = d.Directory.HasAccountInDomain(r.Context(), domain); err != nil {
			count(DiscoveryBackend)
			s.log.Error("oauth: a domain could not be looked up", "error", err)
			writeOAuthError(w, http.StatusServiceUnavailable, "temporarily_unavailable", "backend_unavailable", "retry later")
			return
		}
	}
	switch {
	case served:
		answer.Status, answer.Issuer, answer.JMAPSessionURL = DiscoveryHere, issuer, oauth.Resource(issuer)
	case verdict.Owner != "":
		answer.Status, answer.Origin = DiscoveryElsewhere, "https://"+verdict.Owner
	}
	count(answer.Status)
	writeOAuthMetadata(w, answer)
}

// discoveryDomain reads the one parameter. An address is refused and not cut
// down to its domain: an app that sends one has a defect, and would go on
// sending them.
func discoveryDomain(r *http.Request) (string, bool) {
	q, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil || len(q["domain"]) != 1 {
		return "", false
	}
	return branding.NormalizeDomain(q["domain"][0])
}
