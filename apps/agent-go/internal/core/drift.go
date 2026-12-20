package core

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"math"
	"regexp"
	"strconv"
	"strings"
	"sync"

	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/jsonx"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/obj"
)

// NormalizeCRDSpec is core/drift normalizeCrdSpec: without conversion.webhook.clientConfig.caBundle, and without a
// conversion block that only says strategy None (the API server's default).
func NormalizeCRDSpec(spec any) any {
	s, _ := obj.Clone(spec).(map[string]any)
	if s == nil {
		s = map[string]any{}
	}
	conversion, _ := s["conversion"].(map[string]any)
	if cc := obj.Map(conversion, "webhook", "clientConfig"); cc != nil {
		delete(cc, "caBundle")
	}
	if conversion != nil && conversion["strategy"] == "None" && len(conversion) == 1 {
		delete(s, "conversion")
	}
	return s
}

// CRDSpecDigest is core/drift crdSpecDigest: sha256 of the normalized spec's key-sorted JSON.
func CRDSpecDigest(spec any) string {
	j, err := jsonx.Stringify(NormalizeCRDSpec(spec), jsonx.JSOrder)
	if err != nil {
		j = "{}"
	}
	return SHA256Hex([]byte(j))
}

// ReleaseCanonicalJSON is core/release-drift canonicalJson (key-sorted, JS property order).
func ReleaseCanonicalJSON(v any) string {
	s, err := jsonx.Stringify(normJS(v), jsonx.JSOrder)
	if err != nil {
		return "null"
	}
	return s
}

func normJS(v any) any {
	switch x := v.(type) {
	case map[string]any:
		out := make(map[string]any, len(x))
		for k, e := range x {
			out[k] = normJS(e)
		}
		return out
	case []any:
		out := make([]any, len(x))
		for i, e := range x {
			out[i] = normJS(e)
		}
		return out
	case nil, string, bool:
		return x
	case float64:
		if math.IsNaN(x) || math.IsInf(x, 0) {
			return nil // JSON.stringify writes null for non-finite numbers
		}
		return x
	}
	if f, ok := obj.AsNum(v); ok {
		return f
	}
	return jsonx.Normalize(v)
}

const fingerprintContext = "charthouse-values-fingerprint"

// FingerprintKey is HMAC(token, context) and its id (first 16 hex of its sha256).
func FingerprintKey(token string) ([]byte, string) {
	m := hmac.New(sha256.New, []byte(token))
	m.Write([]byte(fingerprintContext))
	key := m.Sum(nil)
	id := sha256.Sum256(key)
	return key, hex.EncodeToString(id[:])[:16]
}

// ValuesFingerprint is `<keyId>:<hmac>` over the canonical JSON of values (nil fingerprints like {}).
func ValuesFingerprint(token string, values any) string {
	key, id := FingerprintKey(token)
	if values == nil {
		values = map[string]any{}
	}
	m := hmac.New(sha256.New, key)
	m.Write([]byte(ReleaseCanonicalJSON(values)))
	return id + ":" + hex.EncodeToString(m.Sum(nil))
}

// Fingerprinter computes fingerprints under one token's key (derived once).
type Fingerprinter struct {
	key []byte
	id  string
}

// NewFingerprinter derives the key for a token.
func NewFingerprinter(token string) *Fingerprinter {
	k, id := FingerprintKey(token)
	return &Fingerprinter{key: k, id: id}
}

// Of fingerprints values.
func (f *Fingerprinter) Of(values any) string {
	if values == nil {
		values = map[string]any{}
	}
	m := hmac.New(sha256.New, f.key)
	m.Write([]byte(ReleaseCanonicalJSON(values)))
	return f.id + ":" + hex.EncodeToString(m.Sum(nil))
}

// ---------------------------------------------------------------------------
// Field paths

// PathSeg is a key, a list item by name, or a list item by index.
type PathSeg struct {
	Key   string
	Name  string
	Index int
	kind  byte // 'k', 'n', 'i'
}

// KeySeg, NameSeg and IndexSeg build segments.
func KeySeg(k string) PathSeg  { return PathSeg{Key: k, kind: 'k'} }
func NameSeg(n string) PathSeg { return PathSeg{Name: n, kind: 'n'} }
func IndexSeg(i int) PathSeg   { return PathSeg{Index: i, kind: 'i'} }

var rePlain = regexp.MustCompile(`^[A-Za-z_$][A-Za-z0-9_$-]*$`)

