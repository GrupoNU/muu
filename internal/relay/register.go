package relay

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/GrupoNU/muu/internal/webpush"
)

const (
	maxRegistrationBody = 8 << 10
	// maxEndpointSize is the longest URL a Muu server accepts (L2-push §5.2).
	// It is also the only limit on the size of an APNs token: Apple says "Don't
	// make assumptions about device token size". A token that does not fit is
	// better refused here than by every server afterwards.
	maxEndpointSize = 2048
)

// The shapes a device token can have (L2-push §10.6). A made-up token that fits
// still fails at the platform; this keeps the ones that do not fit from ever
// reaching it.
var (
	apnsTokenPattern = regexp.MustCompile(`^([0-9a-f]{2})+$`)
	fcmTokenPattern  = regexp.MustCompile(`^[A-Za-z0-9_:-]+$`)
)

// canonicalToken validates a token and returns the one spelling the limits are
// counted under.
func canonicalToken(p Platform, token string) (string, bool) {
	if p == PlatformFCM {
		return token, len(token) >= 32 && len(token) <= 4096 && fcmTokenPattern.MatchString(token)
	}
	token = strings.ToLower(token)
	return token, apnsTokenPattern.MatchString(token)
}

// admitRegistration charges the client's address. Of IPv6 it charges the /48
// first, since whoever has one has 65,536 of the /64 that count as an address.
func (s *Server) admitRegistration(r *http.Request, now time.Time) (bool, time.Duration) {
	address := s.addressKey(r)
	if address == "" {
		return s.registerUnseen.take("unseen", now)
	}
	if client, _ := s.client(r); client.Is6() {
		if ok, wait := s.registerNetwork.take(networkKey(client, 48), now); !ok {
			return false, wait
		}
	}
	return s.registerAddress.take(address, now)
}

type registerRequest struct {
	Platform Platform `json:"platform"`
	App      string   `json:"app"`
	Token    string   `json:"token"`
	VAPIDKey string   `json:"vapidKey"`
	// Slot is a pointer because leaving it out has to be an error. An app that
	// forgot it would work with one account and lose updates with two.
	Slot *int `json:"slot"`
}

type registerResponse struct {
	Endpoint    string    `json:"endpoint"`
	ExpiresAt   time.Time `json:"expiresAt"`
	RevokeToken string    `json:"revokeToken"`
}

