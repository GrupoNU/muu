package relay

import (
	"context"
	"crypto/subtle"
	"net"
	"net/http"
	"slices"

	"github.com/GrupoNU/muu/internal/metrics"
	"github.com/GrupoNU/muu/internal/version"
)

// collect registers the gauges that are read when they are scraped.
func (s *Server) collect() {
	r := s.events.registry
	r.Gauge("relay_revocations", "Revoked registrations whose endpoint has not expired yet.").
		SetCollector(func() []metrics.Sample {
			return []metrics.Sample{{Value: float64(s.opts.Revocations.count())}}
		})
	r.Gauge("relay_provider_token_age_seconds",
		"Age of the relay's own token for a platform. Absent until it has one.").
		SetCollector(func() []metrics.Sample {
			var samples []metrics.Sample
			for platform, provider := range s.opts.Providers {
				if age, ok := provider.TokenAge(platform); ok {
					samples = append(samples, metrics.Sample{
						Labels: metrics.Labels{"provider": string(platform)}, Value: age.Seconds(),
					})
				}
			}
			slices.SortFunc(samples, func(a, b metrics.Sample) int {
				if a.Labels["provider"] < b.Labels["provider"] {
					return -1
				}
				return 1
			})
			return samples
		})
	if s.sunset != "" {
		r.Gauge("relay_sunset_timestamp_seconds", "Announced retirement date of this relay.").
			Set(nil, float64(s.opts.Sunset.Unix()))
	}
	build := version.Get()
	r.Gauge("relay_build_info", "The running version. Always 1.").
		Set(metrics.Labels{"version": build.Version, "commit": build.Commit, "go": build.Go}, 1)
}

// ServeMetrics answers GET /metrics on ln until ctx ends, to whoever presents
// token as a bearer token.
//
// It is a separate listener because the proxy must have no way to reach it: how
// many notifications each platform took, and when, is the operator's business.
func (s *Server) ServeMetrics(ctx context.Context, ln net.Listener, token string) error {
	want := []byte("Bearer " + token)
	return s.serveHTTP(ctx, ln, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		switch {
		case r.URL.Path != "/metrics":
			w.WriteHeader(http.StatusNotFound)
		case subtle.ConstantTimeCompare([]byte(r.Header.Get("Authorization")), want) != 1:
			w.Header().Set("WWW-Authenticate", `Bearer realm="muu-relay-metrics"`)
			w.WriteHeader(http.StatusUnauthorized)
		default:
			w.Header().Set("Content-Type", metrics.ContentType)
			_ = s.events.registry.Write(w) // the scraper went away
		}
	}))
}
