package push

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/GrupoNU/muu/internal/jmap"
	"github.com/GrupoNU/muu/internal/session"
	"github.com/GrupoNU/muu/internal/store"
	"github.com/GrupoNU/muu/internal/webpush"
)

// PushSubscription/get and /set (RFC 8620 §7.2, L2-push §5.2, §17). They belong
// to the core capability and take no accountId: a subscription is a sign-in's,
// not an account's.

const (
	maxDeviceClientID = 255
	// maxVerifyAttempts wrong codes destroy the subscription.
	maxVerifyAttempts = 5
	idPrefix          = "p"
)

// Register adds the two methods.
func (s *Service) Register(r *jmap.Registry, limits jmap.Limits) {
	r.Register("PushSubscription/get", jmap.CapCore, func(ctx context.Context, args json.RawMessage) (any, *jmap.MethodError) {
		return s.get(ctx, args, limits)
	})
	r.Register("PushSubscription/set", jmap.CapCore, func(ctx context.Context, args json.RawMessage) (any, *jmap.MethodError) {
		return s.set(ctx, args, limits)
	})
}

// device is the session that may have subscriptions: a phone's, with the scope.
// The HTTP layer refuses the others first (jmaphttp's scope tables); this does
// not count on it, because a subscription nobody can revoke would outlive the
// password it was made with (P-5).
func device(ctx context.Context) (*session.Info, *jmap.MethodError) {
	info, ok := session.FromContext(ctx)
	if !ok || info.Kind != session.KindDevice || !info.HasScope(session.ScopePush) {
		return nil, jmap.NewMethodError(jmap.CodeForbidden).
			WithDescription("only a signed-in device can have push subscriptions")
	}
	return info, nil
}

func encodeID(id int64) string { return idPrefix + strconv.FormatInt(id, 36) }

// find resolves a wire id among the session's subscriptions.
func find(subs []store.PushSubscription, id string) (store.PushSubscription, bool) {
	i := slices.IndexFunc(subs, func(p store.PushSubscription) bool { return encodeID(p.ID) == id })
	if i < 0 {
		return store.PushSubscription{}, false
	}
	return subs[i], true
}

func failed(err error) *jmap.MethodError {
	return jmap.NewMethodError(jmap.CodeServerFail).WithCause(err)
}

// ---------------------------------------------------------------------------
// PushSubscription/get
// ---------------------------------------------------------------------------

// served are the properties of /get. url and keys are not among them: they are
// never given back (RFC 8620 §7.2.1).
var served = []string{"id", "deviceClientId", "verificationCode", "expires", "types",
	"emailPush", "emailCount", "muuNotices", "muu:state"}

func (s *Service) get(ctx context.Context, args json.RawMessage, limits jmap.Limits) (any, *jmap.MethodError) {
	info, merr := device(ctx)
	if merr != nil {
		return nil, merr
	}
	var req struct {
		IDs        *[]string `json:"ids"`
		Properties *[]string `json:"properties"`
	}
	if err := json.Unmarshal(args, &req); err != nil {
		return nil, jmap.NewMethodError(jmap.CodeInvalidArguments).WithDescription("the arguments did not parse")
	}
	properties := served
	if req.Properties != nil {
		properties = *req.Properties
		for _, p := range properties {
			switch {
			case p == "url" || p == "keys":
				return nil, jmap.NewMethodError(jmap.CodeForbidden).WithDescription("%s is never returned", p)
			case !slices.Contains(served, p):
				return nil, jmap.NewMethodError(jmap.CodeInvalidArguments).WithDescription("there is no property %q", p)
			}
		}
	}
	subs, err := s.opts.Store.PushSubscriptionsOfSession(ctx, info.SessionID)
	if err != nil {
		return nil, failed(err)
	}
	list, notFound := make([]map[string]any, 0, len(subs)), []string{}
	if req.IDs == nil {
		for _, p := range subs {
			list = append(list, wireObject(p, properties))
		}
	} else {
		if merr := limits.CheckObjectsInGet(len(*req.IDs)); merr != nil {
			return nil, merr
		}
		seen := map[string]bool{}
		for _, id := range *req.IDs {
			if seen[id] {
				continue
			}
			seen[id] = true
			if p, ok := find(subs, id); ok {
				list = append(list, wireObject(p, properties))
			} else {
				notFound = append(notFound, id)
			}
		}
	}
	return map[string]any{"list": list, "notFound": notFound}, nil
}

