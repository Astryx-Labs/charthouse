// Package fakekube serves a fake Kubernetes API over HTTP for tests and local demos (the Go port of the TypeScript
// agent's testing.ts fakeKube and fake-cluster.ts). Data is keyed by API path, exactly like the TypeScript
// fixtures: a slice is a list (paged, label/field selectors on the fields the agent uses), a map is one object.
// Unknown paths are 404 (the API isn't installed). Writes are recorded; SelfSubjectAccessReviews answer from Allow.
//
// The agent talks to it through the real client-go clients (KUBE_API_URL style: no credentials), so tests cover
// the same code paths as a cluster.
package fakekube

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"sync"

	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/obj"
)

// Write is one recorded write.
type Write struct {
	Method       string
	Path         string
	Body         map[string]any
	FieldManager string
	Force        bool
	ContentType  string
}

// Cluster is a fake API server.
type Cluster struct {
	mu   sync.Mutex
	Data map[string]any
	// Allow answers SelfSubjectAccessReviews: "<resource>[/<sub>]/<verb>" or that plus "@<namespace>"; default true.
	Allow map[string]bool
	// Errors: path prefix → HTTP status returned for any request under it (403 for RBAC, 500…).
	Errors map[string]int
	// Deny: "<resource>/<verb>" writes answered 403 (like fake-cluster.ts --deny); verbs patch, update, delete.
	Deny map[string]bool
	// Hook handles a request first; return true when it wrote the response.
	Hook func(w http.ResponseWriter, r *http.Request, body []byte) bool
	// ReflectCRDApply puts applied CRDs into the CRD list (fake-cluster.ts behaviour).
	ReflectCRDApply bool

	writes   []Write
	requests []string
	srv      *httptest.Server
}

// New starts a fake cluster serving data.
func New(data map[string]any) *Cluster {
	c := &Cluster{Data: data, Allow: map[string]bool{}, Errors: map[string]int{}, Deny: map[string]bool{}}
	if c.Data == nil {
		c.Data = map[string]any{}
	}
	c.srv = httptest.NewServer(c)
	return c
}

// URL is the base URL (KUBE_API_URL).
func (c *Cluster) URL() string { return c.srv.URL }

// Close stops the server.
func (c *Cluster) Close() { c.srv.Close() }

// Writes returns the recorded writes.
func (c *Cluster) Writes() []Write {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]Write(nil), c.writes...)
}

// Applied returns recorded server-side applies (and PUTs and merge patches when all is true).
func (c *Cluster) Applied() []Write {
	var out []Write
	for _, w := range c.Writes() {
		if w.ContentType == "application/apply-patch+yaml" {
			out = append(out, w)
		}
	}
	return out
}

// Posted returns recorded POSTs.
func (c *Cluster) Posted() []Write {
	var out []Write
	for _, w := range c.Writes() {
		if w.Method == http.MethodPost {
			out = append(out, w)
		}
	}
	return out
}

// Requests returns "METHOD path?query" for every request served.
func (c *Cluster) Requests() []string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]string(nil), c.requests...)
}

// Set replaces the data at a path (tests that change the cluster between calls).
func (c *Cluster) Set(path string, v any) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.Data[path] = v
}

func status(w http.ResponseWriter, code int, msg string) {
	reason := map[int]string{400: "BadRequest", 403: "Forbidden", 404: "NotFound", 409: "Conflict", 410: "Expired", 415: "UnsupportedMediaType", 422: "Invalid", 500: "InternalError"}[code]
	writeJSON(w, code, map[string]any{"kind": "Status", "apiVersion": "v1", "metadata": map[string]any{}, "status": "Failure", "message": msg, "reason": reason, "code": code})
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

// apiVersionOf: /api/v1/... → v1, /apis/g/v/... → g/v.
func apiVersionOf(path string) string {
	p := strings.Split(strings.Trim(path, "/"), "/")
	if len(p) >= 2 && p[0] == "api" {
		return p[1]
	}
	if len(p) >= 3 && p[0] == "apis" {
		return p[1] + "/" + p[2]
	}
	return "v1"
}

func withKind(o map[string]any, path string) map[string]any {
	if _, ok := o["kind"]; ok {
		return o
	}
	cp := make(map[string]any, len(o)+2)
	for k, v := range o {
		cp[k] = v
	}
	cp["kind"] = "Object"
	if _, ok := cp["apiVersion"]; !ok {
		cp["apiVersion"] = apiVersionOf(path)
	}
	return cp
}

func (c *Cluster) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	c.mu.Lock()
	c.requests = append(c.requests, r.Method+" "+r.URL.RequestURI())
	hook := c.Hook
	c.mu.Unlock()
	if hook != nil && hook(w, r, body) {
		return
	}
	path := r.URL.Path
	c.mu.Lock()
	for prefix, code := range c.Errors {
		if strings.HasPrefix(path, prefix) {
			c.mu.Unlock()
			status(w, code, fmt.Sprintf("%s is %d in this fake", path, code))
			return
		}
	}
	c.mu.Unlock()
	switch r.Method {
	case http.MethodGet:
		c.get(w, r)
	case http.MethodPost:
		c.post(w, r, body)
	case http.MethodPatch, http.MethodPut:
		c.write(w, r, body)
	case http.MethodDelete:
		c.delete(w, r)
	default:
		status(w, 405, "method not allowed")
	}
}

