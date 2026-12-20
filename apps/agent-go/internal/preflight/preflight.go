// Package preflight validates this cluster's live custom resources against the CRD revisions an upcoming rollout
// would install (GET /api/agent/preflight) and reports counts and field paths (POST /api/agent/preflight). Objects
// are read and validated in memory here; their values never leave the cluster.
//
// Rules (core/preflight):
//   - objects are listed at the live CRD's storage version (else its first served one)
//   - each is checked against the target revision's schema for that version, or the target's storage version when
//     the target stops serving it
//   - `metadata` is left to the API server
//   - a failing path counts once per object; array indices are folded
package preflight

import (
	"context"
	"errors"
	"regexp"
	"sort"
	"strings"
	"unicode"

	"github.com/santhosh-tekuri/jsonschema/v6"
	"github.com/santhosh-tekuri/jsonschema/v6/kind"

	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/core"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/kube"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/report"
)

// MaxPaths is the number of paths reported per CRD and target revision.
const MaxPaths = 20

// SchemaChoice is the target-revision schema a live object is checked against.
type SchemaChoice struct {
	Version string
	// Rule is "same-version" or "version-not-served".
	Rule   string
	Schema map[string]any
}

func schemaOf(v report.PreflightVersion) map[string]any {
	if v.Schema == nil {
		return nil
	}
	return v.Schema.OpenAPIV3Schema
}

// ChooseSchema is core/preflight chooseSchema: the same version when the target still serves it, otherwise the
// target's storage version (where the API server would convert it with strategy None).
func ChooseSchema(versions []report.PreflightVersion, liveVersion string) *SchemaChoice {
	for _, v := range versions {
		if v.Name == liveVersion && v.Served {
			return &SchemaChoice{v.Name, "same-version", schemaOf(v)}
		}
	}
	var storage *report.PreflightVersion
	for i := range versions {
		if versions[i].Storage {
			storage = &versions[i]
			break
		}
	}
	if storage == nil {
		for i := range versions {
			if versions[i].Served {
				storage = &versions[i]
				break
			}
		}
	}
	if storage == nil {
		return nil
	}
	return &SchemaChoice{storage.Name, "version-not-served", schemaOf(*storage)}
}

func clone(v any) any {
	switch x := v.(type) {
	case map[string]any:
		out := make(map[string]any, len(x))
		for k, e := range x {
			out[k] = clone(e)
		}
		return out
	case []any:
		out := make([]any, len(x))
		for i, e := range x {
			out[i] = clone(e)
		}
		return out
	}
	return v
}

// ValidationSchema is core/preflight validationSchema: the schema without `metadata` (the API server validates
// it). OpenAPI's `nullable: true` is applied as a JSON Schema type union, as ajv's nullable keyword does.
func ValidationSchema(openAPIV3Schema map[string]any) map[string]any {
	s := clone(openAPIV3Schema).(map[string]any)
	if props, ok := s["properties"].(map[string]any); ok {
		delete(props, "metadata")
	}
	if req, ok := s["required"].([]any); ok {
		out := []any{}
		for _, k := range req {
			if k != "metadata" {
				out = append(out, k)
			}
		}
		s["required"] = out
	}
	nullable(s)
	return s
}

func nullable(v any) {
	switch x := v.(type) {
	case map[string]any:
		if x["nullable"] == true {
			if t, ok := x["type"].(string); ok {
				x["type"] = []any{t, "null"}
			}
		}
		for _, e := range x {
			nullable(e)
		}
	case []any:
		for _, e := range x {
			nullable(e)
		}
	}
}

var reIndex = regexp.MustCompile(`^\d+$`)

// ErrorPath is core/preflight errorPath over instance location tokens: array indices folded, a missing required
// property named. `spec`,`rules`,`3`,`host` → `spec.rules[].host`.
func ErrorPath(tokens []string, missing string) string {
	parts := append([]string{}, tokens...)
	if missing != "" {
		parts = append(parts, missing)
	}
	out := ""
	for _, p := range parts {
		switch {
		case reIndex.MatchString(p):
			out += "[]"
		case out != "":
			out += "." + p
		default:
			out += p
		}
	}
	if out == "" {
		return "(object)"
	}
	return out
}

// icuPunct is the CLDR root collation order of ASCII punctuation and symbols (what String#localeCompare uses):
// they sort before digits, digits before letters.
const icuPunct = "\t\n\v\f\r _-,;:!?.'\"()[]{}@*/\\&#%`^+<=>|~$"

// localeLess approximates String#localeCompare (ICU root collation) for field paths: punctuation in ICU's order,
// then digits, then letters compared case-insensitively, lower case first on a tie.
func localeLess(a, b string) bool {
	rank := func(r rune) (int, rune) {
		switch {
		case unicode.IsLetter(r):
			return 2, unicode.ToLower(r)
		case unicode.IsDigit(r):
			return 1, r
		}
		if i := strings.IndexRune(icuPunct, r); i >= 0 {
			return 0, rune(i)
		}
		return 0, 128 + r
	}
	ra, rb := []rune(a), []rune(b)
	for i := 0; i < len(ra) && i < len(rb); i++ {
		ka, ca := rank(ra[i])
		kb, cb := rank(rb[i])
		if ka != kb {
			return ka < kb
		}
		if ca != cb {
			return ca < cb
		}
	}
	if len(ra) != len(rb) {
		return len(ra) < len(rb)
	}
	for i := range ra {
		if ra[i] != rb[i] {
			return unicode.IsLower(ra[i])
		}
	}
	return false
}

