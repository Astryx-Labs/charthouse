package collect

import (
	"context"
	"fmt"
	"math"
	"sort"
	"strings"

	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/core"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/kube"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/obj"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/report"
)

// topLevel are objects a release creates directly (resources.ts TOP_LEVEL); "metadata" lists never read contents.
var topLevel = [][3]string{
	{"Service", "/api/v1/services", "full"},
	{"Ingress", "/apis/networking.k8s.io/v1/ingresses", "full"},
	{"Job", "/apis/batch/v1/jobs", "full"},
	{"CronJob", "/apis/batch/v1/cronjobs", "full"},
	{"PodDisruptionBudget", "/apis/policy/v1/poddisruptionbudgets", "full"},
	{"HorizontalPodAutoscaler", "/apis/autoscaling/v2/horizontalpodautoscalers", "full"},
	{"ConfigMap", "/api/v1/configmaps", "metadata"},
	{"ServiceAccount", "/api/v1/serviceaccounts", "metadata"},
}

// Typed is an object with its kind.
type Typed struct {
	Kind string
	Obj  kube.Object
}

// ClusterResources is everything the resource tree (and object comparison) needs, listed once per report.
type ClusterResources struct {
	Workloads   *ClusterWorkloads
	Objects     []Typed
	ReplicaSets []Typed
	Events      map[string][]report.ResourceEvent
	// Listed says which top-level kinds were listed successfully (object comparison needs to know).
	Listed map[string]bool
}

// CollectClusterResources lists the resource tree's objects; a list that fails is empty.
func CollectClusterResources(ctx context.Context, k kube.Client, w *ClusterWorkloads) *ClusterResources {
	lists := make([][]kube.Object, len(topLevel))
	ok := make([]bool, len(topLevel))
	var rs, events []kube.Object
	parallel(len(topLevel)+2, func(i int) {
		var err error
		switch {
		case i < len(topLevel):
			if topLevel[i][2] == "metadata" {
				lists[i], err = k.ListMetadata(ctx, topLevel[i][1], kube.ListOptions{})
			} else {
				lists[i], err = k.List(ctx, topLevel[i][1], kube.ListOptions{})
			}
			ok[i] = err == nil
			if err != nil {
				lists[i] = nil
			}
		case i == len(topLevel):
			if rs, err = k.List(ctx, "/apis/apps/v1/replicasets", kube.ListOptions{}); err != nil {
				rs = nil
			}
		default:
			if events, err = k.List(ctx, "/api/v1/events", kube.ListOptions{FieldSelector: "type=Warning"}); err != nil {
				events = nil
			}
		}
	})
	out := &ClusterResources{Workloads: w, Events: GroupEvents(events), Listed: map[string]bool{}}
	for i, l := range topLevel {
		out.Listed[l[0]] = ok[i]
		for _, o := range lists[i] {
			out.Objects = append(out.Objects, Typed{Kind: l[0], Obj: o})
		}
	}
	for _, o := range rs {
		out.ReplicaSets = append(out.ReplicaSets, Typed{Kind: "ReplicaSet", Obj: o})
	}
	return out
}

func isoOf(s string) *string {
	if s == "" {
		return nil
	}
	t, ok := core.ParseJSDate(s)
	if !ok {
		return nil
	}
	v := core.ISO(t)
	return &v
}

// intOf is resources.ts int: a finite non-negative number, floored.
func intOf(v any) (int, bool) {
	f, ok := obj.AsNum(v)
	if !ok || math.IsNaN(f) || math.IsInf(f, 0) || f < 0 {
		return 0, false
	}
	return int(math.Floor(f)), true
}

func intOr(v any, d int) int {
	if n, ok := intOf(v); ok {
		return n
	}
	return d
}

func firstStr(vals ...any) string {
	for _, v := range vals {
		if v == nil {
			continue
		}
		s, _ := v.(string)
		return s
	}
	return ""
}

