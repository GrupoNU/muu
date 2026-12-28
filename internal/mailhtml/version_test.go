package mailhtml

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"go/format"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

// policyDigest is of the code of this package, without its comments, and of the
// versions of what does the work: bluemonday and the HTML tokenizer.
const policyDigest = "21c8950346167fae"

// A phone keeps the bodies it was served, and asks for them again only when
// PolicyVersion changes. Nobody would remember that while tightening a rule, so
// this fails until somebody has thought about it.
func TestPolicyVersionFollowsThePolicy(t *testing.T) {
	h := sha256.New()
	files, err := filepath.Glob("*.go")
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range files {
		if strings.HasSuffix(name, "_test.go") {
			continue
		}
		fset := token.NewFileSet()
		file, err := parser.ParseFile(fset, name, nil, parser.SkipObjectResolution) // no ParseComments
		if err != nil {
			t.Fatal(err)
		}
		var code bytes.Buffer
		if err := format.Node(&code, fset, file); err != nil {
			t.Fatal(err)
		}
		// Blank lines are where comments were.
		h.Write(regexp.MustCompile(`\n\s*\n+`).ReplaceAll(code.Bytes(), []byte("\n")))
	}
	modules, err := os.ReadFile("../../go.mod")
	if err != nil {
		t.Fatal(err)
	}
	used := regexp.MustCompile(`(?m)^\s*(github\.com/microcosm-cc/bluemonday|golang\.org/x/net) v\S+`).FindAll(modules, -1)
	if len(used) != 2 {
		t.Fatalf("go.mod names %d of the two libraries: %s", len(used), used)
	}
	for _, line := range used {
		h.Write(bytes.TrimSpace(line))
	}
	if got := hex.EncodeToString(h.Sum(nil))[:16]; got != policyDigest {
		t.Errorf(`the HTML policy, or what it is built on, changed.

If Sanitize can answer something else for the same mail, raise PolicyVersion
(it is %q): phones that keep bodies will ask for them again. If it cannot, leave
it. Either way write the new digest here: %q`, PolicyVersion, got)
	}
}
