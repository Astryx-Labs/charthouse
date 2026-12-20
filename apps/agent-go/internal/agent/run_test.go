package agent

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/contract"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/core"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/fakekube"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/kube"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/report"
)

type hubCall struct {
	Method, Path string
	Body         []byte
}

type hub struct {
	mu       sync.Mutex
	calls    []hubCall
	respond  func(method, path string) (int, http.Header, any)
	srv      *httptest.Server
	reported [][]byte
}

func newHub(t *testing.T, respond func(method, path string) (int, http.Header, any)) *hub {
	h := &hub{respond: respond}
	h.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		if r.Header.Get("Authorization") != "Bearer chagent_tok_123456" {
			w.WriteHeader(401)
			return
		}
		h.mu.Lock()
		h.calls = append(h.calls, hubCall{r.Method, r.URL.RequestURI(), b})
		if r.URL.Path == "/api/agent/report" {
			h.reported = append(h.reported, b)
		}
		h.mu.Unlock()
		status, header, body := h.respond(r.Method, r.URL.Path)
		for k, v := range header {
			w.Header()[k] = v
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_ = json.NewEncoder(w).Encode(body)
	}))
	t.Cleanup(h.srv.Close)
	return h
}

func (h *hub) paths() []string {
	h.mu.Lock()
	defer h.mu.Unlock()
	var out []string
	for _, c := range h.calls {
		out = append(out, c.Method+" "+c.Path)
	}
	return out
}

func testAgent(t *testing.T, h *hub, data map[string]any, mutate func(*Config)) (*Agent, *bytes.Buffer, *fakekube.Cluster) {
	c := fakekube.New(data)
	t.Cleanup(c.Close)
	restCfg, _ := kube.ConfigFromEnv(func(k string) string {
		if k == "KUBE_API_URL" {
			return c.URL()
		}
		return ""
	})
	k, _ := kube.New(restCfg)
	cfg, err := ConfigFromEnv(func(k string) string {
		return map[string]string{"CHARTHOUSE_URL": h.srv.URL + "/", "CHARTHOUSE_AGENT_TOKEN": "chagent_tok_123456", "STATE_DIR": t.TempDir()}[k]
	})
	if err != nil {
		t.Fatal(err)
	}
	if mutate != nil {
		mutate(&cfg)
	}
	var logs bytes.Buffer
	return New(cfg, k, restCfg, h.srv.Client(), "chagent_tok_123456", &Logger{Out: &logs, Err: &logs}), &logs, c
}

func cluster() map[string]any {
	return map[string]any{
		"/version": map[string]any{"gitVersion": "v1.34.1"},
		"/apis/apiextensions.k8s.io/v1/customresourcedefinitions": fakekube.List(fakekube.CRDObject("widgets", "example.com", "Widget", []fakekube.CRDVersion{{Name: "v1", Served: true, Storage: true}}, nil, "")),
		"/apis/example.com/v1/widgets":                            []any{map[string]any{"metadata": map[string]any{"name": "a"}, "spec": map[string]any{"size": "big"}}},
		"/api/v1/secrets": fakekube.List(fakekube.HelmReleaseSecret(fakekube.Release{Namespace: "apps", Name: "web", Revision: 2, Chart: "web", Version: "1.0.0", Values: map[string]any{"password": "values-secret"},
			Manifest: "apiVersion: v1\nkind: Service\nmetadata:\n  name: web\nspec:\n  type: ClusterIP\n"})),
		"/api/v1/services": []any{map[string]any{"metadata": map[string]any{"name": "web", "namespace": "apps", "uid": "s1", "annotations": map[string]any{"meta.helm.sh/release-name": "web", "meta.helm.sh/release-namespace": "apps"}}, "spec": map[string]any{"type": "NodePort"}}},
	}
}

func TestConfigFromEnv(t *testing.T) {
	env := func(m map[string]string) func(string) string { return func(k string) string { return m[k] } }
	if _, err := ConfigFromEnv(env(map[string]string{"CHARTHOUSE_URL": "https://hub"})); err == nil {
		t.Error("no token accepted")
	}
	c, err := ConfigFromEnv(env(map[string]string{"CHARTHOUSE_URL": "https://hub/", "CHARTHOUSE_BOOTSTRAP_TOKEN": "b", "REPORT_INTERVAL_SECONDS": "5", "COLLECT_HELM_SECRETS": "false", "PREFLIGHT": "no"}))
	if err != nil || c.URL != "https://hub" || c.Interval != 15*time.Second || c.HelmSecrets || !c.Preflight || c.TokenSecret != "charthouse-agent-token" || c.StateDir != "/var/lib/charthouse-agent" || c.ReadyAfterIntervals != 3 || c.CommandPublicKey != nil {
		t.Errorf("%+v %v", c, err)
	}
	c, _ = ConfigFromEnv(env(map[string]string{"CHARTHOUSE_URL": "u", "CHARTHOUSE_AGENT_TOKEN": "t", "REPORT_INTERVAL_SECONDS": "90", "READY_AFTER_INTERVALS": "5"}))
	if c.Interval != 90*time.Second || c.ReadyAfterIntervals != 5 {
		t.Errorf("%+v", c)
	}
	if _, err := ConfigFromEnv(env(map[string]string{"CHARTHOUSE_URL": "u", "CHARTHOUSE_AGENT_TOKEN": "t", "COMMAND_PUBLIC_KEY": "nope"})); err == nil {
		t.Error("bad key accepted")
	}
}

