package oauth

import (
	"errors"
	"regexp"
	"strings"
	"testing"
	"time"
)

var pairTime = time.Date(2026, 12, 24, 12, 0, 0, 0, time.UTC)

func phoneNumbered(n string) Claim {
	return Claim{DPoPThumbprint: "key " + n, CodeChallenge: "challenge " + n, DeviceName: "Pixel " + n}
}

func begun(t *testing.T) (*Pairings, Pairing, string) {
	t.Helper()
	p := NewPairings()
	got, code, err := p.Begin(7, "mail.example.test", pairTime)
	if err != nil {
		t.Fatal(err)
	}
	return p, got, code
}

func TestPairingGoesThrough(t *testing.T) {
	t.Parallel()
	p, one, code := begun(t)
	if len(code) != 22 || !strings.HasPrefix(one.ID, "pr_") || strings.Contains(one.ID, code) || one.State != PairingWaiting {
		t.Errorf("%+v %q", one, code)
	}
	at := pairTime.Add(10 * time.Second)
	match, left, err := p.Claim(code, "mail.example.test", phoneNumbered("1"), at)
	if err != nil || !regexp.MustCompile(`^\d\d$`).MatchString(match) || left != 110*time.Second {
		t.Fatalf("%q %s %v", match, left, err)
	}
	// It lost the answer.
	if again, _, err := p.Claim(code, "mail.example.test", phoneNumbered("1"), at); err != nil || again != match {
		t.Errorf("the same phone again: %q %v", again, err)
	}
	if got, err := p.Of(one.ID, 7, at); err != nil || got.State != PairingClaimed || got.Claim.DeviceName != "Pixel 1" {
		t.Errorf("%+v %v", got, err)
	}
	if got, _, err := p.Ask(code, "key 1", at); err != nil || got.State != PairingClaimed {
		t.Errorf("%+v %v", got, err)
	}
	if _, err := p.Match(one.ID, 7, match, at); err != nil {
		t.Fatal(err)
	}
	if got, _ := p.Of(one.ID, 7, at); got.State != PairingClaimed {
		t.Error("the number alone let it in")
	}
	if !p.Approve(one.ID, at) || p.Approve(one.ID, at) {
		t.Error("not approved, or twice")
	}
	if got, _, err := p.Ask(code, "key 1", at.Add(3*time.Second)); err != nil || got.State != PairingApproved {
		t.Errorf("%+v %v", got, err)
	}
	if _, _, err := p.Claim(code, "mail.example.test", phoneNumbered("2"), at); !errors.Is(err, ErrPairingDenied) {
		t.Errorf("another phone, once it was approved: %v", err)
	}
}

// S9, mutation: taking the second claim, or leaving the first one standing.
func TestDoubleClaimKillsPairing(t *testing.T) {
	t.Parallel()
	p, one, code := begun(t)
	match, _, _ := p.Claim(code, "mail.example.test", phoneNumbered("1"), pairTime)
	if _, _, err := p.Claim(code, "mail.example.test", phoneNumbered("2"), pairTime); !errors.Is(err, ErrPairingDenied) {
		t.Errorf("the second: %v", err)
	}
	if _, _, err := p.Ask(code, "key 1", pairTime); !errors.Is(err, ErrPairingDenied) {
		t.Errorf("the first: %v", err)
	}
	if _, err := p.Match(one.ID, 7, match, pairTime); !errors.Is(err, ErrPairingDenied) {
		t.Errorf("the number: %v", err)
	}
	if p.Approve(one.ID, pairTime) {
		t.Error("approved")
	}
	// Between the number and the approval too.
	p, one, code = begun(t)
	match, _, _ = p.Claim(code, "mail.example.test", phoneNumbered("1"), pairTime)
	_, err := p.Match(one.ID, 7, match, pairTime)
	_, _, _ = p.Claim(code, "mail.example.test", phoneNumbered("2"), pairTime)
	if err != nil || p.Approve(one.ID, pairTime) {
		t.Errorf("approved with two phones (%v)", err)
	}
}

// S9, mutation: approving without comparing.
func TestApproveRequiresMatchCode(t *testing.T) {
	t.Parallel()
	for name, number := range map[string]func(string) string{
		"wrong":    func(m string) string { return string([]byte{'0' + (m[0]-'0'+1)%10, m[1]}) },
		"none":     func(string) string { return "" },
		"half":     func(m string) string { return m[:1] },
		"and more": func(m string) string { return m + "0" },
	} {
		p, one, code := begun(t)
		match, _, _ := p.Claim(code, "mail.example.test", phoneNumbered("1"), pairTime)
		if _, err := p.Match(one.ID, 7, number(match), pairTime); !errors.Is(err, ErrPairingDenied) {
			t.Errorf("%s: %v", name, err)
		}
		if _, err := p.Match(one.ID, 7, match, pairTime); !errors.Is(err, ErrPairingDenied) {
			t.Errorf("%s: a second try: %v", name, err)
		}
	}
	p, one, _ := begun(t)
	if _, err := p.Match(one.ID, 7, "", pairTime); !errors.Is(err, ErrPairingDenied) {
		t.Errorf("nobody claimed it: %v", err)
	}
	p, one, code := begun(t)
	match, _, _ := p.Claim(code, "mail.example.test", phoneNumbered("1"), pairTime)
	if _, err := p.Match(one.ID, 8, match, pairTime); !errors.Is(err, ErrNoPairing) {
		t.Errorf("another mailbox: %v", err)
	}
	if _, err := p.Of(one.ID, 8, pairTime); !errors.Is(err, ErrNoPairing) {
		t.Errorf("another mailbox looks: %v", err)
	}
}

