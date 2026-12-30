package main

import (
	"bytes"
	"database/sql"
	"log/slog"
	"os"
	"strings"
	"testing"

	"github.com/GrupoNU/muu/internal/crypto"
	"github.com/GrupoNU/muu/internal/store"
)

// An account that is added to a restored store before muud ran does not take an id
// that was given before.
func TestAddingAnAccountLooksAtTheEpochFirst(t *testing.T) {
	dsn := os.Getenv("MUU_TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("MUU_TEST_DATABASE_URL is not set")
	}
	db, err := sql.Open("pgx", dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()
	if err := store.Migrate(t.Context(), db); err != nil {
		t.Fatal(err)
	}
	material, err := crypto.GenerateKey()
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("MUU_DATABASE_URL", dsn)
	t.Setenv("MUU_BLOB_ROOT", t.TempDir())
	t.Setenv(crypto.EnvMasterKeyFile, "")
	t.Setenv(crypto.EnvMasterKey, crypto.EncodeKey(material))
	t.Setenv(envAccountPassword, "")

	epoch := func() (now string) {
		t.Helper()
		if err := db.QueryRowContext(t.Context(), `SELECT epoch FROM store_epoch`).Scan(&now); err != nil {
			t.Fatal(err)
		}
		return now
	}
	add := func() {
		t.Helper()
		e := &env{stdin: strings.NewReader("\n"), stdout: &bytes.Buffer{}, stderr: &bytes.Buffer{}, logger: slog.New(slog.DiscardHandler)}
		if err := accountAdd(t.Context(), e, []string{"-app-password", "new@example.test"}); err == nil || !strings.Contains(err.Error(), "no password") {
			t.Fatalf("it went on to %v", err)
		}
	}
	was := epoch()
	add()
	if now := epoch(); now != was {
		t.Errorf("without a reason the epoch went from %s to %s", was, now)
	}
	if _, err := db.ExecContext(t.Context(), `UPDATE store_epoch SET identity = 'of another database'`); err != nil {
		t.Fatal(err)
	}
	add()
	if now := epoch(); now == was {
		t.Error("the restored store keeps its epoch")
	}
}
