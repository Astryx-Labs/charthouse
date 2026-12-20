// Package kube is the agent's Kubernetes access: client-go's dynamic, metadata and discovery clients behind a small
// path-addressed interface (the same paths the TypeScript agent used, so collectors read like the API).
//
//	in cluster    the pod's service account (client-go re-reads the projected token as it rotates)
//	KUBE_API_URL  any URL that needs no credentials, e.g. `kubectl proxy` on http://127.0.0.1:8001 (local runs) or
//	              a test server
//
// Reads: Get, List (paged, 500 a page), ListMetadata and Count (PartialObjectMetadataList: contents never transferred).
// Writes exist only for verified signed commands and the bootstrap token Secret: a SelfSubjectAccessReview POST,
// server-side apply, no-op PUTs, merge patches, and deleting the one admission policy a signed command names.
package kube

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"time"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/discovery"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/metadata"
	"k8s.io/client-go/rest"
)

// Object is a decoded Kubernetes object (or any JSON object).
type Object = map[string]any

// Page is one page of a list.
type Page struct {
	Items              []Object
	Continue           string
	RemainingItemCount *int64
}

// Client is everything the agent does with the Kubernetes API.
type Client interface {
	// Get an object; nil (no error) on 404 (an API group that isn't installed, an object that doesn't exist).
	Get(ctx context.Context, path string) (Object, error)
	// List every item, following continue tokens. Empty when the resource isn't installed (404).
	List(ctx context.Context, path string, opts ListOptions) ([]Object, error)
	// ListMetadata lists metadata only. Empty when not installed (404).
	ListMetadata(ctx context.Context, path string, opts ListOptions) ([]Object, error)
	// ListEach lists every item page by page (pageSize a page), calling fn for each, so a large list (Helm release
	// Secrets) is never held whole. Nothing when not installed (404).
	ListEach(ctx context.Context, path string, opts ListOptions, pageSize int64, fn func(Object)) error
	// Count counts objects, metadata-only. Nil when not installed or not allowed.
	Count(ctx context.Context, path string) (*int, error)
	// Post creates (SelfSubjectAccessReviews).
	Post(ctx context.Context, path string, body Object) (Object, error)
	// Apply is a server-side apply with a field manager; force only when asked (CRD apply adopting Helm's fields).
	Apply(ctx context.Context, path string, body Object, fieldManager string, force bool) (Object, error)
	// ListPage lists one page (storage-version migrations). Errors are *Error (410 when the continue token expired).
	ListPage(ctx context.Context, path string, limit int64, cont string) (Page, error)
	// Replace PUTs an object back (a migrate-storage no-op update). Errors are *Error (409 on a conflict).
	Replace(ctx context.Context, path string, body Object) (Object, error)
	// MergePatch is a JSON merge patch (a CRD's status.storedVersions; the bootstrap token Secret).
	MergePatch(ctx context.Context, path string, body Object) (Object, error)
	// Delete deletes one object (an admission policy a signed command removes); false, no error, when it didn't exist.
	Delete(ctx context.Context, path string) (bool, error)
	// ServerVersion is GET /version's gitVersion ("" when unknown).
	ServerVersion(ctx context.Context) (string, error)
	// GroupVersions the cluster serves ("v1", "apps/v1", …), from discovery.
	GroupVersions(ctx context.Context) ([]string, error)
}

// ListOptions narrow a list.
type ListOptions struct {
	LabelSelector string
	FieldSelector string
}

// Error is a Kubernetes API error with its HTTP status (409 for conflicts, 403 for RBAC, 410 for expired continue
// tokens).
type Error struct {
	Status  int
	Message string
}

func (e *Error) Error() string { return e.Message }

// StatusOf returns the HTTP status of a kube error, 0 when it isn't one.
func StatusOf(err error) int {
	var ke *Error
	if errors.As(err, &ke) {
		return ke.Status
	}
	return 0
}

// Ref is a parsed API path.
type Ref struct {
	GVR         schema.GroupVersionResource
	Namespace   string
	Name        string
	Subresource string
}

