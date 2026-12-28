package mail

import (
	"context"
	"encoding/json"

	"github.com/GrupoNU/muu/internal/jmap"
	"github.com/GrupoNU/muu/internal/store"
)

// Email/changes and Mailbox/changes — RFC 8620 §5.2, extended for Mailbox by
// RFC 8621 §2.2.
//
// The states and what they mean are in state.go, and how the store numbers the
// changes in docs/specs/L2-exact-changes.md.

// changesRequest is the §5.2 arguments object.
//
// MaxChanges is *uint64 because §5.2 distinguishes absent ("the server may
// choose how many to return") from a given value, and requires rejecting 0:
// "If supplied by the client, the value MUST be a positive integer greater
// than 0. If a value outside of this range is given, the server MUST reject
// the call with an 'invalidArguments' error."
type changesRequest struct {
	AccountID  string  `json:"accountId"`
	SinceState string  `json:"sinceState"`
	MaxChanges *uint64 `json:"maxChanges"`
}

// changesResponse is the §5.2 response.
type changesResponse struct {
	AccountID      string   `json:"accountId"`
	OldState       string   `json:"oldState"`
	NewState       string   `json:"newState"`
	HasMoreChanges bool     `json:"hasMoreChanges"`
	Created        []string `json:"created"`
	Updated        []string `json:"updated"`
	Destroyed      []string `json:"destroyed"`
}

// mailboxChangesResponse adds RFC 8621 §2.2's extra response argument.
//
// UpdatedProperties is *[]string so the RFC's two distinct answers are both
// representable: a property list, or JSON null for "the server is unable to
// tell if only counts have changed".
type mailboxChangesResponse struct {
	changesResponse
	UpdatedProperties *[]string `json:"updatedProperties"`
}

// newChangesResponse returns a response whose id arrays are non-nil, so an
// empty result marshals as [] rather than null — §5.2 types all three as Id[].
func newChangesResponse(accountID, oldState string) *changesResponse {
	return &changesResponse{
		AccountID: accountID,
		OldState:  oldState,
		Created:   []string{},
		Updated:   []string{},
		Destroyed: []string{},
	}
}

// countProperties is the RFC 8621 §2.2 updatedProperties value: exactly the
// four count properties the RFC names, and nothing else.
var countProperties = []string{"totalEmails", "unreadEmails", "totalThreads", "unreadThreads"}

// handleEmailChanges implements Email/changes.
func (d *Deps) handleEmailChanges(ctx context.Context, args json.RawMessage) (any, *jmap.MethodError) {
	req, caller, merr := parseChanges(ctx, args)
	if merr != nil {
		return nil, merr
	}

	resp, _, _, merr := d.changesOf(ctx, caller.AccountID, store.EmailChanges, req, EncodeEmailID)
	if merr != nil {
		return nil, merr
	}
	return resp, nil
}

// handleMailboxChanges implements Mailbox/changes (RFC 8621 §2.2).
//
// A Mailbox changes when its row does (name, role, subscription) and when its
// counts do, which is with every message that enters it, leaves it or is read.
// Both are Mailbox changes, and §2.2 asks for the difference.
func (d *Deps) handleMailboxChanges(ctx context.Context, args json.RawMessage) (any, *jmap.MethodError) {
	req, caller, merr := parseChanges(ctx, args)
	if merr != nil {
		return nil, merr
	}

	base, changes, from, merr := d.changesOf(ctx, caller.AccountID, store.MailboxChanges, req, EncodeMailboxID)
	if merr != nil {
		return nil, merr
	}
	resp := &mailboxChangesResponse{changesResponse: *base}

	// §2.2: "If only the 'totalEmails', 'unreadEmails', 'totalThreads', and/or
	// 'unreadThreads' Mailbox properties have changed since the old state, this
	// will be the list of properties that may have changed. If the server is
	// unable to tell if only counts have changed, it MUST just be null."
	onlyCounts := len(changes) > 0
	for _, c := range changes {
		onlyCounts = onlyCounts && c.RowSeq <= from
	}
	if onlyCounts {
		props := append([]string(nil), countProperties...)
		resp.UpdatedProperties = &props
	}
	return resp, nil
}

// ---------------------------------------------------------------------------
// queryChanges
// ---------------------------------------------------------------------------