// FormatPath is core/release-drift formatPath.
func FormatPath(segs []PathSeg) string {
	var b strings.Builder
	for _, s := range segs {
		switch s.kind {
		case 'k':
			if rePlain.MatchString(s.Key) {
				if b.Len() > 0 {
					b.WriteByte('.')
				}
				b.WriteString(s.Key)
			} else {
				b.WriteString("[" + jsonx.Quote(s.Key) + "]")
			}
		case 'n':
			b.WriteString("[name=" + s.Name + "]")
		default:
			b.WriteString("[" + strconv.Itoa(s.Index) + "]")
		}
	}
	return b.String()
}

// PathTokens is core/release-drift pathTokens (operating on UTF-16 code units like the TypeScript).
func PathTokens(path string) []string {
	p := []rune(path)
	var out []string
	cur := []rune{}
	flush := func() {
		if len(cur) > 0 {
			if string(cur) == "**" {
				out = append(out, "**")
			} else {
				out = append(out, "k:"+string(cur))
			}
		}
		cur = cur[:0]
	}
	indexOf := func(r rune, from int) int {
		for j := from; j < len(p); j++ {
			if p[j] == r {
				return j
			}
		}
		return -1
	}
	i := 0
	for i < len(p) {
		ch := p[i]
		switch {
		case ch == '.':
			flush()
			i++
		case ch == '[':
			flush()
			if i+1 < len(p) && p[i+1] == '"' {
				j := i + 2
				var key []rune
				for j < len(p) && p[j] != '"' {
					if p[j] == '\\' && j+1 < len(p) {
						j++
					}
					key = append(key, p[j])
					j++
				}
				out = append(out, "k:"+string(key))
				end := indexOf(']', j)
				if end == -1 {
					i = len(p)
				} else {
					i = end + 1
				}
			} else {
				end := indexOf(']', i)
				if end == -1 {
					out = append(out, "b:"+string(p[i+1:]))
					i = len(p)
				} else {
					out = append(out, "b:"+string(p[i+1:end]))
					i = end + 1
				}
			}
		default:
			cur = append(cur, ch)
			i++
		}
	}
	flush()
	return out
}

var globCache sync.Map

// GlobMatch: `*` matches anything (also inside a segment), otherwise literal.
func GlobMatch(pattern, value string) bool {
	if !strings.Contains(pattern, "*") {
		return pattern == value
	}
	re, ok := globCache.Load(pattern)
	if !ok {
		parts := strings.Split(pattern, "*")
		for i, p := range parts {
			parts[i] = regexp.QuoteMeta(p)
		}
		re, _ = globCache.LoadOrStore(pattern, regexp.MustCompile(`^(?s:`+strings.Join(parts, ".*")+`)$`))
	}
	return re.(*regexp.Regexp).MatchString(value)
}

// PathMatches: does pattern match path or one of its parents?
func PathMatches(pattern, path string) bool {
	p := PathTokens(pattern)
	t := PathTokens(path)
	var match func(pi, ti int) bool
	match = func(pi, ti int) bool {
		if pi == len(p) {
			return true
		}
		if p[pi] == "**" {
			for k := ti; k <= len(t); k++ {
				if match(pi+1, k) {
					return true
				}
			}
			return false
		}
		if ti == len(t) {
			return false
		}
		a, b := p[pi], t[ti]
		if len(a) < 2 || len(b) < 2 || a[:2] != b[:2] {
			return false
		}
		return GlobMatch(a[2:], b[2:]) && match(pi+1, ti+1)
	}
	return match(0, 0)
}

// IgnoreRule is DriftIgnoreRule.
type IgnoreRule struct {
	ID        string
	Kind      string
	Path      string
	Namespace string
	Label     string
}

var sidecars = []string{"istio-proxy", "istio-init", "istio-validation", "linkerd-proxy", "linkerd-init", "linkerd-network-validator", "vault-agent", "vault-agent-init"}

