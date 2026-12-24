// Package authn answers one question about a sign-in Dovecot has just
// accepted: was the secret the mailbox password, or one of the mailbox's app
// passwords? (docs/specs/L2-device-sessions.md §5.19, §5.21)
//
// It matters because Muu moves mail with its OWN credential, never with what
// the person typed. An app password that can only read mail would otherwise
// become, in Muu, one that sends mail and creates forwarding rules.
//
// # How
//
// An IMAP LOGIN does not say which secret matched, and Mailcow's record of
// recent logins can be made to lie (§5.19). What does say it is the list of
// the mailbox's app passwords, which Mailcow returns with their hashes: the
// typed secret is compared with each. The list is read from the API every
// time, never cached: an app password created a second ago must not pass for
// the mailbox password.
//
// A secret once identified as an app password is remembered as one
// (SeenStore). A deleted app password is no longer listed, but Dovecot can go
// on accepting it: from its cache for five minutes and, while its password
// backend fails, from expired cache entries of any age. So no waiting period
// ends the memory; only MUU_SIGNIN_SEEN_TTL without an attempt does, or an
// operator (muuctl signin forget).
//
// A secret that is NOT in the list is believed to be absent only when the list
// shows the app password Muu itself runs the mailbox on.
//
// # What it never does
//
// It never guesses. When the API does not answer, a hash is of an unknown
// scheme, or the list is too long to compare, the answer is Unverifiable, and
// the caller decides what that is worth. It never logs a secret or a hash;
// the id of the app password is the most it says.
//
// # What it costs
//
// Callers run it only after a correct LOGIN, so wrong guesses cost nothing
// here. One classification is one API call and at most MaxCompared
// comparisons (bcrypt, tens of milliseconds each); at most two run their
// comparisons at a time in the whole process, and one secret's answer is kept
// for a minute.
package authn
