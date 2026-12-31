package sieve

import (
	"context"
	"errors"
	"maps"
	"slices"
	"strings"
	"testing"
)

// watched is a connection to a store of scripts that others share, with something that
// happens before one of its steps, or instead of it, or after.
type watched struct {
	*memClient
	steps         []string
	before, after func(step int) error
}

func (w *watched) step(what string, do func() error) error {
	at := len(w.steps)
	w.steps = append(w.steps, what)
	if w.before != nil {
		if err := w.before(at); err != nil {
			return err
		}
	}
	if err := do(); err != nil {
		return err
	}
	if w.after != nil {
		return w.after(at)
	}
	return nil
}

func (w *watched) ListScripts(ctx context.Context) (out []ScriptInfo, err error) {
	err = w.step("list", func() error { out, err = w.memClient.ListScripts(ctx); return err })
	return out, err
}

func (w *watched) GetScript(ctx context.Context, name string) (out []byte, err error) {
	err = w.step("get "+name, func() error { out, err = w.memClient.GetScript(ctx, name); return err })
	return out, err
}

func (w *watched) CheckScript(ctx context.Context, content []byte) (string, error) {
	return "", w.step("check", func() error { _, err := w.memClient.CheckScript(ctx, content); return err })
}

func (w *watched) PutScript(ctx context.Context, name string, content []byte) (string, error) {
	return "", w.step("put "+name, func() error { _, err := w.memClient.PutScript(ctx, name, content); return err })
}

func (w *watched) SetActive(ctx context.Context, name string) error {
	return w.step("activate "+name, func() error { return w.memClient.SetActive(ctx, name) })
}

const labelsBackup = BackupPrefix + ManagedScriptName + "-labels"

