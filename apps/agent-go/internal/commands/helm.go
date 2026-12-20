package commands

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"runtime/debug"
	"strings"
	"sync"
	"time"

	"helm.sh/helm/v4/pkg/action"
	"helm.sh/helm/v4/pkg/chart/loader"
	helmkube "helm.sh/helm/v4/pkg/kube"
	"helm.sh/helm/v4/pkg/registry"
	ri "helm.sh/helm/v4/pkg/release"
	"helm.sh/helm/v4/pkg/release/common"
	rspb "helm.sh/helm/v4/pkg/release/v1"
	"helm.sh/helm/v4/pkg/storage/driver"
	"k8s.io/apimachinery/pkg/api/meta"
	"k8s.io/client-go/discovery"
	"k8s.io/client-go/discovery/cached/memory"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/restmapper"
	"k8s.io/client-go/tools/clientcmd"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"
	"sigs.k8s.io/yaml"
)

// HelmRequest is one Helm action from a verified command. Values are the hub's merged values and the values-mode
// secret values, merged in memory (never written anywhere).
type HelmRequest struct {
	// Action is "upgrade" (upgrade --install), "rollback" or "uninstall".
	Action    string
	Release   string
	Namespace string
	// Chart is the packaged chart (a hub archive, already checked against the signed sha256); OCIRef and Version
	// pull it from a registry instead.
	Chart   []byte
	OCIRef  string
	Version string
	Values  map[string]any
	// Revision to roll back to (0: the previous one).
	Revision int
	Timeout  time.Duration
	// Atomic rolls back a failed upgrade (Helm 4's --rollback-on-failure).
	Atomic bool
}

// HelmResult is what a Helm action printed (CLI-like lines) and its error.
type HelmResult struct {
	Err      error
	Stdout   string
	Stderr   string
	TimedOut bool
}

// Helm runs Helm actions. The agent embeds the Helm SDK (SDKHelm); tests use a fake or the SDK against a memory
// driver.
type Helm interface {
	// Version is the embedded Helm's version ("v4.3.3").
	Version() string
	Run(ctx context.Context, r HelmRequest) HelmResult
}

// HelmSDKVersion is the Helm module version linked into this binary.
func HelmSDKVersion() string {
	if bi, ok := debug.ReadBuildInfo(); ok {
		for _, d := range bi.Deps {
			if d.Path == "helm.sh/helm/v4" {
				if d.Replace != nil {
					return d.Replace.Version
				}
				return d.Version
			}
		}
	}
	return "v4"
}

// SDKHelm is helm upgrade/rollback/uninstall through the Helm v4 Go SDK (helm.sh/helm/v4/pkg/action).
type SDKHelm struct {
	// RESTConfig is the agent's own Kubernetes access.
	RESTConfig *rest.Config
	// Driver is Helm's storage driver (HELM_DRIVER; "secret" by default, like the helm CLI).
	Driver string
	// RegistryConfig is the registry credentials file for OCI charts (HELM_REGISTRY_CONFIG); none by default.
	RegistryConfig string
	// WorkRoot is where the registry client may keep its private state (a temp dir under it, removed afterwards).
	WorkRoot string
	// Configure, when set, builds the action configuration instead (tests: a memory driver and a fake kube client).
	Configure func(namespace string, log slog.Handler) (*action.Configuration, error)

	mu sync.Mutex
}

func (h *SDKHelm) Version() string { return HelmSDKVersion() }

// restGetter is genericclioptions.RESTClientGetter over the agent's rest.Config, with the release namespace.
type restGetter struct {
	cfg       *rest.Config
	namespace string
	once      sync.Once
	dc        discovery.CachedDiscoveryInterface
	err       error
}

func (g *restGetter) ToRESTConfig() (*rest.Config, error) { return rest.CopyConfig(g.cfg), nil }

func (g *restGetter) ToDiscoveryClient() (discovery.CachedDiscoveryInterface, error) {
	g.once.Do(func() {
		d, err := discovery.NewDiscoveryClientForConfig(rest.CopyConfig(g.cfg))
		if err != nil {
			g.err = err
			return
		}
		g.dc = memory.NewMemCacheClient(d)
	})
	return g.dc, g.err
}

func (g *restGetter) ToRESTMapper() (meta.RESTMapper, error) {
	dc, err := g.ToDiscoveryClient()
	if err != nil {
		return nil, err
	}
	m := restmapper.NewDeferredDiscoveryRESTMapper(dc)
	return restmapper.NewShortcutExpander(m, dc, nil), nil
}

func (g *restGetter) ToRawKubeConfigLoader() clientcmd.ClientConfig { return nsConfig{g} }

// nsConfig is the clientcmd.ClientConfig Helm's kube client reads the namespace and REST config from.
type nsConfig struct{ g *restGetter }

