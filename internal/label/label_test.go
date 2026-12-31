package label

import (
	"encoding/json"
	"os"
	"testing"
)

type vectors struct {
	// Names are names and their keyword; Said is what the keyword says back.
	Names []struct{ Name, Keyword, Said string }
	// Keywords are keywords that Muu did not write, and what they say.
	Keywords []struct{ Keyword, Said string }
}

func load(t *testing.T) (v vectors) {
	t.Helper()
	raw, err := os.ReadFile("../../packages/core/src/mail/labelVectors.json")
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	if len(v.Names) < 20 || len(v.Keywords) < 5 {
		t.Fatalf("%d names and %d keywords: the vectors are not being read", len(v.Names), len(v.Keywords))
	}
	return v
}

// The clients read the same file (labels.test.ts).
func TestTheSharedVectors(t *testing.T) {
	v := load(t)
	for _, one := range v.Names {
		if got := Keyword(one.Name); got != one.Keyword {
			t.Errorf("%q is %q, want %q", one.Name, got, one.Keyword)
		}
		if !Valid(one.Keyword) {
			t.Errorf("%q cannot be a keyword", one.Keyword)
		}
		said, ok := Name(one.Keyword)
		if !ok || said != one.Said {
			t.Errorf("%q says %q, want %q", one.Keyword, said, one.Said)
		}
		if got := Keyword(said); got != one.Keyword {
			t.Errorf("%q, back and forth, is %q", one.Keyword, got)
		}
	}
	for _, one := range v.Keywords {
		if said, _ := Name(one.Keyword); said != one.Said {
			t.Errorf("%q says %q, want %q", one.Keyword, said, one.Said)
		}
	}
	for _, no := range []string{"", "$seen", "$label:", "label:x", "$labe"} {
		if said, ok := Name(no); ok {
			t.Errorf("%q is a label named %q", no, said)
		}
	}
}

// Any name has a keyword that IMAP takes, and one that says it back.
func FuzzKeyword(f *testing.F) {
	for _, seed := range []string{"Facturación", "^c3", "^^20", "a^\xff", "İΣ", " \u0085x", "e\u0301", "^c^20"} {
		f.Add(seed)
	}
	f.Fuzz(func(t *testing.T, name string) {
		keyword := Keyword(name)
		said, ok := Name(keyword)
		if keyword == Prefix {
			return
		}
		if again := Keyword(said); !ok || again != keyword {
			t.Errorf("%q is %q, says %q, and that is %q", name, keyword, said, again)
		}
		for i := range len(keyword) {
			if !Atom(keyword[i]) {
				t.Errorf("%q is %q, with a character that is not of an atom", name, keyword)
			}
		}
	})
}
