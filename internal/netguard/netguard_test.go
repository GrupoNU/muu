package netguard

import (
	"context"
	"net"
	"net/netip"
	"testing"
)

// The ranges themselves are pinned by the image proxy's tests, which were there
// first and still run against VetPublic (internal/jmaphttp).

func TestVetPrivateAdmitsOnlyTheOperatorsNetwork(t *testing.T) {
	t.Parallel()
	for addr, ok := range map[string]bool{
		"8.8.8.8": true, "10.1.2.3": true, "192.168.0.1": true, "127.0.0.1": true, "::1": true,
		"100.100.1.1": true, "fd00::1": true, "::ffff:10.0.0.1": true,
		"169.254.169.254": false, "fe80::1": false, "0.0.0.0": false, "224.0.0.1": false,
		"255.255.255.255": false, "192.0.2.1": false, "64:ff9b::a00:1": false,
	} {
		if err := VetPrivate(netip.MustParseAddr(addr)); (err == nil) != ok {
			t.Errorf("VetPrivate(%s) = %v, want accepted=%v", addr, err, ok)
		}
	}
	if VetPrivate(netip.Addr{}) == nil {
		t.Error("the zero address was accepted")
	}
}

// The dialer must connect to the address it checked, and check all of them.
func TestDialerConnectsOnlyToWhatItChecked(t *testing.T) {
	t.Parallel()
	ln, err := (&net.ListenConfig{}).Listen(t.Context(), "tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = ln.Close() }()
	_, port, err := net.SplitHostPort(ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	answers := func(addrs ...string) func(context.Context, string) ([]netip.Addr, error) {
		return func(context.Context, string) ([]netip.Addr, error) {
			out := make([]netip.Addr, len(addrs))
			for i, a := range addrs {
				out[i] = netip.MustParseAddr(a)
			}
			return out, nil
		}
	}
	dial := func(d Dialer, host string) error {
		conn, err := d.DialContext(t.Context(), "tcp", net.JoinHostPort(host, port))
		if err == nil {
			_ = conn.Close()
		}
		return err
	}
	if err := dial(Dialer{Lookup: answers("127.0.0.1"), Vet: VetPrivate}, "relay.example.test"); err != nil {
		t.Errorf("an allowed private host was refused: %v", err)
	}
	for name, d := range map[string]Dialer{
		"by default":          {Lookup: answers("127.0.0.1")},
		"one bad of two":      {Lookup: answers("127.0.0.1", "169.254.169.254"), Vet: VetPrivate},
		"no address":          {Lookup: answers(), Vet: VetPrivate},
		"last one is private": {Lookup: answers("93.184.216.34", "127.0.0.1")},
	} {
		if dial(d, "relay.example.test") == nil {
			t.Errorf("%s: connected", name)
		}
	}
	if dial(Dialer{}, "127.0.0.1") == nil {
		t.Error("a literal loopback address was dialed")
	}
}