func TestReportPreflightCapabilitiesAndDriftSettings(t *testing.T) {
	var mu sync.Mutex
	drift := map[string]any{"enabled": true, "compareObjects": true, "ignoreRules": []any{}}
	h := newHub(t, func(method, path string) (int, http.Header, any) {
		mu.Lock()
		defer mu.Unlock()
		switch path {
		case "/api/agent/report":
			return 200, nil, map[string]any{"ok": true, "clusterId": "c1", "drift": drift}
		case "/api/agent/preflight":
			if method == "GET" {
				return 200, nil, map[string]any{"targets": []any{map[string]any{"crd": "widgets.example.com", "group": "example.com", "plural": "widgets", "targetRevisionId": "33333333-3333-4333-8333-333333333333",
					"versions": []any{map[string]any{"name": "v1", "served": true, "storage": true, "schema": map[string]any{"openAPIV3Schema": map[string]any{"type": "object", "properties": map[string]any{"spec": map[string]any{"type": "object", "properties": map[string]any{"size": map[string]any{"type": "integer"}}}}}}}}}}}
			}
			return 200, nil, map[string]any{"ok": true}
		}
		return 200, nil, map[string]any{"ok": true}
	})
	a, logs, _ := testAgent(t, h, cluster(), nil)
	ctx := context.Background()
	if r := a.ReportOnce(ctx); !r.OK {
		t.Fatalf("report failed: %s", logs)
	}
	if ok, _ := a.Health().Ready(time.Now()); !ok {
		t.Error("not ready after a report")
	}
	got := strings.Join(h.paths(), "\n")
	if got != "POST /api/agent/report\nGET /api/agent/preflight\nPOST /api/agent/preflight\nPOST /api/agent/capabilities" {
		t.Errorf("calls:\n%s", got)
	}
	var first map[string]any
	_ = json.Unmarshal(h.reported[0], &first)
	if err := contract.Validate("AgentReport", first); err != nil {
		t.Error(err)
	}
	rel := first["releases"].([]any)[0].(map[string]any)
	// The first report has no drift settings yet: fingerprints only, no object comparison.
	if rel["valuesFingerprint"] != core.ValuesFingerprint("chagent_tok_123456", map[string]any{"password": "values-secret"}) || rel["objectDrift"] != nil {
		t.Errorf("first report release %v", rel)
	}
	for _, c := range h.calls {
		if bytes.Contains(c.Body, []byte("values-secret")) || bytes.Contains(c.Body, []byte("chagent_tok_123456")) || bytes.Contains(c.Body, []byte(`"big"`)) {
			t.Errorf("%s %s carries a value", c.Method, c.Path)
		}
	}
	var pre report.PreflightResults
	_ = json.Unmarshal(h.calls[2].Body, &pre)
	if len(pre.Results) != 1 || pre.Results[0].Invalid != 1 || pre.Results[0].Paths[0].Path != "spec.size" {
		t.Errorf("preflight %s", h.calls[2].Body)
	}
	if err := contract.Validate("AgentCapabilities", json.RawMessage(h.calls[3].Body)); err != nil {
		t.Error(err)
	}
	// The hub's settings apply from the next report on: the Service's type drifted.
	a.ReportOnce(ctx)
	var second map[string]any
	_ = json.Unmarshal(h.reported[1], &second)
	od, _ := json.Marshal(second["releases"].([]any)[0].(map[string]any)["objectDrift"])
	if string(od) != `{"compared":1,"objects":[{"fieldPaths":["spec.type"],"kind":"Service","name":"web","namespace":"apps"}],"revision":2,"skipped":0}` {
		t.Errorf("objectDrift %s", od)
	}
	// Drift off at the hub: back to fingerprints only.
	mu.Lock()
	drift = nil
	mu.Unlock()
	a.ReportOnce(ctx)
	a.ReportOnce(ctx)
	var fourth map[string]any
	_ = json.Unmarshal(h.reported[3], &fourth)
	if fourth["releases"].([]any)[0].(map[string]any)["objectDrift"] != nil {
		t.Error("compared objects after drift was turned off")
	}
	if !strings.Contains(logs.String(), "[agent] reported 1 releases, 1 CRDs (v1.34.1) in ") || !strings.Contains(logs.String(), "[agent] preflight: 1 CRDs, 1 invalid objects") {
		t.Errorf("logs:\n%s", logs)
	}
}

