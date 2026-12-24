package main

import (
	"flag"
	"fmt"
	"strings"

	"github.com/GrupoNU/muu/internal/branding"
)

// `muuctl discovery print-dns` prints what the owner of a mail domain publishes
// so that an app finds its Muu from the address alone
// (docs/specs/L2-device-sessions.md §5.18). It reads the branding directory,
// asks no DNS and writes nothing.

func discoveryCommand(e *env, args []string) error {
	if len(args) == 0 {
		return usageErrorf("discovery needs a subcommand (print-dns)")
	}
	switch args[0] {
	case "print-dns":
		return discoveryPrintDNS(e, args[1:])
	case "help", "-h", "--help":
		out(e.stdout, discoveryUsage)
		return nil
	default:
		return usageErrorf("unknown discovery subcommand %q (want print-dns)", args[0])
	}
}

const discoveryUsage = `muuctl discovery — how apps find the Muu of a mail domain

Usage:
  muuctl discovery print-dns [-dir <branding root>] <domain>

Prints the DNS record of the host that declares the domain
(muuctl branding set -host <hostname> -domains <domain>), and the redirect for
the domain's own web server. Publish both if you can: an app does not ask the
person to confirm a host inside the domain when either one names it.
`

func discoveryPrintDNS(e *env, args []string) error {
	fs := flag.NewFlagSet("discovery print-dns", flag.ContinueOnError)
	fs.SetOutput(e.stderr)
	dir := fs.String("dir", "", "the branding root (default "+envBrandingDir+", or "+defaultBrandingDir+")")
	fs.Usage = func() { out(e.stderr, discoveryUsage) }
	if err := fs.Parse(args); err != nil {
		return errUsage
	}
	if fs.NArg() != 1 {
		return usageErrorf("discovery print-dns takes one mail domain")
	}
	domain, ok := branding.NormalizeDomain(fs.Arg(0))
	if !ok {
		return usageErrorf("%q: %v", fs.Arg(0), branding.ErrInvalidDomain)
	}
	root, err := brandingRoot(*dir)
	if err != nil {
		return err
	}
	binding, problems := branding.LoadBinding(root)
	for _, p := range problems {
		e.logger.Warn("a brand could not be read", "error", p)
	}
	for _, c := range binding.Conflicts() {
		if c.Domain == domain {
			return fmt.Errorf("%s is declared by %s: while more than one host declares it, nobody signs in with it. "+
				"Remove it from all but one (muuctl branding set -host <hostname> -domains ...)",
				domain, strings.Join(c.Hosts, " and "))
		}
	}
	host := binding.OwnerOf(domain)
	if host == "" {
		return fmt.Errorf("no host declares %s, so there is no address to publish. "+
			"Declare it first: muuctl branding set -host <hostname> -domains %s", domain, domain)
	}

	outf(e.stdout, "; JMAP (RFC 8620, section 2.2)\n_jmap._tcp.%s.   3600 IN SRV 0 1 443 %s.\n", domain, host)
	if host != domain {
		outf(e.stdout, "\n; If %s has a web server, redirect:\n;   https://%s/.well-known/jmap  ->  https://%s/.well-known/jmap\n",
			domain, domain, host)
	}
	return nil
}
