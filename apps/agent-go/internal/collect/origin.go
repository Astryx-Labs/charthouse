package collect

import (
	"context"
	"regexp"
	"sort"
	"strings"

	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/core"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/kube"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/obj"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/report"
)

// FluxSources are Flux source and Kustomization specs by "<kind>/<namespace>/<name>" (origin.ts).
type FluxSources map[string]map[string]any

func sourceKey(kind, namespace, name string) string { return kind + "/" + namespace + "/" + name }

// LoadFluxSources lists Flux's sources and Kustomizations (first API version that answers). Missing APIs or RBAC:
// empty.
func LoadFluxSources(ctx context.Context, k kube.Client) FluxSources {
	out := FluxSources{}
	lists := [][4]string{
		{"HelmRepository", "source.toolkit.fluxcd.io", "helmrepositories"},
		{"OCIRepository", "source.toolkit.fluxcd.io", "ocirepositories"},
		{"GitRepository", "source.toolkit.fluxcd.io", "gitrepositories"},
		{"Kustomization", "kustomize.toolkit.fluxcd.io", "kustomizations"},
	}
	results := make([][]kube.Object, len(lists))
	kinds := make([]string, len(lists))
	parallel(len(lists), func(i int) {
		l := lists[i]
		for _, v := range []string{"v1", "v1beta2"} {
			items, err := k.List(ctx, "/apis/"+l[1]+"/"+v+"/"+l[2], kube.ListOptions{})
			if err != nil || len(items) == 0 {
				continue
			}
			results[i], kinds[i] = items, l[0]
			return
		}
	})
	for i, items := range results {
		for _, o := range items {
			spec := obj.Map(o, "spec")
			if spec == nil {
				spec = map[string]any{}
			}
			out[sourceKey(kinds[i], nsOr(o, "default"), obj.Str(o, "metadata", "name"))] = spec
		}
	}
	return out
}

func nsOr(o any, d string) string {
	if ns, ok := obj.StrOK(o, "metadata", "namespace"); ok {
		return ns
	}
	return d
}

// CollectGitRepositories: Flux GitRepositories (namespace, name, URL without credentials), at most 200.
func CollectGitRepositories(ctx context.Context, k kube.Client) []report.FluxSource {
	for _, v := range []string{"v1", "v1beta2"} {
		items, err := k.List(ctx, "/apis/source.toolkit.fluxcd.io/"+v+"/gitrepositories", kube.ListOptions{})
		if err != nil || len(items) == 0 {
			continue
		}
		if len(items) > 200 {
			items = items[:200]
		}
		out := make([]report.FluxSource, 0, len(items))
		for _, o := range items {
			out = append(out, report.FluxSource{Namespace: nsOr(o, "default"), Name: obj.Str(o, "metadata", "name"), URL: CleanURL(obj.Str(o, "spec", "url"))})
		}
		return out
	}
	return nil
}

var (
	reURL     = regexp.MustCompile(`(?i)^([a-z][a-z0-9+.-]*)://(?:[^@/]*@)?([^?#]*)`)
	reHasURL  = regexp.MustCompile(`(?i)^[a-z][a-z0-9+.-]*://`)
	reTrailSl = regexp.MustCompile(`/+$`)
)

// CleanURL: the URL without credentials, query or fragment; nil for anything that isn't a URL.
func CleanURL(raw string) *string {
	if raw == "" {
		return nil
	}
	s := strings.Trim(raw, jsWS)
	m := reURL.FindStringSubmatch(s)
	if m == nil {
		return nil
	}
	out := core.SliceJS(reTrailSl.ReplaceAllString(strings.ToLower(m[1])+"://"+m[2], ""), 2048)
	return &out
}

// jsWS is what String#trim removes.
var jsWS = core.JSWhitespace

const pruneAnnotation = "kustomize.toolkit.fluxcd.io/prune"

