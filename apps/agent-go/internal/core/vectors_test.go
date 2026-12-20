package core

import (
	"encoding/json"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/testvec"
	"reflect"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/jsonx"
)

// vectors were generated from the TypeScript implementations; they are frozen golden files since the TypeScript agent was removed.
func vectors(t *testing.T) map[string]any {
	t.Helper()
	b := testvec.Read(t)
	var v map[string]any
	if err := json.Unmarshal(b, &v); err != nil {
		t.Fatal(err)
	}
	return v
}

func list(v any) []map[string]any {
	var out []map[string]any
	for _, x := range v.([]any) {
		out = append(out, x.(map[string]any))
	}
	return out
}

func TestCanonicalJSONVectors(t *testing.T) {
	for _, c := range list(vectors(t)["canonical"]) {
		got, err := CanonicalJSON(c["value"])
		if err != nil || got != c["commands"] {
			t.Errorf("commands canonicalJson\n got  %s (%v)\n want %s", got, err, c["commands"])
		}
		if got := ReleaseCanonicalJSON(c["value"]); got != c["release"] {
			t.Errorf("release-drift canonicalJson\n got  %s\n want %s", got, c["release"])
		}
	}
}

func TestCRDDigestVectors(t *testing.T) {
	for _, c := range list(vectors(t)["crdDigests"]) {
		if got := CRDSpecDigest(c["spec"]); got != c["digest"] {
			t.Errorf("crdSpecDigest(%v) = %s, want %s", c["spec"], got, c["digest"])
		}
	}
}

func TestFingerprintVectors(t *testing.T) {
	for _, c := range list(vectors(t)["fingerprints"]) {
		token := c["token"].(string)
		if got := ValuesFingerprint(token, c["values"]); got != c["fingerprint"] {
			t.Errorf("valuesFingerprint(%v) = %s, want %s", c["values"], got, c["fingerprint"])
		}
		if got := NewFingerprinter(token).Of(c["values"]); got != c["fingerprint"] {
			t.Errorf("Fingerprinter.Of(%v) = %s, want %s", c["values"], got, c["fingerprint"])
		}
	}
}

func TestCommandVectors(t *testing.T) {
	cmd := vectors(t)["commands"].(map[string]any)
	pk, err := PublicKeyFromBase64(cmd["publicKey"].(string))
	if err != nil {
		t.Fatal(err)
	}
	if KeyID(pk) != cmd["keyId"] {
		t.Errorf("keyId %s, want %s", KeyID(pk), cmd["keyId"])
	}
	now, _ := time.Parse(time.RFC3339Nano, cmd["now"].(string))
	cases := list(cmd["cases"])
	if len(cases) < 20 {
		t.Fatalf("only %d command vectors", len(cases))
	}
	for _, c := range cases {
		seen := map[string]bool{}
		if s, ok := c["seen"].([]any); ok {
			for _, x := range s {
				seen[x.(string)] = true
			}
		}
		env, reason := VerifyCommand(c["signed"], VerifyOptions{PublicKey: pk, ClusterID: cmd["clusterId"].(string), OrganizationID: cmd["organizationId"].(string), Now: now, Seen: func(id, nonce string) bool { return seen[id] || seen[nonce] }})
		want := c["expect"].(map[string]any)
		if want["ok"] == true {
			if env == nil {
				t.Errorf("%s: refused (%s), want accepted", c["name"], reason)
			}
		} else if env != nil || reason != want["reason"] {
			t.Errorf("%s: got %q, want %q", c["name"], reason, want["reason"])
		}
	}
}

func TestPayloadVectors(t *testing.T) {
	v := vectors(t)
	for _, c := range list(v["payloadProblems"]) {
		want, _ := c["expect"].(string)
		if got := PayloadProblem(c["kind"].(string), c["payload"]); got != want {
			t.Errorf("payloadProblem(%s, %.120v) = %q, want %q", c["kind"], c["payload"], got, want)
		}
	}
	for _, c := range list(v["payloadDigests"]) {
		if got, _ := PayloadDigest(c["payload"]); got != c["digest"] {
			t.Errorf("payloadDigest = %s, want %s", got, c["digest"])
		}
	}
}