func wireObject(p store.PushSubscription, properties []string) map[string]any {
	all := map[string]any{
		"id":             encodeID(p.ID),
		"deviceClientId": p.DeviceClientID,
		// Only its hash is kept, so it cannot be given back; muu:state says
		// whether it was right.
		"verificationCode": nil,
		"expires":          wireTime(p.ExpiresAt),
		"types":            []string{},
		"emailPush":        wireMap(p.EmailPush),
		"emailCount":       wireMap(p.EmailCount),
		"muuNotices":       wireMap(p.Notices),
		"muu:state":        p.State,
	}
	out := map[string]any{"id": all["id"]}
	for _, name := range properties {
		out[name] = all[name]
	}
	return out
}

func wireTime(t *time.Time) any {
	if t == nil {
		return nil
	}
	return t.UTC().Format(time.RFC3339)
}

// wireMap keys a map by JMAP account id; an empty one is null.
func wireMap(m map[int64]json.RawMessage) any {
	if len(m) == 0 {
		return nil
	}
	out := make(map[string]json.RawMessage, len(m))
	for id, v := range m {
		out[jmap.EncodeAccountID(id)] = v
	}
	return out
}

// ---------------------------------------------------------------------------
// PushSubscription/set
// ---------------------------------------------------------------------------

type setResponse struct {
	Created      map[string]any           `json:"created"`
	Updated      map[string]any           `json:"updated"`
	Destroyed    []string                 `json:"destroyed"`
	NotCreated   map[string]jmap.SetError `json:"notCreated"`
	NotUpdated   map[string]jmap.SetError `json:"notUpdated"`
	NotDestroyed map[string]jmap.SetError `json:"notDestroyed"`
}

func put[V any](m *map[string]V, key string, v V) {
	if *m == nil {
		*m = make(map[string]V)
	}
	(*m)[key] = v
}

func (s *Service) set(ctx context.Context, args json.RawMessage, limits jmap.Limits) (any, *jmap.MethodError) {
	info, merr := device(ctx)
	if merr != nil {
		return nil, merr
	}
	var req struct {
		Create  map[string]json.RawMessage `json:"create"`
		Update  map[string]json.RawMessage `json:"update"`
		Destroy []string                   `json:"destroy"`
	}
	if err := json.Unmarshal(args, &req); err != nil {
		return nil, jmap.NewMethodError(jmap.CodeInvalidArguments).WithDescription("the arguments did not parse")
	}
	if merr := limits.CheckObjectsInSet(len(req.Create) + len(req.Update) + len(req.Destroy)); merr != nil {
		return nil, merr
	}

	var out setResponse
	created := jmap.CreationIDsFromContext(ctx)
	for key, raw := range req.Create {
		p, serr := s.create(ctx, info, raw)
		if serr != nil {
			put(&out.NotCreated, key, *serr)
			continue
		}
		created.Record(key, encodeID(p.ID))
		put(&out.Created, key, any(map[string]any{
			"id": encodeID(p.ID), "keys": nil, "expires": wireTime(p.ExpiresAt), "muu:state": p.State,
		}))
	}
	if len(req.Update)+len(req.Destroy) == 0 {
		return out, nil
	}
	subs, err := s.opts.Store.PushSubscriptionsOfSession(ctx, info.SessionID)
	if err != nil {
		return nil, failed(err)
	}
	for id, patch := range req.Update {
		p, ok := lookup(created, subs, id)
		if !ok {
			put(&out.NotUpdated, id, jmap.SetError{Type: jmap.SetErrNotFound})
			continue
		}
		if serr := s.update(ctx, info, p, patch); serr != nil {
			put(&out.NotUpdated, id, *serr)
			continue
		}
		put(&out.Updated, encodeID(p.ID), any(nil))
	}
	for _, id := range req.Destroy {
		p, ok := lookup(created, subs, id)
		if ok {
			var gone []string
			gone, err = s.opts.Store.DestroyPushSubscription(ctx, p.ID, info.SessionID, store.PushEndClient)
			s.destroyedFor(gone)
			ok = len(gone) > 0
		}
		switch {
		case err != nil:
			s.log.Error("push: destroying a subscription failed", "subscription_id", p.ID, "error", err)
			put(&out.NotDestroyed, id, jmap.SetError{Type: jmap.SetErrServerFail})
			err = nil
		case !ok:
			put(&out.NotDestroyed, id, jmap.SetError{Type: jmap.SetErrNotFound})
		default:
			out.Destroyed = append(out.Destroyed, encodeID(p.ID))
		}
	}
	return out, nil
}

