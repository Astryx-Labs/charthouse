package collect

import (
	"context"
	"sort"
	"strings"
	"sync"

	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/core"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/jsonx"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/kube"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/obj"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/report"
)

// Scope is the Helm release a reported release renders as: where its objects live and the name they carry.
type Scope struct{ Namespace, Name string }

// Workload is a Deployment, StatefulSet or DaemonSet with its kind.
type Workload struct {
	Kind string
	Obj  kube.Object
}

// ClusterWorkloads are the workloads, and pods by namespace (in list order).
type ClusterWorkloads struct {
	Workloads []Workload
	Pods      map[string][]kube.Object
}

var workloadLists = [][2]string{
	{"Deployment", "/apis/apps/v1/deployments"},
	{"StatefulSet", "/apis/apps/v1/statefulsets"},
	{"DaemonSet", "/apis/apps/v1/daemonsets"},
}

// parallel runs fn(0..n-1) concurrently and waits.
func parallel(n int, fn func(i int)) {
	var wg sync.WaitGroup
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			fn(i)
		}(i)
	}
	wg.Wait()
}

// CollectWorkloads lists workloads and pods; any failure fails the whole (the report then goes without health).
func CollectWorkloads(ctx context.Context, k kube.Client) (*ClusterWorkloads, error) {
	lists := make([][]kube.Object, len(workloadLists)+1)
	errs := make([]error, len(workloadLists)+1)
	parallel(len(lists), func(i int) {
		if i < len(workloadLists) {
			lists[i], errs[i] = k.List(ctx, workloadLists[i][1], kube.ListOptions{})
		} else {
			lists[i], errs[i] = k.List(ctx, "/api/v1/pods", kube.ListOptions{})
		}
	})
	for _, err := range errs {
		if err != nil {
			return nil, err
		}
	}
	out := &ClusterWorkloads{Pods: map[string][]kube.Object{}}
	for i, l := range workloadLists {
		for _, w := range lists[i] {
			out.Workloads = append(out.Workloads, Workload{Kind: l[0], Obj: w})
		}
	}
	for _, p := range lists[len(workloadLists)] {
		ns := obj.Str(p, "metadata", "namespace")
		out.Pods[ns] = append(out.Pods[ns], p)
	}
	return out, nil
}

const (
	releaseNameAnn      = "meta.helm.sh/release-name"
	releaseNamespaceAnn = "meta.helm.sh/release-namespace"
	instanceLabel       = "app.kubernetes.io/instance"
)

// BelongsTo is workloads.ts belongsTo: Helm annotations name the release, or (no annotations) the instance label
// in the release namespace.
func BelongsTo(o kube.Object, s Scope) bool {
	ann := obj.Map(o, "metadata", "annotations")
	if name, present := ann[releaseNameAnn]; present {
		ns, ok := ann[releaseNamespaceAnn]
		if !ok {
			ns = obj.Get(o, "metadata", "namespace")
		}
		return name == s.Name && ns == s.Namespace
	}
	return obj.Str(o, "metadata", "namespace") == s.Namespace && obj.Get(o, "metadata", "labels", instanceLabel) == any(s.Name)
}

func podKey(p kube.Object) string {
	return obj.Str(p, "metadata", "namespace") + "/" + obj.Str(p, "metadata", "name")
}

// orderedPods keeps pods by key in insertion order (a JS Map).
type orderedPods struct {
	keys []string
	m    map[string]kube.Object
}

func (o *orderedPods) set(k string, p kube.Object) {
	if o.m == nil {
		o.m = map[string]kube.Object{}
	}
	if _, ok := o.m[k]; !ok {
		o.keys = append(o.keys, k)
	}
	o.m[k] = p
}

func (o *orderedPods) values() []kube.Object {
	out := make([]kube.Object, 0, len(o.keys))
	for _, k := range o.keys {
		out = append(out, o.m[k])
	}
	return out
}

func (c *ClusterWorkloads) mine(s Scope) []Workload {
	var out []Workload
	for _, w := range c.Workloads {
		if BelongsTo(w.Obj, s) {
			out = append(out, w)
		}
	}
	return out
}

