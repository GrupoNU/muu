// Package webpush builds and authenticates Web Push messages with the standard
// library alone: message encryption (RFC 8291 over the aes128gcm coding of
// RFC 8188), application server identification (VAPID, RFC 8292) and the
// request that carries both (RFC 8030). The specification is
// docs/specs/L2-push.md, §5.4, §5.5 and §6.2.
//
// It is shared by the two ends of the same wire: muud signs and encrypts, and
// muu-relay verifies the signature. Nothing here can read a message, because
// nothing outside a device needs to; the decryptor the tests use lives in
// webpushtest.
package webpush
