package push

import (
	"context"
	"errors"
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/GrupoNU/muu/internal/crypto"
	"github.com/GrupoNU/muu/internal/jmap"
	"github.com/GrupoNU/muu/internal/jmap/mail"
	"github.com/GrupoNU/muu/internal/session"
	"github.com/GrupoNU/muu/internal/store"
)

// PushSubscription/get and /set (docs/specs/L2-push.md §5.2, §5.3, §17).

func TestSubscribeAndVerify(t *testing.T) {
	r := newRig(t)
	p := r.phone()
	created, refused := p.create(p.wanted(r.endpoint("one")))
	if created == nil {
		t.Fatalf("not created: %v", refused)
	}
	// RFC 8620 §7.2: the server does not set an expiry of its own.
	id, _ := created["id"].(string)
	if expires, ok := created["expires"]; id == "" || !ok || expires != nil || created["muu:state"] != "pending" || created["keys"] != nil {
		t.Errorf("created = %v", created)
	}
	r.svc.flying.Wait()
	got := r.push.take()
	if len(got) != 1 || got[0].path != "/p/v1/one" {
		t.Fatalf("requests = %+v, want the verification", got)
	}
	h := got[0].header
	if h.Get("TTL") != "300" || h.Get("Urgency") != "high" || h.Get("Content-Encoding") != "aes128gcm" || h.Get("Topic") != "" ||
		!strings.HasPrefix(h.Get("Authorization"), "vapid t=") || !strings.HasSuffix(h.Get("Authorization"), "k="+r.svc.ApplicationServerKey()) {
		t.Errorf("headers = %v", h)
	}
	notice := p.read(got[0])
	code, _ := notice["verificationCode"].(string)
	if notice["@type"] != "PushVerification" || notice["pushSubscriptionId"] != id || len(code) != 43 {
		t.Errorf("verification = %v", notice)
	}
	if n := r.count(`SELECT count(*) FROM push_subscriptions WHERE verification_hash = sha256($1::bytea)`, []byte(code)); n != 1 {
		t.Error("the code's hash is not what is stored")
	}

	if refused := p.update(id, map[string]any{"verificationCode": "wrong"}); refused["type"] != "invalidProperties" ||
		fmt.Sprint(refused["properties"]) != "[verificationCode]" {
		t.Errorf("a wrong code: %v", refused)
	}
	if got := p.states(); !slices.Equal(got, []string{"pending"}) {
		t.Errorf("states = %v", got)
	}
	for range 2 { // the first answer may have been lost
		if refused := p.update(id, map[string]any{"verificationCode": code}); refused != nil {
			t.Fatalf("the right code: %v", refused)
		}
	}
	if got := p.states(); !slices.Equal(got, []string{"active"}) {
		t.Errorf("states = %v", got)
	}
	if n := r.count(`SELECT count(*) FROM push_subscriptions WHERE service = 'test' AND address = $1`, r.account.Email); n != 1 {
		t.Error("the row does not say which service and mailbox it is about")
	}
}

// Five wrong codes and the endpoint is somebody else's.
func TestWrongCodesDestroyTheSubscription(t *testing.T) {
	r := newRig(t)
	p := r.phone()
	created, _ := p.create(p.wanted(r.endpoint("one")))
	id, _ := created["id"].(string)
	for range maxVerifyAttempts {
		if refused := p.update(id, map[string]any{"verificationCode": "guess"}); refused["type"] != "invalidProperties" {
			t.Fatalf("a wrong code: %v", refused)
		}
	}
	if refused := p.update(id, map[string]any{"verificationCode": "guess"}); refused["type"] != "notFound" {
		t.Errorf("after five: %v", refused)
	}
}