func lookup(created *jmap.CreationIDs, subs []store.PushSubscription, id string) (store.PushSubscription, bool) {
	id, ok := created.Resolve(id)
	if !ok {
		return store.PushSubscription{}, false
	}
	return find(subs, id)
}

func invalid(properties ...string) *jmap.SetError {
	return &jmap.SetError{Type: jmap.SetErrInvalidProperties, Properties: properties}
}

func (s *Service) serverFail(what string, err error) *jmap.SetError {
	s.log.Error("push: "+what+" failed", "error", err)
	return &jmap.SetError{Type: jmap.SetErrServerFail}
}

// create makes a subscription and starts its verification. It answers before
// the request to the endpoint is made, whose outcome is not this client's to
// know.
func (s *Service) create(ctx context.Context, info *session.Info, raw json.RawMessage) (store.PushSubscription, *jmap.SetError) {
	none := store.PushSubscription{}
	props, err := object(raw)
	if err != nil {
		return none, &jmap.SetError{Type: jmap.SetErrInvalidProperties, Description: "not an object"}
	}
	bad := onlyKeys(props, "deviceClientId", "url", "keys", "verificationCode", "expires", "types",
		"emailPush", "emailCount", "muuNotices")

	p := store.PushSubscription{SessionID: info.SessionID}
	if json.Unmarshal(props["deviceClientId"], &p.DeviceClientID) != nil ||
		p.DeviceClientID == "" || len(p.DeviceClientID) > maxDeviceClientID {
		bad = append(bad, "deviceClientId")
	}
	var sec secret
	if json.Unmarshal(props["url"], &sec.URL) != nil {
		bad = append(bad, "url")
	} else if p.Service, err = s.opts.Allow.endpoint(sec.URL); err != nil {
		bad = append(bad, "url")
	}
	recipient, err := parseKeys(props["keys"], &sec)
	if err != nil {
		bad = append(bad, "keys")
	}
	if v, ok := props["verificationCode"]; ok && !isNull(v) {
		bad = append(bad, "verificationCode")
	}
	if p.ExpiresAt, err = s.parseExpires(props["expires"]); err != nil {
		bad = append(bad, "expires")
	}
	if !noTypes(props["types"]) {
		bad = append(bad, "types")
	}
	more, serr := s.parseMaps(ctx, info, &p, props["emailPush"], props["emailCount"], props["muuNotices"])
	if serr != nil {
		return none, serr
	}
	if bad = append(bad, more...); len(bad) > 0 {
		return none, invalid(bad...)
	}

	now := s.opts.Now()
	account := strconv.FormatInt(info.PrincipalAccountID, 10)
	switch {
	case s.failedVerifications.full(p.Service, now):
		return none, &jmap.SetError{Type: jmap.SetErrRateLimit, Description: "the push service is not answering"}
	case s.refusedVerifications.full(account, now):
		return none, &jmap.SetError{Type: jmap.SetErrRateLimit, Description: "too many endpoints were refused"}
	case !s.creationsPerSession.take(strconv.FormatInt(info.SessionID, 10), now),
		!s.creationsPerAccount.take(account, now),
		!s.verificationsPer.take("service "+p.Service, now),
		!s.verificationsPer.take("account "+account, now):
		return none, &jmap.SetError{Type: jmap.SetErrRateLimit, Description: "too many subscriptions in a short time"}
	}

	code, err := randomToken()
	if err != nil {
		return none, s.serverFail("making a verification code", err)
	}
	hash := sha256.Sum256([]byte(code))
	p.VerificationHash = hash[:]
	sec.Topic = make([]byte, 16)
	if _, err := rand.Read(sec.Topic); err != nil {
		return none, s.serverFail("making a topic", err)
	}
	if caller, ok := jmap.CallerFromContext(ctx); ok {
		p.Address = caller.Email
	}
	p, err = s.opts.Store.CreatePushSubscription(ctx, p,
		store.PushLimits{PerSession: maxPerSession, PerAccount: s.opts.MaxPerAccount},
		func(id int64) ([]byte, error) { return s.seal(id, sec) }, now)
	switch {
	case errors.Is(err, store.ErrPushLimit):
		return none, &jmap.SetError{Type: jmap.SetErrOverQuota, Description: "too many subscriptions"}
	case errors.Is(err, store.ErrNotFound):
		// The session ended while this was being decided, or the key is being
		// rotated: either way, not now.
		return none, &jmap.SetError{Type: jmap.SetErrForbidden}
	case err != nil:
		return none, s.serverFail("creating a subscription", err)
	}
	s.flying.Go(func() {
		s.contained("verification", func() { s.verify(p, account, sec.URL, recipient, code) })
	})
	return p, nil
}

