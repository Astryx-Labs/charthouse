// Package agent is the agent's main loop (main.ts): configuration from the environment, the bootstrap exchange,
// reports, preflight, capabilities and signed commands, all outbound to the hub.
package agent

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"k8s.io/client-go/rest"

	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/collect"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/commands"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/core"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/jsonx"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/kube"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/preflight"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/report"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/signatures"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/version"
)

// Config is the agent's environment (same names, defaults and meaning as the TypeScript agent).
type Config struct {
	URL                  string
	AgentToken           string
	BootstrapToken       string
	TokenSecret          string
	PodNamespace         string
	Interval             time.Duration
	HelmSecrets          bool
	Workloads            bool
	Resources            bool
	CountObjects         bool
	Images               bool
	VulnerabilityReports bool
	Preflight            bool
	ReadyAfterIntervals  float64
	CommandPublicKey     ed25519.PublicKey
	PinnedCluster        string
	StateDir             string
	SopsAgeKeyFile       string
	HelmDriver           string
	HelmRegistryConfig   string
	ExtraCACerts         string
}

// ConfigFromEnv reads the environment. An error names what's missing or malformed.
func ConfigFromEnv(getenv func(string) string) (Config, error) {
	off := func(k string) bool { return getenv(k) == "false" }
	c := Config{
		URL:                  strings.TrimSuffix(getenv("CHARTHOUSE_URL"), "/"),
		AgentToken:           getenv("CHARTHOUSE_AGENT_TOKEN"),
		BootstrapToken:       getenv("CHARTHOUSE_BOOTSTRAP_TOKEN"),
		TokenSecret:          getenv("CHARTHOUSE_TOKEN_SECRET"),
		PodNamespace:         getenv("POD_NAMESPACE"),
		HelmSecrets:          !off("COLLECT_HELM_SECRETS"),
		Workloads:            !off("WORKLOAD_HEALTH"),
		Resources:            !off("RESOURCE_TREE"),
		CountObjects:         !off("COUNT_CUSTOM_RESOURCES"),
		Images:               !off("RUNNING_IMAGES"),
		VulnerabilityReports: !off("VULNERABILITY_REPORTS"),
		Preflight:            !off("PREFLIGHT"),
		PinnedCluster:        getenv("CHARTHOUSE_CLUSTER_ID"),
		StateDir:             getenv("STATE_DIR"),
		SopsAgeKeyFile:       getenv("SOPS_AGE_KEY_FILE"),
		HelmDriver:           getenv("HELM_DRIVER"),
		HelmRegistryConfig:   getenv("HELM_REGISTRY_CONFIG"),
		ExtraCACerts:         getenv("NODE_EXTRA_CA_CERTS"),
	}
	if c.URL == "" || (c.AgentToken == "" && c.BootstrapToken == "") {
		return c, fmt.Errorf("CHARTHOUSE_URL and CHARTHOUSE_AGENT_TOKEN (or CHARTHOUSE_BOOTSTRAP_TOKEN from a generated install) are required")
	}
	if c.TokenSecret == "" {
		c.TokenSecret = "charthouse-agent-token"
	}
	if c.StateDir == "" {
		c.StateDir = "/var/lib/charthouse-agent"
	}
	// Math.max(15, Number(REPORT_INTERVAL_SECONDS ?? 60)): an unparseable value falls back to 60 (TypeScript's NaN
	// made the wait NaN).
	secs := 60.0
	if v := getenv("REPORT_INTERVAL_SECONDS"); v != "" {
		if n, err := strconv.ParseFloat(strings.TrimSpace(v), 64); err == nil && !math.IsNaN(n) && !math.IsInf(n, 0) {
			secs = n
		}
	}
	c.Interval = time.Duration(math.Max(15, secs) * float64(time.Second))
	c.ReadyAfterIntervals = 3
	if v := getenv("READY_AFTER_INTERVALS"); v != "" {
		if n, err := strconv.ParseFloat(strings.TrimSpace(v), 64); err == nil && n != 0 && !math.IsNaN(n) {
			c.ReadyAfterIntervals = n
		}
	}
	if k := getenv("COMMAND_PUBLIC_KEY"); k != "" {
		pk, err := core.PublicKeyFromBase64(k)
		if err != nil {
			return c, fmt.Errorf("COMMAND_PUBLIC_KEY: %w", err)
		}
		c.CommandPublicKey = pk
	}
	return c, nil
}

