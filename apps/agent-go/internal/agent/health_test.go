package agent

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestReadiness(t *testing.T) {
	h := NewHealth(time.Minute, 3)
	t0 := time.UnixMilli(1000)
	if ok, _ := h.Ready(t0); ok {
		t.Error("ready before a report")
	}
	h.Reported(t0)
	if ok, _ := h.Ready(t0.Add(180 * time.Second)); !ok {
		t.Error("not ready within 3 intervals")
	}
	if ok, _ := h.Ready(t0.Add(180*time.Second + time.Millisecond)); ok {
		t.Error("ready after 3 intervals")
	}
}

func TestProbeHandler(t *testing.T) {
	h := NewHealth(time.Minute, 3)
	get := func(path, method string) (int, string) {
		rec := httptest.NewRecorder()
		h.Handler().ServeHTTP(rec, httptest.NewRequest(method, "http://agent"+path, nil))
		return rec.Code, rec.Body.String()
	}
	if c, _ := get("/healthz", "GET"); c != 200 {
		t.Error(c)
	}
	if c, _ := get("/readyz", "GET"); c != 503 {
		t.Error(c)
	}
	h.Reported(time.Now())
	if c, b := get("/readyz", "GET"); c != 200 || !strings.HasPrefix(b, "ready: last report accepted 0 s ago") {
		t.Error(c, b)
	}
	for _, p := range []string{"/", "/api/agent/commands"} {
		if c, _ := get(p, "GET"); c != 404 {
			t.Error(p, c)
		}
	}
	if c, _ := get("/healthz", "POST"); c != 405 {
		t.Error(c)
	}
}

func TestHealthServer(t *testing.T) {
	h := NewHealth(time.Minute, 3)
	env := func(m map[string]string) func(string) string { return func(k string) string { return m[k] } }
	if srv, _, _ := StartHealthServer(h, env(map[string]string{"HEALTH_PORT": "0"}), nil); srv != nil {
		t.Error("HEALTH_PORT=0 listens")
	}
	// An OS-chosen port: listen on 127.0.0.1:0 isn't allowed by the port check, so pick a free one first.
	srv, addr, err := StartHealthServer(h, env(map[string]string{"HEALTH_PORT": freePort(t), "HEALTH_HOST": "127.0.0.1"}), nil)
	if err != nil || srv == nil {
		t.Fatal(err)
	}
	defer srv.Close()
	res, err := http.Get("http://" + addr.String() + "/healthz")
	if err != nil {
		t.Fatal(err)
	}
	b, _ := io.ReadAll(res.Body)
	res.Body.Close()
	if res.StatusCode != 200 || string(b) != "ok\n" {
		t.Error(res.StatusCode, string(b))
	}
}

func freePort(t *testing.T) string {
	srv := httptest.NewServer(http.NotFoundHandler())
	port := srv.Listener.Addr().String()
	srv.Close()
	return port[strings.LastIndex(port, ":")+1:]
}
