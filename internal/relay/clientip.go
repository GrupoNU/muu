package relay

import (
	"errors"
	"net/http"
	"net/netip"
	"strings"
)

// The client's address is used for in-memory limits and nothing else. The rules
// are those of internal/jmaphttp/clientip.go, which explains them: the header is
// read only from a trusted proxy, and the address taken is the right-most entry
// that is not one. The relay cannot import that package.

func validateTrustedProxies(prefixes []netip.Prefix) error {
	for _, p := range prefixes {
		if !p.IsValid() || p.Bits() == 0 {
			// Trusting everyone lets every client choose its own address.
			return errors.New("relay: a trusted proxy must be a network smaller than the whole Internet")
		}
	}
	return nil
}

func (s *Server) trusted(a netip.Addr) bool {
	for _, p := range s.opts.TrustedProxies {
		if p.Masked().Contains(a) {
			return true
		}
	}
	return false
}

// addressKey is the limiter key of the request's client: its IPv4 address or
// its IPv6 /64, which is what one subscriber is given.
func (s *Server) addressKey(r *http.Request) string {
	peer, err := netip.ParseAddrPort(r.RemoteAddr)
	if err != nil {
		return "unknown"
	}
	client := peer.Addr().Unmap().WithZone("")
	if s.trusted(client) {
		hops := strings.Split(strings.Join(r.Header.Values("X-Forwarded-For"), ","), ",")
		for i := len(hops) - 1; i >= 0; i-- {
			hop, ok := parseForwarded(strings.TrimSpace(hops[i]))
			if !ok {
				break
			}
			client = hop
			if !s.trusted(hop) {
				break
			}
		}
	}
	if client.Is6() {
		if p, err := client.Prefix(64); err == nil {
			return p.String()
		}
	}
	return client.String()
}

func parseForwarded(s string) (netip.Addr, bool) {
	if a, err := netip.ParseAddr(s); err == nil {
		return a.Unmap().WithZone(""), true
	}
	if ap, err := netip.ParseAddrPort(s); err == nil {
		return ap.Addr().Unmap().WithZone(""), true
	}
	return netip.Addr{}, false
}
