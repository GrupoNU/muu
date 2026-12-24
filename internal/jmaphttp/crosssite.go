package jmaphttp

import (
	"mime"
	"net/http"
	"net/url"
	"strings"
)

// Requests that another site has a browser send.
//
// Muu's own page puts its credential in a header, by hand, and no other site can.
// But the server's challenge is Basic, so a person can also type the password in the
// browser's own dialog, and from then on that browser adds it to every request to
// this host, whoever wrote it: a form on any page is enough. CORS does not help: it
// decides who reads the answer, and the request has done its work by then.
//
// So every route behind the mailbox authenticator that is not a read refuses what
// says it comes from elsewhere. It is decided in mailboxRoute, for all of them: a new
// route is covered without anybody thinking of it, and a test pins what each one
// takes for a body.
//
// Only a browser says where a request comes from. A mail client sends no Origin and
// no Sec-Fetch-Site, and is let through: nobody makes it send anything.

// bodyKind is what a route that is not a read takes.
type bodyKind int

const (
	// bodyNone is nothing, or something that no form of another site can send as
	// it is. The zero value, and the strictest: only this host's own pages, and the
	// ones the operator listed by name.
	bodyNone bodyKind = iota
	// bodyJSON is JSON, and is refused if it does not say so. A page of another
	// site cannot say it without asking first (CORS preflight).
	bodyJSON
	// bodyJSONOwn is JSON on a route that refuses anything else by itself, in the
	// words of its own protocol.
	bodyJSONOwn
	// bodyAny is bytes of any type.
	bodyAny
)

// guardSite refuses, before looking at any credential, what another site sent.
func (s *Server) guardSite(rt route, next http.HandlerFunc) http.HandlerFunc {
	if rt.method == http.MethodGet && !rt.sameOrigin {
		return next
	}
	return func(w http.ResponseWriter, r *http.Request) {
		if !s.fromHere(rt, r) {
			writeGenericProblem(w, http.StatusForbidden, "this request comes from another site")
			return
		}
		if rt.body == bodyJSON {
			if mt, _, err := mime.ParseMediaType(r.Header.Get("Content-Type")); err != nil || mt != "application/json" {
				writeGenericProblem(w, http.StatusUnsupportedMediaType, "the Content-Type must be application/json")
				return
			}
		}
		next(w, r)
	}
}

// fromHere reports whether a request may act here, by where the browser says it
// comes from.
func (s *Server) fromHere(rt route, r *http.Request) bool {
	origin, site := r.Header.Get("Origin"), r.Header.Get("Sec-Fetch-Site")
	if origin != "" {
		return ownOrigin(r, origin) || (!rt.sameOrigin && s.listedOrigin(rt, origin))
	}
	// "none" is the person: an address they typed.
	return site == "" || site == "same-origin" || site == "none"
}

// listedOrigin reports whether the operator lets pages of another origin act here
// (MUU_JMAP_CORS_ORIGINS). "*" is about pages that bring their own credential. It
// cannot be told whether one did, so it counts only where the type of the body
// or the method already keeps a form out, and for uploads, which only leave a file
// that expires.
func (s *Server) listedOrigin(rt route, origin string) bool {
	if _, ok := s.cors.origins[origin]; ok {
		return true
	}
	return s.cors.allowAll && (rt.body != bodyNone || rt.method != http.MethodPost)
}

// ownOrigin reports whether an Origin is this very host's. It compares with the host
// of the request, which another site cannot choose.
func ownOrigin(r *http.Request, origin string) bool {
	u, err := url.Parse(origin)
	if err != nil || u.Host == "" {
		return false // "null" too: a page that will not say
	}
	if u.Scheme != "https" && (u.Scheme != "http" || r.TLS != nil || r.Header.Get("X-Forwarded-Proto") == "https") {
		return false
	}
	return strings.EqualFold(withoutDefaultPort(u.Host), withoutDefaultPort(r.Host))
}

func withoutDefaultPort(host string) string {
	return strings.TrimSuffix(strings.TrimSuffix(host, ":443"), ":80")
}
