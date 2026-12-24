package oauth

import (
	"errors"
	"slices"
	"strconv"
	"strings"
)

const (
	// maxRedirectLen and maxSchemeLen bound what is kept and what reaches a
	// response header.
	maxRedirectLen = 512
	maxSchemeLen   = 64
)

// The two loopback forms the profile allows (§4.2; RFC 8252 §7.3). A
// registration carries no port; the request may add one.
const (
	loopback4 = "http://127.0.0.1"
	loopback6 = "http://[::1]"
)

var errRedirect = errors.New("oauth: the redirect URI is not one this profile allows")

// isLoopback reports whether uri goes to a server on the person's own machine.
func isLoopback(uri string) bool {
	return strings.HasPrefix(uri, loopback4) || strings.HasPrefix(uri, loopback6)
}

// checkRedirect applies profile §4.2 to a URI being registered.
//
// The grammar is checked by hand, on the characters, and not with net/url:
// the scheme ends up inside a Content-Security-Policy header, where a space or
// a semicolon would start a directive of the client's own.
func checkRedirect(uri string, loopback bool) error {
	if uri == "" || len(uri) > maxRedirectLen || !uriCharacters(uri) || strings.Contains(uri, "..") {
		return errRedirect
	}
	if loopback && (strings.HasPrefix(uri, loopback4+"/") || strings.HasPrefix(uri, loopback6+"/")) {
		return nil
	}
	scheme, rest, ok := strings.Cut(uri, ":")
	// A path after the scheme, as RFC 8252 §7.1 writes them.
	if !ok || !privateScheme(scheme) || !strings.HasPrefix(rest, "/") {
		return errRedirect
	}
	return nil
}

// privateScheme reports whether s is a private-use scheme: RFC 3986 §3.1's
// `ALPHA *( ALPHA / DIGIT / "+" / "-" / "." )`, in lower case, naming a
// reversed domain (at least one dot, no empty label).
func privateScheme(s string) bool {
	if s == "" || len(s) > maxSchemeLen || s[0] < 'a' || s[0] > 'z' {
		return false
	}
	for i := range len(s) {
		c := s[i]
		if (c < 'a' || c > 'z') && (c < '0' || c > '9') && c != '+' && c != '-' && c != '.' {
			return false
		}
	}
	return strings.Contains(s, ".") && !strings.Contains(s, "..") && !strings.HasSuffix(s, ".")
}

// uriCharacters reports whether s is made only of what RFC 3986 allows in a
// URI, without a fragment: unreserved, reserved except "#", and well-formed
// percent triplets.
func uriCharacters(s string) bool {
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch {
		case c >= 'a' && c <= 'z', c >= 'A' && c <= 'Z', c >= '0' && c <= '9':
		case strings.IndexByte("-._~:/?[]@!$&'()*+,;=", c) >= 0:
		case c == '%' && i+2 < len(s) && isHex(s[i+1]) && isHex(s[i+2]):
			i += 2
		default:
			return false
		}
	}
	return true
}

func isHex(c byte) bool {
	return c >= '0' && c <= '9' || c >= 'a' && c <= 'f' || c >= 'A' && c <= 'F'
}

// redirectAllowed reports whether uri is one of the registered ones. The
// comparison is of the whole string (RFC 9700 §2.1); the one exception is a
// port added to a loopback address, which the client cannot know in advance
// (profile §5.1, RFC 8252 §7.3).
func redirectAllowed(registered []string, uri string) bool {
	return slices.Contains(registered, uri) || slices.Contains(registered, withoutLoopbackPort(uri))
}

// withoutLoopbackPort returns a loopback URI without its port, and "" for
// anything else, which no registration equals.
func withoutLoopbackPort(uri string) string {
	for _, base := range []string{loopback4, loopback6} {
		rest, ok := strings.CutPrefix(uri, base+":")
		if !ok {
			continue
		}
		port, path, ok := strings.Cut(rest, "/")
		if n, err := strconv.ParseUint(port, 10, 16); !ok || err != nil || port[0] == '0' || n == 0 {
			return ""
		}
		return base + "/" + path
	}
	return ""
}

// FormActionSource is the Content-Security-Policy source that lets a form end
// in uri, and "" when CSP has no way to say it: its grammar has no IPv6
// address (CSP3 §2.3.1, host-char), so a browser would drop the source and
// then block the redirect. uri must have been accepted by checkRedirect.
func FormActionSource(uri string) string {
	switch {
	case strings.HasPrefix(uri, loopback4):
		return loopback4 + ":*"
	case strings.HasPrefix(uri, loopback6):
		return ""
	}
	scheme, _, _ := strings.Cut(uri, ":")
	return scheme + ":"
}
