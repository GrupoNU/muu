package relay

import (
	"context"
	"errors"
	"log"
	"net"
	"net/http"
	"time"
)

const shutdownGrace = 15 * time.Second

// Serve answers on ln until ctx ends, then lets the deliveries in flight finish.
// It speaks plain HTTP: TLS belongs to the proxy in front.
func (s *Server) Serve(ctx context.Context, ln net.Listener) error {
	work, stop := context.WithCancel(context.WithoutCancel(ctx))
	swept := make(chan struct{})
	go func() {
		defer close(swept)
		s.Run(work)
	}()
	defer func() {
		stop()
		<-swept
	}()
	return s.serveHTTP(ctx, ln, s)
}

func (s *Server) serveHTTP(ctx context.Context, ln net.Listener, handler http.Handler) error {
	srv := &http.Server{
		Handler:           handler,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       10 * time.Second,
		WriteTimeout:      15 * time.Second,
		IdleTimeout:       2 * time.Minute,
		MaxHeaderBytes:    16 << 10,
		// net/http's own messages name the peer ("http: panic serving
		// 203.0.113.5:1234"), so they are counted and not repeated.
		ErrorLog: log.New(countingWriter{s}, "", 0),
	}
	failed := make(chan struct{})
	go func() {
		defer close(failed)
		_ = srv.Serve(ln) // always an error; which one does not change what follows
	}()
	select {
	case <-failed:
		// Its text would name the listening address.
		return errors.New("relay: the HTTP server stopped")
	case <-ctx.Done():
	}
	grace, cancel := context.WithTimeout(context.WithoutCancel(ctx), shutdownGrace)
	defer cancel()
	if err := srv.Shutdown(grace); err != nil {
		_ = srv.Close()
	}
	return nil
}

type countingWriter struct{ s *Server }

func (w countingWriter) Write(p []byte) (int, error) {
	w.s.events.count("http_server_error")
	return len(p), nil
}
