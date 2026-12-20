// Package collect reads what the hub needs from one cluster, read-only (the Go port of the TypeScript agent's
// collect.ts and its helpers):
//
//	CRDs              every CustomResourceDefinition: versions, status.storedVersions, a digest of the normalized
//	                  spec (core/drift); per CRD, how many custom resources exist (metadata-only list)
//	Helm              release Secrets (helm.sh/release.v1), decoded with the Helm SDK's storage driver: chart name,
//	                  version, status. Values never leave the cluster; only an HMAC fingerprint of them does
//	                  (release drift), under a key derived from the agent's own token
//	Flux              HelmReleases, where each chart comes from and which Kustomization applies it (origin.go),
//	                  suspend / Ready / drift detection (release drift)
//	Argo CD           Applications whose source is a Helm chart, the parent Application, the resources Argo CD
//	                  reports OutOfSync (release drift)
//	Workloads         per release: workload and pod counts (workloads.go); the images its pods run
//	Resources         per release: the objects it owns with status and Warning events (resources.go)
//	Object drift      per release: live objects vs its manifest, field paths only (drift.go), when the hub's
//	                  drift settings ask for it
//	Image automation  Flux ImagePolicies / ImageUpdateAutomations (automation.go)
//	Admission         which signature admission engines run (policy-controller, Kyverno) and their versions
//	                  (admission.go)
//
// Resources whose API isn't installed (no Flux, no Argo CD) are skipped.
package collect

import (
	"context"
	"sort"
	"strconv"
	"sync"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	corev1client "k8s.io/client-go/kubernetes/typed/core/v1"

	rspb "helm.sh/helm/v4/pkg/release/v1"
	"helm.sh/helm/v4/pkg/storage/driver"

	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/core"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/kube"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/obj"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/report"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/version"
)

// Options say what to collect (all default true in the agent; see cmd/agent).
type Options struct {
	HelmSecrets     bool
	Workloads       bool
	CountObjects    bool
	Images          bool
	Resources       bool
	ImageAutomation bool
	// Fingerprint computes values fingerprints (nil: none are sent).
	Fingerprint *core.Fingerprinter
	// Drift is the hub's last drift settings (nil until the first report answer).
	Drift *report.DriftSettings
}

// AllOptions is everything on.
func AllOptions() Options {
	return Options{HelmSecrets: true, Workloads: true, CountObjects: true, Images: true, Resources: true, ImageAutomation: true}
}

// CRDListPath is where a CRD's objects are listed: its storage version, else the first served one.
func CRDListPath(c kube.Object) string {
	var pick map[string]any
	for _, v := range obj.Slice(c, "spec", "versions") {
		if obj.Get(v, "storage") == true && obj.Get(v, "served") == true {
			pick, _ = v.(map[string]any)
			break
		}
	}
	if pick == nil {
		for _, v := range obj.Slice(c, "spec", "versions") {
			if obj.Get(v, "served") == true {
				pick, _ = v.(map[string]any)
				break
			}
		}
	}
	plural := obj.Str(c, "spec", "names", "plural")
	if pick == nil || plural == "" {
		return ""
	}
	return "/apis/" + obj.Str(c, "spec", "group") + "/" + obj.Str(pick, "name") + "/" + plural
}

// pool runs fn over n items with at most size in flight.
func pool(n, size int, fn func(i int)) {
	var wg sync.WaitGroup
	next := make(chan int)
	for w := 0; w < size && w < n; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := range next {
				fn(i)
			}
		}()
	}
	for i := 0; i < n; i++ {
		next <- i
	}
	close(next)
	wg.Wait()
}

