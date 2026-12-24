package jmaphttp

import (
	"context"
	"time"

	"github.com/GrupoNU/muu/internal/authn"
	"github.com/GrupoNU/muu/internal/session"
	"github.com/GrupoNU/muu/internal/store"
)

// How the sessions of phones end by what happens elsewhere
// (docs/specs/L2-device-sessions.md §5.13, §5.14).
//
// A phone does not show its password again for months, so what it was signed in
// with can change without it. Mailcow is asked at each refresh: that is as late
// as an access token lasts, and it asks about nobody who is not there.
//
// # What is not known ends nothing
//
// If Mailcow does not answer, a session of the mailbox password goes on. One tied
// to an app password goes on for a few hours, and then waits: refusing to
// refresh is not ending it, and a night of Mailcow's maintenance must not sign
// everybody out.

// CredentialStanding says what became of a session's credentials.
// *authn.Classifier satisfies it.
type CredentialStanding interface {
	Standing(ctx context.Context, who authn.Subject, appPasswordID int64) authn.Standing
}

// DefaultAppPasswordGrace is OAuthConfig.AppPasswordGrace's default.
const DefaultAppPasswordGrace = 6 * time.Hour

// cannotVerify is the muu_code of a 503 for want of an answer from Mailcow.
const cannotVerify = "verification_unavailable"

// actorMuud is who the audit says ended a session when nobody asked for it.
const actorMuud = "muud"

// The labels of muu_session_credential_check_total, pinned by a test in cmd/muud.
const (
	CheckPassword    = "password"     // #nosec G101 -- a metric label, not a credential
	CheckAppPassword = "app_password" // #nosec G101 -- a metric label, not a credential

	CheckUnchanged = "unchanged"
	CheckChanged   = "changed"
	CheckUnknown   = "unknown"
)

// askFirst is how the first pass of a refresh says that everything it can see is
// right, and that Mailcow has to be asked.
type askFirst struct{ device store.Device }

func (askFirst) Error() string { return "the credentials of the session have to be checked" }

// credentialVerdict is what the second pass needs to know. Whatever had to end
// has ended by then, and is found in the row.
type credentialVerdict struct{ appPassword authn.AppPasswordStanding }

// askCredentials asks Mailcow what became of what a session was born from, and
// ends every session of the account that the answer is about. Its error is that
// they could not be ended.
func (s *Server) askCredentials(ctx context.Context, d store.Device, now time.Time) (credentialVerdict, error) {
	o := s.oauth
	if o.standing == nil {
		if d.AppPasswordID != 0 {
			o.countCheck(CheckAppPassword, CheckUnknown)
		}
		return credentialVerdict{}, nil
	}
	got := o.standing.Standing(ctx, authn.Subject{AccountID: d.AccountID, Mailbox: d.Account.Email}, d.AppPasswordID)

	switch {
	case o.keepOnChange || d.PasswordMarker == "":
		// Not asked for, or a mailbox whose password Mailcow does not keep.
	case !got.MarkerKnown || got.PasswordMarker == "":
		o.countCheck(CheckPassword, CheckUnknown)
	case got.PasswordMarker == d.PasswordMarker:
		o.countCheck(CheckPassword, CheckUnchanged)
	default:
		o.countCheck(CheckPassword, CheckChanged)
		// All of them, not only the one that asked: the others may be the reason
		// why the person changed it.
		if err := s.endDevices(ctx, store.DeviceFilter{AccountID: d.AccountID, PasswordNot: got.PasswordMarker},
			session.ReasonPasswordChanged, now); err != nil {
			return credentialVerdict{}, err
		}
	}

	if d.AppPasswordID == 0 {
		return credentialVerdict{}, nil
	}
	switch got.AppPassword {
	case authn.AppPasswordHolds:
		o.countCheck(CheckAppPassword, CheckUnchanged)
	case authn.AppPasswordGone:
		o.countCheck(CheckAppPassword, CheckChanged)
		if err := s.endDevices(ctx, store.DeviceFilter{AccountID: d.AccountID, AppPasswordID: d.AppPasswordID},
			session.ReasonAppPasswordRevoked, now); err != nil {
			return credentialVerdict{}, err
		}
	default:
		o.countCheck(CheckAppPassword, CheckUnknown)
	}
	return credentialVerdict{appPassword: got.AppPassword}, nil
}

// endDevices ends device sessions of one account with what they left open.
func (s *Server) endDevices(ctx context.Context, f store.DeviceFilter, reason string, now time.Time) error {
	ctx, cancel := context.WithTimeout(ctx, refreshTimeout)
	defer cancel()
	ids, err := s.oauth.store.EndDevices(ctx, f, reason, false, actorMuud, now)
	if err != nil {
		return err
	}
	for _, id := range ids {
		s.closeDevice(f.AccountID, id)
	}
	if len(ids) > 0 {
		s.log.Info("oauth: device sessions ended", "account_id", f.AccountID, "sessions", len(ids), "reason", reason)
		s.announceEnded()
	}
	return nil
}

// SessionEnded closes what a session that is over left open in this process. The
// sweep calls it for every one, whoever ended it and wherever: a revocation by
// `muuctl` closes the streams of a phone too.
func (s *Server) SessionEnded(ev session.DeviceRevoked) {
	if ev.Kind == session.KindDevice && ev.AccountID != 0 {
		s.closeDevice(ev.AccountID, ev.SessionID)
	}
}

// announceEnded has the sweep run now.
func (s *Server) announceEnded() {
	if s.cfg.SessionsEnded != nil {
		s.cfg.SessionsEnded()
	}
}

// signaled records that a device has just been told to erase its mail. It never
// fails the answer: the device is told again on its next request.
func (s *Server) signaled(ctx context.Context, sessionID int64, wipe bool, now time.Time) {
	if !wipe {
		return
	}
	if err := s.oauth.store.MarkWipeSignaled(context.WithoutCancel(ctx), sessionID, now); err != nil {
		s.log.Warn("oauth: an order to erase was given and could not be recorded", "session_id", sessionID, "error", err)
	}
}

func (o *oauthAPI) countCheck(what, result string) {
	if o.recorder != nil {
		o.recorder.IncSessionCredentialCheck(what, result)
	}
}
