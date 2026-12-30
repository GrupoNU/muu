package mail_test

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/GrupoNU/muu/internal/jmap"
	"github.com/GrupoNU/muu/internal/jmap/mail"
	"github.com/GrupoNU/muu/internal/store"
)

// A DECLARED RESTRICTION: an email is submitted once.
//
// RFC 8621 §7: "An *EmailSubmission* object represents the submission of an Email
// for delivery to one or more recipients." Nothing there limits an email to one,
// and §7.5 names no error for a second. This server refuses it (migration 0020):
// of the submissions of one email, or of one Message-ID, one is waiting, being
// sent or sent. A second is a request that was repeated, and the same mail twice
// for whoever gets it.
//
// What a client loses is sending one email again, unchanged, to other people. It
// has to make another, with its own Message-ID.
//
// The error is alreadyExists: RFC 8620 §5.4, "The server forbids duplicates, and
// the record already exists in the target account. An "existingId" property of type
// "Id" MUST be included on the SetError object with the id of the existing record."
// That is written for /copy, and RFC 8621 uses it so in Email/copy (§4.7) and
// Email/import (§4.8). In a /set it is an extension of this server: RFC 8620 §5.3
// leaves other types to the description of each method, and §7.5 has none for this.
// A client that does not know it reads a create that was refused, which is right.
//
// Requires MUU_TEST_DATABASE_URL; skips cleanly without it.
func TestConformanceAnEmailIsSubmittedOnce(t *testing.T) {
	f := newFixture(t)
	submissions, err := mail.NewSubmissionAdapter(f.store, nil)
	if err != nil {
		t.Fatal(err)
	}
	f.deps.Submissions = submissions
	// Asked for by the registration. Nothing here changes an email.
	f.deps.Writer = struct{ mail.EmailWriter }{}
	raw := func(messageID string) []byte {
		return []byte(fmt.Sprintf("From: %s\r\nTo: dest@example.test\r\nSubject: once\r\nMessage-ID: <%s>\r\n"+
			"Date: Mon, 10 Aug 2026 10:00:00 +0000\r\n\r\nHello.\r\n", f.account.Email, messageID))
	}
	first := mail.EncodeEmailID(f.seedRaw(t, raw("once@example.test"), f.inbox, 1, store.FlagDraft, nil))
	// The same message, made again.
	copied := mail.EncodeEmailID(f.seedRaw(t, append(raw("once@example.test"), "Again.\r\n"...), f.inbox, 2, store.FlagDraft, nil))

	registry := jmap.NewRegistry()
	mail.RegisterSubmissionMethods(registry, f.deps)
	engine := jmap.NewEngine(registry, jmap.DefaultLimits(), []string{jmap.CapCore, jmap.CapMail, jmap.CapSubmission}, nil)
	call := func(method, args string) map[string]any {
		t.Helper()
		body := fmt.Sprintf(`{"using":["urn:ietf:params:jmap:core","urn:ietf:params:jmap:mail","urn:ietf:params:jmap:submission"],`+
			`"methodCalls":[[%q,%s,"c1"]]}`, method, args)
		resp, rerr := engine.Process(f.callerCtx(), []byte(body), "session-1")
		if rerr != nil {
			t.Fatalf("request-level error: %v", rerr)
		}
		inv := resp.MethodResponses[0]
		if inv.Name != method {
			t.Fatalf("%s: %s", inv.Name, inv.Args)
		}
		var out map[string]any
		if err := json.Unmarshal(inv.Args, &out); err != nil {
			t.Fatal(err)
		}
		return out
	}
	submit := func(emailID string) (created, refused map[string]any) {
		t.Helper()
		out := call("EmailSubmission/set", fmt.Sprintf(`{"accountId":%q,"create":{"s":{"identityId":%q,"emailId":%q}}}`,
			f.accountID(), "primary", emailID))
		if m, ok := out["created"].(map[string]any); ok {
			created, _ = m["s"].(map[string]any)
		}
		if m, ok := out["notCreated"].(map[string]any); ok {
			refused, _ = m["s"].(map[string]any)
		}
		return created, refused
	}

	created, refused := submit(first)
	if created == nil {
		t.Fatalf("the first submission was refused: %v", refused)
	}
	for name, emailID := range map[string]string{"the same email": first, "another with its Message-ID": copied} {
		_, refused := submit(emailID)
		if refused["type"] != "alreadyExists" {
			t.Fatalf("%s: %v, want alreadyExists", name, refused)
		}
		// §5.4: existingId is a MUST, and it is the id of a record.
		id, _ := refused["existingId"].(string)
		if id == "" || id != created["id"] {
			t.Errorf("%s: existingId = %q, want %v", name, id, created["id"])
		}
		got := call("EmailSubmission/get", fmt.Sprintf(`{"accountId":%q,"ids":[%q]}`, f.accountID(), id))
		if list, _ := got["list"].([]any); len(list) != 1 {
			t.Errorf("%s: existingId names no record: %v", name, got)
		}
		if desc, _ := refused["description"].(string); strings.TrimSpace(desc) == "" {
			t.Errorf("%s: the refusal does not say why", name)
		}
	}
	// What never left is no duplicate.
	call("EmailSubmission/set", fmt.Sprintf(`{"accountId":%q,"update":{%q:{"undoStatus":"canceled"}}}`, f.accountID(), created["id"]))
	if created, refused := submit(copied); created == nil {
		t.Errorf("after canceling the first: %v", refused)
	}
}

