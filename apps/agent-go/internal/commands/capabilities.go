package commands

import (
	"context"
	"sort"
	"sync"

	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/kube"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/report"
)

func both(ctx context.Context, k kube.Client, a, b kube.AccessAttrs) *bool {
	var x, y *bool
	var wg sync.WaitGroup
	wg.Add(2)
	go func() { defer wg.Done(); x = kube.AccessReview(ctx, k, a) }()
	go func() { defer wg.Done(); y = kube.AccessReview(ctx, k, b) }()
	wg.Wait()
	if x == nil || y == nil {
		return nil
	}
	r := *x && *y
	return &r
}

// canManageReleases is what Helm needs to manage releases in a namespace (all namespaces when ""): its storage
// Secrets, and workloads.
func canManageReleases(ctx context.Context, k kube.Client, ns string) *bool {
	return both(ctx, k, kube.AccessAttrs{Resource: "secrets", Verb: "create", Namespace: ns}, kube.AccessAttrs{Group: "apps", Resource: "deployments", Verb: "patch", Namespace: ns})
}

// canApplyExternalSecrets is what applying a chart's ExternalSecret needs: server-side apply creates or patches it.
func canApplyExternalSecrets(ctx context.Context, k kube.Client, ns string) *bool {
	return both(ctx, k, kube.AccessAttrs{Group: "external-secrets.io", Resource: "externalsecrets", Verb: "create", Namespace: ns}, kube.AccessAttrs{Group: "external-secrets.io", Resource: "externalsecrets", Verb: "patch", Namespace: ns})
}

// CapabilityOptions are CollectCapabilities' inputs.
type CapabilityOptions struct {
	CommandsEnabled bool
	// HelmVersion is the embedded Helm SDK's version ("" when Helm isn't available).
	HelmVersion    string
	Namespaces     []string
	SopsAgeKeyFile string
	// VerifySignatures: a signature verifier is wired in (helm-upgrade re-verifies before applying).
	VerifySignatures bool
}

// CollectCapabilities is the capability report (POST /api/agent/capabilities): SelfSubjectAccessReviews, and
// whether SOPS_AGE_KEY_FILE holds an age identity (a yes or no: the key never leaves the agent).
func CollectCapabilities(ctx context.Context, k kube.Client, o CapabilityOptions) report.Capabilities {
	var applyCRDs, all, esAll, crdStatus *bool
	var wg sync.WaitGroup
	wg.Add(4)
	go func() {
		defer wg.Done()
		applyCRDs = kube.AccessReview(ctx, k, kube.AccessAttrs{Group: "apiextensions.k8s.io", Resource: "customresourcedefinitions", Verb: "patch"})
	}()
	go func() { defer wg.Done(); all = canManageReleases(ctx, k, "") }()
	go func() { defer wg.Done(); esAll = canApplyExternalSecrets(ctx, k, "") }()
	go func() {
		defer wg.Done()
		// Storage-version migrations trim status.storedVersions; rights on the custom resources are checked per command.
		crdStatus = kube.AccessReview(ctx, k, kube.AccessAttrs{Group: "apiextensions.k8s.io", Resource: "customresourcedefinitions", Subresource: "status", Verb: "patch"})
	}()
	wg.Wait()
	uniq := map[string]bool{}
	var nss []string
	for _, ns := range o.Namespaces {
		if !uniq[ns] {
			uniq[ns] = true
			nss = append(nss, ns)
		}
	}
	sort.Strings(nss)
	if len(nss) > 25 {
		nss = nss[:25]
	}
	namespaces, esNamespaces := map[string]bool{}, map[string]bool{}
	for _, ns := range nss {
		var ok, es *bool
		wg.Add(2)
		go func() { defer wg.Done(); ok = canManageReleases(ctx, k, ns) }()
		go func() { defer wg.Done(); es = canApplyExternalSecrets(ctx, k, ns) }()
		wg.Wait()
		if ok != nil {
			namespaces[ns] = *ok
		}
		if es != nil {
			esNamespaces[ns] = *es
		}
	}
	helm := report.HelmCapability{Available: o.HelmVersion != ""}
	if o.HelmVersion != "" {
		v := o.HelmVersion
		helm.Version = &v
	}
	return report.Capabilities{
		CommandsEnabled: o.CommandsEnabled,
		Helm:            helm,
		ApplyCRDs:       applyCRDs,
		Releases:        report.NamespaceRights{AllNamespaces: all, Namespaces: namespaces},
		Secrets:         &report.SecretsCapability{SopsKey: HasAgeKey(o.SopsAgeKeyFile), ExternalSecrets: report.NamespaceRights{AllNamespaces: esAll, Namespaces: esNamespaces}},
		MigrateStorage:  &report.MigrateCapability{CRDStatus: crdStatus},
		// What this agent can run, not its RBAC: both are commands, so only when it takes commands at all. The hub
		// sends `signatures` on helm-upgrade, and releases apply-admission-policy, only to agents that say so.
		Signatures:        &report.VerifyCapability{Verify: o.CommandsEnabled && o.VerifySignatures && o.HelmVersion != ""},
		AdmissionPolicies: &report.AdmissionCapability{Apply: o.CommandsEnabled},
	}
}
