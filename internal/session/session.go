// Package session is the contract between device sessions
// (docs/specs/L2-device-sessions.md, "M1") and server push
// (docs/specs/L2-push.md, "M2").
//
// It holds interfaces, value types and null implementations, and nothing
// else: no store, no HTTP, no policy. The two epics are built in parallel, and
// this is the text they both compile against (L2-device-sessions §7, points 3,
// 4 and 6). M1 implements Directory and calls RevocationHook and NoticeSink;
// M2 implements those two and reads Info and Directory.
//
// Until either side lands, the Nop implementations below keep the daemon
// exactly as it was.
package session

import (
	"context"
	"encoding/json"
	"slices"
	"time"
)

// DeviceID is a session's public identifier (sessions.public_id): "dv_" plus
// 22 base64url characters. It is stable for the life of the session, never
// reused, unrelated to the hardware, and shown only to its owner.
type DeviceID string

// Session kinds (sessions.kind). Only KindDevice may hold a push subscription
// in the first version (L2-push P-5).
const (
	KindDevice    = "device"
	KindDelegated = "delegated"
	KindBrowser   = "browser"
)

// Scopes a session may be granted (L2-device-sessions §5.11).
const (
	ScopeMail       = "urn:ietf:params:oauth:scope:mail"
	ScopeDevices    = "https://github.com/GrupoNU/muu/ns/scope/devices"
	ScopePush       = "https://github.com/GrupoNU/muu/ns/scope/push"
	ScopeBrandAdmin = "https://github.com/GrupoNU/muu/ns/scope/brand-admin"
)

// Revocation reasons (L2-device-sessions §6.3). The list is closed on the
// producing side and open on the consuming one: a consumer treats a value it
// does not know as ReasonUnknown and never fails on it.
//
// A remote wipe is not a reason; it is DeviceRevoked.Wipe.
const (
	ReasonUserRevoked        = "user_revoked"
	ReasonUserSignedOut      = "user_signed_out"
	ReasonAdminRevoked       = "admin_revoked"
	ReasonAccountSuspended   = "account_suspended"
	ReasonAccountDeleted     = "account_deleted"
	ReasonAccountDisabled    = "account_disabled"
	ReasonCredentialRevoked  = "credential_revoked" //nolint:gosec // G101: a reason code, not a credential
	ReasonPasswordChanged    = "password_changed"
	ReasonAppPasswordRevoked = "app_password_revoked"
	ReasonRefreshReuse       = "refresh_reuse"
	ReasonCodeReuse          = "code_reuse"
	ReasonIdleExpired        = "idle_expired"
	ReasonMaxLifetime        = "max_lifetime"
	ReasonUnknown            = "unknown"
)

// Info is what a consumer may know about a session. It deliberately carries no
// expiry: a subscription's lifetime is not derived from the session's, and
// inactivity and the absolute limit arrive through RevocationHook.
type Info struct {
	// ID is the public identifier.
	ID DeviceID
	// SessionID is sessions.id, the key M2's tables reference.
	SessionID int64
	// Kind is one of the Kind constants.
	Kind string
	// PrincipalAccountID is the account that signed in.
	PrincipalAccountID int64
	// Host is the front door the session was created on.
	Host string
	// Platform is what the client claims to be. It is NOT verified.
	Platform string

	scopes   []string
	accounts []int64
}

// WithScopes returns a copy of i holding exactly the given scopes.
func (i Info) WithScopes(scopes ...string) Info {
	i.scopes = slices.Clone(scopes)
	return i
}

// WithAccounts returns a copy of i that reaches exactly the given accounts,
// for a session that reaches more than its principal.
func (i Info) WithAccounts(ids ...int64) Info {
	i.accounts = append([]int64{}, ids...) // never nil: "none" is an answer
	return i
}

// HasScope reports whether the session was granted scope. A nil Info — a Basic
// request, which has no session — has no scopes: absence is a refusal, never a
// pass.
func (i *Info) HasScope(scope string) bool {
	return i != nil && slices.Contains(i.scopes, scope)
}

