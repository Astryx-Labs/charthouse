package commands

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"io"
	"log/slog"
	"strconv"
	"strings"
	"testing"
	"time"

	"helm.sh/helm/v4/pkg/action"
	chartcommon "helm.sh/helm/v4/pkg/chart/common"
	kubefake "helm.sh/helm/v4/pkg/kube/fake"
	ri "helm.sh/helm/v4/pkg/release"
	rspb "helm.sh/helm/v4/pkg/release/v1"
	"helm.sh/helm/v4/pkg/storage"
	"helm.sh/helm/v4/pkg/storage/driver"

	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/core"
)

// demoChart is a packaged chart, built in memory: a ConfigMap whose data shows the values Helm rendered.
func demoChart(t *testing.T, version string) []byte {
	t.Helper()
	files := map[string]string{
		"demo/Chart.yaml":             "apiVersion: v2\nname: demo\nversion: " + version + "\nappVersion: \"1.0\"\n",
		"demo/values.yaml":            "replicaCount: 1\nauth:\n  password: \"\"\n",
		"demo/templates/cm.yaml":      "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: {{ .Release.Name }}\ndata:\n  replicas: {{ .Values.replicaCount | quote }}\n",
		"demo/templates/NOTES.txt":    "Installed {{ .Release.Name }}.\n",
		"demo/crds/widgets.yaml":      crdManifest("widgets.example.com"),
		"demo/templates/_helpers.tpl": "",
	}
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gz)
	for name, body := range files {
		_ = tw.WriteHeader(&tar.Header{Name: name, Mode: 0o644, Size: int64(len(body)), ModTime: time.Unix(0, 0)})
		_, _ = tw.Write([]byte(body))
	}
	_ = tw.Close()
	_ = gz.Close()
	return buf.Bytes()
}

// sdkHelm is the real Helm SDK over a memory storage driver and Helm's printing fake kube client: every action
// runs for real except the API calls.
func sdkHelm(t *testing.T) (*SDKHelm, *driver.Memory, *bytes.Buffer) {
	mem := driver.NewMemory()
	var applied bytes.Buffer
	h := &SDKHelm{Configure: func(ns string, log slog.Handler) (*action.Configuration, error) {
		mem.SetNamespace(ns)
		cfg := action.NewConfiguration(action.ConfigurationSetLogger(log))
		cfg.Releases = storage.Init(mem)
		cfg.KubeClient = &kubefake.PrintingKubeClient{Out: &applied}
		cfg.Capabilities = chartcommon.DefaultCapabilities
		return cfg, nil
	}}
	return h, mem, &applied
}