func TestPayloadSizeLimits(t *testing.T) {
	big := map[string]any{"crds": []any{map[string]any{"name": "a.b", "manifest": strings.Repeat("x", MaxCRDsBytes+1)}}}
	if got := PayloadProblem("apply-crds", big); got != "crds: over 4 MiB" {
		t.Errorf("crds size: %q", got)
	}
	up := map[string]any{"release": "web", "namespace": "apps", "chart": map[string]any{"archivePath": "/api/agent/commands/00000000-0000-4000-8000-000000000001/archive", "sha256": nil}, "version": "1.0.0", "valuesYaml": strings.Repeat("x", MaxValuesBytes+1), "atomic": true, "timeoutSeconds": 300.0}
	if got := PayloadProblem("helm-upgrade", up); got != "valuesYaml: a string up to 512 KiB" {
		t.Errorf("values size: %q", got)
	}
	up["valuesYaml"] = strings.Repeat("x", MaxValuesBytes)
	if got := PayloadProblem("helm-upgrade", up); got != "" {
		t.Errorf("values at the limit: %q", got)
	}
}

func TestOutputVectors(t *testing.T) {
	v := vectors(t)
	for _, c := range list(v["outputTails"]) {
		var lits []string
		for _, l := range c["literals"].([]any) {
			lits = append(lits, l.(string))
		}
		if got := OutputTail(c["text"].(string), lits, int(c["max"].(float64))); got != c["expect"] {
			t.Errorf("outputTail(%.60q)\n got  %.200q\n want %.200q", c["text"], got, c["expect"])
		}
	}
	for _, c := range list(v["conflicts"]) {
		adopt, managers := AdoptableConflict(c["message"].(string))
		var want []string
		for _, m := range c["managers"].([]any) {
			want = append(want, m.(string))
		}
		if adopt != c["adopt"] || !reflect.DeepEqual(managers, want) {
			t.Errorf("adoptableConflict(%q) = %v %v", c["message"], adopt, managers)
		}
	}
}

func TestPathVectors(t *testing.T) {
	v := vectors(t)
	for _, c := range list(v["formatPaths"]) {
		var segs []PathSeg
		for _, s := range list(c["segs"]) {
			switch {
			case s["key"] != nil:
				segs = append(segs, KeySeg(s["key"].(string)))
			case s["name"] != nil:
				segs = append(segs, NameSeg(s["name"].(string)))
			default:
				segs = append(segs, IndexSeg(int(s["index"].(float64))))
			}
		}
		if got := FormatPath(segs); got != c["path"] {
			t.Errorf("formatPath = %s, want %s", got, c["path"])
		}
	}
	for _, c := range list(v["pathMatches"]) {
		var tokens []string
		for _, x := range c["tokens"].([]any) {
			tokens = append(tokens, x.(string))
		}
		if got := PathTokens(c["path"].(string)); !reflect.DeepEqual(got, tokens) {
			t.Errorf("pathTokens(%s) = %q, want %q", c["path"], got, tokens)
		}
		if got := PathMatches(c["pattern"].(string), c["path"].(string)); got != c["expect"] {
			t.Errorf("pathMatches(%s, %s) = %v", c["pattern"], c["path"], got)
		}
	}
	ir := v["ignoreRules"].(map[string]any)
	var ids []any
	for _, r := range BuiltinIgnoreRules {
		ids = append(ids, r.ID)
	}
	if !reflect.DeepEqual(ids, ir["builtinIds"]) {
		t.Errorf("builtin rules differ:\n got  %v\n want %v", ids, ir["builtinIds"])
	}
	rules := append([]IgnoreRule{}, BuiltinIgnoreRules...)
	for _, r := range list(ir["custom"]) {
		s := func(k string) string { x, _ := r[k].(string); return x }
		rules = append(rules, IgnoreRule{ID: s("id"), Kind: s("kind"), Path: s("path"), Namespace: s("namespace"), Label: s("label")})
	}
	for _, c := range list(ir["cases"]) {
		o := c["object"].(map[string]any)
		labels := map[string]string{}
		for k, x := range o["labels"].(map[string]any) {
			labels[k] = x.(string)
		}
		var paths, want []string
		for _, p := range c["paths"].([]any) {
			paths = append(paths, p.(string))
		}
		for _, p := range c["expect"].([]any) {
			want = append(want, p.(string))
		}
		got := UnignoredPaths(paths, DriftObjectRef{Kind: o["kind"].(string), Namespace: o["namespace"].(string), Name: o["name"].(string), Labels: labels}, rules, c["hpaTargeted"] == true)
		if !reflect.DeepEqual(got, want) {
			t.Errorf("unignoredPaths(%v, hpa=%v)\n got  %q\n want %q", o, c["hpaTargeted"], got, want)
		}
	}
}

