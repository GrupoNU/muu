package main

import (
	"bytes"
	"fmt"
	"io"
	"unicode"
	"unicode/utf16"
)

// visibleJSON escapes what slog's JSON handler lets through and a terminal can
// obey or be deceived by: DEL, the 8-bit controls (U+009B starts a sequence as
// ESC [ does) and the marks that turn text around. A Message-ID, a folder or a
// file name in the log was written by somebody else, and the log is read in a
// terminal. The text handler already does it.
//
// Outside of a string JSON is plain ASCII, so an escape always falls inside one.
type visibleJSON struct{ w io.Writer }

func (v visibleJSON) Write(p []byte) (int, error) {
	hidden := func(r rune) bool { return r >= 0x7f && !unicode.IsPrint(r) }
	if bytes.IndexFunc(p, hidden) < 0 {
		return v.w.Write(p)
	}
	var out bytes.Buffer
	for _, r := range string(p) {
		switch {
		case !hidden(r):
			out.WriteRune(r)
		case r > 0xffff:
			hi, lo := utf16.EncodeRune(r)
			fmt.Fprintf(&out, `\u%04x\u%04x`, hi, lo)
		default:
			fmt.Fprintf(&out, `\u%04x`, r)
		}
	}
	if _, err := v.w.Write(out.Bytes()); err != nil {
		return 0, err
	}
	return len(p), nil
}