// A comparison that stops at the first wrong byte tells a patient client how
// many it has right. No timing a test can take shows it, so the source is read.
func TestTheCodeIsComparedInConstantTime(t *testing.T) {
	t.Parallel()
	file, err := parser.ParseFile(token.NewFileSet(), "methods.go", nil, 0)
	if err != nil {
		t.Fatal(err)
	}
	constant := false
	for _, d := range file.Decls {
		f, ok := d.(*ast.FuncDecl)
		if !ok || f.Name.Name != "checkCode" {
			continue
		}
		ast.Inspect(f, func(n ast.Node) bool {
			switch n := n.(type) {
			case *ast.SelectorExpr:
				constant = constant || n.Sel.Name == "ConstantTimeCompare"
				if n.Sel.Name == "Equal" || n.Sel.Name == "Compare" {
					t.Errorf("checkCode uses %s", n.Sel.Name)
				}
			case *ast.BinaryExpr:
				if x, ok := n.X.(*ast.CallExpr); ok && n.Op == token.EQL {
					if id, ok := x.Fun.(*ast.Ident); ok && id.Name == "string" {
						t.Error("checkCode compares strings")
					}
				}
			}
			return true
		})
	}
	if !constant {
		t.Error("checkCode does not use crypto/subtle")
	}
}

// Nothing leaves for an endpoint that has not proved it wants it.
func TestNothingIsSentBeforeVerification(t *testing.T) {
	r := newRig(t)
	p := r.phone()
	if created, refused := p.create(p.wanted(r.endpoint("one"))); created == nil {
		t.Fatal(refused)
	}
	r.svc.flying.Wait()
	r.push.take()
	if r.svc.Wanted(r.account.ID) {
		t.Error("an unverified subscription makes the account followed")
	}
	// Even with the queue filled by hand.
	id := r.deliver(r.inbox, "Too early")
	r.exec(`INSERT INTO push_pending (subscription_id, account_id, kind, message_id, raw_sha256, created_at)
	        SELECT s.id, $1, 'delivery', m.id, m.raw_sha256, now() FROM push_subscriptions s, messages m WHERE m.id = $2`, r.account.ID, id)
	if got := r.round(); len(got) != 0 {
		t.Errorf("%d requests to an unverified endpoint", len(got))
	}
	r.clock.advance(pendingLifetime + time.Second)
	r.svc.sweep(t.Context())
	if got := p.states(); len(got) != 0 {
		t.Errorf("still there after a quarter of an hour: %v", got)
	}
}

