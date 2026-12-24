// Package netguard keeps an outbound connection that somebody else asked for
// away from the operator's own network (server-side request forgery).
//
// Muu connects to two kinds of address it did not choose: the images of a mail
// (internal/jmaphttp's image proxy) and the endpoint of a push subscription
// (internal/push; RFC 8620 §8.6 requires this check). Each has a policy of its
// own; what they share is here: which addresses are public, and a dialer that
// connects to the very address it checked.
package netguard

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"time"
)

// forbiddenPrefixes are the address ranges VetPublic refuses beyond what
// netip's own predicates cover. Each entry names its reason, because a bare
// CIDR list is unreviewable.
var forbiddenPrefixes = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"),       // "This network" (RFC 791); Linux dials 0.x as local.
	carrierGradeNAT,                          // CGNAT, which is also where a Tailscale VPN lives.
	netip.MustParsePrefix("192.0.0.0/24"),    // IETF protocol assignments.
	netip.MustParsePrefix("192.0.2.0/24"),    // TEST-NET-1.
	netip.MustParsePrefix("198.51.100.0/24"), // TEST-NET-2.
	netip.MustParsePrefix("203.0.113.0/24"),  // TEST-NET-3.
	netip.MustParsePrefix("198.18.0.0/15"),   // Benchmarking.
	netip.MustParsePrefix("192.88.99.0/24"),  // Deprecated 6to4 relay anycast.
	netip.MustParsePrefix("240.0.0.0/4"),     // Reserved, incl. 255.255.255.255 broadcast.
	netip.MustParsePrefix("64:ff9b::/96"),    // NAT64 — embeds an IPv4 address.
	netip.MustParsePrefix("64:ff9b:1::/48"),  // Local-use NAT64.
	netip.MustParsePrefix("2001:db8::/32"),   // IPv6 documentation.
	netip.MustParsePrefix("2002::/16"),       // 6to4 — embeds an IPv4 address.
	netip.MustParsePrefix("2001::/32"),       // Teredo — embeds an IPv4 address.
	netip.MustParsePrefix("::/96"),           // IPv4-compatible (::a.b.c.d, deprecated) — embeds an IPv4 address.
	netip.MustParsePrefix("100::/64"),        // IPv6 discard-only.
	netip.MustParsePrefix("2001:10::/28"),    // ORCHID (deprecated).
	netip.MustParsePrefix("2001:20::/28"),    // ORCHIDv2 — not globally routed.
	netip.MustParsePrefix("fec0::/10"),       // Site-local (deprecated) — private by intent.
}

var carrierGradeNAT = netip.MustParsePrefix("100.64.0.0/10")

// VetPublic refuses every address that is not plausibly a public host. It fails
// CLOSED: anything weird is refused.
func VetPublic(addr netip.Addr) error {
	// ::ffff:10.0.0.1 must be judged as 10.0.0.1, not as an exotic IPv6.
	ip := addr.Unmap()
	if !ip.IsValid() {
		return errors.New("invalid address")
	}
	switch {
	case ip.IsLoopback():
		return errors.New("loopback address")
	case ip.IsPrivate():
		return errors.New("private address")
	case ip.IsLinkLocalUnicast(), ip.IsLinkLocalMulticast():
		return errors.New("link-local address")
	case ip.IsUnspecified():
		return errors.New("unspecified address")
	case ip.IsMulticast(), ip.IsInterfaceLocalMulticast():
		return errors.New("multicast address")
	case !ip.IsGlobalUnicast():
		// Fail closed on whatever the cases above did not name.
		return errors.New("not a global unicast address")
	}
	for _, prefix := range forbiddenPrefixes {
		if prefix.Contains(ip) {
			return fmt.Errorf("address in refused range %s", prefix)
		}
	}
	return nil
}

// VetPrivate accepts what VetPublic does and the addresses an operator's own
// network uses: private, loopback and CGNAT. It is for a host the operator
// named and said is inside. Link-local, where cloud metadata services live,
// stays refused.
func VetPrivate(addr netip.Addr) error {
	ip := addr.Unmap()
	if ip.IsValid() && (ip.IsPrivate() || ip.IsLoopback() || carrierGradeNAT.Contains(ip)) {
		return nil
	}
	return VetPublic(addr)
}

// dialTimeout bounds one connection attempt.
const dialTimeout = 5 * time.Second

// LookupIP resolves a host with the system's resolver.
func LookupIP(ctx context.Context, host string) ([]netip.Addr, error) {
	return net.DefaultResolver.LookupNetIP(ctx, "ip", host)
}

// Dialer resolves, checks and connects as one operation: the address dialed is
// the address checked, so a DNS answer that changes in between gains nothing.
type Dialer struct {
	// Lookup resolves a host name; nil means LookupIP.
	Lookup func(ctx context.Context, host string) ([]netip.Addr, error)
	// Vet decides whether an address may be dialed; nil means VetPublic.
	Vet func(addr netip.Addr) error
}

// DialContext connects to addr, "host:port", if every address of the host
// passes. Its errors name the host.
func (d Dialer) DialContext(ctx context.Context, network, addr string) (net.Conn, error) {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return nil, fmt.Errorf("malformed dial address %q: %w", addr, err)
	}
	lookup, vet := d.Lookup, d.Vet
	if lookup == nil {
		lookup = LookupIP
	}
	if vet == nil {
		vet = VetPublic
	}

	var candidates []netip.Addr
	if ip, parseErr := netip.ParseAddr(host); parseErr == nil {
		candidates = []netip.Addr{ip}
	} else if candidates, err = lookup(ctx, host); err != nil {
		return nil, fmt.Errorf("resolving %q: %w", host, err)
	}
	if len(candidates) == 0 {
		return nil, fmt.Errorf("%q resolved to no addresses", host)
	}

	// ALL answers must pass, not just the one dialed: a hostname mixing a
	// public and a private A record is under the attacker's control, and which
	// answer a retry would dial is not.
	for _, ip := range candidates {
		if vetErr := vet(ip); vetErr != nil {
			return nil, fmt.Errorf("refusing %q: %w", host, vetErr)
		}
	}

	dialer := &net.Dialer{Timeout: dialTimeout}
	var lastErr error
	for _, ip := range candidates {
		conn, dialErr := dialer.DialContext(ctx, network, net.JoinHostPort(ip.String(), port))
		if dialErr == nil {
			return conn, nil
		}
		lastErr = dialErr
	}
	return nil, lastErr
}
