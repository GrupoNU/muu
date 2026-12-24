package relay

import (
	"encoding/base64"
	"encoding/json"
	"net/http"
	"testing"
	"time"

	"github.com/GrupoNU/muu/internal/webpush"
	"github.com/GrupoNU/muu/internal/webpush/webpushtest"
)

// The whole path of Milestone 1 but for the phone: a device registers, a server
// encrypts and signs, the relay forwards, and what Apple is handed decrypts
// with the device's keys and nobody else's.
func TestFromServerToDevice(t *testing.T) {
	apns := newAPNsRig(t, testKeyOne)
	r := newRig(t, func(o *Options) {
		o.Providers = map[Platform]Provider{PlatformAPNsSandbox: apns}
		o.Now = time.Now // the signer below uses the real clock
	})
	device := webpushtest.NewReceiver()
	reg := r.registered(PlatformAPNsSandbox, testDevice)

	to, err := webpush.ParseRecipient(device.P256DH(), device.Auth())
	if err != nil {
		t.Fatal(err)
	}
	const notice = `{"@type":"EmailPush"}`
	body, err := webpush.Encrypt([]byte(notice), to)
	if err != nil {
		t.Fatal(err)
	}
	req, err := webpush.NewRequest(t.Context(), reg.Endpoint, r.signer.Signer,
		webpush.Message{Body: body, TTL: time.Hour, Urgency: webpush.UrgencyHigh})
	if err != nil {
		t.Fatal(err)
	}
	expect(t, "delivery", r.do(req), http.StatusCreated, "")

	var payload struct {
		Muu struct{ M string } `json:"muu"`
	}
	if err := json.Unmarshal(apns.apple.seen()[0].body, &payload); err != nil {
		t.Fatal(err)
	}
	sealed, err := base64.RawURLEncoding.DecodeString(payload.Muu.M)
	if err != nil {
		t.Fatal(err)
	}
	plain, err := device.Decrypt(sealed)
	if err != nil || string(plain) != notice {
		t.Errorf("the device read %q, %v", plain, err)
	}
	if _, err := webpushtest.NewReceiver().Decrypt(sealed); err == nil {
		t.Error("another device can read it")
	}
}
