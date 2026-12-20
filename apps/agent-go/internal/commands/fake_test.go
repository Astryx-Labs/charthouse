package commands

import (
	"context"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"errors"
	"os"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/core"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/kube"
)

const testCRD = "widgets.example.com"
const testCRDPath = "/apis/apiextensions.k8s.io/v1/customresourcedefinitions/" + testCRD

type stored struct {
	obj      map[string]any
	storedAs string
	rv       int
}

type patch struct {
	Path string
	Body map[string]any
}

// migrationAPI is migrate-storage.test.ts's fake API server: one CRD, its objects, and the writes it saw.
type migrationAPI struct {
	kube.Client // unused methods panic
	t           *testing.T
	crdRV       int
	storage     string
	crd         map[string]any
	objects     map[string]*stored
	puts        []string
	patches     []patch
	lists       int
	conflicts   map[string]int
	failing     map[string]bool
	vanishing   map[string]bool
	expireOn    int
	reviews     []map[string]any
	allow       map[string]bool
}

type fakeObj struct{ Namespace, Name string }

func newMigrationAPI(t *testing.T, objects []fakeObj, storedVersions []string, storage, scope string, allow map[string]bool) *migrationAPI {
	if storage == "" {
		storage = "v1"
	}
	if scope == "" {
		scope = "Namespaced"
	}
	if storedVersions == nil {
		storedVersions = []string{"v1alpha1", "v1"}
	}
	sv := []any{}
	for _, v := range storedVersions {
		sv = append(sv, v)
	}
	a := &migrationAPI{t: t, crdRV: 100, storage: storage, objects: map[string]*stored{}, conflicts: map[string]int{}, failing: map[string]bool{}, vanishing: map[string]bool{}, allow: allow}
	a.crd = map[string]any{
		"metadata": map[string]any{"name": testCRD},
		"spec": map[string]any{"group": "example.com", "scope": scope, "names": map[string]any{"plural": "widgets", "kind": "Widget"}, "versions": []any{
			map[string]any{"name": "v1alpha1", "served": true, "storage": storage == "v1alpha1"},
			map[string]any{"name": "v1", "served": true, "storage": storage == "v1"},
		}},
		"status": map[string]any{"storedVersions": sv},
	}
	for _, x := range objects {
		key := core.ObjectKey(x.Namespace, x.Name)
		meta := map[string]any{"name": x.Name, "resourceVersion": "1"}
		if x.Namespace != "" {
			meta["namespace"] = x.Namespace
		}
		a.objects[key] = &stored{obj: map[string]any{"apiVersion": "example.com/v1", "kind": "Widget", "metadata": meta, "spec": map[string]any{"size": float64(len(key))}}, storedAs: "v1alpha1", rv: 1}
	}
	return a
}

func deepCopy(v any) map[string]any {
	b, _ := json.Marshal(v)
	var out map[string]any
	_ = json.Unmarshal(b, &out)
	return out
}

func (a *migrationAPI) storedVersions() string {
	return strings.Join(toStrings(a.crd["status"].(map[string]any)["storedVersions"]), ",")
}

func toStrings(v any) []string {
	var out []string
	switch x := v.(type) {
	case []any:
		for _, s := range x {
			out = append(out, s.(string))
		}
	case []string:
		out = x
	}
	return out
}

var reNsKey = regexp.MustCompile(`/namespaces/([^/]+)/widgets/([^/]+)$`)
var reKey = regexp.MustCompile(`/widgets/([^/]+)$`)

func keyOfPath(p string) string {
	if m := reNsKey.FindStringSubmatch(p); m != nil {
		return m[1] + "/" + m[2]
	}
	if m := reKey.FindStringSubmatch(p); m != nil {
		return m[1]
	}
	return ""
}

func (a *migrationAPI) withRV(s *stored) map[string]any {
	o := deepCopy(s.obj)
	o["metadata"].(map[string]any)["resourceVersion"] = strconv.Itoa(s.rv)
	return o
}

func (a *migrationAPI) Get(_ context.Context, path string) (kube.Object, error) {
	if path == testCRDPath {
		c := deepCopy(a.crd)
		c["metadata"].(map[string]any)["resourceVersion"] = strconv.Itoa(a.crdRV)
		return c, nil
	}
	if s := a.objects[keyOfPath(path)]; s != nil {
		return a.withRV(s), nil
	}
	return nil, nil
}

