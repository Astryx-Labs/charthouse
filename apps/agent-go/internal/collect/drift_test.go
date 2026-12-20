package collect

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/contract"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/core"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/fakekube"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/report"
)

const webManifest = `---
# Source: web/templates/deployment.yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: web
  labels:
    app: web
spec:
  replicas: 2
  selector:
    matchLabels:
      app: web
  template:
    metadata:
      labels:
        app: web
    spec:
      containers:
        - name: app
          image: nginx:1.27
          env:
            - name: PASSWORD
              value: manifest-secret
          resources:
            limits:
              cpu: 500m
              memory: 1Gi
---
# Source: web/templates/service.yaml
apiVersion: v1
kind: Service
metadata:
  name: web
spec:
  ports:
    - port: 80
      targetPort: 8080
---
apiVersion: v1
kind: ConfigMap
metadata:
  name: web
data:
  key: value
---
apiVersion: autoscaling/v1
kind: HorizontalPodAutoscaler
metadata:
  name: web
spec:
  maxReplicas: 4
`

func driftCluster(t *testing.T, liveImage string, hpa bool) map[string]any {
	t.Helper()
	ann := map[string]any{"meta.helm.sh/release-name": "web", "meta.helm.sh/release-namespace": "apps", "kubectl.kubernetes.io/restartedAt": "2026-12-11T00:00:00Z"}
	dep := map[string]any{
		"metadata": map[string]any{"name": "web", "namespace": "apps", "uid": "dep", "labels": map[string]any{"app": "web"}, "annotations": ann},
		"spec": map[string]any{"replicas": 5.0, "selector": map[string]any{"matchLabels": map[string]any{"app": "web"}}, "template": map[string]any{
			"metadata": map[string]any{"labels": map[string]any{"app": "web"}, "annotations": map[string]any{"kubectl.kubernetes.io/restartedAt": "now", "sidecar.istio.io/status": "{}"}},
			"spec": map[string]any{"containers": []any{
				map[string]any{"name": "app", "image": liveImage, "env": []any{map[string]any{"name": "PASSWORD", "value": "live-secret-changed"}}, "resources": map[string]any{"limits": map[string]any{"cpu": "0.5", "memory": "1073741824"}}},
				map[string]any{"name": "istio-proxy", "image": "istio/proxyv2"},
			}, "volumes": []any{map[string]any{"name": "istio-envoy"}}},
		}},
	}
	data := map[string]any{
		"/apis/apiextensions.k8s.io/v1/customresourcedefinitions": []any{},
		"/api/v1/secrets":            fakekube.List(fakekube.HelmReleaseSecret(fakekube.Release{Namespace: "apps", Name: "web", Revision: 3, Chart: "web", Version: "1.0.0", Values: map[string]any{"password": "values-secret"}, Manifest: webManifest})),
		"/apis/apps/v1/deployments":  []any{dep},
		"/apis/apps/v1/statefulsets": []any{},
		"/apis/apps/v1/daemonsets":   []any{},
		"/api/v1/pods":               []any{},
		"/api/v1/services":           []any{map[string]any{"metadata": map[string]any{"name": "web", "namespace": "apps", "uid": "svc", "annotations": ann}, "spec": map[string]any{"clusterIP": "10.0.0.1", "ports": []any{map[string]any{"port": 80.0, "targetPort": 8080.0, "protocol": "TCP"}}}}},
		"/api/v1/configmaps":         []any{map[string]any{"metadata": map[string]any{"name": "web", "namespace": "apps", "uid": "cm", "annotations": ann}, "data": map[string]any{"key": "other"}}},
	}
	if hpa {
		data["/apis/autoscaling/v2/horizontalpodautoscalers"] = []any{map[string]any{"metadata": map[string]any{"name": "web", "namespace": "apps", "uid": "hpa"}, "spec": map[string]any{"scaleTargetRef": map[string]any{"kind": "Deployment", "name": "web"}, "maxReplicas": 4.0}}}
	}
	return data
}

func driftOptions(rules ...report.IgnoreRule) Options {
	o := AllOptions()
	o.Fingerprint = core.NewFingerprinter("tok")
	o.Drift = &report.DriftSettings{Enabled: true, CompareObjects: true, IgnoreRules: rules}
	return o
}