// handleEmailQueryChanges and handleMailboxQueryChanges implement the
// /queryChanges methods of RFC 8620 §5.6 by declining, which is a conforming
// answer and a deliberate architectural decision (ADR §2, L2 §2.3: "queryChanges
// → cannotCalculateChanges (legítimo)").
//
// # Why declining is the right answer rather than a gap
//
// §5.6 requires a server that answers queryChanges to report the exact
// positional delta of a result LIST between two query states — which ids left
// the list, which joined, and at which index. Computing that requires either
// storing every client's last result list, or being able to reconstruct the
// full ordered result set at an arbitrary past state. This server can do
// neither: its result sets are windowed at 200 by the search repertoire (S3),
// and it stores no per-client query state.
//
// A server that guessed here would corrupt client caches silently, which is
// far worse than the honest refusal §5.6 explicitly provides for. The client's
// prescribed fallback — re-run Email/query and diff locally — is cheap,
// because the id list is small and Email/query is 9 ms.
//
// Email/query already tells clients this in advance through
// canCalculateChanges:false (§5.5), so a well-behaved client never calls these
// at all. They are registered so the methods EXIST and answer conformingly
// rather than returning unknownMethod, which a client would read as a broken
// or partial server.
func (d *Deps) handleEmailQueryChanges(ctx context.Context, args json.RawMessage) (any, *jmap.MethodError) {
	return queryChangesRefusal(ctx, args, "Email")
}

func (d *Deps) handleMailboxQueryChanges(ctx context.Context, args json.RawMessage) (any, *jmap.MethodError) {
	return queryChangesRefusal(ctx, args, "Mailbox")
}

// handleThreadChanges implements Thread/changes (RFC 8621 §3.2, over RFC 8620
// §5.2).
//
// A Thread is its id and the ids of its live messages, so it changes when a
// message joins it, leaves it for another conversation, or is deleted, and it is
// destroyed when none is left. ADR-001 §2: a merge destroys one and changes the
// other.
func (d *Deps) handleThreadChanges(ctx context.Context, args json.RawMessage) (any, *jmap.MethodError) {
	req, caller, merr := parseChanges(ctx, args)
	if merr != nil {
		return nil, merr
	}
	resp, _, _, merr := d.changesOf(ctx, caller.AccountID, store.ThreadChanges, req, EncodeThreadID)
	if merr != nil {
		return nil, merr
	}
	return resp, nil
}

// queryChangesRefusal validates the caller and account, then declines.
//
// The account check runs FIRST so that a request naming somebody else's
// account gets accountNotFound rather than cannotCalculateChanges — the
// refusal must never become an oracle that confirms another account exists.
func queryChangesRefusal(ctx context.Context, args json.RawMessage, typeName string) (any, *jmap.MethodError) {
	caller, ok := jmap.CallerFromContext(ctx)
	if !ok {
		return nil, jmap.NewMethodError(jmap.CodeForbidden).
			WithDescription("no authenticated caller in context")
	}
	var req struct {
		AccountID string `json:"accountId"`
	}
	if err := json.Unmarshal(args, &req); err != nil {
		return nil, jmap.NewMethodError(jmap.CodeInvalidArguments).
			WithDescription("arguments did not parse: %v", err)
	}
	if req.AccountID == "" {
		return nil, jmap.NewMethodError(jmap.CodeInvalidArguments).
			WithDescription("the accountId argument is required")
	}
	if req.AccountID != caller.JMAPAccountID() {
		return nil, jmap.NewMethodError(jmap.CodeAccountNotFound)
	}
	return nil, jmap.NewMethodError(jmap.CodeCannotCalculateChanges).
		WithDescription("%s/queryChanges is not supported; re-run %s/query and diff locally "+
			"(the query response advertises canCalculateChanges:false)", typeName, typeName)
}

// parseChanges decodes and validates the common /changes arguments.
func parseChanges(ctx context.Context, args json.RawMessage) (*changesRequest, jmap.Caller, *jmap.MethodError) {
	caller, ok := jmap.CallerFromContext(ctx)
	if !ok {
		return nil, caller, jmap.NewMethodError(jmap.CodeForbidden).
			WithDescription("no authenticated caller in context")
	}

	var req changesRequest
	if err := json.Unmarshal(args, &req); err != nil {
		return nil, caller, jmap.NewMethodError(jmap.CodeInvalidArguments).
			WithDescription("arguments did not parse: %v", err)
	}
	if req.AccountID == "" {
		return nil, caller, jmap.NewMethodError(jmap.CodeInvalidArguments).
			WithDescription("the accountId argument is required")
	}
	if req.AccountID != caller.JMAPAccountID() {
		return nil, caller, jmap.NewMethodError(jmap.CodeAccountNotFound)
	}
	if req.SinceState == "" {
		return nil, caller, jmap.NewMethodError(jmap.CodeInvalidArguments).
			WithDescription("the sinceState argument is required")
	}
	// §5.2: "If supplied by the client, the value MUST be a positive integer
	// greater than 0. If a value outside of this range is given, the server
	// MUST reject the call with an 'invalidArguments' error."
	if req.MaxChanges != nil && *req.MaxChanges == 0 {
		return nil, caller, jmap.NewMethodError(jmap.CodeInvalidArguments).
			WithDescription("maxChanges must be a positive integer greater than 0")
	}
	return &req, caller, nil
}