// TWO PROPERTIES OF OUR OWN: "scheduled" and "restored", under the triage capability.
//
// sendAt (RFC 8621 §7.1) is when the submission was or will be released. A retry
// releases it again, so it cannot tell a message that somebody gave a date from one
// whose first try found the server busy. RFC 8620 §1.8 is why it needs the
// capability: whoever did not opt in is served the object of the RFC, and nothing else.
//
// "restored" is of one that waits again after the store went back to a backup.
//
// Requires MUU_TEST_DATABASE_URL; skips cleanly without it.
func TestConformanceASubmissionSaysThatItHasADate(t *testing.T) {
	f := newFixture(t)
	submissions, err := mail.NewSubmissionAdapter(f.store, nil)
	if err != nil {
		t.Fatal(err)
	}
	f.deps.Submissions = submissions
	f.deps.Writer = struct{ mail.EmailWriter }{}
	registry := jmap.NewRegistry()
	mail.RegisterSubmissionMethods(registry, f.deps)
	engine := jmap.NewEngine(registry, jmap.DefaultLimits(),
		[]string{jmap.CapCore, jmap.CapMail, jmap.CapSubmission, jmap.CapTriage}, nil)
	call := func(vendor bool, method, args string) (string, map[string]any) {
		t.Helper()
		using := []string{jmap.CapCore, jmap.CapMail, jmap.CapSubmission}
		if vendor {
			using = append(using, jmap.CapTriage)
		}
		opted, _ := json.Marshal(using)
		resp, rerr := engine.Process(f.callerCtx(), []byte(fmt.Sprintf(`{"using":%s,"methodCalls":[[%q,%s,"c1"]]}`, opted, method, args)), "session-1")
		if rerr != nil {
			t.Fatalf("request-level error: %v", rerr)
		}
		var out map[string]any
		if err := json.Unmarshal(resp.MethodResponses[0].Args, &out); err != nil {
			t.Fatal(err)
		}
		return resp.MethodResponses[0].Name, out
	}

	later := time.Now().Add(20 * time.Minute)
	ids := map[string]string{}
	for i, name := range []string{"ordinary", "dated"} {
		raw := fmt.Sprintf("From: %s\r\nTo: dest@example.test\r\nSubject: x\r\nMessage-ID: <%s@example.test>\r\n"+
			"Date: Mon, 10 Aug 2026 10:00:00 +0000\r\n\r\nHello.\r\n", f.account.Email, name)
		email := mail.EncodeEmailID(f.seedRaw(t, []byte(raw), f.inbox, int64(i+1), store.FlagDraft, nil))
		when := ""
		if name == "dated" {
			when = fmt.Sprintf(`,"sendAt":%q`, time.Now().Add(time.Hour).UTC().Format(time.RFC3339))
		}
		_, out := call(false, "EmailSubmission/set", fmt.Sprintf(`{"accountId":%q,"create":{"s":{"identityId":"primary","emailId":%q%s}}}`,
			f.accountID(), email, when))
		created, _ := out["created"].(map[string]any)
		made, _ := created["s"].(map[string]any)
		id, _ := made["id"].(string)
		if id == "" {
			t.Fatalf("%s was refused: %v", name, out)
		}
		ids[id] = name
		// The server was busy: both are tried again in a while.
		row, err := mail.DecodeSubmissionID(id)
		if err != nil {
			t.Fatalf("not an id: %q", id)
		}
		if err := f.store.FailIntent(f.callerCtx(), row, "451 try later", &later); err != nil {
			t.Fatal(err)
		}
		if name == "dated" {
			if _, err := f.store.Pool().Exec(t.Context(), `UPDATE intents SET restored_at = now() WHERE id = $1`, row); err != nil {
				t.Fatal(err)
			}
		}
	}

	all := fmt.Sprintf(`{"accountId":%q,"ids":null}`, f.accountID())
	named := fmt.Sprintf(`{"accountId":%q,"ids":null,"properties":["id","scheduled","restored"]}`, f.accountID())
	for _, args := range []string{all, named} {
		_, out := call(true, "EmailSubmission/get", args)
		list, _ := out["list"].([]any)
		if len(list) != 2 {
			t.Fatalf("%s: %v", args, out)
		}
		for _, one := range list {
			obj, _ := one.(map[string]any)
			id, _ := obj["id"].(string)
			if want := ids[id] == "dated"; obj["scheduled"] != want {
				t.Errorf("%s: scheduled = %v, want %t", ids[id], obj["scheduled"], want)
			}
			if want := ids[id] == "dated"; obj["restored"] != want {
				t.Errorf("%s: restored = %v, want %t", ids[id], obj["restored"], want)
			}
		}
	}

	// Whoever did not ask for it is served the RFC.
	_, out := call(false, "EmailSubmission/get", all)
	list, _ := out["list"].([]any)
	if len(list) != 2 {
		t.Fatalf("%v", out)
	}
	for _, one := range list {
		obj, _ := one.(map[string]any)
		for _, ours := range []string{"scheduled", "restored"} {
			if v, there := obj[ours]; there {
				t.Errorf("%s is served to a client that did not opt in: %v", ours, v)
			}
		}
	}
	if name, out := call(false, "EmailSubmission/get", named); name != "error" || out["type"] != "invalidArguments" {
		t.Errorf("asked for by a client that did not opt in: %s %v, want invalidArguments", name, out)
	}
}