// ParsePath splits /api/v1[/namespaces/<ns>]/<resource>[/<name>[/<sub>]] and the /apis/<group>/<version>/… form.
// `/api/v1/namespaces` and `/api/v1/namespaces/<name>` are the namespaces resource itself.
func ParsePath(p string) (Ref, error) {
	u, err := url.Parse(p)
	if err != nil {
		return Ref{}, err
	}
	parts := strings.Split(strings.Trim(u.Path, "/"), "/")
	for i, s := range parts {
		if d, err := url.PathUnescape(s); err == nil {
			parts[i] = d
		}
	}
	var r Ref
	switch {
	case len(parts) >= 3 && parts[0] == "api":
		r.GVR.Version = parts[1]
		parts = parts[2:]
	case len(parts) >= 4 && parts[0] == "apis":
		r.GVR.Group, r.GVR.Version = parts[1], parts[2]
		parts = parts[3:]
	default:
		return Ref{}, fmt.Errorf("not a resource path: %s", p)
	}
	if len(parts) >= 3 && parts[0] == "namespaces" {
		r.Namespace = parts[1]
		parts = parts[2:]
	}
	if len(parts) == 0 || len(parts) > 3 {
		return Ref{}, fmt.Errorf("not a resource path: %s", p)
	}
	r.GVR.Resource = parts[0]
	if len(parts) > 1 {
		r.Name = parts[1]
	}
	if len(parts) > 2 {
		r.Subresource = parts[2]
	}
	return r, nil
}

// Config is how to reach the API server.
type Config struct {
	Rest *rest.Config
}

// ConfigFromEnv: KUBE_API_URL (no credentials) when set, else the in-cluster service account.
func ConfigFromEnv(getenv func(string) string) (*rest.Config, error) {
	var cfg *rest.Config
	if u := strings.TrimRight(getenv("KUBE_API_URL"), "/"); u != "" {
		cfg = &rest.Config{Host: u}
	} else {
		c, err := rest.InClusterConfig()
		if err != nil {
			return nil, fmt.Errorf("not running in a cluster and KUBE_API_URL is not set (for local runs: `kubectl proxy`, then KUBE_API_URL=http://127.0.0.1:8001): %w", err)
		}
		cfg = c
	}
	// The agent's request rate is set by its report interval; client-go's default 5 QPS would only slow a report down.
	cfg.QPS = 50
	cfg.Burst = 100
	cfg.Timeout = 30 * time.Second
	cfg.UserAgent = "charthouse-agent"
	return cfg, nil
}

type client struct {
	dyn  dynamic.Interface
	meta metadata.Interface
	disc discovery.DiscoveryInterface
}

// New builds the client-go clients for a config.
func New(cfg *rest.Config) (Client, error) {
	dyn, err := dynamic.NewForConfig(cfg)
	if err != nil {
		return nil, err
	}
	meta, err := metadata.NewForConfig(cfg)
	if err != nil {
		return nil, err
	}
	disc, err := discovery.NewDiscoveryClientForConfig(cfg)
	if err != nil {
		return nil, err
	}
	return &client{dyn: dyn, meta: meta, disc: disc}, nil
}

func (c *client) res(r Ref) dynamic.ResourceInterface {
	ri := c.dyn.Resource(r.GVR)
	if r.Namespace != "" {
		return ri.Namespace(r.Namespace)
	}
	return ri
}

func subs(r Ref) []string {
	if r.Subresource != "" {
		return []string{r.Subresource}
	}
	return nil
}

// wrap turns client-go errors into *Error with the status code and the server's message.
func wrap(method, path string, err error) error {
	if err == nil {
		return nil
	}
	var st apierrors.APIStatus
	if errors.As(err, &st) {
		s := st.Status()
		msg := fmt.Sprintf("%s %s: %d %s", method, strings.SplitN(path, "?", 2)[0], s.Code, s.Message)
		if len(msg) > 500 {
			msg = msg[:500]
		}
		return &Error{Status: int(s.Code), Message: msg}
	}
	return fmt.Errorf("%s %s: %w", method, strings.SplitN(path, "?", 2)[0], err)
}

func (c *client) Get(ctx context.Context, path string) (Object, error) {
	r, err := ParsePath(path)
	if err != nil {
		return nil, err
	}
	u, err := c.res(r).Get(ctx, r.Name, metav1.GetOptions{}, subs(r)...)
	if apierrors.IsNotFound(err) {
		return nil, nil
	}
	if err != nil {
		return nil, wrap("GET", path, err)
	}
	return u.Object, nil
}