func (c nsConfig) RawConfig() (clientcmdapi.Config, error) { return clientcmdapi.Config{}, nil }
func (c nsConfig) ClientConfig() (*rest.Config, error)     { return c.g.ToRESTConfig() }
func (c nsConfig) Namespace() (string, bool, error)        { return c.g.namespace, true, nil }
func (c nsConfig) ConfigAccess() clientcmd.ConfigAccess {
	return clientcmd.NewDefaultClientConfigLoadingRules()
}

func (h *SDKHelm) configure(namespace string, log slog.Handler) (*action.Configuration, error) {
	if h.Configure != nil {
		return h.Configure(namespace, log)
	}
	cfg := action.NewConfiguration(action.ConfigurationSetLogger(log))
	drv := h.Driver
	if drv == "" {
		drv = "secret"
	}
	if err := cfg.Init(&restGetter{cfg: h.RESTConfig, namespace: namespace}, namespace, drv); err != nil {
		return nil, err
	}
	return cfg, nil
}

// MergeValues is Helm's values merge (later wins; maps merged deeply), as `--values a --values b` does.
func MergeValues(a, b map[string]any) map[string]any {
	out := make(map[string]any, len(a))
	for k, v := range a {
		out[k] = v
	}
	for k, v := range b {
		if vm, ok := v.(map[string]any); ok {
			if bv, ok := out[k].(map[string]any); ok {
				out[k] = MergeValues(bv, vm)
				continue
			}
		}
		out[k] = v
	}
	return out
}

// ParseValues parses the hub's merged values YAML the way Helm reads a values file.
func ParseValues(text string) (map[string]any, error) {
	out := map[string]any{}
	if err := yaml.Unmarshal([]byte(text), &out); err != nil {
		return nil, fmt.Errorf("failed to parse values: %w", err)
	}
	if out == nil {
		out = map[string]any{}
	}
	return out, nil
}

func (h *SDKHelm) Run(ctx context.Context, r HelmRequest) HelmResult {
	// One action at a time (the agent runs commands one by one anyway).
	h.mu.Lock()
	defer h.mu.Unlock()
	var stdout, stderr bytes.Buffer
	log := slog.NewTextHandler(&stderr, &slog.HandlerOptions{Level: slog.LevelWarn})
	cfg, err := h.configure(r.Namespace, log)
	if err != nil {
		fmt.Fprintf(&stderr, "Error: %s\n", err)
		return HelmResult{Err: err, Stdout: stdout.String(), Stderr: stderr.String()}
	}
	// The command's own deadline: Helm's timeout plus a minute for everything around it (as the binary was killed).
	runCtx, cancel := context.WithTimeout(ctx, r.Timeout+time.Minute)
	defer cancel()
	done := make(chan error, 1)
	go func() {
		defer func() {
			if p := recover(); p != nil {
				done <- fmt.Errorf("helm panicked: %v", p)
			}
		}()
		switch r.Action {
		case "upgrade":
			done <- h.upgrade(runCtx, cfg, r, &stdout)
		case "rollback":
			done <- rollback(cfg, r, &stdout)
		case "uninstall":
			done <- uninstall(cfg, r, &stdout)
		default:
			done <- fmt.Errorf("unknown helm action %q", r.Action)
		}
	}()
	select {
	case err := <-done:
		if err != nil {
			fmt.Fprintf(&stderr, "Error: %s\n", err)
		}
		return HelmResult{Err: err, Stdout: stdout.String(), Stderr: stderr.String()}
	case <-runCtx.Done():
		// The action keeps its own (shorter) Helm timeout and ends on its own; its output isn't awaited.
		return HelmResult{Err: runCtx.Err(), TimedOut: true}
	}
}

// loadChart is the chart to install: the verified hub archive, or an OCI pull (in memory, never to disk).
func (h *SDKHelm) loadChart(cfg *action.Configuration, r HelmRequest, out io.Writer) ([]byte, error) {
	if r.OCIRef == "" {
		return r.Chart, nil
	}
	client := cfg.RegistryClient
	if client == nil {
		dir, err := os.MkdirTemp(h.WorkRoot, "charthouse-registry-")
		if err != nil {
			return nil, err
		}
		defer os.RemoveAll(dir)
		creds := h.RegistryConfig
		if creds == "" {
			creds = filepath.Join(dir, "config.json")
		}
		client, err = registry.NewClient(registry.ClientOptCredentialsFile(creds), registry.ClientOptWriter(out))
		if err != nil {
			return nil, err
		}
	}
	ref := strings.TrimPrefix(r.OCIRef, registry.OCIScheme+"://")
	if r.Version != "" && !strings.Contains(filepath.Base(ref), ":") {
		ref += ":" + r.Version
	}
	res, err := client.Pull(ref, registry.PullOptWithChart(true))
	if err != nil {
		return nil, err
	}
	if len(res.Chart.Data) > MaxArchiveBytes {
		return nil, errors.New("chart archive over 20 MiB")
	}
	return res.Chart.Data, nil
}