func TestCreateRefusals(t *testing.T) {
	r := newRig(t)
	other := r.newAccount("other")
	foreign := mail.EncodeMailboxID(r.mailbox(other, "INBOX", store.RoleInbox).ID)
	p := r.phone()
	acct := jmap.EncodeAccountID(r.account.ID)
	inbox := mail.EncodeMailboxID(r.inbox.ID)
	emailPush := func(key string, v any) func(map[string]any) {
		return func(o map[string]any) {
			cfg, _ := dig(o, "emailPush", acct).(map[string]any)
			cfg[key] = v
		}
	}
	set := func(key string, v any) func(map[string]any) { return func(o map[string]any) { o[key] = v } }
	without := func(key string) func(map[string]any) { return func(o map[string]any) { delete(o, key) } }
	ourPort := ":" + r.push.port()
	cases := map[string]struct {
		change func(map[string]any)
		at     string // the most exact property named
	}{
		"plain http":            {set("url", "http://"+serviceHost+ourPort+"/x"), "url"},
		"another host":          {set("url", "https://evil.example.test"+ourPort+"/x"), "url"},
		"another port":          {set("url", "https://"+serviceHost+"/x"), "url"},
		"a user":                {set("url", "https://u@"+serviceHost+ourPort+"/x"), "url"},
		"a fragment":            {set("url", r.endpoint("x")+"#f"), "url"},
		"an empty fragment":     {set("url", r.endpoint("x")+"#"), "url"},
		"a long url":            {set("url", r.endpoint(strings.Repeat("x", 2048))), "url"},
		"no url":                {without("url"), "url"},
		"no keys":               {without("keys"), "keys"},
		"null keys":             {set("keys", nil), "keys"},
		"a bad point":           {set("keys", map[string]any{"p256dh": "BAAA", "auth": p.keys.Auth()}), "keys"},
		"a short auth":          {set("keys", map[string]any{"p256dh": p.keys.P256DH(), "auth": "AAAA"}), "keys"},
		"all types":             {set("types", nil), "types"},
		"types missing":         {without("types"), "types"},
		"some types":            {set("types", []string{"Email"}), "types"},
		"no device":             {without("deviceClientId"), "deviceClientId"},
		"an empty device":       {set("deviceClientId", ""), "deviceClientId"},
		"a long device":         {set("deviceClientId", strings.Repeat("x", 256)), "deviceClientId"},
		"a code":                {set("verificationCode", "x"), "verificationCode"},
		"an id":                 {set("id", "p1"), "id"},
		"a state":               {set("muu:state", "active"), "muu:state"},
		"the past":              {set("expires", "2020-01-01T00:00:00Z"), "expires"},
		"a local time":          {set("expires", "2099-01-01T00:00:00+02:00"), "expires"},
		"another account":       {set("emailPush", map[string]any{jmap.EncodeAccountID(other.ID): map[string]any{}}), "emailPush/" + jmap.EncodeAccountID(other.ID)},
		"no account":            {set("emailPush", map[string]any{"x": map[string]any{}}), "emailPush/x"},
		"the body":              {emailPush("properties", []string{"id", "preview"}), "emailPush/" + acct + "/properties"},
		"no properties":         {emailPush("properties", nil), "emailPush/" + acct + "/properties"},
		"low urgency":           {emailPush("urgency", "low"), "emailPush/" + acct + "/urgency"},
		"another filter":        {emailPush("filter", map[string]any{"from": "x"}), "emailPush/" + acct + "/filter"},
		"another's folder":      {emailPush("filter", map[string]any{"inMailbox": foreign}), "emailPush/" + acct + "/filter"},
		"another's, exclud.":    {emailPush("filter", map[string]any{"inMailboxOtherThan": []string{foreign}}), "emailPush/" + acct + "/filter"},
		"a deep filter":         {emailPush("filter", map[string]any{"operator": "AND", "conditions": []any{map[string]any{"operator": "OR", "conditions": []any{}}}}), "emailPush/" + acct + "/filter"},
		"an unknown setting":    {emailPush("sound", "x"), "emailPush/" + acct + "/sound"},
		"a count of nothing":    {set("emailCount", map[string]any{acct: map[string]any{"mailboxId": inbox, "property": "size"}}), "emailCount/" + acct + "/property"},
		"a count elsewhere":     {set("emailCount", map[string]any{acct: map[string]any{"mailboxId": foreign, "property": "unreadEmails"}}), "emailCount/" + acct + "/mailboxId"},
		"a count that rings":    {set("emailCount", map[string]any{acct: map[string]any{"mailboxId": inbox, "property": "unreadEmails", "urgency": "high"}}), "emailCount/" + acct + "/urgency"},
		"an unknown notice":     {set("muuNotices", map[string]any{acct: map[string]any{"kinds": []string{"x"}}}), "muuNotices/" + acct + "/kinds"},
		"notices, account of x": {set("muuNotices", map[string]any{"x": map[string]any{"kinds": nil}}), "muuNotices/x"},
	}
	for name, c := range cases {
		object := p.wanted(r.endpoint("x"))
		c.change(object)
		created, refused := p.create(object)
		properties, _ := refused["properties"].([]any)
		if created != nil || refused["type"] != "invalidProperties" || !slices.Contains(properties, any(c.at)) {
			t.Errorf("%s: created %v, refused %v; want invalidProperties at %s", name, created, refused, c.at)
		}
	}
	r.svc.flying.Wait()
	if got := r.push.take(); len(got) != 0 {
		t.Errorf("%d requests for refused subscriptions", len(got))
	}
	if n := r.count(`SELECT count(*) FROM push_subscriptions`); n != 0 {
		t.Errorf("%d rows", n)
	}

	full := p.wanted(r.endpoint("full"))
	full["expires"] = "2099-01-01T00:00:00Z"
	full["emailPush"] = map[string]any{acct: map[string]any{"filter": map[string]any{"operator": "NOT",
		"conditions": []any{map[string]any{"inMailbox": inbox}}}, "properties": []string{"id"}}}
	full["emailCount"] = map[string]any{acct: map[string]any{"mailboxId": inbox, "property": "unreadEmails", "urgency": "low"}}
	full["muuNotices"] = map[string]any{acct: map[string]any{"kinds": nil}}
	created, refused := p.create(full)
	if created == nil || created["expires"] != "2099-01-01T00:00:00Z" {
		t.Errorf("everything supported at once: %v %v", created, refused)
	}
}