func (c *client) List(ctx context.Context, path string, opts ListOptions) ([]Object, error) {
	r, err := ParsePath(path)
	if err != nil {
		return nil, err
	}
	var out []Object
	cont := ""
	for {
		l, err := c.res(r).List(ctx, metav1.ListOptions{Limit: 500, Continue: cont, LabelSelector: opts.LabelSelector, FieldSelector: opts.FieldSelector})
		if apierrors.IsNotFound(err) {
			return out, nil
		}
		if err != nil {
			return nil, wrap("GET", path, err)
		}
		for i := range l.Items {
			out = append(out, l.Items[i].Object)
		}
		cont = l.GetContinue()
		if cont == "" {
			return out, nil
		}
	}
}

func (c *client) ListEach(ctx context.Context, path string, opts ListOptions, pageSize int64, fn func(Object)) error {
	r, err := ParsePath(path)
	if err != nil {
		return err
	}
	cont := ""
	for {
		l, err := c.res(r).List(ctx, metav1.ListOptions{Limit: pageSize, Continue: cont, LabelSelector: opts.LabelSelector, FieldSelector: opts.FieldSelector})
		if apierrors.IsNotFound(err) {
			return nil
		}
		if err != nil {
			return wrap("GET", path, err)
		}
		for i := range l.Items {
			fn(l.Items[i].Object)
			l.Items[i].Object = nil // let the page's items go as soon as they're handled
		}
		cont = l.GetContinue()
		if cont == "" {
			return nil
		}
	}
}

func (c *client) metaList(ctx context.Context, path string, opts ListOptions, forbiddenOK bool, each func(metav1.PartialObjectMetadata)) (bool, error) {
	r, err := ParsePath(path)
	if err != nil {
		return false, err
	}
	ri := c.meta.Resource(r.GVR)
	var lister interface {
		List(context.Context, metav1.ListOptions) (*metav1.PartialObjectMetadataList, error)
	} = ri
	if r.Namespace != "" {
		lister = ri.Namespace(r.Namespace)
	}
	cont := ""
	for {
		l, err := lister.List(ctx, metav1.ListOptions{Limit: 500, Continue: cont, LabelSelector: opts.LabelSelector, FieldSelector: opts.FieldSelector})
		if apierrors.IsNotFound(err) || (forbiddenOK && apierrors.IsForbidden(err)) {
			return false, nil
		}
		if err != nil {
			return false, wrap("GET", path, err)
		}
		for _, it := range l.Items {
			each(it)
		}
		cont = l.Continue
		if cont == "" {
			return true, nil
		}
	}
}

func (c *client) ListMetadata(ctx context.Context, path string, opts ListOptions) ([]Object, error) {
	var out []Object
	_, err := c.metaList(ctx, path, opts, false, func(m metav1.PartialObjectMetadata) {
		obj, err := toObject(m.ObjectMeta)
		if err == nil {
			out = append(out, Object{"metadata": obj})
		}
	})
	return out, err
}

func (c *client) Count(ctx context.Context, path string) (*int, error) {
	n := 0
	ok, err := c.metaList(ctx, path, ListOptions{}, true, func(metav1.PartialObjectMetadata) { n++ })
	if err != nil || !ok {
		return nil, err
	}
	return &n, nil
}

func (c *client) Post(ctx context.Context, path string, body Object) (Object, error) {
	r, err := ParsePath(path)
	if err != nil {
		return nil, err
	}
	u, err := c.res(r).Create(ctx, &unstructured.Unstructured{Object: body}, metav1.CreateOptions{}, subs(r)...)
	if err != nil {
		return nil, wrap("POST", path, err)
	}
	return u.Object, nil
}

func (c *client) Apply(ctx context.Context, path string, body Object, fieldManager string, force bool) (Object, error) {
	r, err := ParsePath(path)
	if err != nil {
		return nil, err
	}
	data, err := json.Marshal(body) // JSON is YAML: the apply patch is sent as JSON
	if err != nil {
		return nil, err
	}
	f := force
	u, err := c.res(r).Patch(ctx, r.Name, types.ApplyPatchType, data, metav1.PatchOptions{FieldManager: fieldManager, Force: &f}, subs(r)...)
	if err != nil {
		return nil, wrap("PATCH", path, err)
	}
	return u.Object, nil
}