func (c *Cluster) discovery(w http.ResponseWriter, path string) bool {
	switch path {
	case "/api":
		writeJSON(w, 200, map[string]any{"kind": "APIVersions", "versions": []string{"v1"}, "serverAddressByClientCIDRs": []any{}})
		return true
	case "/apis":
		groups := map[string]map[string]bool{}
		c.mu.Lock()
		for p := range c.Data {
			s := strings.Split(strings.Trim(p, "/"), "/")
			if len(s) >= 3 && s[0] == "apis" {
				if groups[s[1]] == nil {
					groups[s[1]] = map[string]bool{}
				}
				groups[s[1]][s[2]] = true
			}
		}
		c.mu.Unlock()
		names := make([]string, 0, len(groups))
		for g := range groups {
			names = append(names, g)
		}
		sort.Strings(names)
		var list []any
		for _, g := range names {
			var vs []any
			var vnames []string
			for v := range groups[g] {
				vnames = append(vnames, v)
			}
			sort.Strings(vnames)
			for _, v := range vnames {
				vs = append(vs, map[string]any{"groupVersion": g + "/" + v, "version": v})
			}
			list = append(list, map[string]any{"name": g, "versions": vs, "preferredVersion": vs[0]})
		}
		writeJSON(w, 200, map[string]any{"kind": "APIGroupList", "apiVersion": "v1", "groups": list})
		return true
	}
	return false
}

func (c *Cluster) get(w http.ResponseWriter, r *http.Request) {
	path := r.URL.Path
	if c.discovery(w, path) {
		return
	}
	c.mu.Lock()
	v, ok := c.Data[path]
	c.mu.Unlock()
	if !ok {
		if path == "/api/v1" || strings.Count(strings.Trim(path, "/"), "/") == 2 && strings.HasPrefix(path, "/apis/") {
			writeJSON(w, 200, map[string]any{"kind": "APIResourceList", "groupVersion": strings.TrimPrefix(strings.TrimPrefix(path, "/apis/"), "/api/"), "resources": []any{}})
			return
		}
		status(w, 404, "the server could not find the requested resource")
		return
	}
	if path == "/version" {
		writeJSON(w, 200, v)
		return
	}
	switch x := v.(type) {
	case []any:
		c.list(w, r, x)
	case map[string]any:
		writeJSON(w, 200, withKind(x, path))
	default:
		writeJSON(w, 200, v)
	}
}

func matchesSelectors(o map[string]any, q url.Values) bool {
	if ls := q.Get("labelSelector"); ls != "" {
		labels := obj.StringMap(o, "metadata", "labels")
		for _, term := range strings.Split(ls, ",") {
			k, v, _ := strings.Cut(term, "=")
			if labels[k] != v {
				return false
			}
		}
	}
	if fs := q.Get("fieldSelector"); fs != "" {
		for _, term := range strings.Split(fs, ",") {
			k, v, _ := strings.Cut(term, "=")
			if obj.Str(o, strings.Split(k, ".")...) != v {
				return false
			}
		}
	}
	return true
}

func (c *Cluster) list(w http.ResponseWriter, r *http.Request, all []any) {
	q := r.URL.Query()
	var items []any
	for _, it := range all {
		o, ok := it.(map[string]any)
		if !ok || matchesSelectors(o, q) {
			items = append(items, it)
		}
	}
	start, _ := strconv.Atoi(q.Get("continue"))
	limit, _ := strconv.Atoi(q.Get("limit"))
	end := len(items)
	meta := map[string]any{"resourceVersion": "1"}
	if limit > 0 && start+limit < len(items) {
		end = start + limit
		meta["continue"] = strconv.Itoa(end)
		meta["remainingItemCount"] = len(items) - end
	}
	if start > len(items) {
		start = len(items)
	}
	page := items[start:end]
	if page == nil {
		page = []any{}
	}
	if strings.Contains(r.Header.Get("Accept"), "as=PartialObjectMetadataList") {
		var metas []any
		for _, it := range page {
			m := obj.Map(it, "metadata")
			if m == nil {
				m = map[string]any{}
			}
			metas = append(metas, map[string]any{"apiVersion": "meta.k8s.io/v1", "kind": "PartialObjectMetadata", "metadata": m})
		}
		if metas == nil {
			metas = []any{}
		}
		writeJSON(w, 200, map[string]any{"apiVersion": "meta.k8s.io/v1", "kind": "PartialObjectMetadataList", "metadata": meta, "items": metas})
		return
	}
	writeJSON(w, 200, map[string]any{"apiVersion": apiVersionOf(r.URL.Path), "kind": "List", "metadata": meta, "items": page})
}

