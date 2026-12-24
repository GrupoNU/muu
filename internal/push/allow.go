package push

import (
	"errors"
	"fmt"
	"net/url"
	"regexp"
	"strconv"
	"strings"
)

// publisherRelay is the host of the publisher's own relay, which "@relay" stands
// for. It is fixed in each release and cannot be configured (L2-push §9.1), and
// no release has one yet: it is decided together with the app's domain.
const publisherRelay = ""

// DefaultAllow is the allow-list of an installation that does not say.
const DefaultAllow = "@relay"

// allowEntry is one push service this installation may connect to.
type allowEntry struct {
	// service is what the operator calls it: the only thing about an endpoint
	// that reaches a log or a metric.
	service string
	host    string
	port    string
	// suffix makes host match its subdomains, and not itself.
	suffix bool
	// private lets the host resolve to an address inside the operator's network.
	private bool
}

// Allowlist says which push services may be connected to.
type Allowlist []allowEntry

var (
	servicePattern = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,31}$`)
	hostPattern    = regexp.MustCompile(`^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$`)
)

// ParseAllow reads MUU_PUSH_ALLOW: "@relay", "name=host", "name=*.suffix" or
// "name=host:port", any of them followed by ";private", separated by commas.
func ParseAllow(list string) (Allowlist, error) {
	var out Allowlist
	seen := map[string]bool{}
	for item := range strings.SplitSeq(list, ",") {
		if item = strings.TrimSpace(item); item == "" {
			continue
		}
		if item == "@relay" {
			item = "relay=" + publisherRelay
			if publisherRelay == "" {
				continue
			}
		}
		target, option, hasOption := strings.Cut(item, ";")
		name, host, ok := strings.Cut(target, "=")
		e := allowEntry{service: strings.TrimSpace(name), port: "443"}
		host = strings.ToLower(strings.TrimSpace(host))
		if !ok || !servicePattern.MatchString(e.service) {
			return nil, fmt.Errorf("%q: want name=host, with a name of lower-case letters, digits, - and _", item)
		}
		if seen[e.service] {
			return nil, fmt.Errorf("%q: the name %q is used twice", item, e.service)
		}
		seen[e.service] = true
		if hasOption {
			if strings.TrimSpace(option) != "private" {
				return nil, fmt.Errorf("%q: the only option is ;private", item)
			}
			e.private = true
		}
		if h, port, found := strings.Cut(host, ":"); found {
			n, err := strconv.ParseUint(port, 10, 16)
			if err != nil || n == 0 {
				return nil, fmt.Errorf("%q: not a port", item)
			}
			host, e.port = h, strconv.FormatUint(n, 10)
		}
		if rest, found := strings.CutPrefix(host, "*."); found {
			// "*.com" would be most of the internet.
			if !strings.Contains(rest, ".") {
				return nil, fmt.Errorf("%q: the suffix needs at least two labels", item)
			}
			host, e.suffix = rest, true
		}
		if !hostPattern.MatchString(host) || strings.Contains(host, "..") {
			return nil, fmt.Errorf("%q: not a host name", item)
		}
		e.host = host
		out = append(out, e)
	}
	return out, nil
}

// match finds the entry a host and port fall under.
func (a Allowlist) match(host, port string) (allowEntry, bool) {
	host = strings.ToLower(host)
	for _, e := range a {
		if e.port != port {
			continue
		}
		if host == e.host && !e.suffix {
			return e, true
		}
		if label, ok := strings.CutSuffix(host, "."+e.host); e.suffix && ok && label != "" {
			return e, true
		}
	}
	return allowEntry{}, false
}

// Hosts lists what this installation is authorized to connect to, for the line
// in the startup log.
func (a Allowlist) Hosts() []string { return a.hosts(true) }

// Services are the names of the entries.
func (a Allowlist) Services() []string {
	out := make([]string, len(a))
	for i, e := range a {
		out[i] = e.service
	}
	return out
}

// publicHosts is Hosts without the ones inside the operator's network, whose
// names are nobody else's business: this is what a phone is shown.
func (a Allowlist) publicHosts() []string { return a.hosts(false) }

func (a Allowlist) hosts(private bool) []string {
	out := make([]string, 0, len(a))
	for _, e := range a {
		if e.private && !private {
			continue
		}
		host := e.host
		if e.suffix {
			host = "*." + host
		}
		if e.port != "443" {
			host += ":" + e.port
		}
		out = append(out, host)
	}
	return out
}

// PrivateServices lists the entries allowed to be inside the operator's
// network.
func (a Allowlist) PrivateServices() []string {
	var out []string
	for _, e := range a {
		if e.private {
			out = append(out, e.service)
		}
	}
	return out
}

// maxEndpointSize is the longest URL accepted (L2-push §5.2). The relay never
// makes a longer one.
const maxEndpointSize = 2048

var errEndpoint = errors.New("push: the endpoint is not acceptable")

// endpoint checks the URL of a subscription and returns the name of its
// service. The errors do not quote it.
func (a Allowlist) endpoint(raw string) (service string, err error) {
	if len(raw) > maxEndpointSize {
		return "", errEndpoint
	}
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "https" || u.Opaque != "" || u.User != nil || u.Hostname() == "" ||
		u.Fragment != "" || strings.HasSuffix(raw, "#") {
		return "", errEndpoint
	}
	port := u.Port()
	if port == "" {
		port = "443"
	}
	e, ok := a.match(u.Hostname(), port)
	if !ok {
		return "", errEndpoint
	}
	return e.service, nil
}
