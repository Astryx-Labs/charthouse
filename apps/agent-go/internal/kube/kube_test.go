package kube_test

import (
	"context"
	"strings"
	"testing"

	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/fakekube"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/kube"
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

func TestParsePath(t *testing.T) {
	cases := map[string]kube.Ref{
		"/api/v1/pods":                   {Namespace: ""},
		"/api/v1/namespaces/a/secrets/b": {Namespace: "a", Name: "b"},
		"/apis/apiextensions.k8s.io/v1/customresourcedefinitions/x.example.com/status": {Name: "x.example.com", Subresource: "status"},
		"/apis/external-secrets.io/v1/namespaces/apps/externalsecrets/web%2Dsecrets":   {Namespace: "apps", Name: "web-secrets"},
	}
	for p, want := range cases {
		got, err := kube.ParsePath(p)
		if err != nil {
			t.Fatalf("%s: %v", p, err)
		}
		if got.Namespace != want.Namespace || got.Name != want.Name || got.Subresource != want.Subresource {
			t.Errorf("%s: got %+v", p, got)
		}
	}
	r, _ := kube.ParsePath("/apis/apps/v1/deployments")
	if r.GVR.Group != "apps" || r.GVR.Version != "v1" || r.GVR.Resource != "deployments" {
		t.Errorf("gvr %+v", r.GVR)
	}
	if _, err := kube.ParsePath("/version"); err == nil {
		t.Error("/version isn't a resource path")
	}
}

func TestClientAgainstFakeCluster(t *testing.T) {
	ctx := context.Background()
	routes := make([]any, 0, 1203)
	for i := 0; i < 1203; i++ {
		routes = append(routes, map[string]any{"metadata": map[string]any{"name": "r" + strings.Repeat("x", i%3)}, "spec": map[string]any{"secret": "never-read"}})
	}
	c := fakekube.New(map[string]any{
		"/version":                            map[string]any{"gitVersion": "v1.33.5"},
		"/apis/example.com/v1/routes":         routes,
		"/api/v1/namespaces/a/configmaps/one": map[string]any{"metadata": map[string]any{"name": "one"}, "data": map[string]any{"k": "v"}},
	})
	defer c.Close()
	c.Errors["/apis/example.com/v1/secretstuff"] = 403
	k := client(t, c)

	if v, err := k.ServerVersion(ctx); err != nil || v != "v1.33.5" {
		t.Fatalf("version %q %v", v, err)
	}
	items, err := k.List(ctx, "/apis/example.com/v1/routes", kube.ListOptions{})
	if err != nil || len(items) != 1203 {
		t.Fatalf("list: %d %v", len(items), err)
	}
	n, err := k.Count(ctx, "/apis/example.com/v1/routes")
	if err != nil || n == nil || *n != 1203 {
		t.Fatalf("count %v %v", n, err)
	}
	// Paged at 500, metadata only.
	pages := 0
	for _, r := range c.Requests() {
		if strings.HasPrefix(r, "GET /apis/example.com/v1/routes?") && strings.Contains(r, "limit=500") {
			pages++
		}
	}
	if pages != 6 {
		t.Errorf("expected 3 pages for the list and 3 for the count, got %d", pages)
	}
	metas, err := k.ListMetadata(ctx, "/apis/example.com/v1/routes", kube.ListOptions{})
	if err != nil || len(metas) != 1203 {
		t.Fatalf("metadata %d %v", len(metas), err)
	}
	if _, ok := metas[0]["spec"]; ok {
		t.Error("metadata-only list carried a spec")
	}
	// 403: not counted (nil), metadata list empty, a full list is an error.
	if n, err := k.Count(ctx, "/apis/example.com/v1/secretstuff"); err != nil || n != nil {
		t.Errorf("403 count: %v %v", n, err)
	}
	if _, err := k.List(ctx, "/apis/example.com/v1/secretstuff", kube.ListOptions{}); kube.StatusOf(err) != 403 {
		t.Errorf("403 list: %v", err)
	}
	// 404: not installed.
	if items, err := k.List(ctx, "/apis/nope.io/v1/things", kube.ListOptions{}); err != nil || len(items) != 0 {
		t.Errorf("404 list: %v %v", items, err)
	}
	if o, err := k.Get(ctx, "/api/v1/namespaces/a/configmaps/missing"); err != nil || o != nil {
		t.Errorf("404 get: %v %v", o, err)
	}
	if o, err := k.Get(ctx, "/api/v1/namespaces/a/configmaps/one"); err != nil || o["data"] == nil {
		t.Errorf("get: %v %v", o, err)
	}
	if _, err := k.ListMetadata(ctx, "/apis/example.com/v1/secretstuff", kube.ListOptions{}); kube.StatusOf(err) != 403 {
		t.Errorf("403 metadata list: %v", err)
	}
	seen := 0
	if err := k.ListEach(ctx, "/apis/example.com/v1/routes", kube.ListOptions{}, 100, func(kube.Object) { seen++ }); err != nil || seen != 1203 {
		t.Errorf("each: %d %v", seen, err)
	}
	// Access reviews.
	c.Allow["customresourcedefinitions/patch"] = false
	if a := kube.AccessReview(ctx, k, kube.AccessAttrs{Group: "apiextensions.k8s.io", Resource: "customresourcedefinitions", Verb: "patch"}); a == nil || *a {
		t.Errorf("review %v", a)
	}
	if a := kube.AccessReview(ctx, k, kube.AccessAttrs{Resource: "secrets", Verb: "create", Namespace: "apps"}); a == nil || !*a {
		t.Errorf("review %v", a)
	}
	// Server-side apply carries the field manager, never force unless asked.
	if _, err := k.Apply(ctx, "/apis/apiextensions.k8s.io/v1/customresourcedefinitions/w.example.com", map[string]any{"apiVersion": "apiextensions.k8s.io/v1", "kind": "CustomResourceDefinition", "metadata": map[string]any{"name": "w.example.com"}}, "charthouse", false); err != nil {
		t.Fatal(err)
	}
	ap := c.Applied()
	if len(ap) != 1 || ap[0].FieldManager != "charthouse" || ap[0].Force {
		t.Errorf("applied %+v", ap)
	}
	c.Deny["customresourcedefinitions/patch"] = true
	_, err = k.Apply(ctx, "/apis/apiextensions.k8s.io/v1/customresourcedefinitions/w.example.com", map[string]any{"apiVersion": "apiextensions.k8s.io/v1", "kind": "CustomResourceDefinition", "metadata": map[string]any{"name": "w.example.com"}}, "charthouse", false)
	if kube.StatusOf(err) != 403 {
		t.Errorf("denied apply: %v", err)
	}
	gv, err := k.GroupVersions(ctx)
	if err != nil || len(gv) == 0 {
		t.Errorf("group versions %v %v", gv, err)
	}
}