// everything is a script with all that one can have, and the labels of an earlier Muu:
// filters, a forward, a vacation reply, and rules imported from another program.
func everything(t *testing.T) (earlier, corrected string) {
	t.Helper()
	model := fullModel()
	model.Rules = append(model.Rules, Rule{
		ID: "r6", Name: "pedidos", Type: RuleFilter, Enabled: true,
		Criteria: Criteria{From: []string{"shop@sender.example"}},
		Actions:  Actions{MarkRead: true, Labels: []string{"Órdenes", "Clients"}},
	})
	ImportForeign(model, "sogo", []byte("require [\"fileinto\"];\r\n# SOGo made this\r\nif header :contains \"subject\" \"x\" { fileinto \"X\"; }\r\n"))
	env := testEnv()
	now, err := Generate(model, env, nil)
	if err != nil {
		t.Fatal(err)
	}
	env.typedLabels = true
	then, err := Generate(model, env, nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, has := range []string{"vacation :days", "redirect :copy", "# SOGo made this", `"$label:Órdenes"`} {
		if !strings.Contains(string(then), has) {
			t.Fatalf("the script of the test has no %s", has)
		}
	}
	return string(then), string(now)
}

func holding(active string, scripts map[string]string) *memClient {
	c := newMemClient()
	for name, content := range scripts {
		c.scripts[name] = []byte(content)
	}
	c.active = active
	return c
}

func correct(t *testing.T, c Client, env GenerateEnv) (bool, error) {
	t.Helper()
	return NewManager(c, testLogger(t)).CorrectLabels(testCtx(t), env)
}

func said(c *memClient) map[string]string {
	out := map[string]string{}
	for name, content := range c.scripts {
		out[name] = string(content)
	}
	return out
}

// What an earlier Muu wrote is corrected once: nothing but the labels changes, it is
// still the active script, and the one before is beside it.
func TestCorrectLabelsChangesNothingElse(t *testing.T) {
	earlier, corrected := everything(t)
	c := holding(ManagedScriptName, map[string]string{ManagedScriptName: earlier, "sogo": "keep;\r\n", BackupPrefix + ManagedScriptName: "by hand"})
	w := &watched{memClient: c}
	if written, err := correct(t, w, testEnv()); !written || err != nil {
		t.Fatalf("written = %v, err = %v", written, err)
	}
	want := map[string]string{ManagedScriptName: corrected, labelsBackup: earlier, "sogo": "keep;\r\n", BackupPrefix + ManagedScriptName: "by hand"}
	if got := said(c); !maps.Equal(got, want) || c.active != ManagedScriptName {
		t.Errorf("active %q, scripts %q", c.active, got)
	}
	was, is := strings.Split(earlier, "\r\n"), strings.Split(corrected, "\r\n")
	if len(was) != len(is) {
		t.Fatalf("%d lines became %d", len(was), len(is))
	}
	changed := 0
	for i := range was {
		if was[i] == is[i] {
			continue
		}
		changed++
		if !strings.HasPrefix(was[i], "    addflag ") || !strings.HasPrefix(is[i], "    addflag ") {
			t.Errorf("line %d changed from %q to %q", i, was[i], is[i])
		}
	}
	if changed != 2 {
		t.Errorf("%d lines changed, want those of the two filters with labels", changed)
	}
	for _, step := range w.steps {
		if strings.HasPrefix(step, "activate") {
			t.Error("it activated a script, and the one that is active is the same")
		}
	}

	// A second run only reads.
	w = &watched{memClient: c}
	if written, err := correct(t, w, testEnv()); written || err != nil || !maps.Equal(said(c), want) {
		t.Errorf("the second run: written = %v, err = %v, scripts %q", written, err, said(c))
	}
	if !slices.Equal(w.steps, []string{"list", "get " + ManagedScriptName}) {
		t.Errorf("the second run did %q", w.steps)
	}
}

// What is not for muud to touch stays as it is, and nothing is stored beside it.
func TestCorrectLabelsLeavesTheRest(t *testing.T) {
	earlier, corrected := everything(t)
	unverified := testEnv()
	unverified.VerifiedForward = nil
	for name, one := range map[string]struct {
		active  string
		scripts map[string]string
		env     GenerateEnv
	}{
		"no script":                         {"", nil, testEnv()},
		"none active":                       {"", map[string]string{ManagedScriptName: earlier}, testEnv()},
		"another program's is active":       {"sogo", map[string]string{"sogo": "keep;\r\n", ManagedScriptName: earlier}, testEnv()},
		"edited by hand":                    {ManagedScriptName, map[string]string{ManagedScriptName: earlier + "discard;\r\n"}, testEnv()},
		"written by hand under our name":    {ManagedScriptName, map[string]string{ManagedScriptName: "keep;\r\n"}, testEnv()},
		"a forward is not verified anymore": {ManagedScriptName, map[string]string{ManagedScriptName: earlier}, unverified},
		"right already":                     {ManagedScriptName, map[string]string{ManagedScriptName: corrected}, testEnv()},
	} {
		c := holding(one.active, one.scripts)
		before := said(c)
		written, err := correct(t, c, one.env)
		if written || err != nil || c.active != one.active || !maps.Equal(said(c), before) {
			t.Errorf("%s: written = %v, err = %v, active %q, scripts %q", name, written, err, c.active, said(c))
		}
	}
}

// steps are those of a correction, in order; the last is the write.
var steps = []string{"list", "get muu", "check", "put " + labelsBackup, "list", "get muu", "put muu"}

// Refused or cut at any step, with the server having done it or not: the active script is
// the earlier one or the corrected one, whole, and the next run ends the work.
func TestCorrectLabelsCutAtEachStep(t *testing.T) {
	earlier, corrected := everything(t)
	cut := errors.New("the connection was cut")
	for at, step := range steps {
		for _, done := range []bool{false, true} {
			c := holding(ManagedScriptName, map[string]string{ManagedScriptName: earlier})
			w := &watched{memClient: c}
			fail := func(now int) error {
				if now == at {
					return cut
				}
				return nil
			}
			if done {
				w.after = fail
			} else {
				w.before = fail
			}
			written, err := correct(t, w, testEnv())
			if written || !errors.Is(err, cut) || w.steps[at] != step {
				t.Fatalf("cut at %q (done: %v): written = %v, err = %v, steps %q", step, done, written, err, w.steps)
			}
			now := string(c.scripts[ManagedScriptName])
			if c.active != ManagedScriptName || now != earlier && now != corrected || now == corrected && string(c.scripts[labelsBackup]) != earlier {
				t.Errorf("cut at %q (done: %v): active %q, scripts %q", step, done, c.active, said(c))
			}
			if _, err := correct(t, c, testEnv()); err != nil {
				t.Fatal(err)
			}
			if want := map[string]string{ManagedScriptName: corrected, labelsBackup: earlier}; c.active != ManagedScriptName || !maps.Equal(said(c), want) {
				t.Errorf("the run after a cut at %q (done: %v): active %q, scripts %q", step, done, c.active, said(c))
			}
		}
	}
}

// Somebody else at the same time, before any of its steps.
func TestCorrectLabelsWithSomebodyElse(t *testing.T) {
	earlier, corrected := everything(t)
	edited := earlier + "discard;\r\n"
	last := len(steps) - 1
	for at, step := range steps {
		run := func(other func(c *memClient)) (*memClient, bool) {
			c := holding(ManagedScriptName, map[string]string{ManagedScriptName: earlier})
			w := &watched{memClient: c, before: func(now int) error {
				if now == at {
					other(c)
				}
				return nil
			}}
			written, err := correct(t, w, testEnv())
			if err != nil {
				t.Fatalf("before %q: %v", step, err)
			}
			return c, written
		}

		// Another process of muud: whoever is first writes, and both say the same.
		c, _ := run(func(c *memClient) {
			if written, err := correct(t, c, testEnv()); !written || err != nil {
				t.Fatalf("the other process: written = %v, err = %v", written, err)
			}
		})
		if want := map[string]string{ManagedScriptName: corrected, labelsBackup: earlier}; c.active != ManagedScriptName || !maps.Equal(said(c), want) {
			t.Errorf("another process before %q: active %q, scripts %q", step, c.active, said(c))
		}

		// A person activates another script: theirs stays the active one, always. After
		// the second list ours is corrected all the same, where it does no harm.
		c, written := run(func(c *memClient) { c.scripts["mine"], c.active = []byte("keep;\r\n"), "mine" })
		if c.active != "mine" || string(c.scripts["mine"]) != "keep;\r\n" || written && at < last-1 {
			t.Errorf("another script activated before %q: written = %v, active %q", step, written, c.active)
		}

		// A person edits this one. Between the last look and the write there is nothing to
		// be done: ManageSieve has no write on a condition.
		if at == last {
			continue
		}
		c, written = run(func(c *memClient) { c.scripts[ManagedScriptName] = []byte(edited) })
		if written || c.active != ManagedScriptName || string(c.scripts[ManagedScriptName]) != edited {
			t.Errorf("edited before %q: written = %v, active %q, script\n%s", step, written, c.active, c.scripts[ManagedScriptName])
		}
	}
}
