package core

import (
	"regexp"
	"slices"
	"sort"
	"strings"
	"unicode/utf16"

	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/obj"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/report"
)

// SliceJS is s.slice(0, n) on UTF-16 code units.
func SliceJS(s string, n int) string {
	if n <= 0 {
		return ""
	}
	if len(s) <= n { // fast path: byte length bounds code units
		return s
	}
	if jsLen(s) <= n {
		return s
	}
	u := utf16.Encode([]rune(s))
	return string(utf16.Decode(u[:n]))
}

var reJSWhitespace = regexp.MustCompile(`[` + jsWS + `]+`)

// Truncate is core/resource-tree truncate: whitespace collapsed, at most max UTF-16 units ("…" when cut).
func Truncate(s string, max int) string {
	flat := strings.Trim(reJSWhitespace.ReplaceAllString(s, " "), " ")
	if jsLen(flat) > max {
		return SliceJS(flat, max-1) + "…"
	}
	return flat
}

// TruncatePtr is Truncate on an optional string (nil stays nil).
func TruncatePtr(s *string, max int) *string {
	if s == nil {
		return nil
	}
	t := Truncate(*s, max)
	return &t
}

// ResourceLimits are core/resource-tree RESOURCE_LIMITS.
var ResourceLimits = struct{ ObjectsPerRelease, ObjectsPerReport, EventsPerObject, ContainersPerPod, MessageLength, ReasonLength, DetailLength int }{150, 3000, 3, 10, 256, 64, 128}

// WorkloadReady is core/health workloadReady (kind from the object).
func WorkloadReady(kind string, w map[string]any) bool {
	st := obj.Map(w, "status")
	if gen, ok := obj.Num(w, "metadata", "generation"); ok {
		og, _ := obj.Num(st, "observedGeneration")
		if og < gen {
			return false
		}
	}
	num := func(m map[string]any, k string, d float64) float64 {
		if v, ok := obj.Num(m, k); ok {
			return v
		}
		return d
	}
	if kind == "DaemonSet" {
		desired := num(st, "desiredNumberScheduled", 0)
		return num(st, "numberReady", 0) >= desired && num(st, "updatedNumberScheduled", desired) >= desired
	}
	desired := num(obj.Map(w, "spec"), "replicas", 1)
	return num(st, "readyReplicas", 0) >= desired && num(st, "updatedReplicas", desired) >= desired
}

// PodFacts is core/health podFacts.
func PodFacts(p map[string]any) (restarts int, crashLooping, imagePullBackOff bool) {
	all := append(append([]any{}, obj.Slice(p, "status", "initContainerStatuses")...), obj.Slice(p, "status", "containerStatuses")...)
	total := 0.0
	for _, c := range all {
		if n, ok := obj.Num(c, "restartCount"); ok {
			total += n
		}
		switch obj.Str(c, "state", "waiting", "reason") {
		case "CrashLoopBackOff":
			crashLooping = true
		case "ImagePullBackOff", "ErrImagePull":
			imagePullBackOff = true
		}
	}
	return int(total), crashLooping, imagePullBackOff
}

// SelectorMatches is core/health selectorMatches (an empty selector matches nothing).
func SelectorMatches(sel map[string]any, labels map[string]string) bool {
	ml := obj.Map(sel, "matchLabels")
	me := obj.Slice(sel, "matchExpressions")
	if len(ml) == 0 && len(me) == 0 {
		return false
	}
	for k, v := range ml {
		lv, ok := labels[k]
		if !ok || v != any(lv) {
			return false
		}
	}
	for _, e := range me {
		key := obj.Str(e, "key")
		lv, has := labels[key]
		values := obj.Strings(e, "values")
		switch obj.Str(e, "operator") {
		case "In":
			if !has || !slices.Contains(values, lv) {
				return false
			}
		case "NotIn":
			if has && slices.Contains(values, lv) {
				return false
			}
		case "Exists":
			if !has {
				return false
			}
		case "DoesNotExist":
			if has {
				return false
			}
		default:
			return false
		}
	}
	return true
}

var stuckReasons = map[string]bool{"CrashLoopBackOff": true, "ImagePullBackOff": true, "ErrImagePull": true, "CreateContainerConfigError": true, "CreateContainerError": true, "InvalidImageName": true, "RunContainerError": true}
var workloadKinds = map[string]bool{"Deployment": true, "StatefulSet": true, "DaemonSet": true, "ReplicaSet": true}

// ResourceHealthy reports core/resource-tree resourceHealth(r).health === "healthy".
func ResourceHealthy(r report.ReleaseResource) bool {
	s := r.Status
	if r.Kind == "Pod" {
		for _, c := range s.Containers {
			if c.Waiting != nil && stuckReasons[*c.Waiting] {
				return false
			}
		}
		switch s.Phase {
		case "Failed", "Pending":
			return false
		case "Succeeded":
			return true
		case "Running":
			for _, c := range s.Containers {
				if !c.Ready {
					return false
				}
			}
			return true
		}
		return false // unknown
	}
	if workloadKinds[r.Kind] && s.Desired != nil {
		ready := 0
		if s.Ready != nil {
			ready = *s.Ready
		}
		return ready >= *s.Desired
	}
	if r.Kind == "Job" && s.Failed != nil && *s.Failed > 0 {
		return false
	}
	if r.Kind == "PodDisruptionBudget" && s.Desired != nil {
		ready := 0
		if s.Ready != nil {
			ready = *s.Ready
		}
		return ready >= *s.Desired
	}
	return true
}