func (c *Cluster) record(wr Write) {
	c.mu.Lock()
	c.writes = append(c.writes, wr)
	c.mu.Unlock()
}

func (c *Cluster) post(w http.ResponseWriter, r *http.Request, body []byte) {
	var b map[string]any
	_ = json.Unmarshal(body, &b)
	c.record(Write{Method: r.Method, Path: r.URL.Path, Body: b, ContentType: r.Header.Get("Content-Type")})
	if strings.HasSuffix(r.URL.Path, "/selfsubjectaccessreviews") {
		a := obj.Map(b, "spec", "resourceAttributes")
		key := obj.Str(a, "resource")
		if s := obj.Str(a, "subresource"); s != "" {
			key += "/" + s
		}
		key += "/" + obj.Str(a, "verb")
		allowed := true
		c.mu.Lock()
		if v, ok := c.Allow[key+"@"+obj.Str(a, "namespace")]; ok {
			allowed = v
		} else if v, ok := c.Allow[key]; ok {
			allowed = v
		}
		c.mu.Unlock()
		out := map[string]any{}
		for k, v := range b {
			out[k] = v
		}
		out["status"] = map[string]any{"allowed": allowed}
		writeJSON(w, 201, out)
		return
	}
	writeJSON(w, 201, withKind(b, r.URL.Path))
}

func (c *Cluster) write(w http.ResponseWriter, r *http.Request, body []byte) {
	ct := r.Header.Get("Content-Type")
	var b map[string]any
	if err := json.Unmarshal(body, &b); err != nil {
		status(w, 400, "body isn't JSON")
		return
	}
	q := r.URL.Query()
	wr := Write{Method: r.Method, Path: r.URL.Path, Body: b, FieldManager: q.Get("fieldManager"), Force: q.Get("force") == "true", ContentType: ct}
	parts := strings.Split(strings.Trim(r.URL.Path, "/"), "/")
	resource := ""
	if len(parts) >= 2 {
		resource = parts[len(parts)-2]
		if parts[len(parts)-1] == "status" && len(parts) >= 3 {
			resource = parts[len(parts)-3]
		}
	}
	verb := "patch"
	if r.Method == http.MethodPut {
		verb = "update"
	}
	c.mu.Lock()
	denied := c.Deny[resource+"/"+verb]
	c.mu.Unlock()
	if denied {
		status(w, 403, fmt.Sprintf("%s is forbidden: the fake denies %s %s", resource, verb, resource))
		return
	}
	if ct == "application/apply-patch+yaml" && wr.FieldManager == "" {
		status(w, 400, "fieldManager is required for apply requests")
		return
	}
	c.record(wr)
	if ct == "application/apply-patch+yaml" && c.ReflectCRDApply && resource == "customresourcedefinitions" {
		c.mu.Lock()
		const listPath = "/apis/apiextensions.k8s.io/v1/customresourcedefinitions"
		list, _ := c.Data[listPath].([]any)
		stored := map[string]any{}
		for k, v := range b {
			stored[k] = v
		}
		var storedVersions []any
		for _, v := range obj.Slice(b, "spec", "versions") {
			if obj.Bool(v, "storage") {
				storedVersions = append(storedVersions, obj.Str(v, "name"))
			}
		}
		stored["status"] = map[string]any{"storedVersions": storedVersions}
		name := obj.Str(b, "metadata", "name")
		replaced := false
		for i, it := range list {
			if obj.Str(it, "metadata", "name") == name {
				list[i] = stored
				replaced = true
			}
		}
		if !replaced {
			list = append(list, stored)
		}
		c.Data[listPath] = list
		c.mu.Unlock()
	}
	writeJSON(w, 200, withKind(b, r.URL.Path))
}

// delete removes the object at the path (recorded; 404 when there is none, 403 when denied).
func (c *Cluster) delete(w http.ResponseWriter, r *http.Request) {
	parts := strings.Split(strings.Trim(r.URL.Path, "/"), "/")
	resource := ""
	if len(parts) >= 2 {
		resource = parts[len(parts)-2]
	}
	c.mu.Lock()
	denied := c.Deny[resource+"/delete"]
	_, exists := c.Data[r.URL.Path]
	c.mu.Unlock()
	if denied {
		status(w, 403, fmt.Sprintf("%s is forbidden: the fake denies delete %s", resource, resource))
		return
	}
	c.record(Write{Method: r.Method, Path: r.URL.Path})
	if !exists {
		status(w, 404, "not found")
		return
	}
	c.mu.Lock()
	delete(c.Data, r.URL.Path)
	c.mu.Unlock()
	writeJSON(w, 200, map[string]any{"kind": "Status", "apiVersion": "v1", "metadata": map[string]any{}, "status": "Success", "code": 200})
}