// Logger writes the agent's log lines ("[agent] …") to stdout and stderr, like the TypeScript agent.
type Logger struct {
	mu       sync.Mutex
	Out, Err io.Writer
}

func (l *Logger) Info(msg string)  { l.write(l.Out, msg) }
func (l *Logger) Error(msg string) { l.write(l.Err, msg) }
func (l *Logger) write(w io.Writer, msg string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	fmt.Fprintln(w, msg)
}

// HTTPClient is the hub client: system roots plus NODE_EXTRA_CA_CERTS (the env name the TypeScript agent's runtime
// honoured), proxies from the environment.
func HTTPClient(extraCA string) (*http.Client, error) {
	tr := http.DefaultTransport.(*http.Transport).Clone()
	if extraCA != "" {
		pem, err := os.ReadFile(extraCA)
		if err != nil {
			return nil, fmt.Errorf("NODE_EXTRA_CA_CERTS: %w", err)
		}
		pool, err := x509.SystemCertPool()
		if err != nil || pool == nil {
			pool = x509.NewCertPool()
		}
		if !pool.AppendCertsFromPEM(pem) {
			return nil, fmt.Errorf("NODE_EXTRA_CA_CERTS (%s) holds no PEM certificate", extraCA)
		}
		tr.TLSClientConfig = &tls.Config{RootCAs: pool, MinVersion: tls.VersionTLS12}
	}
	return &http.Client{Transport: tr}, nil
}

// Agent is one running agent.
type Agent struct {
	cfg      Config
	kube     kube.Client
	http     *http.Client
	token    string
	log      *Logger
	health   *Health
	executor *commands.Executor
	helm     commands.Helm
	fp       *core.Fingerprinter

	mu       sync.Mutex
	identity *commands.Identity
	drift    *report.DriftSettings
}

// New builds the agent after the token is resolved. restCfg is the agent's Kubernetes access (Helm uses it too).
func New(cfg Config, k kube.Client, restCfg *rest.Config, client *http.Client, token string, log *Logger) *Agent {
	a := &Agent{cfg: cfg, kube: k, http: client, token: token, log: log, health: NewHealth(cfg.Interval, cfg.ReadyAfterIntervals), fp: core.NewFingerprinter(token)}
	// Direct delivery: only with the hub's public key. The identity comes from the hub (for this token) on each poll.
	if cfg.CommandPublicKey != nil {
		a.helm = &commands.SDKHelm{RESTConfig: restCfg, Driver: cfg.HelmDriver, RegistryConfig: cfg.HelmRegistryConfig}
		a.executor = commands.NewExecutor(commands.Options{
			Kube: k, Helm: a.helm, PublicKey: cfg.CommandPublicKey,
			Identity: func() *commands.Identity { a.mu.Lock(); defer a.mu.Unlock(); return a.identity },
			FetchArchive: func(ctx context.Context, path string) (*http.Response, error) {
				return a.do(ctx, http.MethodGet, path, nil)
			},
			Seen:           commands.NewSeenStore(filepath.Join(cfg.StateDir, "seen-commands.json")),
			Secrets:        []string{token},
			SopsAgeKeyFile: cfg.SopsAgeKeyFile,
			// helm-upgrade re-verifies cosign signatures in the cluster, offline against the trusted root the signed
			// command carries; registries are read with the release namespace's pull secrets.
			Signatures: &signatures.Checker{Kube: k},
			// Storage-version migrations post progress while they run; a failed post never stops the migration.
			Progress: func(id string, p report.MigrationProgress) {
				ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
				defer cancel()
				res, err := a.do(ctx, http.MethodPost, "/api/agent/commands/"+id+"/progress", p)
				if err != nil {
					return
				}
				res.Body.Close()
				if res.StatusCode < 200 || res.StatusCode > 299 {
					a.log.Error(fmt.Sprintf("[agent] progress for %s rejected: %d", id, res.StatusCode))
				}
			},
		})
	}
	return a
}