// CollectCRDs reads every CRD (errors propagate: the report fails, like the TypeScript agent).
func CollectCRDs(ctx context.Context, k kube.Client, countObjects bool) ([]report.CRD, error) {
	items, err := k.List(ctx, "/apis/apiextensions.k8s.io/v1/customresourcedefinitions", kube.ListOptions{})
	if err != nil {
		return nil, err
	}
	counts := make([]*int, len(items))
	if countObjects {
		pool(len(items), 8, func(i int) {
			if p := CRDListPath(items[i]); p != "" {
				// A list the agent may not read (403) or that fails is "not counted", never zero.
				if n, err := k.Count(ctx, p); err == nil {
					counts[i] = n
				}
			}
		})
	}
	out := make([]report.CRD, 0, len(items))
	for i, c := range items {
		crd := report.CRD{
			Name:           obj.Str(c, "metadata", "name"),
			Group:          obj.Str(c, "spec", "group"),
			Kind:           obj.Str(c, "spec", "names", "kind"),
			Scope:          "Namespaced",
			ServedVersions: []string{},
			StoredVersions: []string{},
			SpecDigest:     core.CRDSpecDigest(obj.Get(c, "spec")),
			Objects:        counts[i],
		}
		if obj.Str(c, "spec", "scope") == "Cluster" {
			crd.Scope = "Cluster"
		}
		for _, v := range obj.Slice(c, "spec", "versions") {
			if obj.Get(v, "served") == true {
				crd.ServedVersions = append(crd.ServedVersions, obj.Str(v, "name"))
			}
			if crd.StorageVersion == nil && obj.Get(v, "storage") == true {
				crd.StorageVersion = report.Ptr(obj.Str(v, "name"))
			}
		}
		if sv := obj.Strings(c, "status", "storedVersions"); sv != nil {
			crd.StoredVersions = sv
		}
		out = append(out, crd)
	}
	return out, nil
}

// secretGetter serves one already-listed Secret to the Helm storage driver, so releases are decoded by Helm's own
// code (driver.Secrets.Get → decodeRelease) without another API call.
type secretGetter struct {
	corev1client.SecretInterface
	secret *corev1.Secret
}

func (g secretGetter) Get(context.Context, string, metav1.GetOptions) (*corev1.Secret, error) {
	return g.secret, nil
}

// DecodeHelmRelease decodes a release Secret's `release` field (base64 as the API returns it) with the Helm SDK.
func DecodeHelmRelease(name string, labels map[string]string, releaseB64 string) (*rspb.Release, error) {
	raw, err := core.DecodeBase64Lenient(releaseB64)
	if err != nil {
		return nil, err
	}
	s := &corev1.Secret{ObjectMeta: metav1.ObjectMeta{Name: name, Labels: labels}, Data: map[string][]byte{"release": raw}}
	r, err := driver.NewSecrets(secretGetter{secret: s}).Get(name)
	if err != nil {
		return nil, err
	}
	rel, ok := r.(*rspb.Release)
	if !ok {
		return nil, driver.ErrInvalidKey
	}
	return rel, nil
}

// helmRecord is what the agent keeps of one decoded Helm release (never its values).
type helmRecord struct {
	release     report.Release
	fingerprint string
	drift       *report.ObjectDrift
}

const (
	helmSecretsPath = "/api/v1/secrets"
	helmPageSize    = 50
)

var helmSelector = kube.ListOptions{LabelSelector: "owner=helm", FieldSelector: "type=helm.sh/release.v1"}

// latestHelmSecrets picks each release's highest revision from a metadata-only list: "<namespace>/<name>" keys in
// list order, and the Secret name holding that revision.
func latestHelmSecrets(ctx context.Context, k kube.Client) ([]string, map[string]string, map[string]int, error) {
	metas, err := k.ListMetadata(ctx, helmSecretsPath, helmSelector)
	if err != nil {
		return nil, nil, nil, err
	}
	var keys []string
	latest := map[string]string{} // release key → its latest revision's Secret
	revOf := map[string]int{}
	for _, m := range metas {
		labels := obj.StringMap(m, "metadata", "labels")
		ns := obj.Str(m, "metadata", "namespace")
		name := labels["name"]
		if name == "" || ns == "" {
			continue
		}
		rev := 0
		if v, ok := labels["version"]; ok {
			n, err := strconv.ParseFloat(v, 64) // Number(label): not a number never wins
			if err != nil {
				continue
			}
			rev = int(n)
		}
		key := ns + "/" + name
		cur, seen := revOf[key]
		if !seen {
			keys = append(keys, key)
			cur = -1
		}
		if cur < rev {
			revOf[key] = rev
			latest[key] = ns + "/" + obj.Str(m, "metadata", "name")
		}
	}
	secretOf := make(map[string]string, len(latest))
	for key, secret := range latest {
		secretOf[secret] = key
	}
	return keys, secretOf, revOf, nil
}

