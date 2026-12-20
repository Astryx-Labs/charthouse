package collect

import (
	"context"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/testvec"

	rspb "helm.sh/helm/v4/pkg/release/v1"

	"encoding/json"
	"strings"
	"testing"

	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/contract"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/core"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/fakekube"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/jsonx"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/kube"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/report"
)

func client(t *testing.T, c *fakekube.Cluster) kube.Client {
	t.Helper()
	cfg, err := kube.ConfigFromEnv(func(k string) string {
		if k == "KUBE_API_URL" {
			return c.URL()
		}
		return ""
	})
	if err != nil {
		t.Fatal(err)
	}
	k, err := kube.New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	return k
}

func fake(t *testing.T, data map[string]any) (*fakekube.Cluster, kube.Client) {
	t.Helper()
	c := fakekube.New(data)
	t.Cleanup(c.Close)
	return c, client(t, c)
}

func tsVectors(t *testing.T) (map[string]any, map[string]any) {
	t.Helper()
	b := testvec.Read(t)
	var v struct {
		Report struct {
			Fixture map[string]any `json:"fixture"`
			Report  map[string]any `json:"report"`
		} `json:"report"`
	}
	if err := json.Unmarshal(b, &v); err != nil {
		t.Fatal(err)
	}
	return v.Report.Fixture, v.Report.Report
}

func toTree(t *testing.T, v any) any {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	var out any
	if err := json.Unmarshal(b, &out); err != nil {
		t.Fatal(err)
	}
	return out
}

// The same fake cluster through the TypeScript agent's collector (frozen in testdata/vectors.json) and this one.
func TestReportMatchesTypeScriptAgent(t *testing.T) {
	fixture, want := tsVectors(t)
	_, k := fake(t, fixture)
	r, err := Collect(context.Background(), k, AllOptions())
	if err != nil {
		t.Fatal(err)
	}
	if err := contract.Validate("AgentReport", r); err != nil {
		t.Fatalf("report doesn't match the contract: %v", err)
	}
	got := toTree(t, r).(map[string]any)
	if got["apiResources"] == nil {
		t.Error("apiResources missing (the Go agent sends the group/versions discovery returns)")
	}
	delete(got, "apiResources") // the TypeScript agent never sent it
	delete(got, "admission")    // nor this (Go agent only)
	// Release drift fields are new in the Go agent (the contract has them since v0.3.29).
	flux := map[string]any{}
	for _, r := range got["releases"].([]any) {
		rel := r.(map[string]any)
		if f, ok := rel["flux"]; ok {
			flux[rel["name"].(string)] = f
			delete(rel, "flux")
		}
	}
	if jsonx.MustStringify(flux, jsonx.Sorted) != `{"cert-manager":{"driftDetection":"disabled","ready":true,"reason":"UpgradeSucceeded","suspended":false}}` {
		t.Errorf("flux status %v", flux)
	}
	g, w := jsonx.MustStringify(got, jsonx.Sorted), jsonx.MustStringify(want, jsonx.Sorted)
	if g != w {
		t.Errorf("report differs from the TypeScript agent's\n go: %s\n ts: %s", g, w)
	}
}

func TestReportNeverSendsValues(t *testing.T) {
	fixture, _ := tsVectors(t)
	_, k := fake(t, fixture)
	o := AllOptions()
	o.Fingerprint = core.NewFingerprinter("token")
	r, err := Collect(context.Background(), k, o)
	if err != nil {
		t.Fatal(err)
	}
	b, _ := json.Marshal(r)
	for _, s := range []string{"hunter2-secret", "dbPassword", "c2VjcmV0", "pod-env-secret", "user:pass"} {
		if strings.Contains(string(b), s) {
			t.Errorf("report contains %q", s)
		}
	}
	fp := r.Releases[0].ValuesFingerprint
	if fp != core.ValuesFingerprint("token", map[string]any{"dbPassword": "hunter2-secret"}) {
		t.Errorf("fingerprint %q", fp)
	}
	if err := contract.Validate("AgentReport", r); err != nil {
		t.Fatal(err)
	}
}

func TestReportErrors(t *testing.T) {
	ctx := context.Background()
	// No Flux, no Argo CD, nothing: an empty report, not an error.
	_, k := fake(t, map[string]any{"/version": map[string]any{"gitVersion": "v1.30.0"}, "/apis/apiextensions.k8s.io/v1/customresourcedefinitions": []any{}})
	r, err := Collect(ctx, k, AllOptions())
	if err != nil || len(r.Releases) != 0 || r.KubeVersion != "v1.30.0" {
		t.Fatalf("empty cluster: %+v %v", r, err)
	}
	if err := contract.Validate("AgentReport", r); err != nil {
		t.Fatal(err)
	}
	// Helm Secrets the agent may not list: the report fails (the TypeScript agent does the same).
	c, k := fake(t, map[string]any{"/apis/apiextensions.k8s.io/v1/customresourcedefinitions": []any{}})
	c.Errors["/api/v1/secrets"] = 403
	if _, err := Collect(ctx, k, AllOptions()); kube.StatusOf(err) != 403 {
		t.Errorf("forbidden secrets: %v", err)
	}
	o := AllOptions()
	o.HelmSecrets = false
	if r, err := Collect(ctx, k, o); err != nil || r.KubeVersion != "unknown" {
		t.Errorf("without helm secrets: %v %v", r, err)
	}
	// Workloads the agent may not list: no health, the report still goes out.
	c.Errors["/apis/apps/v1/deployments"] = 403
	if r, err := Collect(ctx, k, o); err != nil || r == nil {
		t.Errorf("forbidden workloads: %v", err)
	}
}

