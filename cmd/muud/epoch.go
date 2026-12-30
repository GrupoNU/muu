package main

import (
	"context"
	"fmt"
	"log/slog"

	"github.com/GrupoNU/muu/internal/config"
	"github.com/GrupoNU/muu/internal/epoch"
	"github.com/GrupoNU/muu/internal/store"
)

// startEpochGuard checks that the store is the one it was (internal/epoch), and
// goes on checking until ctx ends or the function it returns is called.
//
// It has connections of its own, two and only for this: the ones of the
// components are opened after it.
func startEpochGuard(ctx context.Context, cfg config.Config, logger *slog.Logger) (func(), error) {
	if !cfg.Sync.Enabled && !cfg.JMAP.Enabled {
		return func() {}, nil // nothing here speaks of ids
	}
	st, err := store.Open(ctx, store.Config{DSN: cfg.DatabaseURL, ApplicationName: "muud", MaxConns: 1, AnalyticMaxConns: 1})
	if err != nil {
		return nil, fmt.Errorf("opening the store to check its epoch: %w", err)
	}
	guard := epoch.New(st, cfg.Sync.BlobRoot, logger)
	if err := guard.Check(ctx); err != nil {
		st.Close()
		return nil, fmt.Errorf("checking the epoch of the store: %w", err)
	}
	ctx, stop := context.WithCancel(ctx)
	done := make(chan struct{})
	go func() {
		defer close(done)
		defer st.Close()
		guard.Run(ctx)
	}()
	return func() { stop(); <-done }, nil
}
