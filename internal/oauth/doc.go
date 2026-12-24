// Package oauth is the authorization server's protocol half, with no HTTP and
// no store: what a client registration, a redirect URI and an authorization
// request must look like, the sealed values that carry them between requests,
// what an exchange must present, and the DPoP proof that goes with it and with
// every request after (docs/specs/L2-device-sessions.md §5.2 to §5.9).
//
// The contract is draft-ietf-mailmaint-oauth-public-08 (the "profile"), read
// together with RFC 6749, 7591, 7636, 8252, 8414, 8707, 9207, 9449, 9700 and
// 9728. Clauses are cited where they are implemented.
//
// # Nothing here is stored
//
// Anyone may register a client, so a table of them would be a table strangers
// can fill. The client_id IS the accepted registration, sealed; the sign-in
// page's hidden field IS the validated request, sealed. Both open only with a
// key derived from the installation's master key.
//
// The proofs already used are the exception. They are remembered in memory, for
// the ten minutes one could be used again, and only once it is known that they
// come from the key of a code or a session, each of which has room of its own.
//
// # Everything a client says is hostile
//
// A registration proves nothing about who sent it. Names are cleaned before
// they are kept and escaped by whoever shows them, URLs are never fetched, and
// a redirect can only lead to software on the person's own device: a
// private-use scheme or a loopback address, never a web page.
package oauth
