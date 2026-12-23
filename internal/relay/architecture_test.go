package relay

import (
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

// The relay must stay unable to know about mail (L2-push §10). The rule is an
// allow-list over everything it reaches inside this module, not a list of
// forbidden packages, so that a package added next year is refused until
// somebody decides otherwise. depguard says the same for the editor.

const modulePath = "github.com/GrupoNU/muu/"

var allowedInternal = map[string]bool{
	"internal/relay":   true,
	"internal/webpush": true,
	"internal/version": true,
	"internal/metrics": true, // the exporter; it imports only the standard library
}

// importViolations walks the module's packages reachable from roots and returns
// every import that is neither the standard library nor allowed.
func importViolations(t *testing.T, repo string, roots ...string) []string {
	t.Helper()
	var bad []string
	seen := map[string]bool{}
	for queue := roots; len(queue) > 0; queue = queue[1:] {
		dir := queue[0]
		if seen[dir] {
			continue
		}
		seen[dir] = true
		files, err := filepath.Glob(filepath.Join(repo, filepath.FromSlash(dir), "*.go"))
		if err != nil || len(files) == 0 {
			t.Fatalf("no Go files in %s (%v)", dir, err)
		}
		for _, file := range files {
			if strings.HasSuffix(file, "_test.go") {
				continue
			}
			f, err := parser.ParseFile(token.NewFileSet(), file, nil, parser.ImportsOnly)
			if err != nil {
				t.Fatal(err)
			}
			for _, spec := range f.Imports {
				path, err := strconv.Unquote(spec.Path.Value)
				if err != nil {
					t.Fatal(err)
				}
				first, _, _ := strings.Cut(path, "/")
				inside, ours := strings.CutPrefix(path, modulePath)
				switch {
				case ours && allowedInternal[inside]:
					queue = append(queue, inside)
				case ours || strings.Contains(first, "."):
					bad = append(bad, dir+" imports "+path)
				}
			}
		}
	}
	return bad
}

func TestRelayImportsNoMailCode(t *testing.T) {
	repo, err := filepath.Abs("../..")
	if err != nil {
		t.Fatal(err)
	}
	roots := []string{"internal/relay"}
	if _, err := os.Stat(filepath.Join(repo, "cmd", "muu-relay")); err == nil {
		roots = append(roots, "cmd/muu-relay")
	}
	if bad := importViolations(t, repo, roots...); len(bad) > 0 {
		t.Errorf("the relay reaches code it must not know about:\n  %s", strings.Join(bad, "\n  "))
	}
}

// TestRelayImportRuleFires proves the walk sees a violation: muud is one.
func TestRelayImportRuleFires(t *testing.T) {
	if len(importViolations(t, "../..", "cmd/muud")) == 0 {
		t.Fatal("the rule finds nothing wrong with muud importing the store")
	}
}
