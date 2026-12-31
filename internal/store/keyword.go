package store

import "strings"

// FoldKeyword is the one spelling a keyword has in Muu.
//
// Keywords are case-insensitive for IMAP (RFC 3501 §2.3.2) and for JMAP, whose
// servers return them in lower case (RFC 8621 §4.1.1). Dovecot returns them as
// whoever used them first wrote them: a filter that says "$label:Clients" gives
// that. The array predicates of this package compare text, so everything that
// is stored or looked for goes through here.
func FoldKeyword(keyword string) string {
	return strings.ToLower(keyword)
}

// FoldKeywords folds a set of them, without the repeated ones. The order stays.
func FoldKeywords(keywords []string) []string {
	if len(keywords) == 0 {
		return nil
	}
	seen := make(map[string]bool, len(keywords))
	out := make([]string, 0, len(keywords))
	for _, k := range keywords {
		k = FoldKeyword(k)
		if !seen[k] {
			seen[k] = true
			out = append(out, k)
		}
	}
	return out
}