func TestObjectDrift(t *testing.T) {
	ctx := context.Background()
	_, k := fake(t, driftCluster(t, "nginx:1.28", false))
	r, err := Collect(ctx, k, driftOptions())
	if err != nil {
		t.Fatal(err)
	}
	if err := contract.Validate("AgentReport", r); err != nil {
		t.Fatal(err)
	}
	d := r.Releases[0].ObjectDrift
	if d == nil || *d.Revision != 3 || d.Compared != 2 || *d.Skipped != 2 {
		t.Fatalf("object drift %+v", d)
	}
	b, _ := json.Marshal(d)
	// Paths only: the image changed, replicas changed (no HPA here), the env value changed. Sidecars, restartedAt,
	// Istio annotations and server defaults (protocol, clusterIP, cpu 0.5 = 500m, memory in bytes) are not drift.
	want := `{"revision":3,"objects":[{"kind":"Deployment","namespace":"apps","name":"web","fieldPaths":["spec.replicas","spec.template.spec.containers[name=app].env[name=PASSWORD].value","spec.template.spec.containers[name=app].image"]}],"compared":2,"skipped":2}`
	if string(b) != want {
		t.Errorf("object drift\n got  %s\n want %s", b, want)
	}
	all, _ := json.Marshal(r)
	for _, s := range []string{"manifest-secret", "live-secret-changed", "values-secret", "nginx:1.28"} {
		if strings.Contains(string(all), s) {
			t.Errorf("the report carries %q", s)
		}
	}
}

func TestObjectDriftIgnoreRulesAndHPA(t *testing.T) {
	ctx := context.Background()
	_, k := fake(t, driftCluster(t, "nginx:1.27", true))
	label := "app=web"
	r, err := Collect(ctx, k, driftOptions(report.IgnoreRule{ID: "r1", Path: "spec.template.spec.containers[name=*].env", Label: &label}))
	if err != nil {
		t.Fatal(err)
	}
	d := r.Releases[0].ObjectDrift
	// The HPA targets the Deployment: spec.replicas is ignored; the label rule drops env; the image matches.
	if len(d.Objects) != 0 || d.Compared != 2 {
		b, _ := json.Marshal(d)
		t.Errorf("expected no drift, got %s", b)
	}
	other := "team=x"
	r, _ = Collect(ctx, k, driftOptions(report.IgnoreRule{ID: "r1", Path: "spec.template.spec.containers[name=*].env", Label: &other}))
	if d := r.Releases[0].ObjectDrift; len(d.Objects) != 1 || strings.Join(d.Objects[0].FieldPaths, ",") != "spec.template.spec.containers[name=app].env[name=PASSWORD].value" {
		b, _ := json.Marshal(d)
		t.Errorf("label rule for other labels: %s", b)
	}
}

func TestObjectDriftOff(t *testing.T) {
	ctx := context.Background()
	_, k := fake(t, driftCluster(t, "nginx:1.28", false))
	for name, o := range map[string]Options{
		"no settings yet":     func() Options { o := driftOptions(); o.Drift = nil; return o }(),
		"drift off":           func() Options { o := driftOptions(); o.Drift.Enabled = false; return o }(),
		"compare objects off": func() Options { o := driftOptions(); o.Drift.CompareObjects = false; return o }(),
	} {
		r, err := Collect(ctx, k, o)
		if err != nil {
			t.Fatal(err)
		}
		if r.Releases[0].ObjectDrift != nil {
			t.Errorf("%s: compared objects", name)
		}
		if r.Releases[0].ValuesFingerprint == "" {
			t.Errorf("%s: no fingerprint", name)
		}
	}
}