func randomToken() (string, error) {
	raw := make([]byte, 32)
	if _, err := rand.Read(raw); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(raw), nil
}

func parseKeys(raw json.RawMessage, sec *secret) (webpush.Recipient, error) {
	props, err := object(raw)
	if err != nil {
		return webpush.Recipient{}, err
	}
	if len(onlyKeys(props, "p256dh", "auth")) > 0 ||
		json.Unmarshal(props["p256dh"], &sec.P256DH) != nil || json.Unmarshal(props["auth"], &sec.Auth) != nil {
		return webpush.Recipient{}, errors.New("push: keys")
	}
	return webpush.ParseRecipient(sec.P256DH, sec.Auth)
}

// parseExpires reads the client's own limit, which is the only one there is.
func (s *Service) parseExpires(raw json.RawMessage) (*time.Time, error) {
	if isNull(raw) {
		return nil, nil //nolint:nilnil // null is an answer: no limit
	}
	var text string
	if err := json.Unmarshal(raw, &text); err != nil {
		return nil, err
	}
	at, err := time.Parse(time.RFC3339, text)
	if err != nil || !strings.HasSuffix(text, "Z") { // a UTCDate, RFC 8620 §1.4
		return nil, errors.New("push: expires")
	}
	if !at.After(s.opts.Now()) {
		return nil, errors.New("push: already expired")
	}
	return &at, nil
}

// noTypes accepts only an empty list: StateChange is not sent (L2-push §5.2),
// and RFC 8620's null means every type.
func noTypes(raw json.RawMessage) bool {
	var types []string
	return json.Unmarshal(raw, &types) == nil && types != nil && len(types) == 0
}

// parseMaps validates the three maps and puts them in p. The keys must be
// accounts this session reaches. It returns the paths at fault, each with the
// property that holds it, as the emailpush draft §5 asks.
func (s *Service) parseMaps(ctx context.Context, info *session.Info, p *store.PushSubscription, emailPush, emailCount, notices json.RawMessage) ([]string, *jmap.SetError) {
	var bad []string
	var failure error
	mailboxes := map[int64]map[int64]bool{}
	each := func(property string, raw json.RawMessage, parse func(account int64, v json.RawMessage) []string) map[int64]json.RawMessage {
		if isNull(raw) {
			return nil
		}
		entries, err := object(raw)
		if err != nil {
			bad = append(bad, property)
			return nil
		}
		out := make(map[int64]json.RawMessage, len(entries))
		var paths []string
		for key, v := range entries {
			path := property + "/" + key
			id, err := jmap.DecodeAccountID(key)
			if err != nil || !slices.Contains(info.Accounts(), id) {
				paths = append(paths, path)
				continue
			}
			if mailboxes[id] == nil && failure == nil {
				boxes, err := s.opts.Store.ListMailboxes(ctx, id)
				if err != nil {
					failure = err
				}
				mailboxes[id] = make(map[int64]bool, len(boxes))
				for _, mb := range boxes {
					mailboxes[id][mb.ID] = true
				}
			}
			for _, name := range parse(id, v) {
				if name == "" {
					paths = append(paths, path)
				} else {
					paths = append(paths, path+"/"+name)
				}
			}
			out[id] = v
		}
		if len(paths) > 0 {
			slices.Sort(paths)
			bad = append(append(bad, property), paths...)
		}
		return out
	}
	p.EmailPush = each("emailPush", emailPush, func(id int64, v json.RawMessage) []string {
		_, bad := parseEmailPush(v, mailboxes[id])
		return bad
	})
	p.EmailCount = each("emailCount", emailCount, func(id int64, v json.RawMessage) []string {
		return parseEmailCount(v, mailboxes[id])
	})
	p.Notices = each("muuNotices", notices, func(_ int64, v json.RawMessage) []string { return parseNotices(v) })
	if failure != nil {
		return nil, s.serverFail("listing mailboxes", failure)
	}
	return bad, nil
}