// BuiltinIgnoreRules are core/release-drift BUILTIN_IGNORE_RULES (the hub sends only custom rules).
var BuiltinIgnoreRules = func() []IgnoreRule {
	out := []IgnoreRule{
		{ID: "builtin:hpa-replicas", Path: "spec.replicas"},
		{ID: "builtin:restarted-at", Path: `**.annotations["kubectl.kubernetes.io/restartedAt"]`},
		{ID: "builtin:ca-bundle", Path: "**.caBundle"},
	}
	for i, p := range []string{"spec.template.spec", "spec.jobTemplate.spec.template.spec"} {
		for _, c := range sidecars {
			out = append(out,
				IgnoreRule{ID: fmt.Sprintf("builtin:sidecar-%d-%s", i, c), Path: p + ".containers[name=" + c + "]"},
				IgnoreRule{ID: fmt.Sprintf("builtin:init-%d-%s", i, c), Path: p + ".initContainers[name=" + c + "]"},
			)
		}
		out = append(out,
			IgnoreRule{ID: fmt.Sprintf("builtin:mesh-volumes-%d", i), Path: p + ".volumes[name=istio-*]"},
			IgnoreRule{ID: fmt.Sprintf("builtin:linkerd-volumes-%d", i), Path: p + ".volumes[name=linkerd-*]"},
			IgnoreRule{ID: fmt.Sprintf("builtin:vault-volumes-%d", i), Path: p + ".volumes[name=vault-*]"},
		)
	}
	return append(out,
		IgnoreRule{ID: "builtin:istio-annotations", Path: `**.annotations["sidecar.istio.io/*"]`},
		IgnoreRule{ID: "builtin:linkerd-annotations", Path: `**.annotations["linkerd.io/*"]`},
		IgnoreRule{ID: "builtin:vault-annotations", Path: `**.annotations["vault.hashicorp.com/agent-inject-status"]`},
	)
}()

// DriftObjectRef is the object a path belongs to.
type DriftObjectRef struct {
	Kind      string
	Namespace string
	Name      string
	Labels    map[string]string
}

// RuleCovers is core/release-drift ruleCovers.
func RuleCovers(rule IgnoreRule, o DriftObjectRef, path string, hpaTargeted bool) bool {
	if rule.ID == "builtin:hpa-replicas" && !hpaTargeted {
		return false
	}
	if rule.Kind != "" && rule.Kind != o.Kind {
		return false
	}
	if rule.Namespace != "" && !GlobMatch(rule.Namespace, o.Namespace) {
		return false
	}
	if rule.Label != "" {
		if o.Labels == nil {
			return false
		}
		parts := strings.Split(rule.Label, "=")
		k, v := parts[0], ""
		if len(parts) > 1 {
			v = parts[1]
		}
		if lv, ok := o.Labels[k]; !ok || lv != v {
			return false
		}
	}
	return PathMatches(rule.Path, path)
}

// UnignoredPaths are the paths no rule covers.
func UnignoredPaths(paths []string, o DriftObjectRef, rules []IgnoreRule, hpaTargeted bool) []string {
	var out []string
	for _, p := range paths {
		covered := false
		for _, r := range rules {
			if RuleCovers(r, o, p, hpaTargeted) {
				covered = true
				break
			}
		}
		if !covered {
			out = append(out, p)
		}
	}
	return out
}

// ObjectDriftLimits are core/release-drift OBJECT_DRIFT_LIMITS.
var ObjectDriftLimits = struct{ ObjectsPerRelease, PathsPerObject, ManifestObjects, ComparedPerReport, ManifestBytes int }{50, 20, 200, 2000, 4 * 1024 * 1024}

var reQuantity = regexp.MustCompile(`^([+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)(m|k|M|G|T|P|E|Ki|Mi|Gi|Ti|Pi|Ei)?$`)

var quantityFactor = map[string]float64{"m": 1e-3, "k": 1e3, "M": 1e6, "G": 1e9, "T": 1e12, "P": 1e15, "E": 1e18, "Ki": 1 << 10, "Mi": 1 << 20, "Gi": 1 << 30, "Ti": 1 << 40, "Pi": 1 << 50, "Ei": 1 << 60}

func quantity(v any) (float64, bool) {
	if f, ok := obj.AsNum(v); ok {
		return f, true
	}
	s, ok := v.(string)
	if !ok {
		return 0, false
	}
	m := reQuantity.FindStringSubmatch(strings.Trim(s, jsWSChars))
	if m == nil {
		return 0, false
	}
	f, err := strconv.ParseFloat(m[1], 64)
	if err != nil {
		return 0, false
	}
	if m[2] != "" {
		f *= quantityFactor[m[2]]
	}
	return f, true
}

func jsonEqualScalar(a, b any) bool {
	fa, aok := obj.AsNum(a)
	fb, bok := obj.AsNum(b)
	if aok && bok {
		return fa == fb
	}
	switch x := a.(type) {
	case string:
		y, ok := b.(string)
		return ok && x == y
	case bool:
		y, ok := b.(bool)
		return ok && x == y
	case nil:
		return b == nil
	}
	return false
}

