package authn

import (
	"context"
	"errors"
	"testing"
	"time"
)

func TestStanding(t *testing.T) {
	t.Parallel()
	good := row(t, 9, bcryptHash(t, theAppPassword), allThree)
	fx := newFixture(t, good)
	fx.mc.marker = "2026-01-02 03:04:05"
	ask := func(id int64) Standing { return fx.c.Standing(context.Background(), subject, id) }
	if got := ask(9); got != (Standing{"2026-01-02 03:04:05", true, AppPasswordHolds}) {
		t.Errorf("%+v", got)
	}
	// Kept for five minutes, whatever happens meanwhile.
	fx.mc.set()
	fx.mc.marker = "2026-02-02 03:04:05"
	fx.clk.Advance(5*time.Minute - time.Second)
	if got := ask(9); got.PasswordMarker != "2026-01-02 03:04:05" || got.AppPassword != AppPasswordHolds {
		t.Errorf("within five minutes: %+v", got)
	}
	fx.clk.Advance(time.Second)
	if got := ask(9); got != (Standing{"2026-02-02 03:04:05", true, AppPasswordGone}) {
		t.Errorf("after them: %+v", got)
	}
	if got := ask(0); got.AppPassword != AppPasswordUnknown || !got.MarkerKnown {
		t.Errorf("a session of the mailbox password: %+v", got)
	}
}

func TestStandingWhenMailcowIsDown(t *testing.T) {
	t.Parallel()
	good := row(t, 9, bcryptHash(t, theAppPassword), allThree)
	fx := newFixture(t, good)
	fx.mc.fail(errors.New("down"))
	fx.mc.markerErr = errors.New("down")
	ask := func() Standing { return fx.c.Standing(context.Background(), subject, 9) }
	if got := ask(); got != (Standing{}) {
		t.Errorf("%+v", got)
	}
	asked := fx.mc.lists
	ask()
	if fx.mc.lists != asked {
		t.Error("asked again at once: every refresh would wait for it")
	}
	fx.mc.fail(nil)
	fx.mc.markerErr = nil
	fx.clk.Advance(time.Minute)
	if got := ask(); got.AppPassword != AppPasswordHolds || !got.MarkerKnown {
		t.Errorf("a minute later: %+v", got)
	}
}
