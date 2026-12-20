package commands

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/testvec"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"sigs.k8s.io/yaml"

	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/core"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/fakekube"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/jsonx"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/kube"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/report"
)

const (
	testOrg   = "org-test"
	testToken = "chagent_supersecretagenttoken"
)

var testCluster = uuid.NewString()

func kubeFor(t *testing.T, c *fakekube.Cluster) kube.Client {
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

func newFake(t *testing.T, data map[string]any) (*fakekube.Cluster, kube.Client) {
	c := fakekube.New(data)
	t.Cleanup(c.Close)
	return c, kubeFor(t, c)
}

// fakeHelm records what it was asked to run and prints a line with secrets (and the values, as an error message
// quoting values might).
type fakeHelm struct {
	mu   sync.Mutex
	reqs []HelmRequest
	fail bool
}

func (h *fakeHelm) Version() string { return "v4.3.3" }

func (h *fakeHelm) Run(_ context.Context, r HelmRequest) HelmResult {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.reqs = append(h.reqs, r)
	vals, _ := json.Marshal(r.Values)
	res := HelmResult{Stdout: "Release has been upgraded. password: hunter2 token " + testToken + "\n" + string(vals) + "\n", Stderr: "something on stderr\n"}
	if h.fail {
		res.Err = io.ErrUnexpectedEOF
	}
	return res
}

func (h *fakeHelm) ran() bool { h.mu.Lock(); defer h.mu.Unlock(); return len(h.reqs) > 0 }
func (h *fakeHelm) last() HelmRequest {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.reqs[len(h.reqs)-1]
}

type exOpts struct {
	kube       kube.Client
	helm       Helm
	seen       *SeenStore
	archive    []byte
	noIdentity bool
	ageKey     string
	wait       time.Duration
	signatures SignatureChecker
}

var testSigner = newSigner()

func executor(t *testing.T, o exOpts) *Executor {
	t.Helper()
	if o.kube == nil {
		_, o.kube = newFake(t, map[string]any{})
	}
	if o.seen == nil {
		o.seen = NewSeenStore("")
	}
	if o.archive == nil {
		o.archive = []byte{1, 2, 3}
	}
	return NewExecutor(Options{
		Kube: o.kube, Helm: o.helm, PublicKey: testSigner.pub, Seen: o.seen, Secrets: []string{testToken},
		Identity: func() *Identity {
			if o.noIdentity {
				return nil
			}
			return &Identity{testCluster, testOrg}
		},
		FetchArchive: func(context.Context, string) (*http.Response, error) {
			return &http.Response{StatusCode: 200, Body: io.NopCloser(bytes.NewReader(o.archive))}, nil
		},
		SopsAgeKeyFile: o.ageKey, SecretWait: o.wait, SecretPoll: 5 * time.Millisecond,
		Sleep: noSleep, MigrationPageSize: 2, Signatures: o.signatures,
	})
}

func sign(t *testing.T, kind string, payload map[string]any, e envelopeOpts) any {
	if e.ClusterID == "" {
		e.ClusterID = testCluster
	}
	if e.OrganizationID == "" {
		e.OrganizationID = testOrg
	}
	// Through JSON, as leased commands arrive.
	b, _ := json.Marshal(testSigner.sign(t, kind, payload, e))
	v, err := jsonx.DecodeJS(b)
	if err != nil {
		t.Fatal(err)
	}
	return v
}

func upgradePayload() map[string]any {
	return map[string]any{"release": "web", "namespace": "apps", "chart": map[string]any{"ociRef": "oci://ghcr.io/acme/charts/web", "version": "1.2.0"}, "version": "1.2.0", "valuesYaml": "replicaCount: 2\n", "atomic": true, "timeoutSeconds": 120}
}

func with(m map[string]any, kv ...any) map[string]any {
	out := map[string]any{}
	for k, v := range m {
		out[k] = v
	}
	for i := 0; i < len(kv); i += 2 {
		out[kv[i].(string)] = kv[i+1]
	}
	return out
}

func msg(o Outcome) string {
	if o.Result.Message == nil {
		return ""
	}
	return *o.Result.Message
}

func TestHelmUpgradeFromOCI(t *testing.T) {
	h := &fakeHelm{}
	out := executor(t, exOpts{helm: h}).Execute(context.Background(), sign(t, "helm-upgrade", upgradePayload(), envelopeOpts{}))
	if out.Result.Outcome != "succeeded" || *out.Result.ExitCode != 0 || msg(out) != "v4.3.3: upgrade ok" {
		t.Fatalf("%+v %s", out.Result, msg(out))
	}
	r := h.last()
	if r.Action != "upgrade" || r.Release != "web" || r.Namespace != "apps" || r.OCIRef != "oci://ghcr.io/acme/charts/web" || r.Version != "1.2.0" || !r.Atomic || r.Timeout != 120*time.Second || r.Chart != nil {
		t.Errorf("request %+v", r)
	}
	if b, _ := json.Marshal(r.Values); string(b) != `{"replicaCount":2}` {
		t.Errorf("values %s", b)
	}
	if strings.Contains(out.Result.StdoutTail, "hunter2") || strings.Contains(out.Result.StdoutTail, testToken) || !strings.Contains(out.Result.StderrTail, "something on stderr") || *out.Result.DurationMs < 0 {
		t.Errorf("tails %+v", out.Result)
	}
}

func TestHelmUpgradeArchive(t *testing.T) {
	h := &fakeHelm{}
	chart := []byte("a chart archive")
	sha := core.SHA256Hex(chart)
	id := uuid.NewString()
	good := executor(t, exOpts{helm: h, archive: chart}).Execute(context.Background(), sign(t, "helm-upgrade", with(upgradePayload(), "chart", map[string]any{"archivePath": core.ArchivePathFor(id), "sha256": sha}), envelopeOpts{ID: id}))
	if good.Result.Outcome != "succeeded" || string(h.last().Chart) != "a chart archive" || h.last().OCIRef != "" {
		t.Fatalf("%+v", good.Result)
	}
	id2 := uuid.NewString()
	bad := executor(t, exOpts{helm: h, archive: []byte{9}}).Execute(context.Background(), sign(t, "helm-upgrade", with(upgradePayload(), "chart", map[string]any{"archivePath": core.ArchivePathFor(id2), "sha256": sha}), envelopeOpts{ID: id2}))
	if bad.Result.Outcome != "rejected" || !strings.Contains(msg(bad), "sha256") {
		t.Errorf("%+v", bad.Result)
	}
	other := executor(t, exOpts{helm: h, archive: chart}).Execute(context.Background(), sign(t, "helm-upgrade", with(upgradePayload(), "chart", map[string]any{"archivePath": core.ArchivePathFor(uuid.NewString()), "sha256": nil}), envelopeOpts{}))
	if other.Result.Outcome != "rejected" {
		t.Errorf("%+v", other.Result)
	}
	big := make([]byte, MaxArchiveBytes+1)
	id3 := uuid.NewString()
	over := executor(t, exOpts{helm: h, archive: big}).Execute(context.Background(), sign(t, "helm-upgrade", with(upgradePayload(), "chart", map[string]any{"archivePath": core.ArchivePathFor(id3), "sha256": nil}), envelopeOpts{ID: id3}))
	if over.Result.Outcome != "rejected" || msg(over) != "chart archive over 20 MiB" {
		t.Errorf("%+v", over.Result)
	}
}

func TestHelmFailureAndReplay(t *testing.T) {
	h := &fakeHelm{fail: true}
	out := executor(t, exOpts{helm: h}).Execute(context.Background(), sign(t, "helm-rollback", map[string]any{"release": "web", "namespace": "apps", "revision": 0, "timeoutSeconds": 60}, envelopeOpts{}))
	if out.Result.Outcome != "failed" || *out.Result.ExitCode != 1 || h.last().Action != "rollback" || h.last().Release != "web" {
		t.Errorf("%+v", out.Result)
	}
	file := filepath.Join(t.TempDir(), "state", "seen-commands.json")
	signed := sign(t, "helm-rollback", map[string]any{"release": "web", "namespace": "apps", "revision": 3, "timeoutSeconds": 60}, envelopeOpts{})
	h2 := &fakeHelm{}
	if r := executor(t, exOpts{helm: h2, seen: NewSeenStore(file)}).Execute(context.Background(), signed); r.Result.Outcome != "succeeded" || h2.last().Revision != 3 {
		t.Fatalf("%+v", r.Result)
	}
	if st, err := os.Stat(file); err != nil || st.Mode().Perm() != 0o600 {
		t.Errorf("state file %v %v", st, err)
	}
	again := executor(t, exOpts{helm: h2, seen: NewSeenStore(file)}).Execute(context.Background(), signed)
	if again.Result.Outcome != "rejected" || !strings.Contains(msg(again), "replayed") {
		t.Errorf("%+v", again.Result)
	}
}

func TestHelmUninstallChecks(t *testing.T) {
	h := &fakeHelm{}
	ex := executor(t, exOpts{helm: h})
	ctx := context.Background()
	p := map[string]any{"release": "web", "namespace": "apps", "timeoutSeconds": 300}
	s := sign(t, "helm-uninstall", p, envelopeOpts{})
	tampered := deepCopy(s.(map[string]any))
	tampered["envelope"].(map[string]any)["payload"].(map[string]any)["release"] = "db"
	if m := msg(ex.Execute(ctx, tampered)); m != "bad signature" {
		t.Error(m)
	}
	if m := msg(ex.Execute(ctx, sign(t, "helm-uninstall", p, envelopeOpts{ClusterID: uuid.NewString()}))); m != "command is for another cluster" {
		t.Error(m)
	}
	past := time.Now().Add(-20 * time.Minute)
	if m := msg(ex.Execute(ctx, sign(t, "helm-uninstall", p, envelopeOpts{IssuedAt: past, ExpiresAt: past.Add(10 * time.Minute)}))); m != "command expired" {
		t.Error(m)
	}
	if m := msg(ex.Execute(ctx, sign(t, "helm-uninstall", with(p, "noHooks", true), envelopeOpts{}))); !strings.Contains(m, "unexpected field noHooks") {
		t.Error(m)
	}
	if h.ran() {
		t.Fatal("helm ran")
	}
	if r := ex.Execute(ctx, s); r.Result.Outcome != "succeeded" || h.last().Action != "uninstall" || h.last().Timeout != 300*time.Second {
		t.Errorf("%+v", r.Result)
	}
	if m := msg(ex.Execute(ctx, s)); !strings.Contains(m, "replayed") {
		t.Error(m)
	}
}

func TestRejectedNeverReachHelm(t *testing.T) {
	h := &fakeHelm{}
	ex := executor(t, exOpts{helm: h})
	ctx := context.Background()
	s := sign(t, "helm-upgrade", upgradePayload(), envelopeOpts{})
	tampered := deepCopy(s.(map[string]any))
	tampered["envelope"].(map[string]any)["payload"].(map[string]any)["valuesYaml"] = "evil: true\n"
	if m := msg(ex.Execute(ctx, tampered)); m != "bad signature" {
		t.Error(m)
	}
	if m := msg(ex.Execute(ctx, sign(t, "helm-upgrade", upgradePayload(), envelopeOpts{ClusterID: uuid.NewString()}))); m != "command is for another cluster" {
		t.Error(m)
	}
	past := time.Now().Add(-20 * time.Minute)
	if m := msg(ex.Execute(ctx, sign(t, "helm-upgrade", upgradePayload(), envelopeOpts{IssuedAt: past, ExpiresAt: past.Add(10 * time.Minute)}))); m != "command expired" {
		t.Error(m)
	}
	if r := executor(t, exOpts{helm: h, noIdentity: true}).Execute(ctx, sign(t, "helm-upgrade", upgradePayload(), envelopeOpts{})); r.Result.Outcome != "rejected" {
		t.Error(r.Result)
	}
	if r := ex.Execute(ctx, map[string]any{"envelope": "nope"}); r.Result.Outcome != "rejected" || r.ID != nil {
		t.Error(r.Result)
	}
	if h.ran() {
		t.Fatal("helm ran")
	}
}

func crdManifest(name string) string {
	plural, group, _ := strings.Cut(name, ".")
	return "apiVersion: apiextensions.k8s.io/v1\nkind: CustomResourceDefinition\nmetadata: { name: " + name + " }\nspec:\n  group: " + group + "\n  scope: Namespaced\n  names: { kind: Widget, plural: " + plural + " }\n  versions: [{ name: v1, served: true, storage: true, schema: { openAPIV3Schema: { type: object } } }]\n"
}

func TestApplyCRDs(t *testing.T) {
	ctx := context.Background()
	c, k := newFake(t, map[string]any{})
	c.ReflectCRDApply = true
	ex := executor(t, exOpts{kube: k})
	out := ex.Execute(ctx, sign(t, "apply-crds", map[string]any{"crds": []any{map[string]any{"name": "widgets.example.com", "manifest": crdManifest("widgets.example.com")}, map[string]any{"name": "gadgets.example.com", "manifest": crdManifest("gadgets.example.com")}}}, envelopeOpts{}))
	if out.Result.Outcome != "succeeded" || !strings.Contains(out.Result.StdoutTail, "widgets.example.com serverside-applied") {
		t.Fatalf("%+v", out.Result)
	}
	var got []string
	for _, a := range c.Applied() {
		got = append(got, a.Body["metadata"].(map[string]any)["name"].(string)+"/"+a.FieldManager)
		if a.Force {
			t.Error("forced")
		}
	}
	if strings.Join(got, ",") != "widgets.example.com/charthouse,gadgets.example.com/charthouse" {
		t.Errorf("applied %v", got)
	}
	before := len(c.Applied())
	sneaky := ex.Execute(ctx, sign(t, "apply-crds", map[string]any{"crds": []any{
		map[string]any{"name": "widgets.example.com", "manifest": crdManifest("widgets.example.com")},
		map[string]any{"name": "sneaky", "manifest": "apiVersion: rbac.authorization.k8s.io/v1\nkind: ClusterRoleBinding\nmetadata: { name: sneaky }\n"},
	}}, envelopeOpts{}))
	if sneaky.Result.Outcome != "rejected" || !strings.Contains(msg(sneaky), "not a CustomResourceDefinition") || len(c.Applied()) != before {
		t.Errorf("%+v", sneaky.Result)
	}
	two := ex.Execute(ctx, sign(t, "apply-crds", map[string]any{"crds": []any{map[string]any{"name": "widgets.example.com", "manifest": crdManifest("widgets.example.com") + "---\n" + crdManifest("gadgets.example.com")}}}, envelopeOpts{}))
	if !strings.Contains(msg(two), "exactly one document") {
		t.Error(msg(two))
	}

	deny, dk := newFake(t, map[string]any{})
	deny.Deny = map[string]bool{"customresourcedefinitions/patch": true}
	denied := executor(t, exOpts{kube: dk}).Execute(ctx, sign(t, "apply-crds", map[string]any{"crds": []any{map[string]any{"name": "widgets.example.com", "manifest": crdManifest("widgets.example.com")}}}, envelopeOpts{}))
	if denied.Result.Outcome != "failed" || !strings.Contains(msg(denied), "lacks RBAC") {
		t.Errorf("%+v %s", denied.Result, msg(denied))
	}
	deny.Allow = map[string]bool{"customresourcedefinitions/patch": false}
	caps := CollectCapabilities(ctx, dk, CapabilityOptions{CommandsEnabled: true})
	if caps.ApplyCRDs == nil || *caps.ApplyCRDs || caps.Releases.AllNamespaces == nil || !*caps.Releases.AllNamespaces || caps.Helm.Available {
		t.Errorf("caps %+v", caps)
	}
}

func TestApplyCRDsAdoptsHelmFields(t *testing.T) {
	ctx := context.Background()
	c, k := newFake(t, map[string]any{})
	calls := 0
	c.Hook = func(w http.ResponseWriter, r *http.Request, _ []byte) bool {
		if r.Method != http.MethodPatch {
			return false
		}
		calls++
		if r.URL.Query().Get("force") == "true" {
			return false
		}
		manager := "helm"
		if strings.Contains(r.URL.Path, "gadgets") {
			manager = "kubectl-client-side-apply"
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(409)
		_ = json.NewEncoder(w).Encode(map[string]any{"kind": "Status", "apiVersion": "v1", "status": "Failure", "reason": "Conflict", "code": 409,
			"message": `Apply failed with 1 conflict: conflict with "` + manager + `" using apiextensions.k8s.io/v1: .spec.versions`})
		return true
	}
	ex := executor(t, exOpts{kube: k})
	out := ex.Execute(ctx, sign(t, "apply-crds", map[string]any{"crds": []any{map[string]any{"name": "widgets.example.com", "manifest": crdManifest("widgets.example.com")}}}, envelopeOpts{}))
	if out.Result.Outcome != "succeeded" || !strings.Contains(out.Result.StdoutTail, "took over fields from helm") || calls != 2 {
		t.Errorf("%+v calls %d", out.Result, calls)
	}
	other := ex.Execute(ctx, sign(t, "apply-crds", map[string]any{"crds": []any{map[string]any{"name": "gadgets.example.com", "manifest": crdManifest("gadgets.example.com")}}}, envelopeOpts{}))
	if other.Result.Outcome != "failed" || !strings.Contains(msg(other), `field conflict with "kubectl-client-side-apply"`) {
		t.Errorf("%+v %s", other.Result, msg(other))
	}
}

func TestCapabilities(t *testing.T) {
	ctx := context.Background()
	c, k := newFake(t, map[string]any{})
	c.Allow = map[string]bool{"customresourcedefinitions/patch": false, "customresourcedefinitions/status/patch": true, "secrets/create@": false, "secrets/create@apps": true}
	caps := CollectCapabilities(ctx, k, CapabilityOptions{CommandsEnabled: true, HelmVersion: "v4.3.3", Namespaces: []string{"apps", "apps"}})
	b, _ := json.Marshal(caps)
	want := `{"commandsEnabled":true,"helm":{"available":true,"version":"v4.3.3"},"applyCrds":false,"releases":{"allNamespaces":false,"namespaces":{"apps":true}},"secrets":{"sopsKey":false,"externalSecrets":{"allNamespaces":true,"namespaces":{"apps":true}}},"migrateStorage":{"crdStatus":true},"signatures":{"verify":false},"admissionPolicies":{"apply":true}}`
	if string(b) != want {
		t.Errorf("caps\n got  %s\n want %s", b, want)
	}
	sub := false
	for _, p := range c.Posted() {
		if p.Path != "/apis/authorization.k8s.io/v1/selfsubjectaccessreviews" {
			t.Errorf("posted to %s", p.Path)
		}
		if bb, _ := json.Marshal(p.Body); strings.Contains(string(bb), `"subresource":"status"`) {
			sub = true
		}
	}
	if !sub || len(c.Applied()) != 0 {
		t.Error("no status review, or applied something")
	}
	v := commandSecretVectors(t)
	keyFile := filepath.Join(t.TempDir(), "caps.agekey")
	_ = os.WriteFile(keyFile, []byte("# created: 2026-12-04\n"+v.Identity+"\n"), 0o600)
	c2, k2 := newFake(t, map[string]any{})
	c2.Allow = map[string]bool{"externalsecrets/patch@apps": false}
	caps = CollectCapabilities(ctx, k2, CapabilityOptions{CommandsEnabled: true, Namespaces: []string{"apps"}, SopsAgeKeyFile: keyFile})
	b, _ = json.Marshal(caps.Secrets)
	if string(b) != `{"sopsKey":true,"externalSecrets":{"allNamespaces":true,"namespaces":{"apps":false}}}` || strings.Contains(string(b), "AGE-SECRET-KEY") {
		t.Errorf("secrets caps %s", b)
	}
	if CollectCapabilities(ctx, k2, CapabilityOptions{SopsAgeKeyFile: filepath.Join(t.TempDir(), "missing")}).Secrets.SopsKey {
		t.Error("missing key file has a key")
	}
}

type secretVectors struct {
	Identity        string `json:"identity"`
	OtherIdentity   string `json:"otherIdentity"`
	Document        string `json:"document"`
	ReplicaDocument string `json:"replicaDocument"`
}

func commandSecretVectors(t *testing.T) secretVectors {
	t.Helper()
	b := testvec.Read(t)
	var v struct {
		CommandSecrets secretVectors `json:"commandSecrets"`
	}
	if err := json.Unmarshal(b, &v); err != nil {
		t.Fatal(err)
	}
	return v.CommandSecrets
}

const plainSecret = "s3cr3t-db-password-0042"

const externalSecret = `apiVersion: external-secrets.io/v1
kind: ExternalSecret
metadata: { name: web-secrets, namespace: apps, labels: { app.kubernetes.io/managed-by: charthouse } }
spec:
  refreshInterval: 1h
  secretStoreRef: { kind: SecretStore, name: apps-secret-store }
  target: { name: web-secrets, creationPolicy: Owner, deletionPolicy: Retain }
  data: [{ secretKey: DB_URL, remoteRef: { key: web/prod/DB_URL } }]
`

func TestExternalSecretAppliedAsIs(t *testing.T) {
	h := &fakeHelm{}
	c, k := newFake(t, map[string]any{})
	out := executor(t, exOpts{helm: h, kube: k}).Execute(context.Background(), sign(t, "helm-upgrade", with(upgradePayload(), "secrets", map[string]any{"externalSecrets": []any{map[string]any{"name": "web-secrets", "manifest": externalSecret}}, "sopsSecrets": []any{}, "values": []any{}}), envelopeOpts{}))
	if out.Result.Outcome != "succeeded" {
		t.Fatalf("%+v %s", out.Result, msg(out))
	}
	a := c.Applied()
	var want map[string]any
	_ = yaml.Unmarshal([]byte(externalSecret), &want)
	gb, _ := json.Marshal(a[0].Body)
	wb, _ := json.Marshal(want)
	if len(a) != 1 || a[0].Path != "/apis/external-secrets.io/v1/namespaces/apps/externalsecrets/web-secrets" || a[0].FieldManager != "charthouse" || string(gb) != string(wb) {
		t.Errorf("applied %+v", a)
	}
	if !strings.HasPrefix(out.Result.StdoutTail, "externalsecret.external-secrets.io/web-secrets serverside-applied\n") {
		t.Errorf("stdout %q", out.Result.StdoutTail)
	}
}

func TestSopsSecretInMemory(t *testing.T) {
	v := commandSecretVectors(t)
	keyFile := filepath.Join(t.TempDir(), "age.agekey")
	_ = os.WriteFile(keyFile, []byte("# created: 2026-12-04\n"+v.Identity+"\n"), 0o600)
	h := &fakeHelm{}
	c, k := newFake(t, map[string]any{})
	secrets := map[string]any{"externalSecrets": []any{}, "sopsSecrets": []any{map[string]any{"name": "web-secrets-env-prod", "scope": "environment prod", "document": v.Document}}, "values": []any{map[string]any{"secret": "web-secrets-env-prod", "key": "auth.password", "targetPath": "auth.password"}}}
	out := executor(t, exOpts{helm: h, kube: k, ageKey: keyFile}).Execute(context.Background(), sign(t, "helm-upgrade", with(upgradePayload(), "secrets", secrets), envelopeOpts{}))
	if out.Result.Outcome != "succeeded" {
		t.Fatalf("%+v %s", out.Result, msg(out))
	}
	a := c.Applied()
	if len(a) != 1 || a[0].Path != "/api/v1/namespaces/apps/secrets/web-secrets-env-prod" || a[0].FieldManager != "charthouse" {
		t.Fatalf("applied %+v", a)
	}
	s := a[0].Body
	meta := s["metadata"].(map[string]any)
	if s["kind"] != "Secret" || meta["name"] != "web-secrets-env-prod" || meta["namespace"] != "apps" || meta["labels"].(map[string]any)["app.kubernetes.io/managed-by"] != "charthouse" || s["stringData"] != nil || s["sops"] != nil {
		t.Errorf("secret %+v", s)
	}
	if d, _ := base64.StdEncoding.DecodeString(s["data"].(map[string]any)["auth.password"].(string)); string(d) != plainSecret {
		t.Error("data")
	}
	// Helm got the value in memory, merged over the hub's values.
	if b, _ := json.Marshal(h.last().Values); string(b) != `{"auth":{"password":"`+plainSecret+`"},"replicaCount":2}` {
		t.Errorf("values %s", b)
	}
	reported, _ := json.Marshal(out)
	if strings.Contains(string(reported), plainSecret) || strings.Contains(string(reported), base64.StdEncoding.EncodeToString([]byte(plainSecret))) {
		t.Error("plaintext in the result")
	}
	if !strings.Contains(out.Result.StdoutTail, "[redacted]") || !strings.Contains(out.Result.StdoutTail, "secret/web-secrets-env-prod serverside-applied (decrypted in-cluster, 2 keys)") || !strings.Contains(out.Result.StdoutTail, "1 values-mode key passed to helm in memory") {
		t.Errorf("stdout %q", out.Result.StdoutTail)
	}
}

func TestSopsWithoutKey(t *testing.T) {
	v := commandSecretVectors(t)
	h := &fakeHelm{}
	c, k := newFake(t, map[string]any{})
	secrets := map[string]any{"externalSecrets": []any{map[string]any{"name": "web-secrets", "manifest": externalSecret}}, "sopsSecrets": []any{map[string]any{"name": "web-secrets-env-prod", "scope": "environment prod", "document": v.Document}}, "values": []any{}}
	out := executor(t, exOpts{helm: h, kube: k}).Execute(context.Background(), sign(t, "helm-upgrade", with(upgradePayload(), "secrets", secrets), envelopeOpts{}))
	m := msg(out)
	if out.Result.Outcome != "failed" || !strings.HasPrefix(m, "Can't apply 1 SOPS-encrypted Secret(s): no age key is configured (SOPS_AGE_KEY_FILE isn't set)") || !strings.HasSuffix(m, "Nothing was applied. helm wasn't run.") {
		t.Errorf("%s", m)
	}
	missing := executor(t, exOpts{helm: h, kube: k, ageKey: filepath.Join(t.TempDir(), "nope.agekey")}).Execute(context.Background(), sign(t, "helm-upgrade", with(upgradePayload(), "secrets", secrets), envelopeOpts{}))
	if !strings.Contains(msg(missing), "no age key at SOPS_AGE_KEY_FILE") {
		t.Error(msg(missing))
	}
	other := filepath.Join(t.TempDir(), "other.agekey")
	_ = os.WriteFile(other, []byte(v.OtherIdentity+"\n"), 0o600)
	wrong := executor(t, exOpts{helm: h, kube: k, ageKey: other}).Execute(context.Background(), sign(t, "helm-upgrade", with(upgradePayload(), "secrets", secrets), envelopeOpts{}))
	if wrong.Result.Outcome != "failed" || !strings.Contains(msg(wrong), "None of the given age identities is a recipient") {
		t.Error(msg(wrong))
	}
	if len(c.Applied()) != 0 || h.ran() {
		t.Error("applied or ran helm")
	}
}

func TestValuesFromESOSecret(t *testing.T) {
	h := &fakeHelm{}
	c, k := newFake(t, map[string]any{})
	looks := 0
	c.Hook = func(_ http.ResponseWriter, r *http.Request, _ []byte) bool {
		if r.Method == http.MethodGet && r.URL.Path == "/api/v1/namespaces/apps/secrets/web-secrets" {
			if looks++; looks == 2 {
				c.Set("/api/v1/namespaces/apps/secrets/web-secrets", map[string]any{"data": map[string]any{"DB_URL": base64.StdEncoding.EncodeToString([]byte("postgres://u:pw-from-eso@db/web"))}})
			}
		}
		return false
	}
	secrets := map[string]any{"externalSecrets": []any{map[string]any{"name": "web-secrets", "manifest": externalSecret}}, "sopsSecrets": []any{}, "values": []any{map[string]any{"secret": "web-secrets", "key": "DB_URL", "targetPath": "db.url"}}}
	out := executor(t, exOpts{helm: h, kube: k, wait: 5 * time.Second}).Execute(context.Background(), sign(t, "helm-upgrade", with(upgradePayload(), "secrets", secrets), envelopeOpts{}))
	if out.Result.Outcome != "succeeded" {
		t.Fatalf("%+v %s", out.Result, msg(out))
	}
	if b, _ := json.Marshal(h.last().Values["db"]); string(b) != `{"url":"postgres://u:pw-from-eso@db/web"}` {
		t.Errorf("values %s", b)
	}
	if b, _ := json.Marshal(out); strings.Contains(string(b), "pw-from-eso") {
		t.Error("plaintext in the result")
	}
	h2 := &fakeHelm{}
	_, k2 := newFake(t, map[string]any{})
	never := executor(t, exOpts{helm: h2, kube: k2, wait: 30 * time.Millisecond}).Execute(context.Background(), sign(t, "helm-upgrade", with(upgradePayload(), "secrets", secrets), envelopeOpts{}))
	if never.Result.Outcome != "failed" || !strings.Contains(msg(never), "Secret web-secrets has no key DB_URL after 0 s ") || !strings.HasSuffix(msg(never), "helm wasn't run.") || h2.ran() {
		t.Errorf("%s", msg(never))
	}
}

func TestSecretsTamperedOrPlaintext(t *testing.T) {
	v := commandSecretVectors(t)
	keyFile := filepath.Join(t.TempDir(), "age.agekey")
	_ = os.WriteFile(keyFile, []byte(v.Identity+"\n"), 0o600)
	h := &fakeHelm{}
	c, k := newFake(t, map[string]any{})
	signed := sign(t, "helm-upgrade", with(upgradePayload(), "secrets", map[string]any{"externalSecrets": []any{map[string]any{"name": "web-secrets", "manifest": externalSecret}}, "sopsSecrets": []any{}, "values": []any{}}), envelopeOpts{}).(map[string]any)
	es := signed["envelope"].(map[string]any)["payload"].(map[string]any)["secrets"].(map[string]any)["externalSecrets"].([]any)[0].(map[string]any)
	es["manifest"] = strings.Replace(externalSecret, "apps-secret-store", "kube-system-secret-store", 1)
	if out := executor(t, exOpts{helm: h, kube: k, ageKey: keyFile}).Execute(context.Background(), signed); out.Result.Outcome != "rejected" || msg(out) != "bad signature" {
		t.Errorf("%s", msg(out))
	}
	plain := "apiVersion: v1\nkind: Secret\nmetadata: { name: web-secrets-env-prod, namespace: apps }\nstringData: { auth.password: hunter2 }\n"
	refused := executor(t, exOpts{helm: h, kube: k, ageKey: keyFile}).Execute(context.Background(), sign(t, "helm-upgrade", with(upgradePayload(), "secrets", map[string]any{"externalSecrets": []any{}, "sopsSecrets": []any{map[string]any{"name": "web-secrets-env-prod", "scope": "x", "document": plain}}, "values": []any{}}), envelopeOpts{}))
	if refused.Result.Outcome != "rejected" || !strings.Contains(msg(refused), "secrets: sopsSecrets: web-secrets-env-prod isn't an accepted SOPS Secret") {
		t.Errorf("%s", msg(refused))
	}
	if len(c.Applied()) != 0 || h.ran() {
		t.Error("applied or ran helm")
	}
}

func TestMigrateThroughExecutor(t *testing.T) {
	a := newMigrationAPI(t, many(5), nil, "", "", nil)
	var posted int
	ex := NewExecutor(Options{Kube: a, PublicKey: testSigner.pub, Seen: NewSeenStore(""), Identity: func() *Identity { return &Identity{testCluster, testOrg} }, Sleep: noSleep, MigrationPageSize: 2, Progress: func(string, report.MigrationProgress) { posted++ }})
	p := map[string]any{"crd": testCRD, "group": "example.com", "resource": "widgets", "scope": "Namespaced", "storageVersion": "v1", "dropVersions": []any{"v1alpha1"}, "resumeAfter": nil, "budgetSeconds": 300, "ratePerSecond": 50, "dryRun": false}
	signed := sign(t, "migrate-storage", p, envelopeOpts{})
	out := ex.Execute(context.Background(), signed)
	if out.ID == nil || *out.ID != signed.(map[string]any)["envelope"].(map[string]any)["id"] {
		t.Error("id")
	}
	if out.Result.Outcome != "succeeded" || *out.Result.ExitCode != 0 || out.Result.Migration.Migrated != 5 || !out.Result.Migration.Trimmed || posted == 0 {
		t.Errorf("%+v", out.Result)
	}
	if !strings.Contains(out.Result.StdoutTail, "status.storedVersions of widgets.example.com: v1alpha1, v1 → v1") || a.storedVersions() != "v1" {
		t.Errorf("%q", out.Result.StdoutTail)
	}

	b := newMigrationAPI(t, many(3), nil, "", "", nil)
	ex = NewExecutor(Options{Kube: b, PublicKey: testSigner.pub, Seen: NewSeenStore(""), Identity: func() *Identity { return &Identity{testCluster, testOrg} }, Sleep: noSleep})
	good := sign(t, "migrate-storage", p, envelopeOpts{})
	tampered := deepCopy(good.(map[string]any))
	tampered["envelope"].(map[string]any)["payload"].(map[string]any)["dropVersions"] = []any{"v1beta1"}
	if r := ex.Execute(context.Background(), tampered); r.Result.Outcome != "rejected" || msg(r) != "bad signature" {
		t.Error(msg(r))
	}
	if r := ex.Execute(context.Background(), sign(t, "migrate-storage", p, envelopeOpts{ClusterID: uuid.NewString()})); msg(r) != "command is for another cluster" {
		t.Error(msg(r))
	}
	past := time.Now().Add(-time.Hour)
	if r := ex.Execute(context.Background(), sign(t, "migrate-storage", p, envelopeOpts{IssuedAt: past, ExpiresAt: past.Add(10 * time.Minute)})); msg(r) != "command expired" {
		t.Error(msg(r))
	}
	if len(b.puts) != 0 {
		t.Error("wrote before a valid command")
	}
	if r := ex.Execute(context.Background(), good); r.Result.Outcome != "succeeded" {
		t.Error(msg(r))
	}
	if r := ex.Execute(context.Background(), good); !strings.Contains(msg(r), "replayed") {
		t.Error(msg(r))
	}
}