// collectHelm decodes each release's latest revision once, page by page (a page of Secrets in memory at a time).
// Errors listing propagate: the report fails, like the TypeScript agent.
func collectHelm(ctx context.Context, k kube.Client, onRecord func(rev int, r *rspb.Release, secretNs string, labels map[string]string)) error {
	keys, secretOf, revOf, err := latestHelmSecrets(ctx, k)
	if err != nil || len(keys) == 0 {
		return err
	}
	return k.ListEach(ctx, helmSecretsPath, helmSelector, helmPageSize, func(s kube.Object) {
		ns := obj.Str(s, "metadata", "namespace")
		name := obj.Str(s, "metadata", "name")
		key, ok := secretOf[ns+"/"+name]
		if !ok {
			return
		}
		labels := obj.StringMap(s, "metadata", "labels")
		if labels["name"] == "" || ns+"/"+labels["name"] != key {
			return
		}
		data := obj.Str(s, "data", "release")
		if data == "" {
			return
		}
		r, err := DecodeHelmRelease(name, labels, data)
		if err != nil {
			return // a corrupt or foreign Secret: skipped
		}
		delete(secretOf, ns+"/"+name)
		onRecord(revOf[key], r, ns, labels)
	})
}

func helmReleaseOf(rev int, r *rspb.Release, secretNs string, labels map[string]string) (report.Release, bool) {
	if r.Chart == nil || r.Chart.Metadata == nil || r.Chart.Metadata.Name == "" || r.Chart.Metadata.Version == "" {
		return report.Release{}, false
	}
	ns := r.Namespace
	if ns == "" {
		ns = secretNs
	}
	status := ""
	if r.Info != nil {
		status = string(r.Info.Status)
	}
	if status == "" {
		status = labels["status"]
	}
	if status == "" {
		status = "unknown"
	}
	out := report.Release{
		Namespace: ns,
		Name:      r.Name,
		Chart:     r.Chart.Metadata.Name,
		Version:   r.Chart.Metadata.Version,
		Status:    status,
		ManagedBy: "helm",
		Release:   &report.HelmReleaseID{Name: r.Name, Namespace: ns},
	}
	if r.Chart.Metadata.AppVersion != "" {
		out.AppVersion = report.Ptr(r.Chart.Metadata.AppVersion)
	}
	if rev == 0 {
		rev = r.Version
	}
	if rev != 0 {
		out.Revision = report.Ptr(rev)
	}
	if r.Info != nil && !r.Info.LastDeployed.IsZero() {
		out.UpdatedAt = report.Ptr(core.ISO(r.Info.LastDeployed))
	}
	return out, true
}

// collected is a release plus, internally, the Helm release its objects carry (Flux and Argo CD can rename it).
type collected struct {
	report.Release
	scope Scope
	// helmKey names the Helm release record ("<namespace>/<name>") whose fingerprint and drift apply.
	helmKey string
	// skipObjects: Flux compares objects itself (driftDetection enabled).
	skipObjects bool
}

// fluxVersions in the order the agent tries them.
var fluxVersions = []string{"v2", "v2beta2", "v2beta1"}

