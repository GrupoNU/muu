// Package webpushtest is the receiving half of Web Push: what a phone does with
// a message, for tests. No binary may use it — a server that can decrypt a
// notification is a contradiction.
package webpushtest

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"errors"
)

// Receiver holds one subscription's private keys.
type Receiver struct {
	private *ecdh.PrivateKey
	auth    []byte
}

// NewReceiver makes a receiver with fresh keys.
func NewReceiver() *Receiver {
	private, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		panic(err)
	}
	auth := make([]byte, 16)
	if _, err := rand.Read(auth); err != nil {
		panic(err)
	}
	return &Receiver{private: private, auth: auth}
}

// ReceiverFromKeys makes a receiver from raw keys, for published vectors.
func ReceiverFromKeys(private, auth []byte) (*Receiver, error) {
	key, err := ecdh.P256().NewPrivateKey(private)
	if err != nil {
		return nil, err
	}
	return &Receiver{private: key, auth: auth}, nil
}

// P256DH is the subscription's public key, base64url.
func (r *Receiver) P256DH() string {
	return base64.RawURLEncoding.EncodeToString(r.private.PublicKey().Bytes())
}

// Auth is the subscription's authentication secret, base64url.
func (r *Receiver) Auth() string { return base64.RawURLEncoding.EncodeToString(r.auth) }

// Decrypt opens a single-record aes128gcm message. It is written from the RFCs
// rather than from the encryptor, so that a mistake in one is not mirrored in
// the other.
func (r *Receiver) Decrypt(body []byte) ([]byte, error) {
	if len(body) < 21 {
		return nil, errors.New("webpushtest: truncated header")
	}
	salt, recordSize, idLen := body[:16], binary.BigEndian.Uint32(body[16:20]), int(body[20])
	if len(body) < 21+idLen {
		return nil, errors.New("webpushtest: truncated key id")
	}
	keyID, record := body[21:21+idLen], body[21+idLen:]
	if uint64(len(record)) > uint64(recordSize) {
		return nil, errors.New("webpushtest: more than one record")
	}
	sender, err := ecdh.P256().NewPublicKey(keyID)
	if err != nil {
		return nil, err
	}
	shared, err := r.private.ECDH(sender)
	if err != nil {
		return nil, err
	}
	info := "WebPush: info\x00" + string(r.private.PublicKey().Bytes()) + string(keyID)
	ikm, err := hkdf.Key(sha256.New, shared, r.auth, info, 32)
	if err != nil {
		return nil, err
	}
	cek, err := hkdf.Key(sha256.New, ikm, salt, "Content-Encoding: aes128gcm\x00", 16)
	if err != nil {
		return nil, err
	}
	nonce, err := hkdf.Key(sha256.New, ikm, salt, "Content-Encoding: nonce\x00", 12)
	if err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(cek)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	padded, err := gcm.Open(nil, nonce, record, nil)
	if err != nil {
		return nil, err
	}
	// The delimiter is the last non-zero octet, and must say "final record".
	end := len(padded) - 1
	for end >= 0 && padded[end] == 0 {
		end--
	}
	if end < 0 || padded[end] != 2 {
		return nil, errors.New("webpushtest: no final-record delimiter")
	}
	return padded[:end], nil
}
