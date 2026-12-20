package preflight

import (
	"context"
	"encoding/json"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/testvec"
	"testing"

	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/contract"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/fakekube"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/kube"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/report"
)

// The same live objects and target revisions through the TypeScript agent's preflight (ajv) and this one.
func TestPreflightMatchesTypeScriptAgent(t *testing.T) {
	b := testvec.Read(t)
	var v struct {
		Preflight struct {
			Fixture map[string]any           `json:"fixture"`
			Targets []report.PreflightTarget `json:"targets"`
			Live    []struct {
				Name           string   `json:"name"`
				ServedVersions []string `json:"servedVersions"`
				StorageVersion *string  `json:"storageVersion"`
			} `json:"live"`
			Results json.RawMessage `json:"results"`
		} `json:"preflight"`
	}
	if err := json.Unmarshal(b, &v); err != nil {
		t.Fatal(err)
	}
	c := fakekube.New(v.Preflight.Fixture)
	defer c.Close()
	cfg, _ := kube.ConfigFromEnv(func(k string) string {
		if k == "KUBE_API_URL" {
			return c.URL()
		}
		return ""
	})
	k, _ := kube.New(cfg)
	var live []LiveCRD
	for _, l := range v.Preflight.Live {
		live = append(live, LiveCRD{l.Name, l.ServedVersions, l.StorageVersion})
	}
	got := Run(context.Background(), k, v.Preflight.Targets, live)
	gb, _ := json.Marshal(got)
	var want, have any
	_ = json.Unmarshal(v.Preflight.Results, &want)
	_ = json.Unmarshal(gb, &have)
	wb, _ := json.Marshal(want)
	hb, _ := json.Marshal(have)
	if string(wb) != string(hb) {
		t.Errorf("preflight differs\n go: %s\n ts: %s", hb, wb)
	}
	if err := contract.Validate("AgentPreflightResults", report.PreflightResults{Results: got}); err != nil {
		t.Error(err)
	}
}

func TestErrorPathAndTopPaths(t *testing.T) {
	for _, c := range []struct {
		tokens  []string
		missing string
		want    string
	}{
		{[]string{"spec", "rules", "3", "host"}, "", "spec.rules[].host"},
		{[]string{"spec", "tls"}, "secretName", "spec.tls.secretName"},
		{nil, "", "(object)"},
		{nil, "spec", "spec"},
		{[]string{"spec", "a/b~c"}, "", "spec.a/b~c"},
		{[]string{"0", "x"}, "", "[].x"},
	} {
		if got := ErrorPath(c.tokens, c.missing); got != c.want {
			t.Errorf("%v %q: %q, want %q", c.tokens, c.missing, got, c.want)
		}
	}
	got := TopPaths(map[string]int{"spec.z": 3}, 20)
	if len(got) != 1 || got[0].Path != "spec.z" {
		t.Error(got)
	}
	// String#localeCompare's order (bun: ["spec.b",…].sort((a, b) => a.localeCompare(b))).
	in := []string{"spec.b", "spec.a", "spec.Zed", "spec.alpha", "spec[]", "spec_x", "spec-y", "spec.A", "spec.a1", "spec.a.b", "spec.a[]"}
	counts := map[string]int{}
	for _, p := range in {
		counts[p] = 1
	}
	var paths []string
	for _, p := range TopPaths(counts, 20) {
		paths = append(paths, p.Path)
	}
	b, _ := json.Marshal(paths)
	if string(b) != `["spec_x","spec-y","spec.a","spec.A","spec.a.b","spec.a[]","spec.a1","spec.alpha","spec.b","spec.Zed","spec[]"]` {
		t.Errorf("order %s", b)
	}
	if len(TopPaths(counts, 4)) != 4 {
		t.Error("max")
	}
}
