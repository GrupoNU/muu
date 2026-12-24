package oauth

import (
	"strings"
	"unicode"
)

// CleanText makes a string a stranger chose safe to print on one line: control
// characters and invisible formatting go (the bidirectional overrides among
// them, which could make a name read as something else), runs of space become
// one, and it is cut to maxRunes. It does not escape: whoever prints it does.
func CleanText(s string, maxRunes int) string {
	s = strings.ToValidUTF8(s, "")
	s = strings.Map(func(r rune) rune {
		switch {
		case unicode.IsSpace(r):
			return ' '
		case !unicode.IsGraphic(r), drawsNothing(r):
			// Not graphic: Cc, Cf (zero width, the bidirectional controls),
			// Co, Cs and Cn.
			return -1
		}
		return r
	}, s)
	s = strings.Join(strings.Fields(s), " ")
	if runes := []rune(s); len(runes) > maxRunes {
		s = strings.TrimSpace(string(runes[:maxRunes]))
	}
	return s
}

// drawsNothing are the characters Unicode counts as graphic that show nothing.
func drawsNothing(r rune) bool {
	switch r {
	case '\u034f', // combining grapheme joiner
		'\u115f', '\u1160', '\u3164', '\uffa0', // Hangul fillers
		'\u2800': // blank braille pattern
		return true
	}
	return unicode.Is(unicode.Variation_Selector, r)
}
