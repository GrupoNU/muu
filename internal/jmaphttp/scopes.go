package jmaphttp

import (
	"context"
	"net/http"
	"slices"

	"github.com/GrupoNU/muu/internal/jmap"
	"github.com/GrupoNU/muu/internal/session"
	"github.com/GrupoNU/muu/internal/store"
)

// What an authenticated caller may do (docs/specs/L2-device-sessions.md §5.11).
//
// The rule is deny by default, three times over: a caller holds exactly the
// scopes its way of signing in grants; a route names the one it needs, and with
// none named nobody passes; a JMAP capability or method absent from the tables
// below is refused. Forgetting something therefore refuses, and tests pin the
// three tables so that it is noticed in CI.

// basicScopes is what a Basic sign-in may do. An app password reads and sends
// mail; it does not administer anything, whoever's it is (§5.21).
func basicScopes(g grant) []string {
	switch g {
	case grantFull, grantUnproven:
		return []string{session.ScopeMail, session.ScopeDevices, session.ScopeBrandAdmin}
	case grantMail:
		return []string{session.ScopeMail}
	default:
		return nil
	}
}

// grantableScopes is the most a session may hold, by its kind and by what the
// person proved to get it. Whatever is asked for, or already written in a row,
// is cut down to this.
func grantableScopes(kind, authn string) []string {
	switch kind {
	case session.KindDelegated:
		// A portal opens the mailbox. It does not close the owner's phones, and
		// neither does whoever steals a session from it.
		return []string{session.ScopeMail}
	case session.KindDevice:
		switch authn {
		case store.AuthnMailboxPassword, store.AuthnPairing:
			return []string{session.ScopeMail, session.ScopeDevices, session.ScopePush}
		case store.AuthnAppPassword, store.AuthnUnverified:
			return []string{session.ScopeMail, session.ScopePush}
		}
	}
	return nil
}

// effectiveScopes is what a session may do now: what its row was granted, as
// far as its kind still allows. Checking both means that tightening the table
// above reaches the sessions already out there.
func effectiveScopes(sess store.Session) []string {
	allowed := grantableScopes(sess.Kind, sess.Authn)
	if sess.TrustedAt == nil {
		// Under observation (§5.19-5): if the secret was taken for something it
		// was not, at least the session cannot begin by closing the others.
		allowed = slices.DeleteFunc(allowed, func(scope string) bool { return scope == session.ScopeDevices })
	}
	var out []string
	for _, scope := range sess.Scopes {
		if slices.Contains(allowed, scope) {
			out = append(out, scope)
		}
	}
	return out
}

// infoOf is the part of a session the rest of the server may see.
func infoOf(sess store.Session) *session.Info {
	info := session.Info{
		ID:                 session.DeviceID(sess.PublicID),
		SessionID:          sess.ID,
		Kind:               sess.Kind,
		PrincipalAccountID: sess.AccountID,
		Host:               sess.Host,
		Platform:           sess.Platform,
	}.WithScopes(effectiveScopes(sess)...)
	return &info
}

// HasScope reports whether the caller may do what scope names. The empty scope
// is nobody's.
func (id *Identity) HasScope(scope string) bool {
	return id != nil && scope != "" && slices.Contains(id.scopes, scope)
}

// insufficientScopeCode is the machine-readable `code` of the refusal.
const insufficientScopeCode = "insufficientScope"

// requireScope lets a request through only if its caller holds scope. It runs
// inside requireAuth.
func requireScope(scope string, next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		id, ok := identityFromContext(r.Context())
		if !ok {
			writeGenericProblem(w, http.StatusInternalServerError, "authentication context missing")
			return
		}
		if !id.HasScope(scope) {
			writeInsufficientScope(w, id, scope)
			return
		}
		next(w, r)
	}
}

func writeInsufficientScope(w http.ResponseWriter, id *Identity, scope string) {
	if scope == session.ScopeBrandAdmin {
		// These routes answer everyone who may not administer the brand like an
		// unknown route (branding_admin.go), and the webmail reads that 404 as
		// "no brand tab". One more way of not being allowed is no exception.
		writeGenericProblem(w, http.StatusNotFound, "not found")
		return
	}
	// RFC 6750 §3.1, RFC 9449 §7.1: the refusal names the scheme that was used.
	// Basic has no such error, and gets the code alone.
	if id.Session != nil {
		scheme := "Bearer"
		if id.Session.Kind == session.KindDevice {
			scheme = "DPoP"
		}
		w.Header().Set("WWW-Authenticate", scheme+` error="insufficient_scope"`)
	}
	writeAccountProblem(w, insufficientScopeCode, "this sign-in may not do that")
}

// capabilityScopes is the scope each JMAP capability needs, to be advertised to
// a caller and to be named in "using".
var capabilityScopes = map[string]string{
	jmap.CapCore:       session.ScopeMail,
	jmap.CapMail:       session.ScopeMail,
	jmap.CapSubmission: session.ScopeMail,
	jmap.CapVacation:   session.ScopeMail,
	jmap.CapSieve:      session.ScopeMail,
	jmap.CapQuota:      session.ScopeMail,
	jmap.CapPrefs:      session.ScopeMail,
	jmap.CapTriage:     session.ScopeMail,
	jmap.CapFilters:    session.ScopeMail,
	jmap.CapSearch:     session.ScopeMail,
	jmap.CapSync:       session.ScopeMail,

	// Server push (docs/specs/L2-push.md §5.1): only a phone's session, and
	// only if it was granted.
	jmap.CapPush:         session.ScopePush,
	jmap.CapWebPushVAPID: session.ScopePush,
}

// methodScopes is the scope of single methods, and wins over the capability's.
var methodScopes = map[string]string{
	"Core/echo": session.ScopeMail,
	// Methods of the core capability (RFC 8620 §7.2).
	"PushSubscription/get": session.ScopePush,
	"PushSubscription/set": session.ScopePush,
}

// methodScope is the scope a method needs, or "" when nothing declares one.
//
// A method of the core capability must be in methodScopes. Everybody may use
// core, and what RFC 8620 puts there has nothing in common, so inheriting its
// scope would open the next such method to every session unnoticed.
func methodScope(capability, method string) string {
	if scope, ok := methodScopes[method]; ok {
		return scope
	}
	if capability == jmap.CapCore {
		return ""
	}
	return capabilityScopes[capability]
}

// jmapGate applies the two tables to the caller of a JMAP request.
func jmapGate(ctx context.Context, capability, method string) bool {
	id, ok := identityFromContext(ctx)
	if !ok {
		return false
	}
	if method == "" {
		return id.HasScope(capabilityScopes[capability])
	}
	return id.HasScope(methodScope(capability, method))
}