// S9, mutation: a claim that makes it last longer.
func TestPairingDeadlineIsFromCreation(t *testing.T) {
	t.Parallel()
	p, one, code := begun(t)
	late := pairTime.Add(PairingTTL - time.Second)
	match, left, err := p.Claim(code, "mail.example.test", phoneNumbered("1"), late)
	if err != nil || left != time.Second {
		t.Fatalf("%s %v", left, err)
	}
	over := pairTime.Add(PairingTTL)
	if _, err := p.Match(one.ID, 7, match, over); !errors.Is(err, ErrPairingLate) {
		t.Errorf("the number: %v", err)
	}
	if _, _, err := p.Ask(code, "key 1", over); !errors.Is(err, ErrPairingLate) {
		t.Errorf("the phone: %v", err)
	}
	if got, _ := p.Of(one.ID, 7, over); got.State != PairingExpired {
		t.Errorf("%+v", got)
	}
	p, _, code = begun(t)
	if _, _, err := p.Claim(code, "mail.example.test", phoneNumbered("1"), over); !errors.Is(err, ErrPairingLate) {
		t.Errorf("claiming late: %v", err)
	}
}

func TestPairingStrangers(t *testing.T) {
	t.Parallel()
	p, _, code := begun(t)
	if _, _, err := p.Claim(code, "other.example.test", phoneNumbered("1"), pairTime); !errors.Is(err, ErrNoPairing) {
		t.Errorf("on another host: %v", err)
	}
	if _, _, err := p.Claim("nothing", "mail.example.test", phoneNumbered("1"), pairTime); !errors.Is(err, ErrNoPairing) {
		t.Errorf("another code: %v", err)
	}
	if _, _, err := p.Ask(code, "", pairTime); !errors.Is(err, ErrNoPairing) {
		t.Errorf("before anybody claimed it: %v", err)
	}
	_, _, _ = p.Claim(code, "mail.example.test", phoneNumbered("1"), pairTime)
	if _, _, err := p.Ask(code, "key 2", pairTime); !errors.Is(err, ErrNoPairing) {
		t.Errorf("another key: %v", err)
	}
}

// A new code ends the one before, and what is long over is forgotten.
func TestPairingsAreFewAndForgotten(t *testing.T) {
	t.Parallel()
	p, one, code := begun(t)
	if _, _, err := p.Begin(8, "mail.example.test", pairTime); err != nil {
		t.Fatal(err)
	}
	_, second, _ := p.Begin(7, "mail.example.test", pairTime)
	if _, _, err := p.Claim(code, "mail.example.test", phoneNumbered("1"), pairTime); !errors.Is(err, ErrPairingDenied) {
		t.Errorf("the first code: %v", err)
	}
	if _, _, err := p.Claim(second, "mail.example.test", phoneNumbered("1"), pairTime); err != nil {
		t.Errorf("the second: %v", err)
	}
	_, _, _ = p.Begin(9, "mail.example.test", pairTime.Add(time.Hour))
	if len(p.byID) != 1 || len(p.byCode) != 1 {
		t.Errorf("%d and %d are remembered", len(p.byID), len(p.byCode))
	}
	if _, err := p.Of(one.ID, 7, pairTime.Add(time.Hour)); !errors.Is(err, ErrNoPairing) {
		t.Errorf("%v", err)
	}
}

func TestPairingInAHurry(t *testing.T) {
	t.Parallel()
	p, _, code := begun(t)
	_, _, _ = p.Claim(code, "mail.example.test", phoneNumbered("1"), pairTime)
	at := pairTime
	for _, step := range []struct {
		wait    time.Duration
		hurried bool
	}{{0, false}, {2 * time.Second, false}, {1600 * time.Millisecond, false}, {time.Second, true}, {3 * time.Second, true}, {12 * time.Second, false}} {
		at = at.Add(step.wait)
		if _, hurried, err := p.Ask(code, "key 1", at); err != nil || hurried != step.hurried {
			t.Errorf("after %s: hurried %t, want %t (%v)", step.wait, hurried, step.hurried, err)
		}
	}
}