// Accounts lists the accounts the session can reach: its principal alone
// unless WithAccounts said otherwise. The slice is the caller's.
//
// There is no "the set changed" event. A consumer that stores account ids
// checks them again when it uses them.
func (i *Info) Accounts() []int64 {
	switch {
	case i == nil:
		return nil
	case i.accounts != nil:
		return slices.Clone(i.accounts)
	case i.PrincipalAccountID == 0:
		return nil
	default:
		return []int64{i.PrincipalAccountID}
	}
}

type contextKey struct{}

// NewContext returns ctx carrying the session that authenticated the request.
func NewContext(ctx context.Context, info *Info) context.Context {
	return context.WithValue(ctx, contextKey{}, info)
}

// FromContext returns the session that authenticated the request. It reports
// false for a request with no session, which is what Basic is.
func FromContext(ctx context.Context) (*Info, bool) {
	info, ok := ctx.Value(contextKey{}).(*Info)
	return info, ok && info != nil
}

// Directory answers questions about live sessions. M1 implements it.
type Directory interface {
	// ActiveDevice reports whether the session is alive NOW: not revoked, and
	// inside both its inactivity limit and its absolute one. It is computed on
	// each call and does not depend on a sweep having run.
	ActiveDevice(ctx context.Context, sessionID int64) (bool, error)
	// DevicesOfAccount lists the live device sessions that reach the account.
	DevicesOfAccount(ctx context.Context, accountID int64) ([]Info, error)
}

// DeviceRevoked describes a session that has ended, for whatever reason.
type DeviceRevoked struct {
	Device    DeviceID
	SessionID int64
	// AccountID is the principal, or 0 if the account no longer exists.
	AccountID int64
	Kind      string
	// Reason is one of the Reason constants, or one newer than this binary.
	Reason string
	// Wipe asks the device to erase its local data.
	Wipe bool
	At   time.Time
}

// RevocationHook is told about every session that ends. M2 implements it.
//
// It is called AFTER the revocation commits, at least once per session, and
// again until it returns nil; implementations are idempotent. It must not send
// anything: it records what has to happen and returns, well inside the five
// seconds M1 gives it.
type RevocationHook interface {
	DeviceRevoked(ctx context.Context, ev DeviceRevoked) error
}

// NoticeSink queues a notice for an account's OTHER device sessions. M2
// implements it; M1 calls it after a new session commits.
//
// It is best effort: the caller logs an error and carries on, because a broken
// push table must never be able to refuse a sign-in. data is the notice's own
// JSON object, or nil.
type NoticeSink interface {
	Enqueue(ctx context.Context, accountID, exceptSessionID int64, kind string, data json.RawMessage) error
}

// NopRevocationHook is the hook when push is absent or off. It succeeds, so M1
// marks the revocation as delivered and tombstones are not retained for it.
type NopRevocationHook struct{}

// DeviceRevoked does nothing.
func (NopRevocationHook) DeviceRevoked(context.Context, DeviceRevoked) error { return nil }

// NopNoticeSink is the sink when push is absent or off.
type NopNoticeSink struct{}

// Enqueue does nothing.
func (NopNoticeSink) Enqueue(context.Context, int64, int64, string, json.RawMessage) error {
	return nil
}

// NopDirectory is the directory when device sessions do not exist. No session
// is alive in it: the null answer to "may I still send to this device?" is no.
type NopDirectory struct{}

// ActiveDevice reports false.
func (NopDirectory) ActiveDevice(context.Context, int64) (bool, error) { return false, nil }

// DevicesOfAccount reports none.
func (NopDirectory) DevicesOfAccount(context.Context, int64) ([]Info, error) { return nil, nil }

var (
	_ RevocationHook = NopRevocationHook{}
	_ NoticeSink     = NopNoticeSink{}
	_ Directory      = NopDirectory{}
)
