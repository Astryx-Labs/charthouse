package collect

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/fakekube"
)

const crdsPath = "/apis/apiextensions.k8s.io/v1/customresourcedefinitions/"

func engines(t *testing.T, data map[string]any) string {
	t.Helper()
	_, k := fake(t, data)
	b, _ := json.Marshal(DetectAdmission(context.Background(), k))
	return string(b)
}

func deployment(name string, labels map[string]any, image string) map[string]any {
	return map[string]any{"metadata": map[string]any{"name": name, "namespace": "x", "labels": labels}, "spec": map[string]any{"template": map[string]any{"spec": map[string]any{"containers": []any{map[string]any{"name": "c", "image": image}}}}}}
}

func TestDetectAdmissionNone(t *testing.T) {
	if got := engines(t, map[string]any{}); got != `{"engines":[]}` {
		t.Errorf("got %s", got)
	}
}

func TestDetectAdmissionEngines(t *testing.T) {
	cip := fakekube.CRDObject("clusterimagepolicies", "policy.sigstore.dev", "ClusterImagePolicy", []fakekube.CRDVersion{{Name: "v1beta1", Served: true, Storage: true}}, []string{"v1beta1"}, "Cluster")
	kyv := fakekube.CRDObject("clusterpolicies", "kyverno.io", "ClusterPolicy", []fakekube.CRDVersion{{Name: "v1", Served: true, Storage: true}}, []string{"v1"}, "Cluster")
	kyv["metadata"].(map[string]any)["labels"] = map[string]any{"app.kubernetes.io/version": "3.3.4"}
	data := map[string]any{
		crdsPath + "clusterimagepolicies.policy.sigstore.dev": cip,
		crdsPath + "clusterpolicies.kyverno.io":               kyv,
		"/apis/apps/v1/deployments": fakekube.List(
			// policy-controller: no version label, the image tag (pinned by digest too).
			deployment("policy-controller-webhook", map[string]any{"app.kubernetes.io/name": "policy-controller"}, "ghcr.io/sigstore/policy-controller/policy-controller:v0.12.0@sha256:"+strings.Repeat("a", 64)),
			// Kyverno's admission controller, with the version label.
			deployment("kyverno-admission-controller", map[string]any{"app.kubernetes.io/part-of": "kyverno", "app.kubernetes.io/component": "admission-controller", "app.kubernetes.io/version": "v1.13.2"}, "reg.kyverno.io/kyverno/kyverno:v1.13.2"),
			deployment("unrelated", map[string]any{"app.kubernetes.io/name": "web"}, "nginx:1"),
		),
	}
	want := `{"engines":[{"name":"policy-controller","version":"v0.12.0"},{"name":"kyverno","version":"v1.13.2"}]}`
	if got := engines(t, data); got != want {
		t.Errorf("got  %s\nwant %s", got, want)
	}

	// No readable Deployment: the CRD's version label, else null.
	delete(data, "/apis/apps/v1/deployments")
	want = `{"engines":[{"name":"policy-controller","version":null},{"name":"kyverno","version":"3.3.4"}]}`
	if got := engines(t, data); got != want {
		t.Errorf("got  %s\nwant %s", got, want)
	}

	// A CRD that serves no version doesn't count.
	cip["spec"].(map[string]any)["versions"].([]any)[0].(map[string]any)["served"] = false
	want = `{"engines":[{"name":"kyverno","version":"3.3.4"}]}`
	if got := engines(t, data); got != want {
		t.Errorf("got  %s\nwant %s", got, want)
	}
}