// CollectFluxReleases reads Flux HelmReleases (errors propagate).
func collectFluxReleases(ctx context.Context, k kube.Client, sources func() FluxSources) ([]collected, error) {
	for _, v := range fluxVersions {
		items, err := k.List(ctx, "/apis/helm.toolkit.fluxcd.io/"+v+"/helmreleases", kube.ListOptions{})
		if err != nil {
			return nil, err
		}
		if len(items) == 0 {
			continue
		}
		known := sources()
		var out []collected
		for _, hr := range items {
			var last map[string]any
			if h := obj.Slice(hr, "status", "history"); len(h) > 0 {
				last, _ = h[0].(map[string]any)
			}
			chart := firstNonEmpty(obj.Str(last, "chartName"), obj.Str(hr, "spec", "chart", "spec", "chart"))
			ver := firstNonEmpty(obj.Str(last, "chartVersion"), obj.Str(hr, "status", "lastAttemptedRevision"), obj.Str(hr, "spec", "chart", "spec", "version"))
			if obj.Has(last, "chartName") {
				chart = obj.Str(last, "chartName")
			}
			if chart == "" || ver == "" {
				continue
			}
			ready := ""
			for _, c := range obj.Slice(hr, "status", "conditions") {
				if obj.Str(c, "type") == "Ready" {
					ready = obj.Str(c, "status")
					break
				}
			}
			name := obj.Str(hr, "metadata", "name")
			target := obj.Str(hr, "spec", "targetNamespace")
			helmName := name
			if rn, ok := obj.StrOK(hr, "spec", "releaseName"); ok {
				helmName = rn
			} else if target != "" {
				helmName = target + "-" + name
			}
			workloads := target
			if _, ok := obj.StrOK(hr, "spec", "targetNamespace"); !ok {
				workloads = nsOr(hr, "default")
			}
			storage := workloads
			if s, ok := obj.StrOK(hr, "spec", "storageNamespace"); ok {
				storage = s
			}
			id := report.HelmReleaseID{Name: helmName, Namespace: storage}
			status := obj.Str(last, "status")
			if _, ok := obj.StrOK(last, "status"); !ok {
				switch ready {
				case "True":
					status = "ready"
				case "False":
					status = "not ready"
				default:
					status = "unknown"
				}
			}
			r := report.Release{
				Namespace: nsOr(hr, "default"),
				Name:      name,
				Chart:     chart,
				Version:   ver,
				Status:    status,
				ManagedBy: "flux",
				Origin:    FluxOrigin(hr, known, id),
				Release:   &id,
				Flux:      FluxStatus(hr, v),
			}
			if av, ok := obj.StrOK(last, "appVersion"); ok {
				r.AppVersion = &av
			}
			if n, ok := obj.Num(last, "version"); ok {
				r.Revision = report.Ptr(int(n))
			}
			if d := obj.Str(last, "lastDeployed"); d != "" {
				r.UpdatedAt = isoOf(d)
			}
			out = append(out, collected{Release: r, scope: Scope{Namespace: workloads, Name: helmName}, helmKey: storage + "/" + helmName, skipObjects: r.Flux.DriftDetection != nil && *r.Flux.DriftDetection == "enabled"})
		}
		return out, nil
	}
	return nil, nil
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if v != "" {
			return v
		}
	}
	return ""
}

// ArgoLiveRevision: what Argo CD synced (while Synced), else the last sync in status.history; "" before the first
// sync. index is the chart source's place in spec.sources (-1: spec.source).
func ArgoLiveRevision(app kube.Object, index int) string {
	pick := func(one any, many []any) string {
		s1, _ := one.(string)
		var m []string
		for _, x := range many {
			s, _ := x.(string)
			m = append(m, s)
		}
		if index < 0 {
			if one != nil {
				return s1
			}
			if len(m) > 0 {
				return m[0]
			}
			return ""
		}
		if index < len(m) {
			return m[index]
		}
		if index == 0 {
			return s1
		}
		return ""
	}
	if obj.Str(app, "status", "sync", "status") == "Synced" {
		if s := pick(obj.Get(app, "status", "sync", "revision"), obj.Slice(app, "status", "sync", "revisions")); s != "" {
			return s
		}
	}
	h := obj.Slice(app, "status", "history")
	if len(h) == 0 {
		return ""
	}
	last := h[len(h)-1]
	return pick(obj.Get(last, "revision"), obj.Slice(last, "revisions"))
}

