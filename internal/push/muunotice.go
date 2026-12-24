package push

import (
	"context"
	"encoding/json"
	"errors"
	"regexp"
	"time"

	"github.com/GrupoNU/muu/internal/jmap"
	"github.com/GrupoNU/muu/internal/jmap/mail"
	"github.com/GrupoNU/muu/internal/session"
	"github.com/GrupoNU/muu/internal/store"
	"github.com/GrupoNU/muu/internal/webpush"
)

// MuuNotice: things worth telling that are not a delivery (L2-push §6.5). The
// kinds are stable: none is ever renamed or given another meaning.
const (
	noticeMailReturned   = "mail.returned"
	noticeSendFailed     = "send.failed"
	noticeSessionRevoked = "session.revoked"
	noticeDeviceAdded    = "device.added"
)

const (
	// noticeTimeout bounds the one insert a notice costs whoever causes it.
	noticeTimeout = 2 * time.Second
	// closingTime is how long a subscription outlives its session, for the one
	// notice about it.
	closingTime = 5 * time.Second
	// maxFinals is how many of those may be on their way at once. They do not
	// wait for the workers, which can be busy for longer than they live.
	maxFinals = 16
)

type muuNotice struct {
	Type string `json:"@type"`
	// AccountID is absent in session.revoked: the account may be gone, and the
	// key that opens the notice says whose it is.
	AccountID    string            `json:"accountId,omitempty"`
	Kind         string            `json:"kind"`
	Emails       []json.RawMessage `json:"emails,omitempty"`
	SubmissionID string            `json:"submissionId,omitempty"`
	DeviceID     string            `json:"deviceId,omitempty"`
	Seq          int64             `json:"muu:seq"`
}

// noticeData is all a notice can carry besides a mail. What is not here cannot
// be sent by mistake.
type noticeData struct {
	SubmissionID string `json:"submissionId,omitempty"`
	DeviceID     string `json:"deviceId,omitempty"`
}

var deviceIDPattern = regexp.MustCompile(`^dv_[A-Za-z0-9_-]{1,64}$`)

// MailReturned is told that a snoozed mail came back.
func (s *Service) MailReturned(ctx context.Context, accountID, messageID int64) {
	s.notify(ctx, store.PushNotice{AccountID: accountID, Kind: noticeMailReturned, MessageID: messageID})
}

// SendFailed is told that a submission was given up.
func (s *Service) SendFailed(ctx context.Context, accountID, submissionID int64) {
	s.notify(ctx, store.PushNotice{AccountID: accountID, Kind: noticeSendFailed,
		Data: marshal(noticeData{SubmissionID: mail.EncodeSubmissionID(submissionID)})})
}

// notify queues a notice for somebody who has other things to do than wait for
// it or deal with its failure.
func (s *Service) notify(ctx context.Context, n store.PushNotice) {
	if err := s.enqueue(ctx, n); err != nil {
		s.warn(ctx, "queueing a notice failed", err, "account_id", n.AccountID, "kind", n.Kind)
	}
}

// Enqueue implements session.NoticeSink, for the notices of device sessions.
func (s *Service) Enqueue(ctx context.Context, accountID, exceptSessionID int64, kind string, data json.RawMessage) error {
	var d noticeData
	if len(data) > 0 {
		if err := json.Unmarshal(data, &d); err != nil {
			return errors.New("push: the notice's data is not an object of strings")
		}
	}
	if kind != noticeDeviceAdded || !deviceIDPattern.MatchString(d.DeviceID) {
		return errors.New("push: not a notice of a device")
	}
	return s.enqueue(ctx, store.PushNotice{AccountID: accountID, ExceptSessionID: exceptSessionID, Kind: kind,
		Data: marshal(noticeData{DeviceID: d.DeviceID})})
}

func (s *Service) enqueue(ctx context.Context, n store.PushNotice) error {
	s.mu.RLock()
	wanted := s.interests[n.AccountID].Notices
	s.mu.RUnlock()
	if !wanted {
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, noticeTimeout)
	defer cancel()
	if err := s.opts.Store.EnqueuePushNotice(ctx, n, s.opts.Now()); err != nil {
		return err
	}
	s.signal()
	return nil
}

// noticeDue says why a queued notice is not worth sending any more, or "".
func (s *Service) noticeDue(r *store.QueuedPush) string {
	switch {
	case !r.Message.AccountLive:
		return "account" // S-13
	case r.CreatedAt.Before(s.opts.Now().Add(-s.opts.CatchUpMaxAge)):
		return "old"
	case r.NoticeKind == noticeMailReturned && r.Message.Gone:
		return "gone" // but not "read": it is what the user asked to be told
	}
	return ""
}

