package jmaphttp

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"slices"
	"time"

	"github.com/GrupoNU/muu/internal/session"
	"github.com/GrupoNU/muu/internal/store"
)

// "Your devices": the phones a mailbox is signed in on, and closing them
// (docs/specs/L2-device-sessions.md §5.15).
//
// Whoever may use the mailbox may see and close the session they are in. The
// others need the devices scope, which an app password, a portal and a phone in
// its first ten minutes do not have: none of them proves to be the owner.
//
// Having another device erase its mail takes one thing more, the mailbox password
// proven in the webmail. What was not sent yet is lost with it, and a stolen phone
// must not be able to do that to the others.

const maxDevicesBody = 1024

// deviceJSON is one session of the list. The names are what the app said about
// itself. No address: nothing that a person sees shows one.
type deviceJSON struct {
	ID         string     `json:"id"`
	Kind       string     `json:"kind"`
	Current    bool       `json:"current"`
	State      string     `json:"state"`
	ClientName string     `json:"clientName"`
	DeviceName string     `json:"deviceName"`
	Platform   string     `json:"platform"`
	Authn      string     `json:"authn"`
	Limited    bool       `json:"limited"`
	CreatedAt  time.Time  `json:"createdAt"`
	LastSeenAt *time.Time `json:"lastSeenAt"`

	Reason         string     `json:"reason,omitempty"`
	RevokedAt      *time.Time `json:"revokedAt,omitempty"`
	Wipe           bool       `json:"wipe,omitempty"`
	WipeSignaledAt *time.Time `json:"wipeSignaledAt,omitempty"`
}

// The states of a session.
const (
	deviceActive  = "active"
	deviceRevoked = "revoked"
	deviceExpired = "expired"
)

type devicesJSON struct {
	Sessions []deviceJSON `json:"sessions"`
	// CanManage is whether the caller sees and may close the other devices, and
	// CanWipe whether it may also have them erase their mail.
	CanManage bool `json:"canManage"`
	CanWipe   bool `json:"canWipe"`
	// CanPair is whether it may add a phone with a QR code.
	CanPair bool `json:"canPair"`
}

func (id *Identity) managesDevices() bool { return id.HasScope(session.ScopeDevices) }

// wipesDevices takes the mailbox password, proven and typed in the webmail. Not
// the scope: a secret that could not be told apart from an app password has it.
func (id *Identity) wipesDevices() bool { return id.managesDevices() && id.mailboxPassword }

// device is the public id of the device session the caller is in, "" for none.
func (id *Identity) device() string {
	if id.Session == nil || id.Session.Kind != session.KindDevice {
		return ""
	}
	return string(id.Session.ID)
}

// handleDevices serves GET /oauth/sessions.
func (s *Server) handleDevices(w http.ResponseWriter, r *http.Request) {
	id, now := identityOf(r), s.oauth.now()
	lines, ok := s.devicesOf(w, r, id, now)
	if !ok {
		return
	}
	out := devicesJSON{Sessions: []deviceJSON{}, CanManage: id.managesDevices(), CanWipe: id.wipesDevices(), CanPair: s.pairs(id)}
	for _, l := range lines {
		current := l.PublicID == id.device()
		if !current && !out.CanManage {
			continue
		}
		d := deviceJSON{
			ID: l.PublicID, Kind: l.Kind, Current: current, State: deviceActive,
			ClientName: l.ClientName, DeviceName: l.DeviceName, Platform: l.Platform,
			Authn: l.Authn, Limited: limitedSession(l.Authn), CreatedAt: l.CreatedAt, LastSeenAt: l.LastSeenAt,
			Reason: l.Reason, RevokedAt: l.RevokedAt, Wipe: l.Wipe, WipeSignaledAt: l.SignaledAt,
		}
		switch {
		case l.RevokedAt != nil:
			d.State = deviceRevoked
			if d.Reason == "" {
				d.Reason = session.ReasonUnknown
			}
		case l.Over != "":
			d.State, d.Reason = deviceExpired, l.Over
		}
		out.Sessions = append(out.Sessions, d)
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, out)
}