func TestCompareVectors(t *testing.T) {
	v := vectors(t)
	for _, c := range list(v["compare"]) {
		max := 0
		if m, ok := c["max"].(float64); ok {
			max = int(m)
		}
		paths, truncated := CompareObject(c["desired"].(map[string]any), c["live"].(map[string]any), max)
		want := c["expect"].(map[string]any)
		if truncated != want["truncated"] {
			t.Errorf("compareObject truncated = %v, want %v", truncated, want["truncated"])
		}
		if n, ok := want["paths"].(float64); ok {
			if len(paths) != int(n) {
				t.Errorf("compareObject kept %d paths, want %d", len(paths), int(n))
			}
			continue
		}
		var w []string
		for _, p := range want["paths"].([]any) {
			w = append(w, p.(string))
		}
		sort.Strings(paths)
		sort.Strings(w)
		if !reflect.DeepEqual(paths, w) {
			t.Errorf("compareObject\n got  %q\n want %q", paths, w)
		}
	}
	for _, c := range list(v["scalarEqual"]) {
		if got := ScalarEqual(c["desired"], c["live"]); got != c["expect"] {
			t.Errorf("scalarEqual(%v, %v) = %v", c["desired"], c["live"], got)
		}
	}
}

func TestSopsVectors(t *testing.T) {
	v := vectors(t)
	for _, c := range list(v["sops"]) {
		var ids []string
		for _, i := range c["identities"].([]any) {
			if s := i.(string); strings.HasPrefix(s, "AGE-") {
				ids = append(ids, s)
			}
		}
		tree, err := DecryptSops(c["doc"].(string), ids)
		want := c["expect"].(map[string]any)
		if want["ok"] == true {
			if err != nil {
				t.Errorf("%s: %v", c["name"], err)
				continue
			}
			if jsonx.MustStringify(tree, jsonx.Sorted) != jsonx.MustStringify(want["tree"], jsonx.Sorted) {
				t.Errorf("%s: decrypted\n got  %v\n want %v", c["name"], tree, want["tree"])
			}
		} else if err == nil || err.Error() != want["error"] {
			t.Errorf("%s: error %v, want %q", c["name"], err, want["error"])
		}
	}
	for _, c := range list(v["secretDocuments"]) {
		got := CheckSecretDocument(c["doc"].(string))
		if got.OK != c["ok"] {
			t.Errorf("checkSecretDocument ok = %v, want %v (%v vs %v)", got.OK, c["ok"], got.Problems, c["problems"])
		}
		if c["ok"] == true {
			if got.Name != c["name"] || got.Namespace != c["namespace"] {
				t.Errorf("checkSecretDocument name %s/%s", got.Namespace, got.Name)
			}
		} else if len(got.Problems) != len(c["problems"].([]any)) {
			t.Errorf("checkSecretDocument problems %q, want %v", got.Problems, c["problems"])
		}
	}
}

func TestHelperVectors(t *testing.T) {
	v := vectors(t)
	for _, c := range list(v["truncate"]) {
		if got := Truncate(c["s"].(string), int(c["max"].(float64))); got != c["expect"] {
			t.Errorf("truncate(%q) = %q, want %q", c["s"], got, c["expect"])
		}
	}
	for _, c := range list(v["images"]) {
		got := ParseImageRef(c["ref"].(string))
		want, _ := c["expect"].(map[string]any)
		if (got == nil) != (want == nil) {
			t.Errorf("parseImageRef(%s) = %v, want %v", c["ref"], got, want)
			continue
		}
		if got != nil {
			s := func(k string) string { x, _ := want[k].(string); return x }
			if got.Registry != s("registry") || got.Repository != s("repository") || got.Tag != s("tag") || got.Digest != s("digest") {
				t.Errorf("parseImageRef(%s) = %+v, want %v", c["ref"], got, want)
			}
		}
	}
	for _, c := range list(v["runningDigests"]) {
		want, _ := c["expect"].(string)
		if got := RunningDigest(c["image"].(string), c["imageID"].(string)); got != want {
			t.Errorf("runningDigest(%s, %s) = %s", c["image"], c["imageID"], got)
		}
	}
}