// P-5: a subscription belongs to a session that can be revoked, or there is
// none. The HTTP layer's gate is not installed here, on purpose.
func TestOnlyADeviceSessionMaySubscribe(t *testing.T) {
	r := newRig(t)
	p := r.phone()
	with := func(kind string, scopes ...string) context.Context {
		info := *p.info
		info.Kind = kind
		info = info.WithScopes(scopes...)
		return session.NewContext(context.Background(), &info)
	}
	for name, ctx := range map[string]context.Context{
		"Basic":             context.Background(),
		"a portal":          with(session.KindDelegated, session.ScopeMail, session.ScopePush),
		"a browser":         with(session.KindBrowser, session.ScopeMail, session.ScopePush),
		"without the scope": with(session.KindDevice, session.ScopeMail),
	} {
		create := map[string]any{"create": map[string]any{"s1": p.wanted(r.endpoint("one"))}}
		if out := r.callAs(ctx, "PushSubscription/set", create); out["type"] != "forbidden" {
			t.Errorf("%s: /set = %v", name, out)
		}
		if out := r.callAs(ctx, "PushSubscription/get", map[string]any{}); out["type"] != "forbidden" {
			t.Errorf("%s: /get = %v", name, out)
		}
	}
	if n := r.count(`SELECT count(*) FROM push_subscriptions`); n != 0 {
		t.Errorf("%d subscriptions were made", n)
	}
	// The session ended after the request was let in.
	if _, err := r.st.RevokeSessions(t.Context(), store.SessionFilter{ID: p.sessionID}, session.ReasonUserRevoked, false, r.clock.now()); err != nil {
		t.Fatal(err)
	}
	if created, refused := p.create(p.wanted(r.endpoint("one"))); refused["type"] != "forbidden" {
		t.Errorf("a revoked session: %v %v", created, refused)
	}
}

func TestGetReturnsOnlyTheSessionsOwnAndNeverTheSecret(t *testing.T) {
	r := newRig(t)
	p, q := r.phone(), r.phone()
	id := p.subscribed(r.endpoint("a-secret-endpoint"))
	other := q.subscribed(r.endpoint("two"))

	out := p.call("PushSubscription/get", map[string]any{"ids": []string{id, other, "nonsense"}})
	list, _ := out["list"].([]any)
	if len(list) != 1 || fmt.Sprint(out["notFound"]) != fmt.Sprintf("[%s nonsense]", other) {
		t.Fatalf("get = %v", out)
	}
	got, _ := list[0].(map[string]any)
	if got["id"] != id || got["deviceClientId"] != "phone" || got["muu:state"] != "active" || got["emailPush"] == nil ||
		got["emailCount"] != nil || fmt.Sprint(got["types"]) != "[]" {
		t.Errorf("subscription = %v", got)
	}
	if _, ok := got["url"]; ok || got["keys"] != nil {
		t.Errorf("the secret is given back: %v", got)
	}
	for _, name := range []string{"url", "keys"} {
		if out := p.call("PushSubscription/get", map[string]any{"properties": []string{"id", name}}); out["type"] != "forbidden" {
			t.Errorf("asking for %s: %v", name, out)
		}
	}
	if out := p.call("PushSubscription/get", map[string]any{"properties": []string{"muu:state"}}); fmt.Sprint(out["list"]) !=
		fmt.Sprintf("[map[id:%s muu:state:active]]", id) {
		t.Errorf("two properties: %v", out)
	}
	if out := p.call("PushSubscription/get", map[string]any{"properties": []string{"x"}}); out["type"] != "invalidArguments" {
		t.Errorf("an unknown property: %v", out)
	}

	// Nor may the other phone touch it.
	if refused := q.update(id, map[string]any{"expires": "2099-01-01T00:00:00Z"}); refused["type"] != "notFound" {
		t.Errorf("another session's update: %v", refused)
	}
	if out := q.call("PushSubscription/set", map[string]any{"destroy": []string{id}}); dig(out, "notDestroyed", id, "type") != "notFound" {
		t.Errorf("another session's destroy: %v", out)
	}
	if out := p.call("PushSubscription/set", map[string]any{"destroy": []string{id}}); fmt.Sprint(out["destroyed"]) != "["+id+"]" {
		t.Errorf("destroy = %v", out)
	}
}

