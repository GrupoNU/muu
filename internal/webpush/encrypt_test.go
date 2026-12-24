package webpush

import (
	"bytes"
	"crypto/ecdh"
	"encoding/base64"
	"errors"
	"strings"
	"testing"

	"github.com/GrupoNU/muu/internal/webpush/webpushtest"
)

// unb64 decodes a value as the RFCs print it, line breaks and all.
func unb64(t *testing.T, s string) []byte {
	t.Helper()
	b, err := base64.RawURLEncoding.DecodeString(strings.Join(strings.Fields(s), ""))
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// The example of RFC 8291 §5 and its appendix A. These are published test
// values, not keys in use anywhere.
const (
	rfc8291Plaintext  = "V2hlbiBJIGdyb3cgdXAsIEkgd2FudCB0byBiZSBhIHdhdGVybWVsb24"
	rfc8291ASPublic   = "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8"
	rfc8291ASPrivate  = "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"
	rfc8291UAPublic   = "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4"
	rfc8291UAPrivate  = "q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94"
	rfc8291Salt       = "DGv6ra1nlYgDCS1FRnbzlw"
	rfc8291Auth       = "BTBZMqHH6r4Tts7J_aSIgg"
	rfc8291IKM        = "S4lYMb_L0FxCeq0WhDx813KgSYqU26kOyzWUdsXYyrg"
	rfc8291Ciphertext = `DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27ml
		mlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPT
		pK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN`
)

func TestRFC8291Example(t *testing.T) {
	to, err := ParseRecipient(rfc8291UAPublic, rfc8291Auth)
	if err != nil {
		t.Fatal(err)
	}
	ephemeral, err := ecdh.P256().NewPrivateKey(unb64(t, rfc8291ASPrivate))
	if err != nil {
		t.Fatal(err)
	}
	if got := base64.RawURLEncoding.EncodeToString(ephemeral.PublicKey().Bytes()); got != rfc8291ASPublic {
		t.Fatalf("sender public key = %s", got)
	}
	want := unb64(t, rfc8291Ciphertext)
	got, err := seal(unb64(t, rfc8291Plaintext), to, ephemeral, unb64(t, rfc8291Salt), 0)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, want) {
		t.Errorf("RFC 8291 §5 body differs:\n got %x\nwant %x", got, want)
	}

	// Appendix A, entering at the intermediate IKM.
	got, err = sealRecord(unb64(t, rfc8291Plaintext), unb64(t, rfc8291IKM), unb64(t, rfc8291Salt), unb64(t, rfc8291ASPublic), 0)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, want) {
		t.Errorf("RFC 8291 appendix A body differs:\n got %x\nwant %x", got, want)
	}

	// The test receiver agrees with the RFC too, so passing a round trip below
	// means something.
	receiver, err := webpushtest.ReceiverFromKeys(unb64(t, rfc8291UAPrivate), unb64(t, rfc8291Auth))
	if err != nil {
		t.Fatal(err)
	}
	plain, err := receiver.Decrypt(want)
	if err != nil || !bytes.Equal(plain, unb64(t, rfc8291Plaintext)) {
		t.Errorf("Decrypt = %q, %v", plain, err)
	}
}

func TestRFC8188Example(t *testing.T) {
	got, err := sealRecord([]byte("I am the walrus"),
		unb64(t, "yqdlZ-tYemfogSmv7Ws5PQ"), unb64(t, "I1BsxtFttlv3u_Oo94xnmw"), nil, 0)
	if err != nil {
		t.Fatal(err)
	}
	want := unb64(t, "I1BsxtFttlv3u_Oo94xnmwAAEAAA-NAVub2qFgBEuQKRapoZu-IxkIva3MEB1PD-ly8Thjg")
	if !bytes.Equal(got, want) {
		t.Errorf("RFC 8188 §3.1 body differs:\n got %x\nwant %x", got, want)
	}
}

