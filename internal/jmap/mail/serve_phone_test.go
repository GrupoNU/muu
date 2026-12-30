package mail_test

import (
	"context"
	"encoding/json"
	"io"
	"math/rand/v2"
	"net/http"
	"os"
	"strconv"
	"sync"
	"testing"
	"time"

	"github.com/GrupoNU/muu/internal/jmap"
	"github.com/GrupoNU/muu/internal/store"
)

// TestServeAPhone is the other half of mobile/src/store/sync.live.test.ts: the
// server's own methods over a real PostgreSQL, for the store of the phone app to
// follow while the writers of exact_changes_test.go write. It runs only when it is
// told where to listen, until the test of the phone says that it is done:
//
//	MUU_PHONE_LISTEN=:8099 go test -run TestServeAPhone -timeout 30m ./internal/jmap/mail
//
// It asks nobody for a password. It is not for a network where anybody else is.
func TestServeAPhone(t *testing.T) {
	listen := os.Getenv("MUU_PHONE_LISTEN")
	if listen == "" {
		t.Skip("MUU_PHONE_LISTEN is not set")
	}
	f := newFixture(t)
	f.seedShared(t)
	engine := newFollower(t, f).engine
	epoch := func(r *http.Request) string {
		id, err := f.store.EpochID(r.Context())
		if err != nil {
			t.Error(err)
		}
		return id
	}
	number := func(r *http.Request, name string) int {
		n, err := strconv.Atoi(r.URL.Query().Get(name))
		if err != nil {
			t.Errorf("%s: %v", name, err)
		}
		return n
	}
	answer := func(w http.ResponseWriter, body any) {
		w.Header().Set("Content-Type", "application/json")
		if err := json.NewEncoder(w).Encode(body); err != nil {
			t.Error(err)
		}
	}

	done := make(chan struct{})
	mux := http.NewServeMux()
	mux.HandleFunc("GET /.well-known/jmap", func(w http.ResponseWriter, r *http.Request) {
		now := epoch(r)
		answer(w, map[string]any{
			"capabilities": map[string]any{jmap.CapCore: jmap.DefaultLimits().CoreCapability(), jmap.CapSync: map[string]any{"epoch": now, "htmlPolicy": "1"}},
			"accounts":     map[string]any{f.accountID(): map[string]any{"name": "phone"}},
			"state":        now,
		})
	})
	mux.HandleFunc("POST /jmap/api", func(w http.ResponseWriter, r *http.Request) {
		body, err := io.ReadAll(r.Body)
		if err != nil {
			t.Error(err)
			return
		}
		response, rerr := engine.Process(f.callerCtx(), body, epoch(r))
		if rerr != nil {
			http.Error(w, rerr.Error(), http.StatusBadRequest)
			return
		}
		answer(w, response)
	})
	// So many steps by each of four writers, together.
	mux.HandleFunc("POST /write", func(_ http.ResponseWriter, r *http.Request) {
		var writing sync.WaitGroup
		seed, steps := number(r, "seed"), number(r, "steps")
		for i := range 4 {
			writing.Add(1)
			go func() {
				defer writing.Done()
				wr := &writer{f: f, rng: rand.New(rand.NewPCG(uint64(seed), uint64(i))), uid: int64(seed*10+i+1) * 1_000_000} //nolint:gosec // small counts of a test
				for range steps {
					if err := wr.step(f.ctx); err != nil && !expected(err) {
						t.Errorf("writer: %v", err)
					}
				}
			}()
		}
		writing.Wait()
	})
	mux.HandleFunc("POST /renew", func(_ http.ResponseWriter, r *http.Request) {
		if _, err := f.store.RenewEpoch(r.Context(), store.Renewal{Was: epoch(r)}); err != nil {
			t.Error(err)
		}
	})
	mux.HandleFunc("POST /done", func(http.ResponseWriter, *http.Request) { close(done) })

	server := &http.Server{Addr: listen, Handler: mux, ReadHeaderTimeout: 10 * time.Second}
	go func() {
		if err := server.ListenAndServe(); err != http.ErrServerClosed {
			t.Error(err)
		}
	}()
	<-done
	if err := server.Shutdown(context.Background()); err != nil {
		t.Error(err)
	}
}