func TestFluxDriftDetectionSkipsComparison(t *testing.T) {
	ctx := context.Background()
	data := driftCluster(t, "nginx:1.28", false)
	data["/apis/helm.toolkit.fluxcd.io/v2/helmreleases"] = []any{
		map[string]any{"metadata": map[string]any{"name": "web", "namespace": "apps"}, "spec": map[string]any{"driftDetection": map[string]any{"mode": "enabled"}, "chart": map[string]any{"spec": map[string]any{"chart": "web", "version": "1.0.0"}}}, "status": map[string]any{"history": []any{map[string]any{"chartName": "web", "chartVersion": "1.0.0", "version": 3.0}}}},
	}
	_, k := fake(t, data)
	r, err := Collect(ctx, k, driftOptions())
	if err != nil {
		t.Fatal(err)
	}
	if len(r.Releases) != 2 {
		t.Fatalf("releases %d", len(r.Releases))
	}
	for _, rel := range r.Releases {
		if rel.ObjectDrift != nil {
			t.Errorf("%s: Flux compares objects itself (driftDetection enabled)", rel.ManagedBy)
		}
	}
	fl := r.Releases[1]
	if fl.ManagedBy != "flux" || fl.ValuesFingerprint != r.Releases[0].ValuesFingerprint || fl.ValuesFingerprint == "" || *fl.Flux.DriftDetection != "enabled" {
		t.Errorf("flux release %+v", fl)
	}
}

func TestComparisonBudgetAndLimits(t *testing.T) {
	var b strings.Builder
	for i := 0; i < 260; i++ {
		b.WriteString("---\napiVersion: v1\nkind: Service\nmetadata:\n  name: s" + strings.Repeat("x", i%3) + "\nspec:\n  type: NodePort\n")
	}
	res := &ClusterResources{Objects: []Typed{{Kind: "Service", Obj: map[string]any{"metadata": map[string]any{"name": "s", "namespace": "a"}, "spec": map[string]any{"type": "ClusterIP"}}}}}
	c := newComparer(res, nil, &report.DriftSettings{Enabled: true, CompareObjects: true})
	d := c.release(b.String(), "a", 1)
	if *d.Skipped != 260-d.Compared || d.Compared != 67 || len(d.Objects) != 50 || !d.Truncated {
		t.Errorf("compared %d skipped %d objects %d truncated %v", d.Compared, *d.Skipped, len(d.Objects), d.Truncated)
	}
	c.budget = 0
	if d := c.release(b.String(), "a", 1); d.Compared != 0 {
		t.Errorf("over budget: %d", d.Compared)
	}
	big := strings.Repeat("#", core.ObjectDriftLimits.ManifestBytes+1)
	if d := c.release(big, "a", 1); d.Compared != 0 || *d.Skipped != 1 {
		t.Errorf("oversized manifest: %+v", d)
	}
	if d := c.release("a: [unterminated\n", "a", 1); d.Compared != 0 {
		t.Errorf("bad yaml: %+v", d)
	}
}

func TestArgoOutOfSyncOnlyWhenComparing(t *testing.T) {
	ctx := context.Background()
	app := map[string]any{"metadata": map[string]any{"name": "web", "namespace": "argocd"}, "spec": map[string]any{"source": map[string]any{"chart": "web", "targetRevision": "1.0.0"}}, "status": map[string]any{"resources": []any{
		map[string]any{"kind": "Deployment", "namespace": "web", "name": "web", "status": "OutOfSync"},
		map[string]any{"kind": "ClusterRole", "name": "web", "status": "OutOfSync"},
		map[string]any{"kind": "Service", "namespace": "web", "name": "web", "status": "Synced"},
	}}}
	_, k := fake(t, map[string]any{"/apis/apiextensions.k8s.io/v1/customresourcedefinitions": []any{}, "/apis/argoproj.io/v1alpha1/applications": []any{app}})
	r, _ := Collect(ctx, k, AllOptions())
	if r.Releases[0].ArgoOutOfSync != nil {
		t.Error("argoOutOfSync without drift settings")
	}
	r, _ = Collect(ctx, k, driftOptions())
	b, _ := json.Marshal(r.Releases[0].ArgoOutOfSync)
	if string(b) != `[{"kind":"Deployment","namespace":"web","name":"web"},{"kind":"ClusterRole","namespace":null,"name":"web"}]` {
		t.Errorf("argoOutOfSync %s", b)
	}
	if err := contract.Validate("AgentReport", r); err != nil {
		t.Fatal(err)
	}
}