func (c *ClusterWorkloads) selected(mine []Workload) *orderedPods {
	pods := &orderedPods{}
	for _, w := range mine {
		sel := obj.Map(w.Obj, "spec", "selector")
		for _, p := range c.Pods[obj.Str(w.Obj, "metadata", "namespace")] {
			if core.SelectorMatches(sel, obj.StringMap(p, "metadata", "labels")) {
				pods.set(podKey(p), p)
			}
		}
	}
	return pods
}

// ReleaseWorkloadHealth counts one release's workloads and their pods.
func ReleaseWorkloadHealth(c *ClusterWorkloads, s Scope) *report.WorkloadHealth {
	mine := c.mine(s)
	h := &report.WorkloadHealth{Workloads: len(mine)}
	for _, w := range mine {
		if core.WorkloadReady(w.Kind, w.Obj) {
			h.Ready++
		}
	}
	for _, p := range c.selected(mine).values() {
		r, crash, pull := core.PodFacts(p)
		h.Restarts += r
		if crash {
			h.CrashLooping++
		}
		if pull {
			h.ImagePullBackOff++
		}
	}
	return h
}

// ReleasePods: pods selected by the release's workloads, then pods labelled/annotated as its own.
func ReleasePods(c *ClusterWorkloads, s Scope) []kube.Object {
	pods := c.selected(c.mine(s))
	for _, p := range c.Pods[s.Namespace] {
		if BelongsTo(p, s) {
			pods.set(podKey(p), p)
		}
	}
	return pods.values()
}

const (
	imagesPerRelease = 50 // contracts AGENT_IMAGES_PER_RELEASE
	maxContainers    = 20
)

func trimmed(v any) string {
	s, _ := v.(string)
	return strings.Trim(s, jsWS)
}

// PodRunningImages: images of these pods, deduplicated (image + digest) and bounded.
func PodRunningImages(pods []kube.Object, max int) []report.ReleaseImage {
	type entry struct {
		image, digest string
		containers    []string
		init          bool
	}
	var order []string
	byKey := map[string]*entry{}
	for _, p := range pods {
		for _, f := range []struct {
			spec, status string
			init         bool
		}{{"initContainers", "initContainerStatuses", true}, {"containers", "containerStatuses", false}} {
			statuses := map[string]any{}
			for _, s := range obj.Slice(p, "status", f.status) {
				if n := trimmed(obj.Get(s, "name")); n != "" {
					statuses[n] = s
				}
			}
			for _, c := range obj.Slice(p, "spec", f.spec) {
				image := trimmed(obj.Get(c, "image"))
				if image == "" || len([]rune(image)) > 512 {
					continue
				}
				name := trimmed(obj.Get(c, "name"))
				digest := core.RunningDigest(image, trimmed(obj.Get(statuses[name], "imageID")))
				key := image + "\x00" + digest
				e := byKey[key]
				if e == nil {
					if len(order) >= max {
						continue
					}
					e = &entry{image: image, digest: digest, init: f.init}
					byKey[key] = e
					order = append(order, key)
				}
				if !f.init {
					e.init = false
				}
				if name != "" && len(e.containers) < maxContainers {
					t := core.Truncate(name, 253)
					dup := false
					for _, x := range e.containers {
						dup = dup || x == t
					}
					if !dup {
						e.containers = append(e.containers, t)
					}
				}
			}
		}
	}
	out := make([]report.ReleaseImage, 0, len(order))
	for _, k := range order {
		e := byKey[k]
		sort.Slice(e.containers, func(i, j int) bool { return jsonx.Less16(e.containers[i], e.containers[j]) })
		img := report.ReleaseImage{Image: e.image, Containers: e.containers, Init: e.init}
		if img.Containers == nil {
			img.Containers = []string{}
		}
		if e.digest != "" {
			d := e.digest
			img.Digest = &d
		}
		out = append(out, img)
	}
	return out
}

// ReleaseImages is one release's running images.
func ReleaseImages(c *ClusterWorkloads, s Scope) []report.ReleaseImage {
	return PodRunningImages(ReleasePods(c, s), imagesPerRelease)
}
