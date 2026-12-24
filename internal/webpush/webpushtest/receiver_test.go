package webpushtest_test

import (
	"bytes"
	"testing"

	"github.com/GrupoNU/muu/internal/webpush"
	"github.com/GrupoNU/muu/internal/webpush/webpushtest"
)

// FuzzDecrypt feeds the receiver altered messages. Whatever arrives, it must
// return, and it must never return a message other than the one sealed.
func FuzzDecrypt(f *testing.F) {
	receiver := webpushtest.NewReceiver()
	to, err := webpush.ParseRecipient(receiver.P256DH(), receiver.Auth())
	if err != nil {
		f.Fatal(err)
	}
	plain := []byte(`{"@type":"EmailPush"}`)
	body, err := webpush.Encrypt(plain, to)
	if err != nil {
		f.Fatal(err)
	}
	f.Add(0, byte(0), len(body))
	f.Add(20, byte(0xff), 30)
	f.Add(86, byte(1), len(body))
	f.Add(3, byte(9), 0)
	f.Fuzz(func(t *testing.T, at int, flip byte, length int) {
		mutated := bytes.Clone(body[:max(0, min(length, len(body)))])
		if at >= 0 && at < len(mutated) {
			mutated[at] ^= flip
		}
		got, err := receiver.Decrypt(mutated)
		if err != nil {
			return
		}
		if !bytes.Equal(got, plain) {
			t.Fatalf("a tampered message decrypted to %q", got)
		}
	})
}

// FuzzDecryptRaw is the same promise for bytes that were never a message.
func FuzzDecryptRaw(f *testing.F) {
	receiver := webpushtest.NewReceiver()
	f.Add([]byte{})
	f.Add(bytes.Repeat([]byte{0xff}, 21))
	f.Fuzz(func(t *testing.T, body []byte) {
		if got, err := receiver.Decrypt(body); err == nil {
			t.Fatalf("random bytes decrypted to %q", got)
		}
	})
}
