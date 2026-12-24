package store_test

import (
	"context"
	"testing"

	"github.com/GrupoNU/muu/internal/store"
)

func TestHasAccountInDomain(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	acct, err := s.CreateAccount(ctx, store.Account{Email: "Ana@Sales.Discovery.example.test"})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _, _ = s.Pool().Exec(ctx, `DELETE FROM accounts WHERE id = $1`, acct.ID) })
	if err := s.SetAccountState(ctx, acct.ID, store.AccountDisabled); err != nil {
		t.Fatal(err)
	}
	for domain, want := range map[string]bool{
		"sales.discovery.example.test": true,
		// Neither a parent nor a tail is the domain.
		"discovery.example.test":         false,
		"ales.discovery.example.test":    false,
		"x.sales.discovery.example.test": false,
		"%":                              false,
		"":                               false,
	} {
		if got, err := s.HasAccountInDomain(ctx, domain); err != nil || got != want {
			t.Errorf("%q: %t %v, want %t", domain, got, err, want)
		}
	}
}