func TestEveryBodyIsTheSameSizeAndDecrypts(t *testing.T) {
	receiver := webpushtest.NewReceiver()
	to, err := ParseRecipient(receiver.P256DH(), receiver.Auth())
	if err != nil {
		t.Fatal(err)
	}
	for _, size := range []int{0, 1, 2, 300, MaxPlaintext - 1, MaxPlaintext} {
		plain := bytes.Repeat([]byte{'x'}, size)
		body, err := Encrypt(plain, to)
		if err != nil {
			t.Fatalf("%d bytes: %v", size, err)
		}
		if len(body) != 2048 {
			t.Errorf("%d bytes of plaintext made a %d-byte body, want 2048", size, len(body))
		}
		got, err := receiver.Decrypt(body)
		if err != nil {
			t.Fatalf("%d bytes: %v", size, err)
		}
		if !bytes.Equal(got, plain) {
			t.Errorf("%d bytes: the round trip changed the message", size)
		}
	}
}

func TestOversizedMessageIsAnErrorNotATruncation(t *testing.T) {
	receiver := webpushtest.NewReceiver()
	to, err := ParseRecipient(receiver.P256DH(), receiver.Auth())
	if err != nil {
		t.Fatal(err)
	}
	body, err := Encrypt(make([]byte, 1946), to)
	if !errors.Is(err, ErrTooLarge) || body != nil {
		t.Errorf("1946 bytes: body of %d bytes, err %v; want ErrTooLarge and nothing", len(body), err)
	}
}

// Reusing either value is a key-and-nonce reuse in AES-GCM, which gives away
// the authentication key.
func TestSaltAndEphemeralKeyAreFreshPerMessage(t *testing.T) {
	receiver := webpushtest.NewReceiver()
	to, err := ParseRecipient(receiver.P256DH(), receiver.Auth())
	if err != nil {
		t.Fatal(err)
	}
	salts, keys := map[string]bool{}, map[string]bool{}
	for range 20 {
		body, err := Encrypt([]byte("same"), to)
		if err != nil {
			t.Fatal(err)
		}
		salt, key := string(body[:saltSize]), string(body[21:headerSize])
		if salts[salt] {
			t.Error("a salt was reused")
		}
		if keys[key] {
			t.Error("an ephemeral key was reused")
		}
		salts[salt], keys[key] = true, true
	}
}

func TestParseRecipientRefusals(t *testing.T) {
	offCurve := unb64(t, rfc8291UAPublic)
	offCurve[64] ^= 1
	cases := map[string]struct{ p256dh, auth, names string }{
		"off the curve":     {base64.RawURLEncoding.EncodeToString(offCurve), rfc8291Auth, "p256dh"},
		"compressed point":  {base64.RawURLEncoding.EncodeToString(append([]byte{2}, offCurve[1:33]...)), rfc8291Auth, "p256dh"},
		"empty key":         {"", rfc8291Auth, "p256dh"},
		"not base64":        {"***", rfc8291Auth, "p256dh"},
		"short auth":        {rfc8291UAPublic, "AAAA", "auth"},
		"auth not base64":   {rfc8291UAPublic, "***", "auth"},
		"auth of 17 bytes":  {rfc8291UAPublic, base64.RawURLEncoding.EncodeToString(make([]byte, 17)), "auth"},
		"standard alphabet": {strings.ReplaceAll(rfc8291UAPublic, "_", "/"), rfc8291Auth, "p256dh"},
	}
	for name, tc := range cases {
		_, err := ParseRecipient(tc.p256dh, tc.auth)
		if err == nil {
			t.Errorf("%s: accepted", name)
			continue
		}
		if !strings.Contains(err.Error(), tc.names) {
			t.Errorf("%s: %q does not name %s", name, err, tc.names)
		}
		if len(tc.auth) > 4 && strings.Contains(err.Error(), tc.auth) {
			t.Errorf("%s: the error quotes a secret", name)
		}
	}
	if _, err := ParseRecipient(rfc8291UAPublic+"=", rfc8291Auth+"=="); err != nil {
		t.Errorf("padded base64url: %v", err)
	}
}
