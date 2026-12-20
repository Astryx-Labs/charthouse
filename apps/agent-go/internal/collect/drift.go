package collect

import (
	"errors"
	"io"
	"strings"

	"go.yaml.in/yaml/v3"

	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/core"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/kube"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/obj"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/report"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/yamlx"
)

// Object comparison (release drift): a release's manifest at its current revision against the live objects the
// agent already lists for workload health and the resource tree. No extra reads and no new RBAC, so only these
// kinds at these API versions are compared; everything else in a manifest counts as skipped. ConfigMaps and
// ServiceAccounts are listed metadata-only and Secrets not at all: never compared.
var comparedKinds = map[string]string{
	"Deployment":              "apps/v1",
	"StatefulSet":             "apps/v1",
	"DaemonSet":               "apps/v1",
	"Service":                 "v1",
	"Ingress":                 "networking.k8s.io/v1",
	"Job":                     "batch/v1",
	"CronJob":                 "batch/v1",
	"PodDisruptionBudget":     "policy/v1",
	"HorizontalPodAutoscaler": "autoscaling/v2",
}

// comparePathsMax: paths gathered per object before ignore rules (then cut to the contract's 20).
const comparePathsMax = 200

type comparer struct {
	live   map[string]kube.Object // "Kind/namespace/name"
	hpa    map[string]bool        // "Kind/namespace/name" an HPA scales
	rules  []core.IgnoreRule
	budget int
}

func liveKey(kind, ns, name string) string { return kind + "/" + ns + "/" + name }

// newComparer indexes the listed objects, or returns nil when nothing could be compared.
func newComparer(res *ClusterResources, w *ClusterWorkloads, settings *report.DriftSettings) *comparer {
	c := &comparer{live: map[string]kube.Object{}, hpa: map[string]bool{}, budget: core.ObjectDriftLimits.ComparedPerReport}
	if w != nil {
		for _, x := range w.Workloads {
			c.live[liveKey(x.Kind, obj.Str(x.Obj, "metadata", "namespace"), obj.Str(x.Obj, "metadata", "name"))] = x.Obj
		}
	}
	if res != nil {
		for _, x := range res.Objects {
			if _, ok := comparedKinds[x.Kind]; ok {
				ns := obj.Str(x.Obj, "metadata", "namespace")
				c.live[liveKey(x.Kind, ns, obj.Str(x.Obj, "metadata", "name"))] = x.Obj
				if x.Kind == "HorizontalPodAutoscaler" {
					ref := obj.Map(x.Obj, "spec", "scaleTargetRef")
					c.hpa[liveKey(obj.Str(ref, "kind"), ns, obj.Str(ref, "name"))] = true
				}
			}
		}
	}
	if len(c.live) == 0 {
		return nil
	}
	c.rules = append(c.rules, core.BuiltinIgnoreRules...)
	for _, r := range settings.IgnoreRules {
		c.rules = append(c.rules, core.IgnoreRule{ID: r.ID, Kind: deref(r.Kind), Path: r.Path, Namespace: deref(r.Namespace), Label: deref(r.Label)})
	}
	return c
}

