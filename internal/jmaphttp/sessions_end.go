package jmaphttp

import (
	"context"
	"log/slog"
	"sync"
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
// If Mailcow does not answer, a session goes on for a while, and then waits: a
// day for one of the mailbox password, some hours for one tied to an app
// password. Refusing to refresh is not ending it: a night of Mailcow's
// maintenance must not sign everybody out, and neither may a broken API key keep
// a stolen phone in for ever.

// CredentialStanding says what became of a session's credentials.
// *authn.Classifier satisfies it.
type CredentialStanding interface {
	Standing(ctx context.Context, who authn.Subject, appPasswordID int64) authn.Standing
}

// DefaultAppPasswordGrace is OAuthConfig.AppPasswordGrace's default.
const DefaultAppPasswordGrace = 6 * time.Hour

// passwordGrace is how long a session goes on being refreshed while nobody can
// say whether the mailbox password is still the one it was opened with.
const passwordGrace = 24 * time.Hour

// unansweredAlarm is how long Mailcow may say nothing before the operator is
// told, and how often from then on.
const unansweredAlarm = time.Hour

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
type credentialVerdict struct {
	// passwordUnknown is that Mailcow should have said when the password was last
	// changed, and did not. That it keeps none any more is an answer.
	passwordUnknown bool
	// appPasswordUnknown is the same for a session tied to one.
	appPasswordUnknown bool
	// heard is that Mailcow said something.
	heard bool
}

// complete is that nothing was left to assume.
func (v credentialVerdict) complete() bool { return !v.passwordUnknown && !v.appPasswordUnknown }

// mayGoOn reports whether what could not be learned can still be assumed.
func (o *oauthAPI) mayGoOn(d store.Device, v credentialVerdict, now time.Time) bool {
	since := now.Sub(d.CredentialsCheckedAt)
	return (!v.passwordUnknown || since < passwordGrace) && (!v.appPasswordUnknown || since < o.grace)
}

// unanswered keeps for how long Mailcow has not been answering, and says so in
// the log well before phones have to stop. Safe for concurrent use.
type unanswered struct {
	mu          sync.Mutex
	since, told time.Time
}

// note takes the outcome of one refresh. waiting is that a phone was held up.
func (u *unanswered) note(log *slog.Logger, v credentialVerdict, waiting bool, now time.Time) {
	u.mu.Lock()
	defer u.mu.Unlock()
	if v.complete() {
		if v.heard {
			u.since, u.told = time.Time{}, time.Time{}
		}
		return
	}
	if u.since.IsZero() {
		u.since = now
	}
	if (!waiting && now.Sub(u.since) < unansweredAlarm) || (!u.told.IsZero() && now.Sub(u.told) < unansweredAlarm) {
		return
	}
	u.told = now
	log.Error("oauth: Mailcow does not say whether passwords have changed. After a day of that phones cannot refresh "+
		"their sessions, and wait until it does; one signed in with an app password, sooner. Check MUU_MAILCOW_API_KEY "+
		"and that muud reaches Mailcow", "since", u.since, "phones_waiting", waiting)
}

// askCredentials asks Mailcow what became of what a session was born from, and
// ends every session of the account that the answer is about. Its error is that
// they could not be ended.
func (s *Server) askCredentials(ctx context.Context, d store.Device, now time.Time) (credentialVerdict, error) {
	o := s.oauth
	var (
		got     authn.Standing // of nothing, without a key to ask with
		verdict credentialVerdict
	)
	if o.standing != nil {
		got = o.standing.Standing(ctx, authn.Subject{AccountID: d.AccountID, Mailbox: d.Account.Email}, d.AppPasswordID)
		verdict.heard = got.MarkerKnown || got.AppPassword != authn.AppPasswordUnknown
	}

	switch {
	case o.keepOnChange || d.PasswordMarker == "":
		// Not asked for, or a mailbox whose password Mailcow does not keep.
	case !got.MarkerKnown || got.PasswordMarker == "":
		o.countCheck(CheckPassword, CheckUnknown)
		verdict.passwordUnknown = !got.MarkerKnown // secret-guard:allow
	case authn.SameMarker(got.PasswordMarker, d.PasswordMarker):
		o.countCheck(CheckPassword, CheckUnchanged)
	default:
		o.countCheck(CheckPassword, CheckChanged)
		// All of them, not only the one that asked: the others may be the reason
		// why the person changed it.
		if err := s.endOlderPasswords(ctx, d.AccountID, got.PasswordMarker, now); err != nil {
			return credentialVerdict{}, err
		}
	}

	if d.AppPasswordID == 0 {
		return verdict, nil
	}
	switch got.AppPassword {
	case authn.AppPasswordHolds:
		o.countCheck(CheckAppPassword, CheckUnchanged)
	case authn.AppPasswordGone:
		o.countCheck(CheckAppPassword, CheckChanged)
		if _, err := s.endDevices(ctx, store.DeviceFilter{AccountID: d.AccountID, AppPasswordID: d.AppPasswordID},
			session.ReasonAppPasswordRevoked, false, actorMuud, now); err != nil {
			return credentialVerdict{}, err
		}
	default:
		o.countCheck(CheckAppPassword, CheckUnknown)
		verdict.appPasswordUnknown = true
	}
	return verdict, nil
}

// endOlderPasswords ends the sessions of an account that were born under another
// mailbox password than the one it has now.
func (s *Server) endOlderPasswords(ctx context.Context, accountID int64, current string, now time.Time) error {
	markers, err := s.oauth.store.DevicePasswordMarkers(ctx, accountID)
	if err != nil {
		return err
	}
	for _, marker := range markers {
		if authn.SameMarker(marker, current) {
			continue
		}
		if _, err := s.endDevices(ctx, store.DeviceFilter{AccountID: accountID, PasswordMarker: marker}, session.ReasonPasswordChanged, false, actorMuud, now); err != nil {
			return err
		}
	}
	return nil
}

// endDevices ends device sessions of one account with what they left open, and
// returns which. It does not stop half way when whoever asked hangs up.
func (s *Server) endDevices(ctx context.Context, f store.DeviceFilter, reason string, wipe bool, actor string, now time.Time) ([]int64, error) {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), refreshTimeout)
	defer cancel()
	ids, err := s.oauth.store.EndDevices(ctx, f, reason, wipe, actor, now)
	if err != nil {
		return nil, err
	}
	for _, id := range ids {
		s.closeDevice(f.AccountID, id)
	}
	if len(ids) > 0 {
		s.log.Info("oauth: device sessions ended", "account_id", f.AccountID, "sessions", len(ids), "reason", reason, "by", actor)
		s.announceEnded()
	}
	return ids, nil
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