func collectArgoReleases(ctx context.Context, k kube.Client, outOfSync bool) ([]collected, error) {
	items, err := k.List(ctx, "/apis/argoproj.io/v1alpha1/applications", kube.ListOptions{})
	if err != nil {
		return nil, err
	}
	var out []collected
	for _, app := range items {
		sources := obj.Slice(app, "spec", "sources")
		multi := len(sources) > 0
		list := sources
		if !multi {
			list = []any{obj.Get(app, "spec", "source")}
		}
		index := -1
		for i, s := range list {
			if obj.Str(s, "chart") != "" && obj.Str(s, "targetRevision") != "" {
				index = i
				break
			}
		}
		if index < 0 {
			continue
		}
		src := list[index]
		name := obj.Str(app, "metadata", "name")
		relNs := firstNonEmpty(obj.Str(app, "spec", "destination", "namespace"), obj.Str(app, "metadata", "namespace"), "argocd")
		id := report.HelmReleaseID{Namespace: relNs, Name: firstNonEmpty(obj.Str(src, "helm", "releaseName"), name)}
		liveIndex := -1
		if multi {
			liveIndex = index
		}
		live := ArgoLiveRevision(app, liveIndex)
		var appSet *string
		for _, o := range obj.Slice(app, "metadata", "ownerReferences") {
			if obj.Str(o, "kind") == "ApplicationSet" && obj.Str(o, "name") != "" {
				appSet = report.Ptr(obj.Str(o, "name"))
				break
			}
		}
		target := obj.Str(src, "targetRevision")
		ver := target
		var liveP *string
		if live != "" {
			ver = live
			liveP = &live
		}
		syncStatus := strPtr(obj.Get(app, "status", "sync", "status"))
		healthStatus := strPtr(obj.Get(app, "status", "health", "status"))
		var parts []string
		for _, s := range []*string{syncStatus, healthStatus} {
			if s != nil && *s != "" {
				parts = append(parts, *s)
			}
		}
		status := "unknown"
		if len(parts) > 0 {
			status = parts[0]
			if len(parts) > 1 {
				status += " / " + parts[1]
			}
		}
		r := report.Release{
			Namespace: nsOr(app, "argocd"),
			Name:      name,
			Chart:     obj.Str(src, "chart"),
			Version:   ver,
			Status:    status,
			ManagedBy: "argocd",
			Origin:    ArgoOrigin(app, obj.Str(src, "repoURL"), id),
			Release:   &id,
			Argo: &report.ArgoApp{
				Project:        strPtr(obj.Get(app, "spec", "project")),
				Destination:    report.ArgoDestination{Server: strPtr(obj.Get(app, "spec", "destination", "server")), Name: strPtr(obj.Get(app, "spec", "destination", "name")), Namespace: strPtr(obj.Get(app, "spec", "destination", "namespace"))},
				SyncStatus:     syncStatus,
				HealthStatus:   healthStatus,
				TargetRevision: &target,
				LiveRevision:   liveP,
				Automated:      obj.Truthy(obj.Get(app, "spec", "syncPolicy", "automated")),
				ApplicationSet: appSet,
			},
		}
		if t := obj.Str(app, "status", "reconciledAt"); t != "" {
			r.UpdatedAt = isoOf(t)
		}
		if outOfSync {
			r.ArgoOutOfSync = ArgoOutOfSync(app)
		}
		out = append(out, collected{Release: r, scope: Scope{Namespace: id.Namespace, Name: id.Name}})
	}
	return out, nil
}

func strPtr(v any) *string {
	if s, ok := v.(string); ok {
		return &s
	}
	return nil
}