// Health is the agent's readiness, for the probe server.
func (a *Agent) Health() *Health { return a.health }

func (a *Agent) do(ctx context.Context, method, path string, body any) (*http.Response, error) {
	var r io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			return nil, err
		}
		r = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(ctx, method, a.cfg.URL+path, r)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+a.token)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	req.Header.Set("User-Agent", "charthouse-agent/"+version.Agent())
	return a.http.Do(req)
}

// call is a request with a timeout; the body is read (bounded) and closed.
func (a *Agent) call(ctx context.Context, method, path string, body any, timeout time.Duration) (int, http.Header, []byte, error) {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	res, err := a.do(ctx, method, path, body)
	if err != nil {
		return 0, nil, nil, err
	}
	defer res.Body.Close()
	b, err := io.ReadAll(io.LimitReader(res.Body, 32<<20))
	return res.StatusCode, res.Header, b, err
}

func ok(status int) bool { return status >= 200 && status <= 299 }

func clip(b []byte, n int) string { return core.SliceJS(string(b), n) }

// Capabilities tells the hub what this agent can do (command key, helm, RBAC via SelfSubjectAccessReviews).
func (a *Agent) capabilitiesOnce(ctx context.Context, r *report.Report) {
	var namespaces []string
	for _, rel := range r.Releases {
		if rel.ManagedBy == "helm" {
			namespaces = append(namespaces, rel.Namespace)
		}
	}
	helmVersion := ""
	if a.helm != nil {
		helmVersion = a.helm.Version()
	}
	caps := commands.CollectCapabilities(ctx, a.kube, commands.CapabilityOptions{CommandsEnabled: a.executor != nil, HelmVersion: helmVersion, Namespaces: namespaces, SopsAgeKeyFile: a.cfg.SopsAgeKeyFile, VerifySignatures: a.executor != nil})
	status, _, _, err := a.call(ctx, http.MethodPost, "/api/agent/capabilities", caps, 30*time.Second)
	if err != nil {
		a.log.Error("[agent] capabilities failed: " + err.Error())
	} else if !ok(status) {
		a.log.Error(fmt.Sprintf("[agent] capabilities rejected: %d", status))
	}
}

// commandsOnce leases signed commands, runs them one at a time and posts each result. True while more are pending.
func (a *Agent) commandsOnce(ctx context.Context) bool {
	if a.executor == nil {
		return false
	}
	status, _, body, err := a.call(ctx, http.MethodGet, "/api/agent/commands?limit=5", nil, 30*time.Second)
	if err != nil {
		a.log.Error("[agent] commands failed: " + err.Error())
		return false
	}
	if !ok(status) {
		a.log.Error(fmt.Sprintf("[agent] commands: %d %s", status, clip(body, 200)))
		return false
	}
	tree, err := jsonx.DecodeJS(body)
	lease, okLease := leaseOf(tree)
	if err != nil || !okLease {
		a.log.Error("[agent] commands: unexpected response")
		return false
	}
	a.mu.Lock()
	if a.cfg.PinnedCluster != "" && a.cfg.PinnedCluster != lease.clusterID {
		a.identity = nil
	} else {
		a.identity = &commands.Identity{ClusterID: lease.clusterID, OrganizationID: lease.organizationID}
	}
	refused := a.identity == nil
	a.mu.Unlock()
	if refused {
		a.log.Error(fmt.Sprintf("[agent] the hub says this token is cluster %s, not CHARTHOUSE_CLUSTER_ID %s: refusing commands", lease.clusterID, a.cfg.PinnedCluster))
	}
	for _, signed := range lease.commands {
		out := a.executor.Execute(ctx, signed)
		id := "(no id)"
		if out.ID != nil {
			id = *out.ID
		}
		kind := "undefined" // String(envelope.kind) for a missing kind
		if env, okEnv := signed.(map[string]any)["envelope"].(map[string]any); okEnv {
			if k, has := env["kind"]; has {
				kind = core.JSString(k)
			}
		}
		line := fmt.Sprintf("[agent] command %s %s: %s", id, kind, out.Result.Outcome)
		if out.Result.Message != nil && *out.Result.Message != "" {
			line += " (" + *out.Result.Message + ")"
		}
		a.log.Info(line)
		if out.ID == nil {
			continue
		}
		status, _, body, err := a.call(ctx, http.MethodPost, "/api/agent/commands/"+*out.ID+"/result", out.Result, 30*time.Second)
		if err != nil {
			a.log.Error("[agent] commands failed: " + err.Error())
			return false
		}
		if !ok(status) {
			a.log.Error(fmt.Sprintf("[agent] result for %s rejected: %d %s", *out.ID, status, clip(body, 200)))
		}
	}
	return lease.pending > 0 || len(lease.commands) > 0
}