// release compares one release's manifest with the live objects.
func (c *comparer) release(manifest, namespace string, revision int) *report.ObjectDrift {
	rev := revision
	out := &report.ObjectDrift{Revision: &rev, Objects: []report.DriftObject{}}
	skipped := 0
	defer func() { out.Skipped = &skipped }()
	if len(manifest) > core.ObjectDriftLimits.ManifestBytes {
		skipped = strings.Count(manifest, "\n---") + 1
		return out
	}
	dec := yaml.NewDecoder(strings.NewReader(manifest))
	docs := 0
	for {
		var n yaml.Node
		err := dec.Decode(&n)
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil { // the rest can't be read: count what's left as skipped
			skipped += strings.Count(manifest, "\n---") + 1 - docs
			break
		}
		v, err := yamlx.ToJS(&n)
		desired, _ := v.(map[string]any)
		if err != nil || desired == nil {
			continue
		}
		docs++
		if docs > core.ObjectDriftLimits.ManifestObjects || c.budget <= 0 {
			skipped++
			continue
		}
		kind := obj.Str(desired, "kind")
		name := obj.Str(desired, "metadata", "name")
		ns := obj.Str(desired, "metadata", "namespace")
		if ns == "" {
			ns = namespace
		}
		api, ok := comparedKinds[kind]
		live := c.live[liveKey(kind, ns, name)]
		if !ok || obj.Str(desired, "apiVersion") != api || name == "" || live == nil {
			skipped++
			continue
		}
		c.budget--
		out.Compared++
		paths, _ := core.CompareObject(desired, live, comparePathsMax)
		ref := core.DriftObjectRef{Kind: kind, Namespace: ns, Name: name, Labels: obj.StringMap(live, "metadata", "labels")}
		if ref.Labels == nil {
			ref.Labels = map[string]string{}
		}
		paths = core.UnignoredPaths(paths, ref, c.rules, c.hpa[liveKey(kind, ns, name)])
		if len(paths) == 0 {
			continue
		}
		if len(out.Objects) >= core.ObjectDriftLimits.ObjectsPerRelease {
			out.Truncated = true
			continue
		}
		d := report.DriftObject{Kind: core.SliceJS(kind, 253), Name: core.SliceJS(name, 253), FieldPaths: []string{}}
		nsCopy := core.SliceJS(ns, 253)
		d.Namespace = &nsCopy
		for _, p := range paths {
			if len(d.FieldPaths) >= core.ObjectDriftLimits.PathsPerObject {
				d.PathsTruncated = true
				break
			}
			d.FieldPaths = append(d.FieldPaths, core.SliceJS(p, 512))
		}
		out.Objects = append(out.Objects, d)
	}
	return out
}

// FluxStatus reads a HelmRelease's suspend flag, Ready condition and drift detection mode (v2beta1 has none: null).
func FluxStatus(hr kube.Object, apiVersion string) *report.FluxStatus {
	s := &report.FluxStatus{Suspended: obj.Get(hr, "spec", "suspend") == true}
	for _, c := range obj.Slice(hr, "status", "conditions") {
		if obj.Str(c, "type") != "Ready" {
			continue
		}
		switch obj.Str(c, "status") {
		case "True":
			s.Ready = report.Ptr(true)
		case "False":
			s.Ready = report.Ptr(false)
		}
		if r := obj.Str(c, "reason"); r != "" {
			s.Reason = report.Ptr(core.SliceJS(r, 128))
		}
		break
	}
	switch mode := obj.Str(hr, "spec", "driftDetection", "mode"); mode {
	case "enabled", "warn", "disabled":
		s.DriftDetection = report.Ptr(mode)
	case "":
		if apiVersion != "v2beta1" {
			s.DriftDetection = report.Ptr("disabled") // Flux's default when spec.driftDetection is unset
		}
	}
	return s
}

// ArgoOutOfSync: the Application's resources Argo CD reports OutOfSync (at most 50).
func ArgoOutOfSync(app kube.Object) []report.ArgoResource {
	out := []report.ArgoResource{}
	for _, r := range obj.Slice(app, "status", "resources") {
		if obj.Str(r, "status") != "OutOfSync" || obj.Str(r, "kind") == "" || obj.Str(r, "name") == "" {
			continue
		}
		if len(out) >= 50 {
			break
		}
		a := report.ArgoResource{Kind: core.SliceJS(obj.Str(r, "kind"), 253), Name: core.SliceJS(obj.Str(r, "name"), 253)}
		if ns := obj.Str(r, "namespace"); ns != "" {
			a.Namespace = report.Ptr(core.SliceJS(ns, 253))
		}
		out = append(out, a)
	}
	return out
}
