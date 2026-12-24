// Package sessiontest provides in-memory doubles of the internal/session
// contract, for the tests of either side of it.
package sessiontest

import (
	"cmp"
	"context"
	"encoding/json"
	"slices"
	"sync"

	"github.com/GrupoNU/muu/internal/session"
)

// Directory is a session.Directory whose sessions a test adds and ends.
type Directory struct {
	mu       sync.Mutex
	sessions map[int64]session.Info
	err      error
}

// Add registers a live session, replacing one with the same SessionID.
func (d *Directory) Add(info session.Info) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.sessions == nil {
		d.sessions = make(map[int64]session.Info)
	}
	d.sessions[info.SessionID] = info
}

// End makes a session no longer alive.
func (d *Directory) End(sessionID int64) {
	d.mu.Lock()
	defer d.mu.Unlock()
	delete(d.sessions, sessionID)
}

// Fail makes every later call return err; nil restores normal answers.
func (d *Directory) Fail(err error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.err = err
}

// ActiveDevice implements session.Directory.
func (d *Directory) ActiveDevice(_ context.Context, sessionID int64) (bool, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.err != nil {
		return false, d.err
	}
	_, ok := d.sessions[sessionID]
	return ok, nil
}

// DevicesOfAccount implements session.Directory, ordered by SessionID.
func (d *Directory) DevicesOfAccount(_ context.Context, accountID int64) ([]session.Info, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.err != nil {
		return nil, d.err
	}
	var out []session.Info
	for _, info := range d.sessions {
		if info.Kind == session.KindDevice && slices.Contains(info.Accounts(), accountID) {
			out = append(out, info)
		}
	}
	slices.SortFunc(out, func(a, b session.Info) int { return cmp.Compare(a.SessionID, b.SessionID) })
	return out, nil
}

// Hook is a session.RevocationHook that records what it is told.
type Hook struct {
	mu     sync.Mutex
	events []session.DeviceRevoked
	err    error
}

// Fail makes every later call return err without recording the event.
func (h *Hook) Fail(err error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.err = err
}

// DeviceRevoked implements session.RevocationHook.
func (h *Hook) DeviceRevoked(_ context.Context, ev session.DeviceRevoked) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.err != nil {
		return h.err
	}
	h.events = append(h.events, ev)
	return nil
}

// Events returns the recorded events in order.
func (h *Hook) Events() []session.DeviceRevoked {
	h.mu.Lock()
	defer h.mu.Unlock()
	return slices.Clone(h.events)
}

// Notice is one call to Sink.Enqueue.
type Notice struct {
	AccountID       int64
	ExceptSessionID int64
	Kind            string
	Data            json.RawMessage
}

// Sink is a session.NoticeSink that records what it is given.
type Sink struct {
	mu      sync.Mutex
	notices []Notice
	err     error
}

// Fail makes every later call return err without recording the notice.
func (s *Sink) Fail(err error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.err = err
}

// Enqueue implements session.NoticeSink.
func (s *Sink) Enqueue(_ context.Context, accountID, exceptSessionID int64, kind string, data json.RawMessage) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.err != nil {
		return s.err
	}
	s.notices = append(s.notices, Notice{accountID, exceptSessionID, kind, slices.Clone(data)})
	return nil
}

// Notices returns the recorded notices in order.
func (s *Sink) Notices() []Notice {
	s.mu.Lock()
	defer s.mu.Unlock()
	return slices.Clone(s.notices)
}

var (
	_ session.Directory      = (*Directory)(nil)
	_ session.RevocationHook = (*Hook)(nil)
	_ session.NoticeSink     = (*Sink)(nil)
)