func TestSDKUpgradeInstallRollbackUninstall(t *testing.T) {
	h, mem, applied := sdkHelm(t)
	ctx := context.Background()
	if v := h.Version(); !strings.HasPrefix(v, "v4") {
		t.Errorf("version %q", v)
	}
	run := func(r HelmRequest) HelmResult {
		r.Release, r.Namespace, r.Timeout = "web", "apps", time.Minute
		return h.Run(ctx, r)
	}
	// No release yet: installs (CRDs skipped), values applied.
	r := run(HelmRequest{Action: "upgrade", Chart: demoChart(t, "0.1.0"), Values: map[string]any{"replicaCount": 3}, Atomic: true})
	if r.Err != nil {
		t.Fatalf("%v\n%s", r.Err, r.Stderr)
	}
	if !strings.Contains(r.Stdout, `Release "web" does not exist. Installing it now.`) || !strings.Contains(r.Stdout, "STATUS: deployed") || !strings.Contains(r.Stdout, "REVISION: 1") || !strings.Contains(r.Stdout, "Installed web.") {
		t.Errorf("stdout %q", r.Stdout)
	}
	if m := storedRelease(t, mem, 1).Manifest; !strings.Contains(m, `replicas: "3"`) || strings.Contains(m, "CustomResourceDefinition") {
		t.Errorf("manifest %q", m)
	}
	_ = applied
	// Exists: upgrades.
	r = run(HelmRequest{Action: "upgrade", Chart: demoChart(t, "0.2.0"), Values: MergeValues(map[string]any{"replicaCount": 2}, map[string]any{"auth": map[string]any{"password": "x"}})})
	if r.Err != nil || !strings.Contains(r.Stdout, `Release "web" has been upgraded. Happy Helming!`) || !strings.Contains(r.Stdout, "REVISION: 2") {
		t.Fatalf("%v %q", r.Err, r.Stdout)
	}
	if storedRelease(t, mem, 2).Chart.Metadata.Version != "0.2.0" {
		t.Error("upgrade didn't store 0.2.0")
	}
	// Rollback to the previous revision.
	r = run(HelmRequest{Action: "rollback"})
	if r.Err != nil || !strings.Contains(r.Stdout, "Rollback was a success! Happy Helming!") {
		t.Fatalf("%v %q", r.Err, r.Stdout)
	}
	if storedRelease(t, mem, 3).Chart.Metadata.Version != "0.1.0" {
		t.Error("rollback didn't restore 0.1.0")
	}
	// Uninstall: hooks run, no history kept.
	r = run(HelmRequest{Action: "uninstall"})
	if r.Err != nil || !strings.Contains(r.Stdout, `release "web" uninstalled`) {
		t.Fatalf("%v %q", r.Err, r.Stdout)
	}
	if all, _ := mem.List(func(ri.Releaser) bool { return true }); len(all) != 0 {
		t.Errorf("history kept: %d", len(all))
	}
	// Gone: rollback and uninstall fail the way helm says so.
	if r := run(HelmRequest{Action: "rollback"}); r.Err == nil || !strings.Contains(r.Stderr, "Error: ") {
		t.Errorf("rollback of nothing: %+v", r)
	}
	if r := run(HelmRequest{Action: "uninstall"}); r.Err == nil || !strings.Contains(strings.ToLower(r.Stderr), "not found") {
		t.Errorf("uninstall of nothing: %+v", r)
	}
	// A broken archive fails cleanly.
	if r := run(HelmRequest{Action: "upgrade", Chart: []byte("nope")}); r.Err == nil {
		t.Error("broken chart accepted")
	}
}

func TestSDKThroughExecutorWithSecrets(t *testing.T) {
	h, mem, _ := sdkHelm(t)
	v := commandSecretVectors(t)
	keyFile := t.TempDir() + "/age.agekey"
	writeFile(t, keyFile, v.Identity+"\n")
	archive := demoChart(t, "0.1.0")
	_, k := newFake(t, map[string]any{})
	id := uuidString()
	secrets := map[string]any{"externalSecrets": []any{}, "sopsSecrets": []any{map[string]any{"name": "web-secrets-env-prod", "scope": "environment prod", "document": v.ReplicaDocument}}, "values": []any{map[string]any{"secret": "web-secrets-env-prod", "key": "replicaCount", "targetPath": "replicaCount"}}}
	payload := with(upgradePayload(), "valuesYaml", "replicaCount: 3\n", "chart", map[string]any{"archivePath": core.ArchivePathFor(id), "sha256": core.SHA256Hex(archive)}, "secrets", secrets)
	out := executor(t, exOpts{helm: h, kube: k, archive: archive, ageKey: keyFile}).Execute(context.Background(), sign(t, "helm-upgrade", payload, envelopeOpts{ID: id}))
	if out.Result.Outcome != "succeeded" {
		t.Fatalf("%+v %s", out.Result, msg(out))
	}
	// The secret value won over the hub's values.
	if m := storedRelease(t, mem, 1).Manifest; !strings.Contains(m, `replicas: "4"`) {
		t.Errorf("manifest %q", m)
	}
	if !strings.HasPrefix(msg(out), "v4") || !strings.HasSuffix(msg(out), ": upgrade ok") {
		t.Error(msg(out))
	}
}

func storedRelease(t *testing.T, mem *driver.Memory, rev int) *rspb.Release {
	t.Helper()
	r, err := mem.Get("sh.helm.release.v1.web.v" + strconv.Itoa(rev))
	if err != nil {
		t.Fatalf("revision %d: %v", rev, err)
	}
	return r.(*rspb.Release)
}

func writeFile(t *testing.T, path, body string) {
	t.Helper()
	if err := writeFileErr(path, body); err != nil {
		t.Fatal(err)
	}
}

var _ = io.Discard