func (c *client) ListPage(ctx context.Context, path string, limit int64, cont string) (Page, error) {
	r, err := ParsePath(path)
	if err != nil {
		return Page{}, err
	}
	ctx, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()
	l, err := c.res(r).List(ctx, metav1.ListOptions{Limit: limit, Continue: cont})
	if err != nil {
		return Page{}, wrap("GET", path, err)
	}
	p := Page{Continue: l.GetContinue(), RemainingItemCount: l.GetRemainingItemCount()}
	for i := range l.Items {
		p.Items = append(p.Items, l.Items[i].Object)
	}
	return p, nil
}

func (c *client) Replace(ctx context.Context, path string, body Object) (Object, error) {
	r, err := ParsePath(path)
	if err != nil {
		return nil, err
	}
	u, err := c.res(r).Update(ctx, &unstructured.Unstructured{Object: body}, metav1.UpdateOptions{}, subs(r)...)
	if err != nil {
		return nil, wrap("PUT", path, err)
	}
	return u.Object, nil
}

func (c *client) MergePatch(ctx context.Context, path string, body Object) (Object, error) {
	r, err := ParsePath(path)
	if err != nil {
		return nil, err
	}
	data, err := json.Marshal(body)
	if err != nil {
		return nil, err
	}
	u, err := c.res(r).Patch(ctx, r.Name, types.MergePatchType, data, metav1.PatchOptions{}, subs(r)...)
	if err != nil {
		return nil, wrap("PATCH", path, err)
	}
	return u.Object, nil
}

func (c *client) Delete(ctx context.Context, path string) (bool, error) {
	r, err := ParsePath(path)
	if err != nil {
		return false, err
	}
	err = c.res(r).Delete(ctx, r.Name, metav1.DeleteOptions{}, subs(r)...)
	if apierrors.IsNotFound(err) {
		return false, nil
	}
	if err != nil {
		return false, wrap("DELETE", path, err)
	}
	return true, nil
}

func (c *client) ServerVersion(ctx context.Context) (string, error) {
	body, err := c.disc.RESTClient().Get().AbsPath("/version").Do(ctx).Raw()
	if err != nil {
		var st apierrors.APIStatus
		if errors.As(err, &st) && st.Status().Code == http.StatusNotFound {
			return "", nil
		}
		return "", wrap("GET", "/version", err)
	}
	var v struct {
		GitVersion string `json:"gitVersion"`
	}
	_ = json.Unmarshal(body, &v)
	return v.GitVersion, nil
}

func (c *client) GroupVersions(ctx context.Context) ([]string, error) {
	groups, err := c.disc.ServerGroups()
	if err != nil {
		return nil, err
	}
	var out []string
	for _, g := range groups.Groups {
		for _, v := range g.Versions {
			out = append(out, v.GroupVersion)
		}
	}
	return out, nil
}

func toObject(v any) (Object, error) {
	b, err := json.Marshal(v)
	if err != nil {
		return nil, err
	}
	var out Object
	return out, json.Unmarshal(b, &out)
}

// AccessAttrs are SelfSubjectAccessReview resource attributes.
type AccessAttrs struct {
	Group       string
	Resource    string
	Verb        string
	Namespace   string
	Subresource string
}

// AccessReview asks "may the agent do this?" (cluster-wide when no namespace). Nil when it couldn't ask.
func AccessReview(ctx context.Context, c Client, a AccessAttrs) *bool {
	attrs := Object{"group": a.Group, "resource": a.Resource, "verb": a.Verb}
	if a.Namespace != "" {
		attrs["namespace"] = a.Namespace
	}
	if a.Subresource != "" {
		attrs["subresource"] = a.Subresource
	}
	r, err := c.Post(ctx, "/apis/authorization.k8s.io/v1/selfsubjectaccessreviews", Object{
		"apiVersion": "authorization.k8s.io/v1",
		"kind":       "SelfSubjectAccessReview",
		"spec":       Object{"resourceAttributes": attrs},
	})
	if err != nil {
		return nil
	}
	allowed := false
	if st, ok := r["status"].(map[string]any); ok {
		allowed, _ = st["allowed"].(bool)
	}
	return &allowed
}