type lease struct {
	clusterID, organizationID string
	pending                   int
	commands                  []any
}

// leaseOf checks a lease the way AgentCommandLease.safeParse does (commands stay decoded JSON: they're verified
// over their canonical form).
func leaseOf(v any) (lease, bool) {
	m, isMap := v.(map[string]any)
	if !isMap {
		return lease{}, false
	}
	l := lease{}
	var ok1, ok2 bool
	l.clusterID, ok1 = m["clusterId"].(string)
	l.organizationID, ok2 = m["organizationId"].(string)
	pending, ok3 := m["pending"].(float64)
	cmds, ok4 := m["commands"].([]any)
	if !ok1 || !ok2 || !ok3 || !ok4 || pending < 0 || pending != math.Trunc(pending) {
		return lease{}, false
	}
	l.pending = int(pending)
	for _, c := range cmds {
		cm, isObj := c.(map[string]any)
		if !isObj {
			return lease{}, false
		}
		if _, okE := cm["envelope"].(map[string]any); !okE {
			return lease{}, false
		}
		if _, okS := cm["signature"].(string); !okS {
			return lease{}, false
		}
		if _, okK := cm["keyId"].(string); !okK {
			return lease{}, false
		}
	}
	l.commands = cmds
	return l, true
}

// preflightOnce validates live custom resources against the CRD revisions the hub asks about.
func (a *Agent) preflightOnce(ctx context.Context, r *report.Report) {
	status, _, body, err := a.call(ctx, http.MethodGet, "/api/agent/preflight", nil, 30*time.Second)
	if err != nil {
		a.log.Error("[agent] preflight failed: " + err.Error())
		return
	}
	if !ok(status) {
		a.log.Error(fmt.Sprintf("[agent] preflight targets: %d", status))
		return
	}
	var targets report.PreflightTargets
	if json.Unmarshal(body, &targets) != nil || targets.Targets == nil {
		a.log.Error("[agent] preflight targets: unexpected response")
		return
	}
	if len(targets.Targets) == 0 {
		return
	}
	live := make([]preflight.LiveCRD, 0, len(r.CRDs))
	for _, c := range r.CRDs {
		live = append(live, preflight.LiveCRD{Name: c.Name, ServedVersions: c.ServedVersions, StorageVersion: c.StorageVersion})
	}
	results := preflight.Run(ctx, a.kube, targets.Targets, live)
	status, _, body, err = a.call(ctx, http.MethodPost, "/api/agent/preflight", report.PreflightResults{Results: results}, 30*time.Second)
	if err != nil {
		a.log.Error("[agent] preflight failed: " + err.Error())
		return
	}
	if !ok(status) {
		a.log.Error(fmt.Sprintf("[agent] preflight results rejected: %d %s", status, clip(body, 300)))
		return
	}
	invalid := 0
	for _, x := range results {
		invalid += x.Invalid
	}
	a.log.Info(fmt.Sprintf("[agent] preflight: %d CRDs, %d invalid objects", len(results), invalid))
}