// update applies a patch. The verification code comes first, and alone decides
// if it is wrong.
func (s *Service) update(ctx context.Context, info *session.Info, p store.PushSubscription, raw json.RawMessage) *jmap.SetError {
	patch, err := object(raw)
	if err != nil {
		return &jmap.SetError{Type: jmap.SetErrInvalidPatch}
	}
	doc := map[string]any{
		"types":      []any{},
		"expires":    wireTime(p.ExpiresAt),
		"emailPush":  generic(wireMap(p.EmailPush)),
		"emailCount": generic(wireMap(p.EmailCount)),
		"muuNotices": generic(wireMap(p.Notices)),
	}
	var bad []string
	var code *string
	touched := map[string]bool{}
	for _, key := range sortedKeys(patch) {
		path := pointer(key)
		if key == "verificationCode" {
			if json.Unmarshal(patch[key], &code) != nil || code == nil {
				bad = append(bad, key)
			}
			continue
		}
		if _, ok := doc[path[0]]; !ok {
			// Immutable, the server's, or nobody's.
			bad = append(bad, path[0])
			continue
		}
		var v any
		if json.Unmarshal(patch[key], &v) != nil || !apply(doc, path, v) {
			return &jmap.SetError{Type: jmap.SetErrInvalidPatch, Description: "a path of the patch does not exist"}
		}
		touched[path[0]] = true
	}
	if len(bad) > 0 {
		return invalid(bad...)
	}
	// Only what the patch touches is judged. A filter that names a folder
	// deleted since must not keep the client from changing something else.
	part := make(map[string]json.RawMessage, len(touched))
	for name := range touched {
		if part[name], err = json.Marshal(doc[name]); err != nil {
			return &jmap.SetError{Type: jmap.SetErrInvalidPatch}
		}
	}
	if touched["types"] && !noTypes(part["types"]) {
		bad = append(bad, "types")
	}
	if touched["expires"] {
		if p.ExpiresAt, err = s.parseExpires(part["expires"]); err != nil {
			bad = append(bad, "expires")
		}
	}
	next := p
	more, serr := s.parseMaps(ctx, info, &next, part["emailPush"], part["emailCount"], part["muuNotices"])
	if serr != nil {
		return serr
	}
	if bad = append(bad, more...); len(bad) > 0 {
		return invalid(bad...)
	}
	if touched["emailPush"] {
		p.EmailPush = next.EmailPush
	}
	if touched["emailCount"] {
		p.EmailCount = next.EmailCount
	}
	if touched["muuNotices"] {
		p.Notices = next.Notices
	}

	if code != nil {
		if serr := s.checkCode(ctx, p, *code); serr != nil {
			return serr
		}
	}
	if len(touched) > 0 {
		switch err := s.opts.Store.UpdatePushSubscription(ctx, p); {
		case errors.Is(err, store.ErrNotFound):
			return &jmap.SetError{Type: jmap.SetErrNotFound}
		case err != nil:
			return s.serverFail("updating a subscription", err)
		}
	}
	// From here on its mail counts; waiting for the next round would lose
	// whatever arrives meanwhile.
	if err := s.refresh(ctx); err != nil {
		s.warn(ctx, "refreshing failed", err)
	}
	s.signal()
	return nil
}

// checkCode compares the code with the one sent to the endpoint, and activates
// the subscription. The right code again is not an error: the answer to the
// first time may have been lost.
func (s *Service) checkCode(ctx context.Context, p store.PushSubscription, code string) *jmap.SetError {
	hash := sha256.Sum256([]byte(code))
	if subtle.ConstantTimeCompare(hash[:], p.VerificationHash) != 1 {
		s.opts.Recorder.Verified("wrong_code")
		destroyed, err := s.opts.Store.CountPushVerifyFailure(ctx, p.ID, maxVerifyAttempts)
		if err != nil {
			return s.serverFail("counting a wrong code", err)
		}
		if destroyed {
			s.destroyedFor([]string{store.PushEndVerifyFailed})
		}
		return invalid("verificationCode")
	}
	if err := s.opts.Store.ActivatePushSubscription(ctx, p.ID); err != nil {
		return s.serverFail("activating a subscription", err)
	}
	if p.State == store.PushPending {
		s.opts.Recorder.Verified("ok")
	}
	return nil
}

// apply sets or, with null, removes what path points to. It reports false when
// a parent of it is not there (RFC 8620 §5.3).
func apply(doc map[string]any, path []string, v any) bool {
	nested := len(path) > 1
	for ; len(path) > 1; path = path[1:] {
		next, ok := doc[path[0]].(map[string]any)
		if !ok {
			return false
		}
		doc = next
	}
	if v == nil && nested {
		delete(doc, path[0])
	} else {
		doc[path[0]] = v
	}
	return true
}

// generic turns a value into the maps and slices a patch can walk.
func generic(v any) any {
	raw, err := json.Marshal(v)
	if err != nil {
		return nil
	}
	var out any
	_ = json.Unmarshal(raw, &out) // what Marshal wrote
	return out
}

func sortedKeys(m map[string]json.RawMessage) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	slices.Sort(out)
	return out
}
