//go:debug fips140=on

// Command agent is the Charthouse spoke agent. It runs in a cluster, reads releases and CRDs, and reports them to
// the hub on an interval. Outbound only: the hub never connects to the cluster.
//
//	CHARTHOUSE_URL              the hub's API, e.g. https://charthouse-api.platform.svc
//	CHARTHOUSE_AGENT_TOKEN      this cluster's token (from a Secret; shown once at registration)
//	CHARTHOUSE_BOOTSTRAP_TOKEN  a generated install's one-time token instead: exchanged once for the agent token,
//	                            which is saved in CHARTHOUSE_TOKEN_SECRET (default charthouse-agent-token) in
//	                            POD_NAMESPACE for restarts
//	REPORT_INTERVAL_SECONDS     default 60, at least 15 (each wait is jittered ±20%; a busy hub's 429 Retry-After is
//	                            honoured)
//	COLLECT_HELM_SECRETS        default true; false skips Helm release Secrets (only Flux/Argo CD releases are seen)
//	WORKLOAD_HEALTH             default true; false skips Deployments/StatefulSets/DaemonSets/pods
//	RESOURCE_TREE               default true; false skips each release's owned objects
//	RUNNING_IMAGES              default true; false skips the images each release runs
//	COUNT_CUSTOM_RESOURCES      default true; false skips counting objects per CRD
//	VULNERABILITY_REPORTS       default true; false skips Trivy Operator VulnerabilityReports
//	PREFLIGHT                   default true; false skips validating live custom resources against upcoming CRDs
//	KUBE_API_URL                local runs only (e.g. `kubectl proxy`)
//	HEALTH_PORT                 default 8080 (0: off): GET /healthz and /readyz for the kubelet's probes
//	HEALTH_HOST                 default 0.0.0.0
//	READY_AFTER_INTERVALS       default 3: /readyz fails when no report was accepted within this many intervals
//	NODE_EXTRA_CA_CERTS         optional extra CA bundle for the hub's TLS
//
// Direct delivery (helm / managed drivers) and storage-version migrations:
//
//	COMMAND_PUBLIC_KEY          the hub's command signing public key (base64 SPKI). Without it the agent never polls
//	                            for commands.
//	CHARTHOUSE_CLUSTER_ID       optional pin: refuse commands unless the hub says this token is this cluster
//	STATE_DIR                   where executed command ids/nonces are remembered (default /var/lib/charthouse-agent)
//	SOPS_AGE_KEY_FILE           optional age key that decrypts SOPS chart secrets in signed helm-upgrades
//	HELM_DRIVER                 Helm's storage driver (default secret)
//	HELM_REGISTRY_CONFIG        optional registry credentials file for OCI charts
//
// With commands on, a helm-upgrade re-verifies the cosign signatures its environment requires before anything is
// applied (offline, against the Sigstore trusted root in the signed command; registries read with the release
// namespace's image pull secrets), and apply-admission-policy applies or deletes Charthouse's one ClusterImagePolicy
// or Kyverno ClusterPolicy when the cluster opted into that right.
//
//	agent --once                one report, then exit (CI, debugging)
package main

import (
	"context"
	"crypto/fips140"
	"fmt"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/agent"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/kube"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/version"
)

func main() { os.Exit(run(os.Args[1:])) }

func run(args []string) int {
	log := &agent.Logger{Out: os.Stdout, Err: os.Stderr}
	once := false
	for _, a := range args {
		switch a {
		case "--once":
			once = true
		case "--version", "version":
			fmt.Println(version.Agent())
			return 0
		}
	}
	cfg, err := agent.ConfigFromEnv(os.Getenv)
	if err != nil {
		log.Error(err.Error())
		return 1
	}
	restCfg, err := kube.ConfigFromEnv(os.Getenv)
	if err != nil {
		log.Error("[agent] kubernetes: " + err.Error())
		return 1
	}
	k, err := kube.New(restCfg)
	if err != nil {
		log.Error("[agent] kubernetes: " + err.Error())
		return 1
	}
	client, err := agent.HTTPClient(cfg.ExtraCACerts)
	if err != nil {
		log.Error("[agent] " + err.Error())
		return 1
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()

	// A generated install starts with a one-time bootstrap token: trade it for this cluster's agent token, once.
	var store agent.TokenStore
	if cfg.PodNamespace != "" {
		store = agent.SecretTokenStore(k, cfg.PodNamespace, cfg.TokenSecret)
	}
	token, err := agent.ResolveAgentToken(ctx, agent.ResolveOptions{URL: cfg.URL, AgentToken: cfg.AgentToken, BootstrapToken: cfg.BootstrapToken, Store: store, Client: client, Log: log.Info})
	if err != nil {
		if agent.IsBootstrapError(err) {
			log.Error("[agent] " + err.Error())
		} else {
			log.Error("[agent] bootstrap failed: " + err.Error())
		}
		return 1
	}
	a := agent.New(cfg, k, restCfg, client, token, log)
	if once {
		if a.Once(ctx) {
			return 0
		}
		return 1
	}
	log.Info(fmt.Sprintf("[agent] Charthouse agent %s (FIPS 140-3 mode: %t)", version.Agent(), fips140.Enabled()))
	probes, _, err := agent.StartHealthServer(a.Health(), os.Getenv, log)
	if err != nil {
		log.Error("[agent] probes: " + err.Error())
	}
	a.Loop(ctx)
	if probes != nil {
		shut, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = probes.Shutdown(shut)
	}
	return 0
}