// ReportResult is one report's outcome. RetryAfter is set when the hub was busy (429).
type ReportResult struct {
	OK         bool
	RetryAfter time.Duration
}

// ReportOnce collects and posts one report, then preflight and capabilities.
func (a *Agent) ReportOnce(ctx context.Context) ReportResult {
	started := time.Now()
	a.mu.Lock()
	drift := a.drift
	a.mu.Unlock()
	o := collect.Options{HelmSecrets: a.cfg.HelmSecrets, Workloads: a.cfg.Workloads, CountObjects: a.cfg.CountObjects, Resources: a.cfg.Resources, Images: a.cfg.Images, ImageAutomation: true, Fingerprint: a.fp, Drift: drift}
	r, err := collect.Collect(ctx, a.kube, o)
	if err != nil {
		a.log.Error("[agent] report failed: " + err.Error())
		return ReportResult{}
	}
	if a.cfg.VulnerabilityReports {
		r.VulnerabilityReports = collect.CollectVulnerabilityReports(ctx, a.kube)
	}
	status, header, body, err := a.call(ctx, http.MethodPost, "/api/agent/report", r, 30*time.Second)
	if err != nil {
		a.log.Error("[agent] report failed: " + err.Error())
		return ReportResult{}
	}
	if status == http.StatusTooManyRequests {
		wait := RetryAfter(header.Get("Retry-After"), time.Now(), nil)
		a.log.Error(fmt.Sprintf("[agent] hub busy: reporting again in %d s", int64(jsRound(wait.Seconds()))))
		return ReportResult{RetryAfter: wait}
	}
	if !ok(status) {
		a.log.Error(fmt.Sprintf("[agent] report rejected: %d %s", status, clip(body, 300)))
		return ReportResult{}
	}
	// The hub's release-drift settings for this cluster apply from the next report on.
	var resp report.Response
	if json.Unmarshal(body, &resp) == nil {
		a.mu.Lock()
		a.drift = resp.Drift
		a.mu.Unlock()
	}
	a.health.Reported(time.Now())
	a.log.Info(fmt.Sprintf("[agent] reported %d releases, %d CRDs (%s) in %d ms", len(r.Releases), len(r.CRDs), r.KubeVersion, time.Since(started).Milliseconds()))
	if a.cfg.Preflight {
		a.preflightOnce(ctx, r)
	}
	a.capabilitiesOnce(ctx, r)
	return ReportResult{OK: true}
}

// Once is `--once`: one report, then commands. True when the report was accepted.
func (a *Agent) Once(ctx context.Context) bool {
	res := a.ReportOnce(ctx)
	a.commandsOnce(ctx)
	return res.OK
}

// CommandPoll is how often pending commands are polled.
const CommandPoll = 15 * time.Second

// Loop reports on the interval until ctx ends. While commands are pending it polls every 15 s (serially) until the
// queue is empty, then goes back to the report interval.
func (a *Agent) Loop(ctx context.Context) {
	sleep := func(d time.Duration) bool {
		t := time.NewTimer(d)
		defer t.Stop()
		select {
		case <-t.C:
			return true
		case <-ctx.Done():
			return false
		}
	}
	for ctx.Err() == nil {
		res := a.ReportOnce(ctx)
		next := res.RetryAfter
		if next == 0 {
			next = JitteredInterval(a.cfg.Interval, nil)
		}
		pending := a.commandsOnce(ctx)
		var waited time.Duration
		for pending && ctx.Err() == nil && waited < next {
			if !sleep(CommandPoll) {
				return
			}
			waited += CommandPoll
			pending = a.commandsOnce(ctx)
		}
		if waited < next && !sleep(next-waited) {
			return
		}
	}
}
