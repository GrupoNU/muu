// Package notice writes to a mailbox about a new device that can open it
// (docs/specs/L2-device-sessions.md §5.16).
//
// The message is put in the Inbox over IMAP, not sent: it does not leave the
// server, it cannot be lost to a spam filter, and it works in a mailbox that may
// only be read.
package notice

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"mime"
	"mime/quotedprintable"
	"net/mail"
	"strings"
	"time"
	"unicode"

	"github.com/GrupoNU/muu/internal/store"
)

// language is what a message says in one language.
type language struct {
	subject string
	// opening goes before the devices, each of which is a device line with its
	// name, app and date; more takes how many are not shown.
	opening, line, more string
	// closing says what to do. No address in it: whoever writes a message like this
	// one from outside has one to offer.
	closing string
	device  string // when it did not say its name
	app     string
	date    func(time.Time) string
}

var months = []string{"enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"}

var languages = map[string]language{
	"es": {
		subject: "Nuevo dispositivo con acceso a tu correo",
		opening: "Alguien entró a tu correo desde un dispositivo nuevo.\n\n",
		line:    "Dispositivo: %s\nApp: %s\nFecha: %s\n\n",
		more:    "Y %d más.\n\n",
		closing: "Si fuiste vos, no tenés que hacer nada.\n\n" +
			"Si no fuiste vos, entrá al webmail como siempre y abrí Configuración, Cuenta, Tus dispositivos: cerrá esa sesión, y después cambiá tu contraseña.\n\n" +
			"Los nombres los informa el dispositivo, y nadie los comprobó. Este mensaje no lleva enlaces: si uno parecido te trae uno, no lo abras.\n",
		device: "sin nombre", app: "sin nombre",
		date: func(t time.Time) string {
			return fmt.Sprintf("%d de %s de %d, %s UTC", t.Day(), months[t.Month()-1], t.Year(), t.Format("15:04"))
		},
	},
	"en": {
		subject: "A new device can open your mail",
		opening: "Somebody opened your mail on a new device.\n\n",
		line:    "Device: %s\nApp: %s\nDate: %s\n\n",
		more:    "And %d more.\n\n",
		closing: "If it was you, there is nothing to do.\n\n" +
			"If it was not you, open the webmail as you always do and go to Settings, Account, Your devices: sign that device out, and then change your password.\n\n" +
			"The names are what the device says, and nobody checked them. This message has no links: if one like it does, do not open them.\n",
		device: "unnamed", app: "unnamed",
		date: func(t time.Time) string { return t.Format("2 January 2006, 15:04 UTC") },
	},
}

// defaultLanguage is the web app's own.
const defaultLanguage = "es"

// maxShownName is how much of a name is shown.
const maxShownName = 40

// maxShownDevices is how many devices one message names.
const maxShownDevices = 10

// header is what a filter of the person's may recognize the message by. It proves
// nothing: a message from outside can carry it too.
const (
	headerName  = "X-Muu-Notice"
	headerValue = "new-device"
)

// message builds the notice about some sign-ins to one mailbox, in a language (""
// is not knowing which, and is written in all of them) and under a brand's name.
func message(owed []store.DeviceNotice, lang, brand string, now time.Time) []byte {
	last := owed[len(owed)-1]
	primary, _, _ := strings.Cut(strings.ToLower(lang), "-")
	in := []string{primary}
	if _, ok := languages[primary]; !ok {
		in = []string{defaultLanguage}
		if primary == "" {
			in = append(in, "en")
		}
	}
	var text []string
	for _, l := range in {
		w := languages[l]
		body := w.opening
		for _, n := range owed[:min(len(owed), maxShownDevices)] {
			body += fmt.Sprintf(w.line, shown(n.DeviceName, w.device), shown(n.ClientName, w.app), w.date(n.CreatedAt.UTC()))
		}
		if more := len(owed) - maxShownDevices; more > 0 {
			body += fmt.Sprintf(w.more, more)
		}
		text = append(text, body+w.closing)
	}

	var b bytes.Buffer
	for _, h := range [][2]string{
		{"From", (&mail.Address{Name: brand, Address: "no-reply@" + last.Host}).String()},
		{"To", (&mail.Address{Address: last.Email}).String()},
		{"Subject", mime.QEncoding.Encode("utf-8", languages[in[0]].subject)},
		{"Date", now.UTC().Format(time.RFC1123Z)},
		{"Message-ID", "<" + messageID(owed) + ">"},
		{"Auto-Submitted", "auto-generated"},
		{headerName, headerValue},
		{"MIME-Version", "1.0"},
		{"Content-Type", "text/plain; charset=utf-8"},
		{"Content-Transfer-Encoding", "quoted-printable"},
	} {
		b.WriteString(h[0] + ": " + h[1] + "\r\n")
	}
	b.WriteString("\r\n")
	q := quotedprintable.NewWriter(&b)
	// Neither fails on a buffer.
	_, _ = q.Write([]byte(strings.ReplaceAll(strings.Join(text, "\n-- \n\n"), "\n", "\r\n")))
	_ = q.Close()
	return b.Bytes()
}

// messageID is the same however often the message is tried, so that one that did
// arrive is recognized.
func messageID(owed []store.DeviceNotice) string {
	h := sha256.New()
	for _, n := range owed {
		h.Write([]byte(n.PublicID + "\n"))
	}
	return "new-device." + hex.EncodeToString(h.Sum(nil)[:16]) + "@" + owed[len(owed)-1].Host
}

// shown is a name as it may appear in a message people trust. Mail programs turn
// anything like an address into a link, and the one who chose this name may be the
// one the message warns about: what addresses are made of is left out.
func shown(name, none string) string {
	name = strings.Join(strings.Fields(strings.Map(func(r rune) rune {
		if unicode.IsLetter(r) || unicode.IsMark(r) || unicode.IsDigit(r) || strings.ContainsRune(" -_'()+", r) {
			return r
		}
		return ' '
	}, name)), " ")
	if r := []rune(name); len(r) > maxShownName {
		name = strings.TrimSpace(string(r[:maxShownName]))
	}
	if name == "" {
		return none
	}
	return name
}