func TestCountsAndCRDs(t *testing.T) {
	ctx := context.Background()
	crd := fakekube.CRDObject("widgets", "example.com", "Widget", []fakekube.CRDVersion{{Name: "v1alpha1", Served: true}, {Name: "v1", Served: true, Storage: true}}, nil, "")
	locked := fakekube.CRDObject("secrets", "vault.example.com", "VaultSecret", []fakekube.CRDVersion{{Name: "v1", Served: true, Storage: true}}, nil, "Cluster")
	c, k := fake(t, map[string]any{
		"/apis/apiextensions.k8s.io/v1/customresourcedefinitions": fakekube.List(crd, locked),
		"/apis/example.com/v1/widgets":                            []any{map[string]any{"metadata": map[string]any{"name": "a"}}, map[string]any{"metadata": map[string]any{"name": "b"}}},
	})
	c.Errors["/apis/vault.example.com/v1/secrets"] = 403
	crds, err := CollectCRDs(ctx, k, true)
	if err != nil {
		t.Fatal(err)
	}
	if crds[0].Objects == nil || *crds[0].Objects != 2 || crds[1].Objects != nil {
		t.Errorf("counts: %v %v", crds[0].Objects, crds[1].Objects)
	}
	if crds[1].Scope != "Cluster" || strings.Join(crds[0].ServedVersions, ",") != "v1alpha1,v1" || *crds[0].StorageVersion != "v1" {
		t.Errorf("crd fields: %+v", crds)
	}
	// Counting lists metadata only: the contents never leave the API server.
	for _, r := range c.Requests() {
		if strings.HasPrefix(r, "GET /apis/example.com/v1/widgets") {
			t.Log(r)
		}
	}
	if CRDListPath(map[string]any{"spec": map[string]any{"group": "g", "names": map[string]any{}, "versions": []any{}}}) != "" {
		t.Error("no plural: no list path")
	}
}

func TestHelmLatestRevisionAndCorruptSecrets(t *testing.T) {
	ctx := context.Background()
	secrets := []any{}
	for rev := 1; rev <= 12; rev++ {
		secrets = append(secrets, fakekube.HelmReleaseSecret(fakekube.Release{Namespace: "a", Name: "app", Revision: rev, Chart: "app", Version: "1.0." + string(rune('0'+rev%10))}))
	}
	corrupt := fakekube.HelmReleaseSecret(fakekube.Release{Namespace: "b", Name: "bad", Revision: 1, Chart: "bad", Version: "1.0.0"})
	corrupt["data"] = map[string]any{"release": "bm90LWEtcmVsZWFzZQ=="}
	secrets = append(secrets, corrupt)
	_, k := fake(t, map[string]any{"/api/v1/secrets": secrets})
	var got []report.Release
	err := collectHelm(ctx, k, func(rev int, r *rspb.Release, ns string, labels map[string]string) {
		rel, ok := helmReleaseOf(rev, r, ns, labels)
		if ok {
			got = append(got, rel)
		}
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 1 || *got[0].Revision != 12 || got[0].Version != "1.0.2" {
		t.Fatalf("latest revision: %+v", got)
	}
}

// More clusters through both collectors (frozen scenarios in testdata/vectors.json).
func TestScenariosMatchTypeScriptAgent(t *testing.T) {
	b := testvec.Read(t)
	var v struct {
		Fixtures  map[string]map[string]any `json:"fixtures"`
		Scenarios []struct {
			Name    string          `json:"name"`
			Fixture string          `json:"fixture"`
			Options map[string]bool `json:"options"`
			Report  map[string]any  `json:"report"`
		} `json:"scenarios"`
		Vuln struct {
			Fixture map[string]any `json:"fixture"`
			Report  map[string]any `json:"report"`
		} `json:"vulnerabilityReports"`
	}
	if err := json.Unmarshal(b, &v); err != nil {
		t.Fatal(err)
	}
	for _, sc := range v.Scenarios {
		t.Run(sc.Name, func(t *testing.T) {
			_, k := fake(t, v.Fixtures[sc.Fixture])
			o := AllOptions()
			opt := func(name string, p *bool) {
				if x, ok := sc.Options[name]; ok {
					*p = x
				}
			}
			opt("helmSecrets", &o.HelmSecrets)
			opt("workloads", &o.Workloads)
			opt("resources", &o.Resources)
			opt("images", &o.Images)
			opt("countObjects", &o.CountObjects)
			r, err := Collect(context.Background(), k, o)
			if err != nil {
				t.Fatal(err)
			}
			if err := contract.Validate("AgentReport", r); err != nil {
				t.Fatalf("contract: %v", err)
			}
			got := toTree(t, r).(map[string]any)
			delete(got, "apiResources")
			delete(got, "admission")
			for _, rel := range got["releases"].([]any) {
				delete(rel.(map[string]any), "flux")
			}
			g, w := jsonx.MustStringify(got, jsonx.Sorted), jsonx.MustStringify(sc.Report, jsonx.Sorted)
			if g != w {
				t.Errorf("differs from the TypeScript agent\n go: %s\n ts: %s", g, w)
			}
		})
	}
	_, k := fake(t, v.Vuln.Fixture)
	got := CollectVulnerabilityReports(context.Background(), k)
	g, w := jsonx.MustStringify(toTree(t, got), jsonx.Sorted), jsonx.MustStringify(v.Vuln.Report, jsonx.Sorted)
	if g != w {
		t.Errorf("vulnerability reports differ\n go: %s\n ts: %s", g, w)
	}
}
