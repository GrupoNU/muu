// Package relay is the notification relay (docs/specs/L2-push.md §10): it
// accepts standard Web Push from any Muu server and hands it to Apple's or
// Google's service, without being able to read it and without a database of
// devices.
//
// # Where the state is
//
// The endpoint a device registers IS the record: a capsule, sealed under a key
// only the relay has, holding the device token and the one application server
// key allowed to use it. Each request brings its own capsule and proves it holds
// that key. The only thing written to disk is a list of revoked registration
// ids, hashed.
//
// # What is never written
//
// The relay sees addresses, capsules, device tokens and keys go by, and its
// privacy statement is that it keeps none of them. So nothing taken from a
// request is ever an argument to a log call here: logs carry counts, fixed
// reasons and, for a server that exceeds its quota, a fingerprint of its key.
// TestRelayWritesNothingAboutARequest captures every output of the process and
// is what makes that a property rather than an intention.
//
// # What it must not import
//
// Nothing of Muu's mail side. A relay that links the store or the JMAP layer is
// one refactor away from knowing about mail; TestRelayImportsNoMailCode and a
// depguard rule keep the distance.
package relay
