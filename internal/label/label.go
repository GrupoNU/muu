// Package label turns the name of a label into the keyword that messages carry, and
// back. packages/core/src/mail/labels.ts does the same for the clients, and
// labelVectors.json there holds the two to one answer.
//
// # Why a name is not written as it is
//
// A keyword is an IMAP atom: no spaces, none of ( ) { ] % * " \, and nothing outside
// ASCII (RFC 3501 §9, RFC 8621 §4.1.1). Dovecot refuses "$label:Facturación" with BAD,
// its Sieve drops it without a word, and "$label:Clientes nuevos" becomes two keywords.
//
// # How
//
// The name is normalized (NFC) and folded to lower case, because a keyword has no
// capitals. What cannot be in an atom is written as its UTF-8 bytes, each as "^" and two
// hexadecimal digits: "$label:facturaci^c3^b3n". A name that already was a keyword stays
// as it was, in lower case.
//
//   - Hexadecimal, because it means the same in capitals: modified UTF-7, which IMAP has
//     for folders, does not, and Dovecot and Muu take keywords without regard to them.
//   - "^", because it is legal in the three grammars, is no separator of ours (":" and
//     "/"), and hardly anybody writes it in a name: names with "=", "#", "+" or "&"
//     before two digits exist ("T=20"), and would have changed. RFC 6868 chose it for the
//     parameters of iCalendar and vCard for that same reason. That a byte is a character
//     and two digits is what quoted-printable does (RFC 2045 §6.7).
//   - "^" itself is escaped only before two hexadecimal digits, where it would be read
//     as an escape. Nothing else has to change.
package label

import (
	"strings"
	"unicode"
	"unicode/utf8"

	"golang.org/x/text/unicode/norm"
)

const (
	// Prefix marks a keyword as a label of the user.
	Prefix = "$label:"
	// MaxKeyword is the longest keyword that Dovecot keeps (mail_max_keyword_length).
	// Setting a longer one fails, and a Sieve script that adds one adds none of the rest.
	MaxKeyword = 50
)

// Keyword is the one that the messages with a label of this name carry.
func Keyword(name string) string {
	name = strings.TrimFunc(strings.ToValidUTF8(name, "\uFFFD"), blank)
	// Each character alone, whatever is around it: a sigma at the end of a word is the same
	// letter. The lower case of "İ" is two characters, which strings.Map cannot write.
	name = strings.ReplaceAll(norm.NFC.String(name), "İ", "i\u0307")
	name = norm.NFC.String(strings.Map(unicode.ToLower, name))
	const digits = "0123456789abcdef"
	var b strings.Builder
	b.WriteString(Prefix)
	for i := range len(name) {
		c := name[i]
		if Atom(c) && (c != '^' || !escapeAt(name, i)) {
			b.WriteByte(c)
			continue
		}
		b.Write([]byte{'^', digits[c>>4], digits[c&15]})
	}
	return b.String()
}

// Name is what a keyword says to a person: the name in lower case, which is all it
// keeps. ok is false for what is not a label.
func Name(keyword string) (name string, ok bool) {
	if len(keyword) <= len(Prefix) || !strings.EqualFold(keyword[:len(Prefix)], Prefix) {
		return "", false
	}
	rest := keyword[len(Prefix):]
	var b strings.Builder
	for i := 0; i < len(rest); {
		var run []byte
		end := i
		for ; escapeAt(rest, end); end += 3 {
			run = append(run, unhex(rest[end+1])<<4|unhex(rest[end+2]))
		}
		switch {
		case end == i:
			b.WriteByte(rest[i])
			end++
		case utf8.Valid(run):
			b.Write(run)
		default:
			// Not ours: it is said as it is.
			b.WriteString(rest[i:end])
		}
		i = end
	}
	return b.String(), true
}

// Escaped reports whether a name cannot be written as it is: written so, as Muu did
// once, no message ever got the label.
func Escaped(name string) bool {
	return Keyword(name) != strings.ToLower(Prefix+name) || len(Keyword(name)) > MaxKeyword
}

// Valid reports whether something can be a keyword (RFC 8621 §4.1.1): 1 to 255
// characters of an IMAP atom.
func Valid(keyword string) bool {
	if keyword == "" || len(keyword) > 255 {
		return false
	}
	for i := range len(keyword) {
		if !Atom(keyword[i]) {
			return false
		}
	}
	return true
}

// Atom reports whether a byte can be in a keyword.
func Atom(c byte) bool {
	return c > ' ' && c < 0x7f && !strings.ContainsRune(`(){]%*"\`, rune(c))
}

func escapeAt(s string, i int) bool {
	return i+2 < len(s) && s[i] == '^' && isHex(s[i+1]) && isHex(s[i+2])
}

func isHex(c byte) bool {
	return '0' <= c && c <= '9' || 'a' <= c && c <= 'f' || 'A' <= c && c <= 'F'
}

func unhex(c byte) byte {
	switch {
	case c >= 'a':
		return c - 'a' + 10
	case c >= 'A':
		return c - 'A' + 10
	}
	return c - '0'
}

// blank is what String.prototype.trim takes off in JavaScript.
func blank(r rune) bool { return r == '\uFEFF' || r != '\u0085' && unicode.IsSpace(r) }
