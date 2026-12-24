package authn

import (
	"context"
	"errors"
	"slices"

	"github.com/GrupoNU/muu/internal/mailcow"
)

// ErrNotTold is returned by Holds when Mailcow did not say.
var ErrNotTold = errors.New("authn: Mailcow did not say whether the app password still holds")

// Holds reports whether an app password still exists, is active and carries
// everything Muu does on its behalf, asking the API now. A session tied to one
// ends with it (docs/specs/L2-device-sessions.md §5.19).
//
// False is only said of a list that proves it: one that shows the app password
// changed, or that lacks it while showing the one Muu itself uses. Anything else
// is ErrNotTold, or ErrBusy, and ends nothing.
func (c *Classifier) Holds(ctx context.Context, who Subject, appPasswordID int64) (bool, error) {
	rows, err := c.list(ctx, who.Mailbox)
	if err != nil {
		return false, errors.Join(ErrNotTold, err)
	}
	if i := slices.IndexFunc(rows, func(a mailcow.AppPassword) bool { return a.ID == appPasswordID }); i >= 0 {
		return sufficient(rows[i]), nil
	}
	own, err := c.ownCredential(ctx, who)
	if err != nil {
		return false, errors.Join(ErrNotTold, err)
	}
	leave, err := c.enter()
	if err != nil {
		return false, err
	}
	defer leave()
	if !c.shows(rows, who, own) {
		return false, ErrNotTold
	}
	return false, nil
}
