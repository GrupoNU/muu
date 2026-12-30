package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/GrupoNU/muu/internal/config"
)

// The Message-ID of a draft that another client put in the mailbox is anything
// that client wrote.
func TestTheLogHoldsNothingATerminalObeys(t *testing.T) {
	const id = "a\"b\x1b[2J\n\u009b2J\x7f\u202eñ日\U000e0001@example.test"
	for _, format := range []string{"json", "text"} {
		path := filepath.Join(t.TempDir(), "log")
		f, err := os.Create(path)
		if err != nil {
			t.Fatal(err)
		}
		newLogger(config.Config{LogLevel: "info", LogFormat: format}, f).Info("x", "message_rfc_id", id, "all", []string{id})
		_ = f.Close()
		raw, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		line := strings.TrimSuffix(string(raw), "\n")
		if strings.ContainsAny(line, "\x1b\n\u009b\x7f\u202e\U000e0001") {
			t.Errorf("%s: %q", format, line)
		}
		if !strings.Contains(line, "ñ日") {
			t.Errorf("%s: what can be read is no longer readable: %s", format, line)
		}
		if format == "text" {
			continue
		}
		var back struct {
			ID string `json:"message_rfc_id"`
		}
		if err := json.Unmarshal(raw, &back); err != nil || back.ID != id {
			t.Errorf("it reads back as %q (%v)", back.ID, err)
		}
	}
}