// TopPaths is core/preflight topPaths: most frequent first, then by path; at most max.
func TopPaths(counts map[string]int, max int) []report.PreflightPath {
	out := make([]report.PreflightPath, 0, len(counts))
	for p, c := range counts {
		out = append(out, report.PreflightPath{Path: p, Count: c})
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Count != out[j].Count {
			return out[i].Count > out[j].Count
		}
		return localeLess(out[i].Path, out[j].Path)
	})
	if len(out) > max {
		out = out[:max]
	}
	return out
}

// errorPaths are the paths of a validation error's leaves (and of anyOf/oneOf failures, which ajv reports too).
func errorPaths(err error, into map[string]bool) {
	var ve *jsonschema.ValidationError
	if !errors.As(err, &ve) {
		into["(object)"] = true
		return
	}
	var walk func(e *jsonschema.ValidationError)
	walk = func(e *jsonschema.ValidationError) {
		switch k := e.ErrorKind.(type) {
		case *kind.Required:
			for _, m := range k.Missing {
				into[ErrorPath(e.InstanceLocation, m)] = true
			}
		case *kind.AnyOf, *kind.OneOf:
			into[ErrorPath(e.InstanceLocation, "")] = true
		default:
			if len(e.Causes) == 0 {
				into[ErrorPath(e.InstanceLocation, "")] = true
			}
		}
		for _, c := range e.Causes {
			walk(c)
		}
	}
	walk(ve)
}

// LiveCRD is what preflight needs of a reported CRD.
type LiveCRD struct {
	Name           string
	ServedVersions []string
	StorageVersion *string
}

func fail(t report.PreflightTarget, liveVersion *string, msg string, total int) report.PreflightResult {
	m := core.SliceJS(msg, 300)
	return report.PreflightResult{CRD: t.CRD, TargetRevisionID: t.TargetRevisionID, LiveVersion: liveVersion, Total: total, Paths: []report.PreflightPath{}, Error: &m}
}

func compile(schema map[string]any) (*jsonschema.Schema, error) {
	c := jsonschema.NewCompiler()
	// 2020-12 doesn't assert formats (ajv ran with validateFormats: false); unknown keywords (x-kubernetes-*) are
	// ignored, as ajv's strict: false did.
	c.DefaultDraft(jsonschema.Draft2020)
	if err := c.AddResource("urn:charthouse:preflight", schema); err != nil {
		return nil, err
	}
	return c.Compile("urn:charthouse:preflight")
}

// CheckTarget validates the live objects of one CRD against one target revision.
func CheckTarget(ctx context.Context, k kube.Client, t report.PreflightTarget, live *LiveCRD) report.PreflightResult {
	if live == nil {
		return fail(t, nil, "CRD not installed on this cluster", 0)
	}
	var liveVersion string
	if live.StorageVersion != nil && *live.StorageVersion != "" && contains(live.ServedVersions, *live.StorageVersion) {
		liveVersion = *live.StorageVersion
	} else if len(live.ServedVersions) > 0 {
		liveVersion = live.ServedVersions[0]
	}
	if liveVersion == "" {
		return fail(t, nil, "CRD serves no version", 0)
	}
	lv := &liveVersion
	choice := ChooseSchema(t.Versions, liveVersion)
	objects, err := k.List(ctx, "/apis/"+t.Group+"/"+liveVersion+"/"+t.Plural, kube.ListOptions{})
	if err != nil {
		return fail(t, lv, "Could not list objects: "+err.Error(), 0)
	}
	if choice == nil || choice.Schema == nil {
		v := liveVersion
		if choice != nil {
			v = choice.Version
		}
		return fail(t, lv, "Target revision has no schema for "+v, len(objects))
	}
	sch, err := compile(ValidationSchema(choice.Schema))
	if err != nil {
		return fail(t, lv, "Target schema doesn't compile: "+err.Error(), len(objects))
	}
	counts := map[string]int{}
	invalid := 0
	for _, o := range objects {
		rest := make(map[string]any, len(o))
		for key, v := range o {
			if key != "metadata" {
				rest[key] = v
			}
		}
		err := sch.Validate(rest)
		if err == nil {
			continue
		}
		invalid++
		paths := map[string]bool{}
		errorPaths(err, paths)
		for p := range paths {
			counts[p]++
		}
	}
	return report.PreflightResult{CRD: t.CRD, TargetRevisionID: t.TargetRevisionID, LiveVersion: lv, Total: len(objects), Invalid: invalid, Paths: TopPaths(counts, MaxPaths)}
}

func contains(list []string, s string) bool {
	for _, x := range list {
		if x == s {
			return true
		}
	}
	return false
}

// Run checks every target, one CRD at a time (listing full objects is the expensive part).
func Run(ctx context.Context, k kube.Client, targets []report.PreflightTarget, live []LiveCRD) []report.PreflightResult {
	byName := map[string]*LiveCRD{}
	for i := range live {
		byName[live[i].Name] = &live[i]
	}
	out := []report.PreflightResult{}
	for _, t := range targets {
		out = append(out, CheckTarget(ctx, k, t, byName[t.CRD]))
	}
	return out
}
