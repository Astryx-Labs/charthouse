package agent

import (
	"fmt"
	"math"
	"net"
	"net/http"
	"strconv"
	"sync"
	"time"
)

// The agent's probe endpoints, for the kubelet only (health.ts):
//
//	GET /healthz   200 while the process is up (liveness)
//	GET /readyz    200 when the last report to the hub succeeded within READY_AFTER_INTERVALS ×
//	               REPORT_INTERVAL_SECONDS (default 3×), else 503
//
// Everything else is 404: there is no inbound control surface, nothing here reads or changes cluster state, and no
// response carries cluster data or tokens.

// Health tracks the last report the hub accepted.
type Health struct {
	mu     sync.Mutex
	window time.Duration
	last   *time.Time
}

// NewHealth is ready for `factor` intervals after each accepted report (factor < 1 counts as 1).
func NewHealth(interval time.Duration, factor float64) *Health {
	return &Health{window: time.Duration(float64(interval) * math.Max(1, factor))}
}

// Reported records a report the hub accepted.
func (h *Health) Reported(at time.Time) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.last = &at
}

// Ready reports readiness at now, and when the last report was accepted.
func (h *Health) Ready(now time.Time) (bool, *time.Time) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.last == nil {
		return false, nil
	}
	return now.Sub(*h.last) <= h.window, h.last
}

// Handler serves /healthz and /readyz.
func (h *Health) Handler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain;charset=utf-8")
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			w.WriteHeader(http.StatusMethodNotAllowed)
			fmt.Fprint(w, "method not allowed\n")
			return
		}
		switch r.URL.Path {
		case "/healthz":
			fmt.Fprint(w, "ok\n")
		case "/readyz":
			now := time.Now()
			ready, last := h.Ready(now)
			since := "no report accepted yet"
			if last != nil {
				since = fmt.Sprintf("last report accepted %d s ago", int64(jsRound(now.Sub(*last).Seconds())))
			}
			word := "not ready"
			if ready {
				word = "ready"
			} else {
				w.WriteHeader(http.StatusServiceUnavailable)
			}
			fmt.Fprintf(w, "%s: %s\n", word, since)
		default:
			w.WriteHeader(http.StatusNotFound)
			fmt.Fprint(w, "not found\n")
		}
	})
}

// StartHealthServer starts the probe server unless HEALTH_PORT is 0 (or not a port). HEALTH_HOST defaults to
// 0.0.0.0 (the kubelet probes the pod IP).
func StartHealthServer(h *Health, getenv func(string) string, log *Logger) (*http.Server, net.Addr, error) {
	portText := getenv("HEALTH_PORT")
	if portText == "" {
		portText = "8080"
	}
	port, err := strconv.Atoi(portText)
	if err != nil || port <= 0 || port > 65535 {
		return nil, nil, nil
	}
	host := getenv("HEALTH_HOST")
	if host == "" {
		host = "0.0.0.0"
	}
	ln, err := net.Listen("tcp", net.JoinHostPort(host, strconv.Itoa(port)))
	if err != nil {
		return nil, nil, err
	}
	srv := &http.Server{Handler: h.Handler(), ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 10 * time.Second, WriteTimeout: 10 * time.Second, MaxHeaderBytes: 8 << 10}
	go func() { _ = srv.Serve(ln) }()
	if log != nil {
		log.Info(fmt.Sprintf("[agent] probes on http://%s/healthz and /readyz", ln.Addr()))
	}
	return srv, ln.Addr(), nil
}