// Collect builds one report.
func Collect(ctx context.Context, k kube.Client, o Options) (*report.Report, error) {
	compare := o.Drift != nil && o.Drift.Enabled && o.Drift.CompareObjects
	var (
		kubeVersion        string
		versionErr, crdErr error
		crds               []report.CRD
		flux, argo         []collected
		fluxErr, argoErr   error
		workloads          *ClusterWorkloads
		automation         *report.ImageAutomation
		gitRepos           []report.FluxSource
		apiResources       []string
		admission          *report.AdmissionEngines
		sourcesOnce        sync.Once
		sources            FluxSources
	)
	loadSources := func() FluxSources {
		sourcesOnce.Do(func() { sources = LoadFluxSources(ctx, k) })
		return sources
	}
	tasks := []func(){
		func() { kubeVersion, versionErr = k.ServerVersion(ctx) },
		func() { crds, crdErr = CollectCRDs(ctx, k, o.CountObjects) },
		func() { flux, fluxErr = collectFluxReleases(ctx, k, loadSources) },
		func() { argo, argoErr = collectArgoReleases(ctx, k, compare) },
		func() {
			if o.Workloads {
				workloads, _ = CollectWorkloads(ctx, k) // without workload access the report still goes out
			}
		},
		func() {
			if o.ImageAutomation {
				automation = CollectImageAutomation(ctx, k)
			}
		},
		func() { gitRepos = CollectGitRepositories(ctx, k) },
		func() { admission = DetectAdmission(ctx, k) },
		func() {
			if gv, err := k.GroupVersions(ctx); err == nil {
				apiResources = gv
			}
		},
	}
	parallel(len(tasks), func(i int) { tasks[i]() })
	for _, err := range []error{versionErr, crdErr, fluxErr, argoErr} {
		if err != nil {
			return nil, err
		}
	}
	// The resource tree reads more lists; a failure there leaves the rest of the report intact.
	var resources *ClusterResources
	if workloads != nil && o.Resources {
		resources = CollectClusterResources(ctx, k, workloads)
	}
	var cmp *comparer
	if compare {
		cmp = newComparer(resources, workloads, o.Drift)
	}
	// Flux renames: the Helm release records Flux entries point at, and whether Flux compares objects itself.
	fluxSkips := map[string]bool{}
	for _, f := range flux {
		if f.skipObjects {
			fluxSkips[f.helmKey] = true
		}
	}
	records := map[string]*helmRecord{}
	var helmOrder []string
	if o.HelmSecrets {
		err := collectHelm(ctx, k, func(rev int, r *rspb.Release, secretNs string, labels map[string]string) {
			rel, ok := helmReleaseOf(rev, r, secretNs, labels)
			if !ok {
				return
			}
			key := rel.Namespace + "/" + rel.Name
			rec := &helmRecord{release: rel}
			if o.Fingerprint != nil {
				var values any = map[string]any(r.Config)
				if r.Config == nil {
					values = nil
				}
				rec.fingerprint = o.Fingerprint.Of(values)
			}
			if cmp != nil && !fluxSkips[key] && r.Manifest != "" {
				revision := r.Version
				if rel.Revision != nil {
					revision = *rel.Revision
				}
				rec.drift = cmp.release(r.Manifest, rel.Namespace, revision)
			}
			if _, dup := records[key]; !dup {
				helmOrder = append(helmOrder, key)
			}
			records[key] = rec
		})
		if err != nil {
			return nil, err
		}
	}
	var all []collected
	for _, key := range helmOrder {
		rec := records[key]
		all = append(all, collected{Release: rec.release, scope: Scope{Namespace: rec.release.Namespace, Name: rec.release.Name}, helmKey: key})
	}
	all = append(all, flux...)
	all = append(all, argo...)

	budget := core.ResourceLimits.ObjectsPerReport
	releases := make([]report.Release, 0, len(all))
	for _, c := range all {
		r := c.Release
		if rec := records[c.helmKey]; rec != nil && c.helmKey != "" {
			if rec.fingerprint != "" {
				r.ValuesFingerprint = rec.fingerprint
			}
			if rec.drift != nil && !(r.ManagedBy == "flux" && c.skipObjects) {
				r.ObjectDrift = rec.drift
			}
		}
		if resources != nil {
			max := min(core.ResourceLimits.ObjectsPerRelease, budget)
			if max < 0 {
				max = 0
			}
			owned, truncated := ReleaseResources(resources, c.scope, max)
			budget -= len(owned)
			r.Resources, r.ResourcesTruncated, r.HasResources = owned, truncated, true
		}
		if workloads != nil {
			r.Health = ReleaseWorkloadHealth(workloads, c.scope)
			if o.Images {
				r.Images, r.HasImages = ReleaseImages(workloads, c.scope), true
			}
		}
		releases = append(releases, r)
	}
	if kubeVersion == "" {
		kubeVersion = "unknown"
	}
	out := &report.Report{AgentVersion: version.Agent(), KubeVersion: kubeVersion, Releases: releases, CRDs: crds, ImageAutomation: automation, FluxSources: gitRepos, Admission: admission}
	if out.CRDs == nil {
		out.CRDs = []report.CRD{}
	}
	if len(apiResources) > 0 {
		sort.Strings(apiResources)
		var gv []string
		for _, s := range apiResources {
			if len(s) <= 253 && len(gv) < 1000 {
				gv = append(gv, s)
			}
		}
		out.APIResources = gv
	}
	return out, nil
}