func (a *migrationAPI) ListPage(_ context.Context, path string, limit int64, cont string) (kube.Page, error) {
	if path != "/apis/example.com/"+a.storage+"/widgets" {
		a.t.Fatalf("list path %s", path)
	}
	a.lists++
	if cont != "" && a.expireOn == a.lists {
		return kube.Page{}, &kube.Error{Status: 410, Message: "The provided continue parameter is too old"}
	}
	keys := make([]string, 0, len(a.objects))
	for k := range a.objects {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	start := 0
	if cont != "" {
		start, _ = strconv.Atoi(cont)
	}
	end := min(start+int(limit), len(keys))
	page := kube.Page{}
	for _, k := range keys[start:end] {
		page.Items = append(page.Items, a.withRV(a.objects[k]))
	}
	if end < len(keys) {
		page.Continue = strconv.Itoa(end)
		n := int64(len(keys) - end)
		page.RemainingItemCount = &n
	}
	return page, nil
}

func (a *migrationAPI) Replace(_ context.Context, path string, body kube.Object) (kube.Object, error) {
	key := keyOfPath(path)
	a.puts = append(a.puts, key)
	if a.vanishing[key] {
		delete(a.objects, key)
	}
	s := a.objects[key]
	if s == nil {
		return nil, &kube.Error{Status: 404, Message: `widgets "` + key + `" not found`}
	}
	if a.conflicts[key] > 0 {
		a.conflicts[key]--
		s.rv++
		return nil, &kube.Error{Status: 409, Message: "the object has been modified; please apply your changes to the latest version and try again"}
	}
	if a.failing[key] {
		return nil, &kube.Error{Status: 422, Message: "admission webhook denied " + key}
	}
	if body["metadata"].(map[string]any)["resourceVersion"] != strconv.Itoa(s.rv) {
		return nil, &kube.Error{Status: 409, Message: "stale resourceVersion"}
	}
	b1, _ := json.Marshal(body["spec"])
	b2, _ := json.Marshal(s.obj["spec"])
	if string(b1) != string(b2) {
		a.t.Errorf("not a no-op update: %s vs %s", b1, b2)
	}
	s.storedAs = strings.Split(body["apiVersion"].(string), "/")[1]
	s.rv++
	return body, nil
}

func (a *migrationAPI) MergePatch(_ context.Context, path string, body kube.Object) (kube.Object, error) {
	a.patches = append(a.patches, patch{path, deepCopy(body)})
	if body["metadata"].(map[string]any)["resourceVersion"] != strconv.Itoa(a.crdRV) {
		return nil, &kube.Error{Status: 409, Message: "crd changed"}
	}
	a.crd["status"].(map[string]any)["storedVersions"] = body["status"].(map[string]any)["storedVersions"]
	a.crdRV++
	return body, nil
}

func (a *migrationAPI) Post(_ context.Context, _ string, body kube.Object) (kube.Object, error) {
	attrs := body["spec"].(kube.Object)["resourceAttributes"].(kube.Object)
	a.reviews = append(a.reviews, attrs)
	k := attrs["resource"].(string)
	if sub, ok := attrs["subresource"].(string); ok {
		k += "/" + sub
	}
	k += ":" + attrs["verb"].(string)
	allowed, ok := a.allow[k]
	if !ok {
		allowed = true
	}
	return kube.Object{"status": map[string]any{"allowed": allowed}}, nil
}

func (a *migrationAPI) Apply(context.Context, string, kube.Object, string, bool) (kube.Object, error) {
	return nil, errors.New("not used")
}

func many(n int) []fakeObj {
	out := make([]fakeObj, n)
	for i := range out {
		ns := "team-a"
		if i%2 == 1 {
			ns = "team-b"
		}
		out[i] = fakeObj{ns, "w-" + leftPad(strconv.Itoa(i), 3)}
	}
	return out
}

func leftPad(s string, n int) string { return strings.Repeat("0", max(0, n-len(s))) + s }

// Signing, as the hub does (core/commands signEnvelope).
type signer struct {
	priv ed25519.PrivateKey
	pub  ed25519.PublicKey
}

func newSigner() signer {
	pub, priv, _ := ed25519.GenerateKey(nil)
	return signer{priv, pub}
}

type envelopeOpts struct {
	ID, ClusterID, OrganizationID, Nonce string
	IssuedAt, ExpiresAt                  time.Time
}

func (s signer) sign(t *testing.T, kind string, payload map[string]any, e envelopeOpts) map[string]any {
	t.Helper()
	if e.ID == "" {
		e.ID = uuid.NewString()
	}
	if e.Nonce == "" {
		e.Nonce = uuid.NewString()
	}
	if e.IssuedAt.IsZero() {
		e.IssuedAt = time.Now()
		e.ExpiresAt = e.IssuedAt.Add(10 * time.Minute)
	}
	digest, err := core.PayloadDigest(payload)
	if err != nil {
		t.Fatal(err)
	}
	env := map[string]any{"id": e.ID, "clusterId": e.ClusterID, "organizationId": e.OrganizationID, "issuedAt": core.ISO(e.IssuedAt), "expiresAt": core.ISO(e.ExpiresAt), "nonce": e.Nonce, "kind": kind, "payload": payload, "payloadSha256": digest}
	canon, err := core.CanonicalJSON(env)
	if err != nil {
		t.Fatal(err)
	}
	return map[string]any{"envelope": env, "signature": base64.StdEncoding.EncodeToString(ed25519.Sign(s.priv, []byte(canon))), "keyId": core.KeyID(s.pub)}
}

func uuidString() string { return uuid.NewString() }

func writeFileErr(path, body string) error { return os.WriteFile(path, []byte(body), 0o600) }