func TestUpdate(t *testing.T) {
	r := newRig(t)
	p := r.phone()
	id := p.subscribed(r.endpoint("one"))
	acct := jmap.EncodeAccountID(r.account.ID)
	for name, c := range map[string]struct {
		patch map[string]any
		want  string
	}{
		"the url":        {map[string]any{"url": r.endpoint("two")}, "invalidProperties"},
		"the keys":       {map[string]any{"keys": nil}, "invalidProperties"},
		"the device":     {map[string]any{"deviceClientId": "x"}, "invalidProperties"},
		"the types":      {map[string]any{"types": nil}, "invalidProperties"},
		"no parent":      {map[string]any{"emailCount/" + acct + "/urgency": "low"}, "invalidPatch"},
		"a bad urgency":  {map[string]any{"emailPush/" + acct + "/urgency": "low"}, "invalidProperties"},
		"a bad notice":   {map[string]any{"muuNotices": map[string]any{acct: 1}}, "invalidProperties"},
		"a null patch":   {nil, "invalidPatch"},
		"an old expiry":  {map[string]any{"expires": "2020-01-01T00:00:00Z"}, "invalidProperties"},
		"code and wrong": {map[string]any{"verificationCode": "x", "expires": nil}, "invalidProperties"},
	} {
		if refused := p.update(id, c.patch); refused["type"] != c.want {
			t.Errorf("%s: %v, want %s", name, refused, c.want)
		}
	}
	if refused := p.update(id, map[string]any{"emailPush/" + acct + "/urgency": "normal", "expires": "2099-01-01T00:00:00Z",
		"muuNotices": map[string]any{acct: map[string]any{"kinds": []string{"send.failed"}}}}); refused != nil {
		t.Fatal(refused)
	}
	out := p.call("PushSubscription/get", map[string]any{})
	got, _ := out["list"].([]any)
	if dig(got[0], "emailPush", acct, "urgency") != "normal" || dig(got[0], "emailPush", acct, "filter") == nil ||
		dig(got[0], "expires") != "2099-01-01T00:00:00Z" || dig(got[0], "muuNotices", acct) == nil {
		t.Errorf("after the update: %v", got[0])
	}
	// A folder it names is deleted: the rest can still be changed.
	r.exec(`DELETE FROM mailboxes WHERE id = $1`, r.inbox.ID)
	if refused := p.update(id, map[string]any{"expires": nil}); refused != nil {
		t.Errorf("an unrelated change was refused: %v", refused)
	}
	if refused := p.update(id, map[string]any{"emailPush/" + acct: nil}); refused != nil {
		t.Fatal(refused)
	}
	if r.svc.Wanted(r.account.ID) {
		t.Error("the account is still followed")
	}
}