func TestBusyHubAndRejections(t *testing.T) {
	status := 429
	h := newHub(t, func(method, path string) (int, http.Header, any) {
		if path == "/api/agent/report" {
			return status, http.Header{"Retry-After": []string{"20"}}, map[string]any{"error": "busy"}
		}
		return 200, nil, map[string]any{}
	})
	a, logs, _ := testAgent(t, h, cluster(), func(c *Config) { c.Preflight = false })
	r := a.ReportOnce(context.Background())
	if r.OK || r.RetryAfter < 20*time.Second || r.RetryAfter > 24*time.Second || !strings.Contains(logs.String(), "[agent] hub busy: reporting again in ") {
		t.Errorf("%+v %s", r, logs)
	}
	status = 400
	if r := a.ReportOnce(context.Background()); r.OK || r.RetryAfter != 0 || !strings.Contains(logs.String(), "[agent] report rejected: 400 ") {
		t.Errorf("%+v %s", r, logs)
	}
	if ok, _ := a.Health().Ready(time.Now()); ok {
		t.Error("ready without an accepted report")
	}
	if strings.Join(h.paths(), ",") != "POST /api/agent/report,POST /api/agent/report" {
		t.Error(h.paths())
	}
}

func TestCommandsLeaseRunAndPost(t *testing.T) {
	pub, priv, _ := ed25519.GenerateKey(nil)
	clusterID, org := "11111111-1111-4111-8111-111111111111", "org"
	now := time.Now()
	payload := map[string]any{"crds": []any{map[string]any{"name": "widgets.example.com", "manifest": "apiVersion: apiextensions.k8s.io/v1\nkind: CustomResourceDefinition\nmetadata: { name: widgets.example.com }\nspec: { group: example.com }\n"}}}
	digest, _ := core.PayloadDigest(payload)
	env := map[string]any{"id": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "clusterId": clusterID, "organizationId": org, "issuedAt": core.ISO(now), "expiresAt": core.ISO(now.Add(5 * time.Minute)), "nonce": "n-1", "kind": "apply-crds", "payload": payload, "payloadSha256": digest}
	canon, _ := core.CanonicalJSON(env)
	signed := map[string]any{"envelope": env, "signature": base64.StdEncoding.EncodeToString(ed25519.Sign(priv, []byte(canon))), "keyId": core.KeyID(pub)}
	leased := 0
	h := newHub(t, func(method, path string) (int, http.Header, any) {
		if path == "/api/agent/commands" {
			leased++
			cmds := []any{}
			if leased == 1 {
				cmds = []any{signed, map[string]any{"envelope": map[string]any{"id": "not-a-uuid"}, "signature": "x", "keyId": "k"}}
			}
			return 200, nil, map[string]any{"clusterId": clusterID, "organizationId": org, "pending": 0, "commands": cmds}
		}
		return 200, nil, map[string]any{"ok": true}
	})
	a, logs, c := testAgent(t, h, cluster(), func(cfg *Config) { cfg.CommandPublicKey = ed25519.PublicKey(pub) })
	if pending := a.commandsOnce(context.Background()); !pending {
		t.Error("leased commands count as pending")
	}
	if len(c.Applied()) != 1 {
		t.Errorf("applied %d", len(c.Applied()))
	}
	paths := strings.Join(h.paths(), "\n")
	if paths != "GET /api/agent/commands?limit=5\nPOST /api/agent/commands/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/result" {
		t.Errorf("calls:\n%s", paths)
	}
	var result map[string]any
	_ = json.Unmarshal(h.calls[1].Body, &result)
	if err := contract.Validate("AgentCommandResult", result); err != nil || result["outcome"] != "succeeded" {
		t.Errorf("%v %v", result, err)
	}
	if !strings.Contains(logs.String(), "[agent] command aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa apply-crds: succeeded") || !strings.Contains(logs.String(), "[agent] command (no id) undefined: rejected") {
		t.Errorf("logs:\n%s", logs)
	}
	if a.commandsOnce(context.Background()) {
		t.Error("an empty lease is pending")
	}
	// Pinned to another cluster: commands are refused.
	b, _, _ := testAgent(t, h, cluster(), func(cfg *Config) {
		cfg.CommandPublicKey = ed25519.PublicKey(pub)
		cfg.PinnedCluster = "22222222-2222-4222-8222-222222222222"
	})
	leased = 0
	b.commandsOnce(context.Background())
	if len(c.Applied()) != 1 {
		t.Error("a pinned agent ran another cluster's command")
	}
}

func TestNoCommandsWithoutKey(t *testing.T) {
	h := newHub(t, func(string, string) (int, http.Header, any) { return 200, nil, map[string]any{} })
	a, _, _ := testAgent(t, h, cluster(), nil)
	if a.commandsOnce(context.Background()) || len(h.paths()) != 0 {
		t.Error("polled for commands without COMMAND_PUBLIC_KEY")
	}
}
