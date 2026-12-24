package relay

import (
	"bytes"
	"strings"
	"testing"
)

func testRegistration() registration {
	return registration{
		platform: PlatformAPNs, app: testApp, slot: 2, issued: testStart, expires: testStart.Add(DefaultEndpointLifetime),
		id: registrationID{1, 2, 3}, vapidKey: bytes.Repeat([]byte{4}, vapidKeySize), token: testDevice,
	}
}

func TestCapsuleRoundTripAndSize(t *testing.T) {
	s := newSealer(t, "k1:"+randomKey(t))
	want := testRegistration()
	capsule, err := s.seal("v1", want)
	if err != nil {
		t.Fatal(err)
	}
	got, err := s.open("v1", capsule)
	if err != nil {
		t.Fatal(err)
	}
	if got.platform != want.platform || got.app != want.app || got.token != want.token || got.id != want.id ||
		got.slot != want.slot || !got.issued.Equal(want.issued) ||
		!got.expires.Equal(want.expires) || !bytes.Equal(got.vapidKey, want.vapidKey) {
		t.Errorf("round trip = %+v, want %+v", got, want)
	}
	if n := len(testOrigin + pathDelivery + capsule); n < 250 || n > 450 {
		t.Errorf("the endpoint is %d characters; L2-push §10.1 says 250 to 450", n)
	}
	if again, _ := s.seal("v1", want); again == capsule {
		t.Error("the same registration sealed twice gave the same capsule: the nonce is reused")
	}
	if strings.Contains(capsule, testDevice) {
		t.Error("the token is legible in the capsule")
	}
}

func TestCapsuleKeyRotation(t *testing.T) {
	oldKey, newKey := "k1:"+randomKey(t), "k2:"+randomKey(t)
	issued, err := newSealer(t, oldKey).seal("v1", testRegistration())
	if err != nil {
		t.Fatal(err)
	}

	rotated := newSealer(t, newKey+"\n"+oldKey+"\n")
	if _, err := rotated.open("v1", issued); err != nil {
		t.Errorf("a capsule from before the rotation no longer opens: %v", err)
	}
	fresh, err := rotated.seal("v1", testRegistration())
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(fresh, "k2.") {
		t.Errorf("sealed under %.3q, want the first key of the ring", fresh)
	}
	if _, err := newSealer(t, newKey).open("v1", issued); err == nil {
		t.Error("a capsule opens after its key was removed")
	}
}

// The two rings below hold the SAME key material under two names, so nothing
// but the additional data can tell the capsules apart.
func TestCapsuleIsBoundToItsKidAndVersion(t *testing.T) {
	key := randomKey(t)
	s := newSealer(t, "k1:"+key+"\nk2:"+key)
	capsule, err := s.seal("v1", testRegistration())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.open("v1", strings.Replace(capsule, "k1.", "k2.", 1)); err == nil {
		t.Error("a capsule opens under another kid")
	}
	if _, err := s.open("v2", capsule); err == nil {
		t.Error("a capsule opens under another version")
	}
}

func TestCapsuleRejectsEveryAlteration(t *testing.T) {
	s := newSealer(t, "k1:"+randomKey(t))
	capsule, err := s.seal("v1", testRegistration())
	if err != nil {
		t.Fatal(err)
	}
	for i := range len(capsule) {
		altered := []byte(capsule)
		if altered[i] == 'A' {
			altered[i] = 'B'
		} else {
			altered[i] = 'A'
		}
		if _, err := s.open("v1", string(altered)); err == nil {
			t.Errorf("altered at %d and still opens", i)
		}
	}
	for _, bad := range []string{"", ".", "k1", "k1.", "k1.AAAA", "k9." + capsule[3:], capsule + "=", capsule[:len(capsule)-2]} {
		if _, err := s.open("v1", bad); err == nil {
			t.Errorf("%.20q opens", bad)
		}
	}
}

func FuzzParseRegistration(f *testing.F) {
	good, err := testRegistration().marshal()
	if err != nil {
		f.Fatal(err)
	}
	f.Add(good)
	f.Add([]byte{})
	f.Add(make([]byte, capsuleFixedSize))
	f.Fuzz(func(t *testing.T, b []byte) {
		r, err := parseRegistration(b)
		if err != nil {
			return
		}
		back, err := r.marshal()
		if err == nil && !bytes.Equal(back, b) {
			t.Errorf("two encodings of one registration: %x and %x", b, back)
		}
	})
}

func TestParseSealKeysRefusals(t *testing.T) {
	good := randomKey(t)
	for name, text := range map[string]string{
		"empty":        "# only a comment\n",
		"no kid":       good,
		"bad kid":      "k.1:" + good,
		"repeated kid": "k1:" + good + "\nk1:" + randomKey(t),
		"short key":    "k1:AAAA",
		"zero key":     "k1:" + strings.Repeat("A", 43) + "=",
	} {
		_, err := ParseSealKeys(text)
		if err == nil {
			t.Errorf("%s: accepted", name)
		} else if strings.Contains(err.Error(), good) {
			t.Errorf("%s: the error shows a key", name)
		}
	}
	if _, err := ParseSealKeys("\n# rotated in May\r\nk1:" + good + "\r\n"); err != nil {
		t.Errorf("comments and CRLF: %v", err)
	}
}