func TestCreationLimits(t *testing.T) {
	r := newRig(t, func(o *Options) { o.MaxPerAccount = 3 })
	p := r.phone()
	try := func(p *phone) string {
		created, refused := p.create(p.wanted(r.endpoint("x")))
		if created != nil {
			return "created"
		}
		return fmt.Sprint(refused["type"])
	}
	for i, want := range []string{"created", "created", "overQuota", "overQuota", "overQuota", "rateLimit"} {
		if got := try(p); got != want {
			t.Errorf("creation %d of a session: %s, want %s", i+1, got, want)
		}
	}
	if got := try(r.phone()); got != "created" {
		t.Errorf("another phone: %s", got)
	}
	if got := try(r.phone()); got != "overQuota" {
		t.Errorf("a fourth subscription of the account: %s", got)
	}
	r.clock.advance(time.Hour + time.Second)
	if got := try(p); got != "overQuota" {
		t.Errorf("an hour later: %s, want the quota and not the rate", got)
	}
}

// An endpoint that refuses its verification is not kept, and too many of them
// stop the creation of more: Muu is not a way to make requests.
func TestFailedVerifications(t *testing.T) {
	r := newRig(t)
	p := r.phone()
	r.push.status(403)
	if created, refused := p.create(p.wanted(r.endpoint("one"))); created == nil {
		t.Fatal(refused)
	}
	r.svc.flying.Wait()
	if got := r.push.take(); len(got) != 1 {
		t.Errorf("%d requests, want 1: a 4xx is never tried again", len(got))
	}
	if got := p.states(); len(got) != 0 {
		t.Errorf("a refused endpoint is kept: %v", got)
	}
}

// A service that does not answer stops the creations for it, and only for it.
// Refusals, which a client can cause at will, stop only that client's account.
func TestWhoseFaultAFailedVerificationIs(t *testing.T) {
	r := newRig(t)
	other := r.newAccount("other")
	r.mailbox(other, "INBOX", store.RoleInbox)
	verdicts := func(p *phone) (own, services int) {
		created, refused := p.create(p.wanted(r.endpoint("x")))
		if created == nil {
			t.Fatal(refused)
		}
		r.svc.flying.Wait()
		p.call("PushSubscription/set", map[string]any{"destroy": []any{created["id"]}})
		account := fmt.Sprint(p.info.PrincipalAccountID)
		r.svc.refusedVerifications.mu.Lock()
		own = len(r.svc.refusedVerifications.hits[account])
		r.svc.refusedVerifications.mu.Unlock()
		r.svc.failedVerifications.mu.Lock()
		services = len(r.svc.failedVerifications.hits["test"])
		r.svc.failedVerifications.mu.Unlock()
		return own, services
	}
	for i, answer := range []func(received) (int, map[string]string, string){
		answers(404, "relay.endpoint_unknown"), answers(403, "relay.key_mismatch"),
		// What our relay says to a capsule made up with an unknown key.
		answers(503, "relay.unavailable", "Retry-After", "900"),
	} {
		r.push.answer(answer)
		if own, services := verdicts(r.phone()); own != i+1 || services != 0 {
			t.Errorf("refusal %d: %d against the account, %d against the service", i, own, services)
		}
	}
	r.push.status(500)
	if own, services := verdicts(r.phone()); own != 3 || services != 1 {
		t.Errorf("a 500: %d against the account, %d against the service", own, services)
	}

	r.push.answer(nil)
	try := func(p *phone) string {
		o := p.wanted(r.endpoint("y"))
		delete(o, "emailPush")
		_, refused := p.create(o)
		return fmt.Sprint(refused["type"])
	}
	for range 10 {
		r.svc.refusedVerifications.take(fmt.Sprint(r.account.ID), r.clock.now())
	}
	if got := try(r.phone()); got != "rateLimit" {
		t.Errorf("after ten refusals: %s", got)
	}
	if got := try(r.phoneOf(other)); got != "<nil>" {
		t.Errorf("another account pays for it: %s", got)
	}
	for range 60 {
		r.svc.failedVerifications.take("another service", r.clock.now())
	}
	if got := try(r.phoneOf(other)); got != "<nil>" {
		t.Errorf("another service's failures count: %s", got)
	}
	for range 60 {
		r.svc.failedVerifications.take("test", r.clock.now())
	}
	if got := try(r.phoneOf(other)); got != "rateLimit" {
		t.Errorf("after sixty failures of the service: %s", got)
	}
}