// FluxOrigin is origin.ts fluxOrigin.
func FluxOrigin(hr map[string]any, sources FluxSources, helmRelease report.HelmReleaseID) *report.Origin {
	ns := nsOr(hr, "default")
	ref := obj.Map(hr, "spec", "chartRef")
	if ref == nil {
		ref = obj.Map(hr, "spec", "chart", "spec", "sourceRef")
	}
	var src map[string]any
	if kind, name := obj.Str(ref, "kind"), obj.Str(ref, "name"); kind != "" && name != "" {
		refNs := ns
		if s, ok := obj.StrOK(ref, "namespace"); ok {
			refNs = s
		}
		src = sources[sourceKey(kind, refNs, name)]
	}
	chartURL := CleanURL(obj.Str(src, "url"))
	if chartURL != nil && obj.Str(ref, "kind") == "HelmRepository" && strings.HasPrefix(*chartURL, "oci://") {
		if chart := obj.Str(hr, "spec", "chart", "spec", "chart"); chart != "" {
			u := *chartURL + "/" + chart
			chartURL = &u
		}
	}
	labels := obj.StringMap(hr, "metadata", "labels")
	ksName := labels["kustomize.toolkit.fluxcd.io/name"]
	ksNs := labels["kustomize.toolkit.fluxcd.io/namespace"]
	var owner *report.OriginOwner
	if ksName != "" && ksNs != "" {
		ks, haveKs := sources[sourceKey("Kustomization", ksNs, ksName)]
		var git map[string]any
		if obj.Str(ks, "sourceRef", "kind") == "GitRepository" && obj.Str(ks, "sourceRef", "name") != "" {
			gns := ksNs
			if s, ok := obj.StrOK(ks, "sourceRef", "namespace"); ok {
				gns = s
			}
			git = sources[sourceKey("GitRepository", gns, obj.Str(ks, "sourceRef", "name"))]
		}
		owner = &report.OriginOwner{Kind: "Kustomization", Name: ksName, Namespace: ksNs, SourceURL: CleanURL(obj.Str(git, "url"))}
		if haveKs {
			path := "./"
			if p, ok := obj.StrOK(ks, "path"); ok {
				path = p
			}
			path = core.SliceJS(path, 1024)
			prune := obj.Get(ks, "prune") == true
			owner.Path, owner.Prune = &path, &prune
		}
	}
	pruneDisabled := obj.Str(hr, "metadata", "annotations", pruneAnnotation) == "disabled"
	id := helmRelease
	return &report.Origin{ChartURL: chartURL, Owner: owner, PruneDisabled: &pruneDisabled, HelmRelease: &id}
}

const (
	argoFinalizer = "resources-finalizer.argocd.argoproj.io"
	imageUpdater  = "argocd-image-updater.argoproj.io/"
)

// ArgoOrigin is origin.ts argoOrigin.
func ArgoOrigin(app map[string]any, repoURL string, helmRelease report.HelmReleaseID) *report.Origin {
	repo := strings.Trim(repoURL, jsWS)
	var chartURL *string
	if repo != "" {
		if reHasURL.MatchString(repo) {
			chartURL = CleanURL(repo)
		} else {
			chartURL = CleanURL("oci://" + repo)
		}
	}
	ns := nsOr(app, "argocd")
	annotations := obj.StringMap(app, "metadata", "annotations")
	parent := ""
	if tracking := annotations["argocd.argoproj.io/tracking-id"]; tracking != "" {
		parent, _, _ = strings.Cut(tracking, ":")
	}
	if parent == "" {
		parent = obj.Str(app, "metadata", "labels", "app.kubernetes.io/instance")
	}
	var owner *report.OriginOwner
	if parent != "" && parent != obj.Str(app, "metadata", "name") {
		owner = &report.OriginOwner{Kind: "Application", Name: parent, Namespace: ns}
	}
	deletes := false
	for _, f := range obj.Strings(app, "metadata", "finalizers") {
		if f == argoFinalizer || strings.HasPrefix(f, argoFinalizer+"/") {
			deletes = true
		}
	}
	id := helmRelease
	o := &report.Origin{ChartURL: chartURL, Owner: owner, DeletesResources: &deletes, HelmRelease: &id}
	// Image Updater annotations (keys sorted: Go maps keep no document order).
	keys := make([]string, 0, len(annotations))
	for k := range annotations {
		if strings.HasPrefix(k, imageUpdater) && len(k) <= 253 {
			keys = append(keys, k)
		}
	}
	sort.Strings(keys)
	if len(keys) > 50 {
		keys = keys[:50]
	}
	if len(keys) > 0 {
		o.ImageUpdater = map[string]string{}
		for _, k := range keys {
			o.ImageUpdater[k] = core.SliceJS(annotations[k], 2048)
		}
	}
	return o
}
