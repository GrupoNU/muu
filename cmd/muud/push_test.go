package main

import (
	"bytes"
	"go/ast"
	"go/parser"
	"go/token"
	"log/slog"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/GrupoNU/muu/internal/config"
	"github.com/GrupoNU/muu/internal/crypto"
	"github.com/GrupoNU/muu/internal/jmap"
	"github.com/GrupoNU/muu/internal/metrics"
	"github.com/GrupoNU/muu/internal/push"
	"github.com/GrupoNU/muu/internal/session"
	"github.com/GrupoNU/muu/internal/store"
	syncengine "github.com/GrupoNU/muu/internal/sync"
)

func pushConfig(t *testing.T, dsn string) config.Config {
	t.Helper()
	material, err := crypto.GenerateKey()
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv(crypto.EnvMasterKeyFile, "")
	t.Setenv(crypto.EnvMasterKey, crypto.EncodeKey(material))
	return config.Config{DatabaseURL: dsn,
		Sync: config.SyncConfig{Enabled: true, WatcherEnabled: true, BlobRoot: t.TempDir()},
		JMAP: config.JMAPConfig{OAuth: config.OAuthConfig{DevicesPerAccount: 1}},
		Push: config.PushConfig{Enabled: true, Allow: "test=relay.example.test;private", Content: config.PushContentSummary,
			AlertTTL: time.Hour, SilentTTL: time.Hour, SilentInterval: time.Minute, CatchUpMaxAge: time.Hour, FreshWindow: time.Minute, BulkThreshold: 20, SendTimeout: time.Second, DeadAfter: time.Hour, Workers: 1}}
}

func exposition(t *testing.T, m *metrics.Metrics) string {
	t.Helper()
	var b bytes.Buffer
	if err := m.Registry().Write(&b); err != nil {
		t.Fatal(err)
	}
	return b.String()
}

// Off is what the daemon was before push: nothing logged, exported, asked or
// answered.
func TestPushOffIsNothing(t *testing.T) {
	var log bytes.Buffer
	m := metrics.New()
	before := exposition(t, m)
	comp, err := startPush(t.Context(), config.Config{DatabaseURL: "not even read"}, slog.New(slog.NewTextHandler(&log, nil)), m)
	if err != nil || comp != nil {
		t.Fatalf("startPush = %v, %v", comp, err)
	}
	if _, nop := comp.hook().(session.NopRevocationHook); !nop || comp.arrivals() != nil || comp.advertiser() != nil {
		t.Error("push off is not the null implementation")
	}
	if _, nop := comp.notices().(session.NopNoticeSink); !nop || comp.mailReturned() != nil || comp.sendFailed() != nil {
		t.Error("push off is not the null implementation of the notices")
	}
	comp.start(nil)
	comp.register(nil, jmap.Limits{})
	comp.shutdown(t.Context())
	if log.Len() > 0 || exposition(t, m) != before {
		t.Errorf("push off leaves a trace: %s", log.String())
	}
}

// Push that cannot start does not take the mail with it.
func TestPushThatFailsToStartIsPushOff(t *testing.T) {
	var log bytes.Buffer
	logger := slog.New(slog.NewTextHandler(&log, nil))
	comp, err := startPush(t.Context(), pushConfig(t, "postgres://nobody@127.0.0.1:1/none?sslmode=disable&connect_timeout=1"), logger, metrics.New())
	if err != nil || comp != nil || !strings.Contains(log.String(), "goes on without it") {
		t.Errorf("startPush = %v, %v; log: %s", comp, err, log.String())
	}
	cfg := pushConfig(t, "")
	cfg.Push.Allow = "nonsense"
	if _, err := startPush(t.Context(), cfg, logger, nil); err == nil {
		t.Error("a wrong setting was accepted")
	}
}

func TestPushStarts(t *testing.T) {
	dsn := os.Getenv("MUU_TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("MUU_TEST_DATABASE_URL is not set")
	}
	var log bytes.Buffer
	logger := slog.New(slog.NewTextHandler(&log, nil))
	cfg := pushConfig(t, dsn)
	if err := migrateOnStart(t.Context(), config.Config{DatabaseURL: dsn, MigrateOnStart: true}, logger); err != nil {
		t.Fatal(err)
	}
	// Another test may have left a key sealed with a master key of its own.
	st, err := store.Open(t.Context(), store.Config{DSN: dsn})
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	if _, err := st.Pool().Exec(t.Context(), `TRUNCATE push_vapid_keys CASCADE`); err != nil {
		t.Fatal(err)
	}
	m := metrics.New()
	comp, err := startPush(t.Context(), cfg, logger, m)
	if err != nil || comp == nil {
		t.Fatalf("startPush = %v, %v; log: %s", comp, err, log.String())
	}
	broker := syncengine.NewBroker()
	comp.start(broker)
	// P-17: the browser keeps its four streams.
	for range 4 {
		_, cancel := broker.StateEvents(-1)
		defer cancel()
	}
	if n := broker.Subscribers(-1); n != 4 {
		t.Errorf("with push on, four tabs count as %d", n)
	}
	if comp.advertiser().ApplicationServerKey() == "" || comp.arrivals().Wanted(-1) ||
		comp.clockGuard() == nil || comp.notices() == nil || comp.mailReturned() == nil || comp.sendFailed() == nil {
		t.Error("the service is not ready")
	}
	if !strings.Contains(log.String(), "relay.example.test") {
		t.Errorf("the log does not say whom muud may connect to: %s", log.String())
	}
	exported := exposition(t, m)
	for _, want := range []string{"muu_push_candidate_errors_total 0", "muu_push_pending 0", "muu_push_oldest_pending_seconds 0",
		`muu_push_origin_breaker_open{service="test"} 0`, `muu_push_sent_total{class="visible",result="auth",service="test"} 0`} {
		if !strings.Contains(exported, want) {
			t.Errorf("%q is not exported", want)
		}
	}
	comp.shutdown(t.Context())
}

// The seams in main.go, sync.go and jmap.go, which nothing else in this package
// would miss.
func TestPushIsWired(t *testing.T) {
	t.Parallel()
	if config.PushContentSummary != push.ContentSummary || config.PushContentNone != push.ContentNone {
		t.Error("the content policies are written differently in config and in push")
	}
	found := map[string]bool{}
	for _, name := range []string{"main.go", "sync.go", "jmap.go", "push.go"} {
		file, err := parser.ParseFile(token.NewFileSet(), name, nil, 0)
		if err != nil {
			t.Fatal(err)
		}
		ast.Inspect(file, func(n ast.Node) bool {
			switch n := n.(type) {
			case *ast.KeyValueExpr:
				if k, ok := n.Key.(*ast.Ident); ok && (k.Name == "Arrivals" || k.Name == "Push" || k.Name == "Returned" || k.Name == "ClockDoubtful") {
					found[k.Name] = true
				}
			case *ast.SelectorExpr:
				if x, ok := n.X.(*ast.Ident); ok && x.Name == "pushComp" {
					found[n.Sel.Name] = true
				}
			}
			return true
		})
	}
	for _, want := range []string{"Arrivals", "Push", "Returned", "ClockDoubtful", "arrivals", "mailReturned", "sendFailed", "clockGuard", "hook", "advertiser", "register", "start", "shutdown"} {
		if !found[want] {
			t.Errorf("%s is not wired", want)
		}
	}
}
