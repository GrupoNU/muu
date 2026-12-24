package relay

import (
	"errors"
	"log/slog"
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

// client returns the address the request came from, and whether it is anybody's
// in particular.
//
// It is not when it turns out to be a proxy: one that was not declared, one that
// did not say who was behind it, or Docker's own bridge, which is what every IPv6
// client looks like when a port is published for IPv6 on a network without it. A
// quota or a pause on that address would fall on everyone behind it.
func (s *Server) client(r *http.Request) (netip.Addr, bool) {
	peer, err := netip.ParseAddrPort(r.RemoteAddr)
	if err != nil {
		return netip.Addr{}, false
	}
	client := peer.Addr().Unmap().WithZone("")
	if len(s.opts.TrustedProxies) == 0 {
		return client, !client.IsPrivate() && !client.IsLoopback() && !client.IsLinkLocalUnicast()
	}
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
	return client, !s.trusted(client)
}

// addressKey is the limiter key of the request's client: its IPv4 address or its
// IPv6 /64, which is what one subscriber is given. It is "" when the address is
// nobody's in particular, and then no quota applies to it.
func (s *Server) addressKey(r *http.Request) string {
	client, known := s.client(r)
	if !known {
		s.quiet.say(slog.LevelWarn, "address", "client addresses are not visible: the limits per address are off and all of them share one. "+
			"Check RELAY_TRUSTED_PROXIES, and that no port is published for IPv6 on a network without it")
		return ""
	}
	return networkKey(client, 64)
}

// networkKey is the network of an IPv6 address, or the whole IPv4 address.
func networkKey(a netip.Addr, bits int) string {
	if a.Is6() {
		if p, err := a.Prefix(bits); err == nil {
			return p.String()
		}
	}
	return a.String()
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