// ScalarEqual is core/release-drift scalarEqual: equal after normalizing numbers vs numeric strings and quantities.
func ScalarEqual(desired, live any) bool {
	if jsonEqualScalar(desired, live) {
		return true
	}
	if live == nil {
		return false
	}
	if JSString(desired) == JSString(live) {
		return true
	}
	a, aok := quantity(desired)
	b, bok := quantity(live)
	return aok && bok && math.Abs(a-b) <= math.Abs(a)*1e-9
}

func named(xs []any) bool {
	if len(xs) == 0 {
		return false
	}
	for _, x := range xs {
		if _, ok := obj.Get(x, "name").(string); !ok {
			return false
		}
	}
	return true
}

func withSeg(path []PathSeg, s PathSeg) []PathSeg {
	return append(append(make([]PathSeg, 0, len(path)+1), path...), s)
}

func walkDrift(d, l any, path []PathSeg, out *[]string, max int) {
	if len(*out) > max {
		return
	}
	switch dv := d.(type) {
	case nil:
		return
	case map[string]any:
		if len(dv) == 0 {
			return
		}
		lm, ok := l.(map[string]any)
		if !ok {
			*out = append(*out, FormatPath(path))
			return
		}
		keys := make([]string, 0, len(dv))
		for k := range dv {
			keys = append(keys, k)
		}
		jsonx.SortKeys(keys, jsonx.JSOrder) // manifest order isn't kept by the decoder; sorted is deterministic
		for _, k := range keys {
			walkDrift(dv[k], lm[k], withSeg(path, KeySeg(k)), out, max)
		}
	case []any:
		if len(dv) == 0 {
			return
		}
		ll, ok := l.([]any)
		if !ok {
			*out = append(*out, FormatPath(path))
			return
		}
		if named(dv) {
			for _, e := range dv {
				name := obj.Str(e, "name")
				var le any
				found := false
				for _, x := range ll {
					if xm, ok := x.(map[string]any); ok && xm["name"] == name {
						le, found = x, true
						break
					}
				}
				at := withSeg(path, NameSeg(name))
				if !found {
					*out = append(*out, FormatPath(at))
				} else {
					walkDrift(e, le, at, out, max)
				}
			}
			return
		}
		anyMap := false
		for _, e := range dv {
			if _, ok := e.(map[string]any); ok {
				anyMap = true
				break
			}
		}
		if anyMap {
			for i, e := range dv {
				if i < len(ll) {
					walkDrift(e, ll[i], withSeg(path, IndexSeg(i)), out, max)
				} else {
					*out = append(*out, FormatPath(withSeg(path, IndexSeg(i))))
				}
			}
			return
		}
		if len(dv) != len(ll) {
			*out = append(*out, FormatPath(path))
			return
		}
		for i := range dv {
			if !ScalarEqual(dv[i], ll[i]) {
				*out = append(*out, FormatPath(path))
				return
			}
		}
	default:
		if !ScalarEqual(d, l) {
			*out = append(*out, FormatPath(path))
		}
	}
}

// CompareObject is core/release-drift compareObject: field paths where live differs from what the manifest sets.
func CompareObject(desired, live map[string]any, max int) ([]string, bool) {
	if max <= 0 {
		max = ObjectDriftLimits.PathsPerObject
	}
	var out []string
	meta := obj.Map(desired, "metadata")
	liveMeta := obj.Map(live, "metadata")
	for _, k := range []string{"labels", "annotations"} {
		var lv any
		if liveMeta != nil {
			lv = liveMeta[k]
		}
		walkDrift(obj.Get(meta, k), lv, []PathSeg{KeySeg("metadata"), KeySeg(k)}, &out, max)
	}
	keys := make([]string, 0, len(desired))
	for k := range desired {
		keys = append(keys, k)
	}
	jsonx.SortKeys(keys, jsonx.JSOrder)
	for _, k := range keys {
		if k == "apiVersion" || k == "kind" || k == "metadata" || k == "status" {
			continue
		}
		walkDrift(desired[k], live[k], []PathSeg{KeySeg(k)}, &out, max)
	}
	var paths []string
	seen := map[string]bool{}
	for _, p := range out {
		if !seen[p] {
			seen[p] = true
			paths = append(paths, p)
		}
	}
	if len(paths) > max {
		return paths[:max], true
	}
	return paths, false
}