// BoundResources keeps at most max objects: non-pods first, then unhealthy pods, then healthy ones, in order.
func BoundResources(resources []report.ReleaseResource, max int) ([]report.ReleaseResource, bool) {
	if len(resources) <= max {
		return resources, false
	}
	type ranked struct{ i, k int }
	rs := make([]ranked, len(resources))
	for i, r := range resources {
		k := 0
		if r.Kind == "Pod" {
			k = 1
			if ResourceHealthy(r) {
				k = 2
			}
		}
		rs[i] = ranked{i, k}
	}
	sort.SliceStable(rs, func(a, b int) bool { return rs[a].k < rs[b].k })
	rs = rs[:max]
	sort.Slice(rs, func(a, b int) bool { return rs[a].i < rs[b].i })
	out := make([]report.ReleaseResource, len(rs))
	for j, x := range rs {
		out[j] = resources[x.i]
	}
	return out, true
}

// ---------------------------------------------------------------------------
// Images (core/vulnerabilities)

var (
	reDigest   = regexp.MustCompile(`^sha256:[0-9a-f]{64}$`)
	reRepoPart = regexp.MustCompile(`^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$`)
	reTag      = regexp.MustCompile(`^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$`)
	reHost     = regexp.MustCompile(`^(localhost|[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+|[A-Za-z0-9-]+)(:\d{1,5})?$`)
	reBadRef   = regexp.MustCompile(`[` + jsWS + `{}$"'` + "`" + `\\]`)
	reScheme   = regexp.MustCompile(`^[a-z][a-z0-9+.-]*://`)
)

// ImageRef is a parsed image reference.
type ImageRef struct {
	Registry, Repository, Tag, Digest string
}

// ParseImageRef is core/vulnerabilities parseImageRef (nil when it isn't one).
func ParseImageRef(input string) *ImageRef {
	ref := strings.Trim(input, jsWSChars)
	if ref == "" || jsLen(ref) > 512 || strings.HasPrefix(ref, "-") || reBadRef.MatchString(ref) {
		return nil
	}
	rest := ref
	digest := ""
	if at := strings.Index(rest, "@"); at >= 0 {
		digest = rest[at+1:]
		rest = rest[:at]
		if !reDigest.MatchString(digest) {
			return nil
		}
	}
	tag := ""
	hasTag := false
	slash := strings.LastIndex(rest, "/")
	colon := strings.LastIndex(rest, ":")
	if colon > slash {
		tag = rest[colon+1:]
		rest = rest[:colon]
		hasTag = true
		if !reTag.MatchString(tag) {
			return nil
		}
	}
	parts := strings.Split(rest, "/")
	registry := "docker.io"
	if len(parts) > 1 && (strings.Contains(parts[0], ".") || strings.Contains(parts[0], ":") || parts[0] == "localhost") {
		registry = parts[0]
		parts = parts[1:]
		if !reHost.MatchString(registry) {
			return nil
		}
	}
	if registry == "index.docker.io" || registry == "registry-1.docker.io" {
		registry = "docker.io"
	}
	if registry == "docker.io" && len(parts) == 1 {
		parts = append([]string{"library"}, parts...)
	}
	if len(parts) == 0 {
		return nil
	}
	for _, p := range parts {
		if !reRepoPart.MatchString(p) {
			return nil
		}
	}
	if !hasTag && digest == "" {
		tag = "latest"
	}
	return &ImageRef{Registry: registry, Repository: strings.Join(parts, "/"), Tag: tag, Digest: digest}
}

// ParseImageID returns the digest of a container status imageID ("" when it has none).
func ParseImageID(input string) string {
	id := reScheme.ReplaceAllString(strings.Trim(input, jsWSChars), "")
	if id == "" || jsLen(id) > 512 {
		return ""
	}
	if reDigest.MatchString(id) {
		return id
	}
	at := strings.LastIndex(id, "@")
	if at <= 0 {
		return ""
	}
	d := id[at+1:]
	if !reDigest.MatchString(d) {
		return ""
	}
	return d
}

// RunningDigest: the digest from the pod status imageID, else the one the spec image pins, else "".
func RunningDigest(specImage, imageID string) string {
	if d := ParseImageID(imageID); d != "" {
		return d
	}
	if r := ParseImageRef(specImage); r != nil {
		return r.Digest
	}
	return ""
}

// SeverityRank orders severities.
var SeverityRank = map[string]int{"critical": 4, "high": 3, "medium": 2, "low": 1, "unknown": 0}

// NormalizeSeverity lower-cases a known severity, else "unknown".
func NormalizeSeverity(v any) string {
	s, _ := v.(string)
	s = strings.ToLower(s)
	if _, ok := SeverityRank[s]; ok {
		return s
	}
	return "unknown"
}