// GroupEvents groups Warning events by involved object uid, newest first, at most eventsPerObject each.
func GroupEvents(events []kube.Object) map[string][]report.ResourceEvent {
	out := map[string][]report.ResourceEvent{}
	for _, e := range events {
		uid := obj.Str(e, "involvedObject", "uid")
		reason := obj.Str(e, "reason")
		if uid == "" || reason == "" {
			continue
		}
		count := 1
		if n, ok := intOf(obj.Get(e, "series", "count")); ok {
			count = n
		} else if n, ok := intOf(obj.Get(e, "count")); ok {
			count = n
		}
		out[uid] = append(out[uid], report.ResourceEvent{
			Reason:   core.Truncate(reason, core.ResourceLimits.ReasonLength),
			Message:  core.Truncate(obj.Str(e, "message"), core.ResourceLimits.MessageLength),
			Count:    count,
			LastSeen: isoOf(firstStr(obj.Get(e, "series", "lastObservedTime"), obj.Get(e, "lastTimestamp"), obj.Get(e, "eventTime"))),
		})
	}
	for uid, list := range out {
		sort.SliceStable(list, func(i, j int) bool { return deref(list[i].LastSeen) > deref(list[j].LastSeen) })
		if len(list) > core.ResourceLimits.EventsPerObject {
			list = list[:core.ResourceLimits.EventsPerObject]
		}
		out[uid] = list
	}
	return out
}

func deref(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}

func optTrunc(v any, max int) *string {
	s, ok := v.(string)
	if !ok {
		return nil
	}
	t := core.Truncate(s, max)
	return &t
}

func container(c any) report.ResourceContainer {
	last := obj.Map(c, "lastState", "terminated")
	if last == nil {
		last = obj.Map(c, "state", "terminated")
	}
	out := report.ResourceContainer{
		Name:           core.Truncate(obj.Str(c, "name"), 253),
		Ready:          obj.Get(c, "ready") == true,
		Restarts:       intOr(obj.Get(c, "restartCount"), 0),
		Waiting:        optTrunc(obj.Get(c, "state", "waiting", "reason"), core.ResourceLimits.ReasonLength),
		LastReason:     optTrunc(obj.Get(last, "reason"), core.ResourceLimits.ReasonLength),
		LastMessage:    optTrunc(obj.Get(last, "message"), core.ResourceLimits.MessageLength),
		LastFinishedAt: isoOf(obj.Str(last, "finishedAt")),
	}
	if f, ok := obj.Num(last, "exitCode"); ok {
		n := int(f)
		out.LastExitCode = &n
	}
	return out
}

func plural(n int, one string) string {
	if n == 1 {
		return fmt.Sprintf("%d %s", n, one)
	}
	return fmt.Sprintf("%d %ss", n, one)
}

// StatusOf is resources.ts statusOf: the status summary for one object, by kind.
func StatusOf(kind string, o kube.Object) report.ResourceStatus {
	spec := obj.Map(o, "spec")
	st := obj.Map(o, "status")
	detail := func(s string) *string {
		t := core.Truncate(s, core.ResourceLimits.DetailLength)
		return &t
	}
	ip := func(n int) *int { return &n }
	switch kind {
	case "Deployment", "StatefulSet":
		return report.ResourceStatus{Desired: ip(intOr(spec["replicas"], 1)), Ready: ip(intOr(st["readyReplicas"], 0))}
	case "DaemonSet":
		return report.ResourceStatus{Desired: ip(intOr(st["desiredNumberScheduled"], 0)), Ready: ip(intOr(st["numberReady"], 0))}
	case "ReplicaSet":
		s := report.ResourceStatus{Desired: ip(intOr(spec["replicas"], 0)), Ready: ip(intOr(st["readyReplicas"], 0))}
		if rev := obj.Str(o, "metadata", "annotations", "deployment.kubernetes.io/revision"); rev != "" {
			s.Revision = core.Truncate(rev, 32)
		}
		return s
	case "Pod":
		phase := "Unknown"
		if p, ok := st["phase"].(string); ok {
			phase = p
		}
		statuses := append(append([]any{}, obj.Slice(st, "initContainerStatuses")...), obj.Slice(st, "containerStatuses")...)
		if len(statuses) > core.ResourceLimits.ContainersPerPod {
			statuses = statuses[:core.ResourceLimits.ContainersPerPod]
		}
		cs := make([]report.ResourceContainer, 0, len(statuses))
		for _, c := range statuses {
			cs = append(cs, container(c))
		}
		return report.ResourceStatus{Phase: core.Truncate(phase, 32), Containers: cs, HasContainers: true}
	case "Job":
		failed := intOr(st["failed"], 0)
		parts := []string{fmt.Sprintf("%d succeeded", intOr(st["succeeded"], 0))}
		if active := intOr(st["active"], 0); active > 0 {
			parts = append(parts, fmt.Sprintf("%d active", active))
		}
		return report.ResourceStatus{Failed: &failed, Detail: detail(strings.Join(parts, " · "))}
	case "CronJob":
		if schedule, ok := spec["schedule"].(string); ok {
			s := "schedule " + schedule
			if spec["suspend"] == true {
				s += " · suspended"
			}
			return report.ResourceStatus{Detail: detail(s)}
		}
		return report.ResourceStatus{}
	case "Service":
		ports := len(obj.Slice(spec, "ports"))
		typ := "ClusterIP"
		if t, ok := spec["type"].(string); ok {
			typ = t
		}
		return report.ResourceStatus{Detail: detail(typ + " · " + plural(ports, "port"))}
	case "Ingress":
		return report.ResourceStatus{Detail: detail(plural(len(obj.Slice(spec, "rules")), "rule"))}
	case "PodDisruptionBudget":
		s := report.ResourceStatus{}
		budget := ""
		if v, ok := spec["minAvailable"]; ok {
			budget = "minAvailable " + core.JSString(v)
		} else if v, ok := spec["maxUnavailable"]; ok {
			budget = "maxUnavailable " + core.JSString(v)
		}
		if d, ok := intOf(st["desiredHealthy"]); ok {
			s.Desired, s.Ready = ip(d), ip(intOr(st["currentHealthy"], 0))
		}
		if budget != "" {
			s.Detail = detail(budget)
		}
		return s
	case "HorizontalPodAutoscaler":
		return report.ResourceStatus{Detail: detail(fmt.Sprintf("%d/%d replicas · %d–%d", intOr(st["currentReplicas"], 0), intOr(st["desiredReplicas"], 0), intOr(spec["minReplicas"], 1), intOr(spec["maxReplicas"], 0)))}
	}
	return report.ResourceStatus{}
}

