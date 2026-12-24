package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestDiscoveryPrintDNS(t *testing.T) {
	root := t.TempDir()
	for host, domains := range map[string]string{"mail.example.test": "example.test,example-group.test", "own.test": "own.test"} {
		if code, _, stderr := runCLI(t, "", "branding", "set", "-dir", root, "-host", host, "-domains", domains); code != exitOK {
			t.Fatal(stderr)
		}
	}
	const zone = `; JMAP (RFC 8620, section 2.2)
_jmap._tcp.example.test.   3600 IN SRV 0 1 443 mail.example.test.

; If example.test has a web server, redirect:
;   https://example.test/.well-known/jmap  ->  https://mail.example.test/.well-known/jmap
`
	for _, typed := range []string{"example.test", "Example.TEST."} {
		code, stdout, stderr := runCLI(t, "", "discovery", "print-dns", "-dir", root, typed)
		if code != exitOK || stdout != zone || stderr != "" {
			t.Errorf("%s: %d\n%s%s", typed, code, stdout, stderr)
		}
	}
	// A host cannot redirect to itself.
	code, stdout, _ := runCLI(t, "", "discovery", "print-dns", "-dir", root, "own.test")
	if code != exitOK || !strings.Contains(stdout, "SRV 0 1 443 own.test.\n") || strings.Contains(stdout, "redirect") {
		t.Errorf("%d\n%s", code, stdout)
	}
}

func TestDiscoveryPrintDNSRefuses(t *testing.T) {
	root := t.TempDir()
	for _, host := range []string{"mail.one.test", "mail.two.test"} {
		dir := filepath.Join(root, host)
		if err := os.MkdirAll(dir, 0o750); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "branding.json"), []byte(`{"name":"X","domains":["twice.test"]}`), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	for _, c := range []struct {
		args    []string
		code    int
		mention string
	}{
		{[]string{"free.test"}, exitFailure, "no host declares free.test"},
		{[]string{"twice.test"}, exitFailure, "mail.one.test and mail.two.test"},
		{[]string{"ana@example.test"}, exitUsage, "not a mail domain"},
		{[]string{"mail.one.test/x"}, exitUsage, "not a mail domain"},
		{nil, exitUsage, "one mail domain"},
		{[]string{"a.test", "b.test"}, exitUsage, "one mail domain"},
	} {
		code, stdout, stderr := runCLI(t, "", append([]string{"discovery", "print-dns", "-dir", root}, c.args...)...)
		if code != c.code || stdout != "" || !strings.Contains(stderr, c.mention) {
			t.Errorf("%v: %d\n%s%s", c.args, code, stdout, stderr)
		}
	}
	if code, _, _ := runCLI(t, "", "discovery"); code != exitUsage {
		t.Errorf("no subcommand: %d", code)
	}
}
