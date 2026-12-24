package oauth

import (
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"

	"golang.org/x/text/unicode/norm"
)

// Who an app is cannot be known here. A registration proves nothing, and
// neither does the scheme of a redirect: on Android and on iOS any app can
// declare any private-use scheme, so one made to deceive would declare ours. An
// address that the system itself verifies (App Links, Universal Links) would be
// proof, and the profile does not allow it (§4.2).
//
// So nothing here ever says that an app IS Muu's. What the scheme decides is
// only how much warning goes with it: an app with our scheme "introduces itself
// as Muu", and any other is one this mail service does not know.

// ownSchemes are the redirect schemes of Muu's app, and nothing in a deployment
// can add to them. Empty until the app has its final identifier (spec D-S1).
var ownSchemes = []string{}

// OwnSchemes returns the compiled-in list.
func OwnSchemes() []string { return slices.Clone(ownSchemes) }

// OwnName is the name only an app with one of OwnSchemes may go by.
const OwnName = "Muu"

// MaxNameRunes is how much of an app's or a device's name is kept: enough for a
// name, not for a sentence.
const MaxNameRunes = 30

// CleanName is CleanText for a name a stranger chose, which will stand inside a
// sentence of ours: letters, digits, spaces and a few signs that names have,
// but no quotation mark to close ours with and no full stop to begin another.
func CleanName(s string) string {
	s = strings.Map(func(r rune) rune {
		switch {
		case r == '\u2019' || r == '\u2018' || r == '`':
			// The apostrophe phones put in "Ana’s iPhone".
			return '\''
		case unicode.IsLetter(r), unicode.IsMark(r), unicode.IsDigit(r), unicode.IsSpace(r),
			strings.ContainsRune("-_'()", r):
			return r
		}
		return -1
	}, s)
	return CleanText(s, MaxNameRunes)
}

// lookalikes are the letters of other alphabets that pass for Latin ones, and
// the digits people read as letters. Not all of Unicode's: the ones that serve
// to write a short name again.
var lookalikes = map[rune]rune{
	'а': 'a', 'в': 'b', 'с': 'c', 'ԁ': 'd', 'е': 'e', 'һ': 'h', 'і': 'i', 'ј': 'j', 'к': 'k', 'м': 'm', 'н': 'h',
	'о': 'o', 'р': 'p', 'ѕ': 's', 'т': 't', 'у': 'y', 'ц': 'u', 'х': 'x',
	'α': 'a', 'ε': 'e', 'ι': 'i', 'κ': 'k', 'μ': 'm', 'ν': 'v', 'ο': 'o', 'ρ': 'p', 'τ': 't', 'υ': 'u', 'χ': 'x',
	'ս': 'u', 'օ': 'o', 'ʋ': 'u', 'ᴜ': 'u', 'ᴍ': 'm', 'ɱ': 'm', 'ʊ': 'u', 'ı': 'i', 'ł': 'l', 'ø': 'o', 'đ': 'd',
	'0': 'o', '1': 'l', '3': 'e', '5': 's',
}

// words is a name as an eye in a hurry reads it: without case, accents or
// signs, in Latin letters.
func words(name string) []string {
	var b strings.Builder
	for _, r := range norm.NFKD.String(strings.ToLower(name)) {
		if to, ok := lookalikes[r]; ok {
			r = to
		}
		switch {
		case unicode.IsMark(r):
		case unicode.IsLetter(r), unicode.IsDigit(r):
			b.WriteRune(r)
		default:
			b.WriteByte(' ')
		}
	}
	return strings.Fields(strings.ReplaceAll(b.String(), "rn", "m"))
}

// squeeze drops repeated letters: "Muuu" and "Mu" read as "Muu".
func squeeze(s string) string {
	var last rune
	return strings.Map(func(r rune) rune {
		if r == last {
			return -1
		}
		last = r
		return r
	}, s)
}

// commonWords say what an app is for, not whose it is. A brand that is only one
// of them does not keep every app from using it.
var commonWords = []string{"mail", "email", "correo", "webmail", "inbox", "app"}

// NameTaken reports whether an app goes by a name of somebody else's: Muu's,
// unless it has our scheme, or that of one of the brands.
func NameTaken(name string, ownScheme bool, brands ...string) bool {
	if !ownScheme && Confusable(name, OwnName) {
		return true
	}
	return slices.ContainsFunc(brands, func(brand string) bool {
		// A host without a brand goes by Muu too.
		return Confusable(name, brand) && (!ownScheme || !Confusable(brand, OwnName))
	})
}

// minBrandLetters is the shortest name that is protected: one of two letters
// would keep half the apps there are from theirs.
const minBrandLetters = 3

// OneAlphabet reports whether a name is written in a single alphabet. A real
// one is; a "Muu" with one Cyrillic letter is not, and no list of lookalikes is
// complete. The East Asian ones, which are written together, count as one.
func OneAlphabet(name string) bool {
	seen := ""
	for _, r := range norm.NFKC.String(name) {
		if !unicode.IsLetter(r) {
			continue
		}
		script := scriptOf(r)
		if seen != "" && script != seen {
			return false
		}
		seen = script
	}
	return true
}

func scriptOf(r rune) string {
	if unicode.In(r, unicode.Han, unicode.Hiragana, unicode.Katakana, unicode.Hangul, unicode.Bopomofo) {
		return "East Asian"
	}
	if unicode.Is(unicode.Latin, r) {
		return "Latin"
	}
	for name, table := range unicode.Scripts {
		if name != "Common" && name != "Inherited" && unicode.Is(table, r) {
			return name
		}
	}
	// A letter of no script, such as the long vowel mark of Japanese.
	return "East Asian"
}

// Confusable reports whether a person could take name for own: the same
// letters, or own said in full inside it.
func Confusable(name, own string) bool {
	n, o := words(name), words(own)
	whole, target := strings.Join(n, ""), strings.Join(o, "")
	if utf8.RuneCountInString(target) < minBrandLetters {
		return false
	}
	if squeeze(whole) == squeeze(target) {
		return true
	}
	if len(o) == 1 && slices.Contains(commonWords, o[0]) {
		return false
	}
	for i := 0; i+len(o) <= len(n); i++ {
		if slices.EqualFunc(n[i:i+len(o)], o, func(a, b string) bool { return squeeze(a) == squeeze(b) }) {
			return true
		}
	}
	// Written together: "MuuMail". A shorter name than this turns up inside
	// words that have nothing to do with it; ours is the exception.
	return (len(target) >= 5 || own == OwnName) && strings.Contains(whole, target)
}