// handleDeviceRevoke serves POST /oauth/sessions/{id}/revoke. Closing one that is
// closed already is a success, and the order to erase reaches it all the same: who
// was robbed changes the password first, and that closed it. One of another mailbox is the same 404 as one that
// never was.
//
// The answer has a body only when it is less than what was asked for.
func (s *Server) handleDeviceRevoke(w http.ResponseWriter, r *http.Request) {
	id, now := identityOf(r), s.oauth.now()
	wipe, ok := readWipe(w, r)
	if !ok {
		return
	}
	target := r.PathValue("id")
	own := target == id.device()
	if !own && !id.managesDevices() {
		writeInsufficientScope(w, id, session.ScopeDevices)
		return
	}
	lines, ok := s.devicesOf(w, r, id, now)
	if !ok {
		return
	}
	i := slices.IndexFunc(lines, func(l store.SessionLine) bool { return l.PublicID == target })
	if i < 0 {
		writeGenericProblem(w, http.StatusNotFound, "not found")
		return
	}
	granted := wipe && id.wipesDevices()
	reason := session.ReasonUserRevoked
	if own {
		reason = session.ReasonUserSignedOut
	}
	filter := store.DeviceFilter{AccountID: id.Account.ID, ID: session.DeviceID(target)}
	ended, err := s.endDevices(r.Context(), filter, reason, granted, id.actor(), now)
	if err != nil {
		s.devicesFailed(w, id, err)
		return
	}
	if len(ended) == 0 && granted {
		if granted, err = s.oauth.store.OrderWipe(r.Context(), id.Account.ID, session.DeviceID(target), id.actor(), now); err != nil {
			s.devicesFailed(w, id, err)
			return
		}
	}
	if wipe && !granted {
		writeJSON(w, http.StatusOK, map[string]bool{"wipe": false})
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// handleDevicesRevokeOthers serves POST /oauth/sessions/revoke-others: every
// device but the one that asks.
func (s *Server) handleDevicesRevokeOthers(w http.ResponseWriter, r *http.Request) {
	id := identityOf(r)
	wipe, ok := readWipe(w, r)
	if !ok {
		return
	}
	if !id.managesDevices() {
		writeInsufficientScope(w, id, session.ScopeDevices)
		return
	}
	wipe = wipe && id.wipesDevices()
	ended, err := s.endDevices(r.Context(), store.DeviceFilter{AccountID: id.Account.ID, ExceptID: session.DeviceID(id.device())},
		session.ReasonUserRevoked, wipe, id.actor(), s.oauth.now())
	if err != nil {
		s.devicesFailed(w, id, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"revoked": len(ended), "wipe": wipe})
}

// devicesOf lists the device sessions of the caller's own mailbox.
func (s *Server) devicesOf(w http.ResponseWriter, r *http.Request, id *Identity, now time.Time) ([]store.SessionLine, bool) {
	lines, err := s.oauth.store.ListDevices(r.Context(), id.Account.ID, now)
	if err != nil {
		s.devicesFailed(w, id, err)
		return nil, false
	}
	return lines, true
}

func (s *Server) devicesFailed(w http.ResponseWriter, id *Identity, err error) {
	s.log.Error("oauth: the devices of a mailbox could not be served", "account_id", id.Account.ID, "error", err)
	writeGenericProblem(w, http.StatusServiceUnavailable, "the devices could not be read or closed; retry later")
}

// readWipe reads {"wipe": bool}. No body is no.
func readWipe(w http.ResponseWriter, r *http.Request) (wipe, ok bool) {
	var body struct {
		Wipe bool `json:"wipe"`
	}
	err := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxDevicesBody)).Decode(&body)
	if err != nil && !errors.Is(err, io.EOF) {
		writeGenericProblem(w, http.StatusBadRequest, `the body must be {"wipe": true}, {"wipe": false} or nothing`)
		return false, false
	}
	return body.Wipe, true
}

// actor is who the audit says ended a session.
func (id *Identity) actor() string {
	if id.device() != "" {
		return "device"
	}
	return "web"
}

// identityOf is the caller of a route behind requireAuth. Without one there is
// nobody who may do anything.
func identityOf(r *http.Request) *Identity {
	if id, ok := identityFromContext(r.Context()); ok {
		return id
	}
	return &Identity{}
}

// deviceAdded tells the other devices of a mailbox, and whoever writes the message
// about it, that there is a new one. The session is there by now, and nothing here
// can take it back: a broken push table must not keep anybody out.
func (s *Server) deviceAdded(ctx context.Context, sess store.Session) {
	o := s.oauth
	if o.newDevice != nil {
		o.newDevice()
	}
	data, err := json.Marshal(map[string]string{"deviceId": sess.PublicID})
	if err == nil {
		ctx, cancel := context.WithTimeout(ctx, noticeTimeout)
		defer cancel()
		err = o.notices.Enqueue(ctx, sess.AccountID, sess.ID, noticeDeviceAdded, data)
	}
	if err != nil {
		o.log.Warn("oauth: the other devices could not be told of a new one", "account_id", sess.AccountID, "session_id", sess.ID, "error", err)
	}
}

const (
	// noticeDeviceAdded is the kind of the notice (docs/specs/L2-push.md §6.5).
	noticeDeviceAdded = "device.added"
	// noticeTimeout bounds what a sign-in waits for it.
	noticeTimeout = 2 * time.Second
)

// The routes. They are not in the metadata: no standard has a name for them.
const (
	PathDevices       = "/oauth/sessions"
	PathDeviceRevoke  = PathDevices + "/{id}/revoke"
	PathDevicesOthers = PathDevices + "/revoke-others"
)