func releaseUninstalled(versions []ri.Releaser) bool {
	if len(versions) == 0 {
		return false
	}
	r, ok := versions[len(versions)-1].(*rspb.Release)
	return ok && r.Info != nil && r.Info.Status == common.StatusUninstalled
}

// upgrade is `helm upgrade --install <release> <chart> -n <ns> --skip-crds --wait=watcher [--rollback-on-failure]
// --timeout <t>`, with the CLI's own install-or-upgrade decision.
func (h *SDKHelm) upgrade(ctx context.Context, cfg *action.Configuration, r HelmRequest, out *bytes.Buffer) error {
	archive, err := h.loadChart(cfg, r, out)
	if err != nil {
		return err
	}
	ch, err := loader.LoadArchive(bytes.NewReader(archive))
	if err != nil {
		return err
	}
	hist := action.NewHistory(cfg)
	hist.Max = 1
	versions, err := hist.Run(r.Release)
	if errors.Is(err, driver.ErrReleaseNotFound) || releaseUninstalled(versions) {
		fmt.Fprintf(out, "Release %q does not exist. Installing it now.\n", r.Release)
		in := action.NewInstall(cfg)
		in.ReleaseName = r.Release
		in.Namespace = r.Namespace
		in.SkipCRDs = true
		in.WaitStrategy = helmkube.StatusWatcherStrategy
		in.Timeout = r.Timeout
		in.RollbackOnFailure = r.Atomic
		in.ServerSideApply = true // the CLI's default for installs
		in.Replace = releaseUninstalled(versions)
		rel, err := in.RunWithContext(ctx, ch, r.Values)
		if err != nil {
			return fmt.Errorf("INSTALLATION FAILED: %w", err)
		}
		writeStatus(out, rel)
		return nil
	} else if err != nil {
		return err
	}
	up := action.NewUpgrade(cfg)
	up.Install = true
	up.Namespace = r.Namespace
	up.SkipCRDs = true
	up.WaitStrategy = helmkube.StatusWatcherStrategy
	up.Timeout = r.Timeout
	up.RollbackOnFailure = r.Atomic
	up.MaxHistory = 10 // the CLI's --history-max default
	rel, err := up.RunWithContext(ctx, r.Release, ch, r.Values)
	if err != nil {
		return fmt.Errorf("UPGRADE FAILED: %w", err)
	}
	fmt.Fprintf(out, "Release %q has been upgraded. Happy Helming!\n", r.Release)
	writeStatus(out, rel)
	return nil
}

// rollback is `helm rollback <release> [revision] -n <ns> --wait=watcher --timeout <t>`.
func rollback(cfg *action.Configuration, r HelmRequest, out io.Writer) error {
	rb := action.NewRollback(cfg)
	rb.Version = r.Revision
	rb.WaitStrategy = helmkube.StatusWatcherStrategy
	rb.Timeout = r.Timeout
	rb.MaxHistory = 10
	if err := rb.Run(r.Release); err != nil {
		return err
	}
	fmt.Fprint(out, "Rollback was a success! Happy Helming!\n")
	return nil
}

// uninstall is `helm uninstall <release> -n <ns> --wait=watcher --timeout <t>`: hooks always run, no history kept.
func uninstall(cfg *action.Configuration, r HelmRequest, out io.Writer) error {
	u := action.NewUninstall(cfg)
	u.WaitStrategy = helmkube.StatusWatcherStrategy
	u.Timeout = r.Timeout
	u.DeletionPropagation = "background"
	u.DisableHooks = false
	u.KeepHistory = false
	res, err := u.Run(r.Release)
	if err != nil {
		return fmt.Errorf("uninstall: %w", err)
	}
	if res != nil && res.Info != "" {
		fmt.Fprintln(out, res.Info)
	}
	fmt.Fprintf(out, "release %q uninstalled\n", r.Release)
	return nil
}

// writeStatus is the CLI's status table (no values, no manifest).
func writeStatus(out io.Writer, rr ri.Releaser) {
	rel, ok := rr.(*rspb.Release)
	if !ok || rel == nil {
		return
	}
	fmt.Fprintf(out, "NAME: %s\n", rel.Name)
	if rel.Info != nil && !rel.Info.LastDeployed.IsZero() {
		fmt.Fprintf(out, "LAST DEPLOYED: %s\n", rel.Info.LastDeployed.Format(time.ANSIC))
	}
	fmt.Fprintf(out, "NAMESPACE: %s\n", rel.Namespace)
	if rel.Info != nil {
		fmt.Fprintf(out, "STATUS: %s\n", rel.Info.Status.String())
	}
	fmt.Fprintf(out, "REVISION: %d\n", rel.Version)
	if rel.Info != nil && rel.Info.Notes != "" {
		fmt.Fprintf(out, "NOTES:\n%s\n", strings.TrimSpace(rel.Info.Notes))
	}
}
