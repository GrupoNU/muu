package authn

import (
	"context"
	"errors"
	"testing"
)

func TestHolds(t *testing.T) {
	t.Parallel()
	hash := bcryptHash(t, theAppPassword)
	good := row(t, 9, hash, allThree)
	for name, tc := range map[string]struct {
		arrange func(*fixture)
		want    bool
		err     error
	}{
		"as it was":        {func(*fixture) {}, true, nil},
		"inactive":         {func(fx *fixture) { fx.mc.set(row(t, 9, hash, protocols{1, 1, 1, 0})) }, false, nil},
		"without a scope":  {func(fx *fixture) { fx.mc.set(row(t, 9, hash, protocols{1, 0, 1, 1})) }, false, nil},
		"deleted":          {func(fx *fixture) { fx.mc.set() }, false, nil},
		"an empty answer":  {func(fx *fixture) { fx.mc.lie() }, false, ErrNotTold},
		"a partial answer": {func(fx *fixture) { fx.mc.lie(row(t, 8, hash, allThree)) }, false, ErrNotTold},
		"no answer":        {func(fx *fixture) { fx.mc.fail(errors.New("down")) }, false, ErrNotTold},
		"Muu's own credential unknown": {func(fx *fixture) {
			fx.mc.set()
			fx.own.err = errors.New("down")
		}, false, ErrNotTold},
	} {
		fx := newFixture(t, good)
		tc.arrange(fx)
		if got, err := fx.c.Holds(context.Background(), subject, 9); got != tc.want || !errors.Is(err, tc.err) {
			t.Errorf("%s: %t %v, want %t %v", name, got, err, tc.want, tc.err)
		}
	}
}