// A phone is not told the names of the operator's inner hosts.
func TestPrivateHostsAreNotAnnounced(t *testing.T) {
	r := newRig(t, func(o *Options) {
		o.Allow = must(ParseAllow("a=relay.example.test,b=push.internal.example.test;private"))
	})
	if got := fmt.Sprint(dig(r.svc.SessionCapabilities()[jmap.CapPush], "pushHosts")); got != "[relay.example.test]" {
		t.Errorf("announced %s", got)
	}
}

func TestRotatingTheKeyIsNoticed(t *testing.T) {
	r := newRig(t)
	p := r.phone()
	p.subscribed(r.endpoint("one"))
	before := r.svc.ApplicationServerKey()
	n, err := RotateKey(t.Context(), r.st, r.keyring)
	if err != nil || n != 1 {
		t.Fatalf("destroyed %d, %v", n, err)
	}
	if err := r.svc.refresh(t.Context()); err != nil {
		t.Fatal(err)
	}
	after := r.svc.ApplicationServerKey()
	if after == before || len(p.states()) != 0 || r.svc.Wanted(r.account.ID) {
		t.Error("the rotation left something behind")
	}
	if got := dig(r.svc.SessionCapabilities()[jmap.CapWebPushVAPID], "applicationServerKey"); got != after {
		t.Errorf("announced key %v, want %s", got, after)
	}
	if r.svc = r.service(); r.svc.ApplicationServerKey() != after {
		t.Error("a restart made another key")
	}
}

// "muuctl key rotate" moves what push keeps sealed, or the old master key could
// never be dropped.
func TestResealMovesToThePrimaryKey(t *testing.T) {
	r := newRig(t)
	r.phone().subscribed(r.endpoint("one"))
	newKey := func(id crypto.KeyID) crypto.Key {
		material, err := crypto.GenerateKey()
		if err != nil {
			t.Fatal(err)
		}
		key, err := crypto.NewKey(id, material)
		if err != nil {
			t.Fatal(err)
		}
		return key
	}
	// The rig's ring cannot be taken apart, so the values first go to one whose
	// key this test holds.
	first, second := newKey(1), newKey(2)
	old, _ := crypto.NewKeyring(first)
	both, _ := crypto.NewKeyring(second, first)
	only, _ := crypto.NewKeyring(second)
	if err := r.st.ResealPush(t.Context(), func(kind, ref string, sealed []byte) ([]byte, error) {
		aad := vapidAAD(ref)
		if kind == "subscription" {
			aad = []byte("muu:push:subscription:" + ref)
		}
		plain, err := r.keyring.Open(sealed, aad)
		if err != nil {
			return nil, err
		}
		return old.Seal(plain, aad)
	}); err != nil {
		t.Fatal(err)
	}
	if n, err := Reseal(t.Context(), r.st, both, true); err != nil || n != 2 {
		t.Errorf("dry run: %d, %v", n, err)
	}
	if n, err := Reseal(t.Context(), r.st, both, false); err != nil || n != 2 {
		t.Errorf("reseal: %d, %v", n, err)
	}
	if n, err := Reseal(t.Context(), r.st, only, false); err != nil || n != 0 {
		t.Errorf("with the new key alone: %d, %v", n, err)
	}
	if _, err := Reseal(t.Context(), r.st, old, false); !errors.Is(err, crypto.ErrUnknownKey) {
		t.Errorf("with the old key alone: %v", err)
	}
}
