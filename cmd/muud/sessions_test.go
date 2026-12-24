package main

import (
	"context"
	"go/ast"
	"go/parser"
	"go/token"
	"testing"
	"time"

	"github.com/GrupoNU/muu/internal/store"
)

// The server ends phones' sessions through the store it is given in jmap.go,
// and nothing else in this package would notice if it were not given one.
func TestServerIsGivenTheSessions(t *testing.T) {
	t.Parallel()
	file, err := parser.ParseFile(token.NewFileSet(), "jmap.go", nil, 0)
	if err != nil {
		t.Fatal(err)
	}
	given := false
	ast.Inspect(file, func(n ast.Node) bool {
		if kv, ok := n.(*ast.KeyValueExpr); ok {
			k, _ := kv.Key.(*ast.Ident)
			v, _ := kv.Value.(*ast.Ident)
			given = given || (k != nil && v != nil && k.Name == "Sessions" && v.Name == "st")
		}
		return true
	})
	if !given {
		t.Error("jmap.go does not give the server the sessions")
	}
}

// recordingSessions remembers what was revoked.
type recordingSessions struct {
	filter store.SessionFilter
	reason string
	wipe   bool
}

func (r *recordingSessions) RevokeSessions(_ context.Context, f store.SessionFilter, reason string, wipe bool, _ time.Time) (int64, error) {
	r.filter, r.reason, r.wipe = f, reason, wipe
	return 1, nil
}