// register is POST /v1/registrations: it seals a device into an endpoint only
// the given application server key can use, and keeps nothing.
//
// There is no proof that the caller holds the device (L2-push P-12, §10.3). The
// token is not public and the quotas bound what someone who has it could do.
func (s *Server) register(w http.ResponseWriter, r *http.Request) {
	now := s.opts.Now()
	if ok, wait := s.admitRegistration(r, now); !ok {
		s.events.rateLimited("address_registration")
		retryLater(w, http.StatusTooManyRequests, codeRateLimited, wait)
		return
	}

	var req registerRequest
	if !decodeBody(w, r, &req) {
		s.badRegistration(w, req.Platform, "the body must be a JSON object")
		return
	}
	if s.opts.Providers[req.Platform] == nil {
		s.badRegistration(w, req.Platform, "platform is not served by this relay")
		return
	}
	if !slices.Contains(s.opts.Apps[req.Platform], req.App) {
		s.badRegistration(w, req.Platform, "app is not served by this relay")
		return
	}
	token, ok := canonicalToken(req.Platform, req.Token)
	if !ok {
		s.badRegistration(w, req.Platform, "token does not have the form of a device token")
		return
	}
	if req.Slot == nil || *req.Slot < 0 || *req.Slot >= slots {
		s.badRegistration(w, req.Platform, "slot must be a number from 0 to 3, different for each account on the device")
		return
	}
	key, err := webpush.ParsePublicKey(req.VAPIDKey)
	if err != nil {
		s.badRegistration(w, req.Platform, "vapidKey is not a P-256 public key")
		return
	}
	if s.opts.Denied.blocked(key) {
		s.events.registered(req.Platform, "key_blocked")
		problem(w, http.StatusForbidden, codeKeyBlocked, "")
		return
	}
	// Each account has its own, like what it shows: whoever knows somebody's token
	// must not be able to use up the registrations its own server needs.
	perHour := s.opts.Limits.RegistrationsPerAccountPerHour
	ok, wait := s.places.use(deviceKey(req.Platform, token), accountKey(key, byte(*req.Slot)), now, //nolint:gosec // G115: 0 to 3
		func(p *place) (bool, time.Duration) {
			return p.signups.take(perHour, time.Hour/time.Duration(perHour), now)
		})
	if !ok {
		s.events.rateLimited("device_registration")
		s.events.registered(req.Platform, "rate_limited")
		retryLater(w, http.StatusTooManyRequests, codeRateLimited, wait)
		return
	}

	reg := registration{
		platform: req.Platform,
		app:      req.App,
		slot:     byte(*req.Slot), //nolint:gosec // G115: checked above
		issued:   now,
		expires:  now.Add(s.opts.EndpointLifetime).Truncate(time.Second),
		vapidKey: key,
		token:    token,
	}
	_, err = rand.Read(reg.id[:])
	capsule := ""
	if err == nil {
		capsule, err = s.opts.Sealer.seal(capsuleVersion, reg)
	}
	if err != nil {
		s.opts.Logger.Error("sealing a registration failed")
		unavailable(w, saturatedDelivery)
		return
	}
	endpoint := s.origin + pathDelivery + capsule
	if len(endpoint) > maxEndpointSize {
		s.badRegistration(w, req.Platform, "token is too long")
		return
	}
	s.events.registered(req.Platform, "ok")
	writeJSON(w, http.StatusOK, "application/json", registerResponse{
		Endpoint:    endpoint,
		ExpiresAt:   reg.expires.UTC(),
		RevokeToken: s.revokeToken(reg.id),
	})
}

// revoke is DELETE /v1/registrations: the way out for a device that removed an
// account and could not tell its server (L2-push §10.4). It answers 204 only
// once the revocation is on disk, and repeating it is harmless.
func (s *Server) revoke(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Endpoint    string `json:"endpoint"`
		RevokeToken string `json:"revokeToken"`
	}
	if !decodeBody(w, r, &req) {
		problem(w, http.StatusBadRequest, codeBadRequest, "the body must be a JSON object")
		return
	}
	path, ours := strings.CutPrefix(req.Endpoint, s.origin)
	version, capsule, _ := splitEndpoint(path)
	reg, err := s.opts.Sealer.open(version, capsule)
	if ours && errors.Is(err, errKeyMissing) {
		s.keyMissing(w)
		return
	}
	if !ours || err != nil || !reg.expires.After(s.opts.Now()) ||
		!hmac.Equal([]byte(req.RevokeToken), []byte(s.revokeToken(reg.id))) {
		problem(w, http.StatusNotFound, codeEndpointUnknown, "")
		return
	}
	if err := s.opts.Revocations.revoke(reg.id, reg.expires); err != nil {
		s.opts.Logger.Error("a revocation could not be stored", "error", err)
		unavailable(w, saturatedDelivery)
		return
	}
	s.events.count("revoke")
	w.WriteHeader(http.StatusNoContent)
}

// revokeToken is what only the device that registered was given. Deriving it
// means there is nothing to store.
func (s *Server) revokeToken(id registrationID) string {
	mac := hmac.New(sha256.New, s.opts.MACKey)
	mac.Write([]byte("revoke\x00"))
	mac.Write(id[:])
	return base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
}

func (s *Server) badRegistration(w http.ResponseWriter, p Platform, detail string) {
	s.events.registered(p, "bad_request")
	problem(w, http.StatusBadRequest, codeBadRequest, detail)
}

func decodeBody(w http.ResponseWriter, r *http.Request, into any) bool {
	return json.NewDecoder(http.MaxBytesReader(w, r.Body, maxRegistrationBody)).Decode(into) == nil
}