// composeNotice makes the notification of one queued notice.
func (s *Service) composeNotice(r store.QueuedPush, box *mailbox, cfg emailPushConfig) (notification, error) {
	var d noticeData
	if len(r.NoticeData) > 0 {
		if err := json.Unmarshal(r.NoticeData, &d); err != nil {
			return notification{}, errors.New("push: a queued notice does not decode")
		}
	}
	n := &muuNotice{Type: "MuuNotice", AccountID: jmap.EncodeAccountID(box.accountID), Kind: r.NoticeKind,
		SubmissionID: d.SubmissionID, DeviceID: d.DeviceID, Seq: anyNumber}
	if r.NoticeKind == noticeMailReturned {
		properties := cfg.Properties
		if len(properties) == 0 {
			properties = []string{"id", "threadId", "subject"}
		}
		room := webpush.MaxPlaintext - len(marshal(n)) - len(`"emails":[],`)
		n.Emails = []json.RawMessage{renderEmail(r.Message, properties, s.opts.Content, room)}
	}
	return notification{rows: []store.QueuedPush{r}, notice: n, repeat: r.Seq, attempts: r.Attempts}, nil
}

// ---------------------------------------------------------------------------
// The end of a session (L2-push §12, C-6)
// ---------------------------------------------------------------------------

// DeviceRevoked implements session.RevocationHook. It sends nothing: from here on
// the subscriptions of the session get no notification but, if the person has to
// be told, one that says so, and in seconds they are gone.
func (s *Service) DeviceRevoked(ctx context.Context, ev session.DeviceRevoked) error {
	// Whoever signed out on the phone knows. So does nobody need telling that a
	// session ran out, or for a reason this version has never heard of.
	tell := ev.Wipe || ev.Reason == session.ReasonUserRevoked || ev.Reason == session.ReasonAdminRevoked
	closing, destroyed, err := s.opts.Store.ClosePushSubscriptions(ctx, ev.SessionID, tell, s.opts.Now())
	if err != nil {
		return err
	}
	s.destroyedFor(destroyed)
	if n := int(closing) + len(destroyed); n > 0 {
		s.log.Info("push: a session ended with its subscriptions", "session_id", ev.SessionID, "subscriptions", n, "told", closing)
		s.signal()
	}
	return nil
}

// finals sends the notices of sessions that have ended. It is the only thing
// sent to one: past the check of the session (S-14), the account (S-13), the
// budget (S-15) and the breaker.
func (s *Service) finals(ctx context.Context) {
	for ctx.Err() == nil {
		select {
		case s.finalSlots <- struct{}{}:
		default:
			return
		}
		p, seq, err := s.opts.Store.ClaimFinalPush(ctx)
		if err != nil {
			<-s.finalSlots
			if !errors.Is(err, store.ErrNotFound) {
				s.warn(ctx, "claiming a session's last notice failed", err)
			}
			return
		}
		s.flying.Go(func() {
			defer s.signal()
			defer func() { <-s.finalSlots }()
			s.contained("last notice", func() { s.final(context.WithoutCancel(ctx), p, seq) })
		})
	}
}

func (s *Service) final(ctx context.Context, p store.PushSubscription, seq int64) {
	log := s.log.With("subscription_id", p.ID, "service", p.Service)
	defer func() {
		gone, err := s.opts.Store.DestroyPushSubscription(ctx, p.ID, 0, store.PushEndSession)
		s.destroyedFor(gone)
		if err != nil {
			log.Warn("push: destroying the subscription of an ended session failed; the sweep will", "error", err)
		}
	}()
	sending, cancel := context.WithTimeout(ctx, closingTime)
	defer cancel()
	t, _, what, err := s.reach(sending, &p)
	if err != nil {
		log.Warn("push: "+what+" failed; the phone will not be told that its session ended", "error", err)
		return
	}
	t.urgency = webpush.UrgencyHigh
	body := marshal(muuNotice{Type: "MuuNotice", Kind: noticeSessionRevoked, Seq: seq})
	for {
		a := s.request(sending, t, body, s.opts.AlertTTL)
		s.opts.Recorder.Sent(visible.String(), p.Service, a.result())
		if a.accepted() {
			return
		}
		if a.status != 0 && a.status < 500 {
			log.Info("push: a phone could not be told that its session ended", "answer", a.word(), "code", knownCode(a.code))
			return
		}
		select {
		case <-sending.Done():
			log.Info("push: a phone could not be told that its session ended", "answer", a.word())
			return
		case <-time.After(time.Second):
		}
	}
}