func toResource(kind string, o kube.Object, events map[string][]report.ResourceEvent) *report.ReleaseResource {
	uid := obj.Str(o, "metadata", "uid")
	if uid == "" {
		return nil
	}
	var ns *string
	if s, ok := obj.StrOK(o, "metadata", "namespace"); ok {
		ns = &s
	}
	owners := []string{}
	for _, r := range obj.Slice(o, "metadata", "ownerReferences") {
		if u := obj.Str(r, "uid"); u != "" && len(owners) < 10 {
			owners = append(owners, core.SliceJS(u, 64))
		}
	}
	ev := events[uid]
	if ev == nil {
		ev = []report.ResourceEvent{}
	}
	return &report.ReleaseResource{Kind: kind, Name: core.Truncate(obj.Str(o, "metadata", "name"), 253), Namespace: ns, UID: core.SliceJS(uid, 64), Owners: owners, Status: StatusOf(kind, o), Events: ev}
}

func controlled(o kube.Object) bool {
	for _, r := range obj.Slice(o, "metadata", "ownerReferences") {
		if obj.Truthy(obj.Get(r, "controller")) {
			return true
		}
	}
	return false
}

// ReleaseResources: the release's top-level objects, then everything they own, bounded with unhealthy pods first.
func ReleaseResources(c *ClusterResources, s Scope, max int) ([]report.ReleaseResource, bool) {
	var top []Typed
	for _, w := range c.Workloads.Workloads {
		if !controlled(w.Obj) && BelongsTo(w.Obj, s) {
			top = append(top, Typed{Kind: w.Kind, Obj: w.Obj})
		}
	}
	for _, o := range c.Objects {
		if !controlled(o.Obj) && BelongsTo(o.Obj, s) {
			top = append(top, o)
		}
	}
	ns := s.Namespace
	var owned []Typed
	for _, o := range c.ReplicaSets {
		if obj.Str(o.Obj, "metadata", "namespace") == ns {
			owned = append(owned, o)
		}
	}
	for _, o := range c.Objects {
		if o.Kind == "Job" && obj.Str(o.Obj, "metadata", "namespace") == ns && controlled(o.Obj) {
			owned = append(owned, o)
		}
	}
	for _, p := range c.Workloads.Pods[ns] {
		owned = append(owned, Typed{Kind: "Pod", Obj: p})
	}
	byOwner := map[string][]Typed{}
	for _, x := range owned {
		for _, r := range obj.Slice(x.Obj, "metadata", "ownerReferences") {
			if u := obj.Str(r, "uid"); u != "" {
				byOwner[u] = append(byOwner[u], x)
			}
		}
	}
	seen := map[string]bool{}
	out := []report.ReleaseResource{}
	queue := top
	for len(queue) > 0 {
		x := queue[0]
		queue = queue[1:]
		uid := obj.Str(x.Obj, "metadata", "uid")
		if uid == "" || seen[uid] {
			continue
		}
		seen[uid] = true
		if r := toResource(x.Kind, x.Obj, c.Events); r != nil {
			out = append(out, *r)
		}
		queue = append(queue, byOwner[uid]...)
	}
	return core.BoundResources(out, max)
}
