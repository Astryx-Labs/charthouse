package commands

import (
	"context"
	"encoding/base64"
	"fmt"
	"math"
	"net/url"
	"os"
	"sort"
	"strings"
	"time"
	"unicode/utf16"

	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/core"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/kube"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/obj"
)

// Chart secrets on direct drivers (secrets.ts): the secrets part of a verified, signed helm-upgrade, applied in the
// release namespace before Helm runs.
//
//	ExternalSecrets  server-side applied as-is (field manager "charthouse", never forced); ESO fetches the values.
//	SOPS Secrets     decrypted in memory with the age key at SOPS_AGE_KEY_FILE, then server-side applied as a v1
//	                 Secret. No key, no decryption: the command fails before anything is applied.
//	values           values-mode keys, read from those Secrets (from memory for SOPS, from the API for ESO-created
//	                 ones, waiting for ESO to sync) and handed to Helm in memory.
//
// Plaintext goes only to the Kubernetes API and to Helm (in this process's memory): never to disk, never to logs
// or results (every value, and its base64, is redacted from anything the agent reports).

// ReadAgeIdentities reads the age identities in a key file (age-keygen output), or why there are none. Never logs
// the file.
func ReadAgeIdentities(file string) ([]string, string) {
	if file == "" {
		return nil, "no age key is configured (SOPS_AGE_KEY_FILE isn't set): create the charthouse-sops-age Secret in the agent's namespace and mount it (deploy/agent/deployment.yaml)"
	}
	if _, err := os.Stat(file); err != nil {
		return nil, fmt.Sprintf("no age key at SOPS_AGE_KEY_FILE (%s): is the charthouse-sops-age Secret created and mounted?", file)
	}
	b, err := os.ReadFile(file)
	if err != nil {
		return nil, fmt.Sprintf("the age key at SOPS_AGE_KEY_FILE (%s) can't be read", file)
	}
	var ids []string
	for _, l := range strings.Split(string(b), "\n") {
		l = strings.Trim(l, core.JSWhitespace)
		if core.IsAgeIdentity(l) {
			ids = append(ids, l)
		}
	}
	if len(ids) == 0 {
		return nil, fmt.Sprintf("SOPS_AGE_KEY_FILE (%s) holds no age identity (AGE-SECRET-KEY-1…)", file)
	}
	return ids, ""
}

// HasAgeKey is true when SOPS_AGE_KEY_FILE holds at least one identity (for the capability report: never the key).
func HasAgeKey(file string) bool {
	ids, _ := ReadAgeIdentities(file)
	return len(ids) > 0
}

// Literals are plaintext values a running command handled, redacted from everything it reports.
type Literals map[string]struct{}

func utf16Len(s string) int { return len(utf16.Encode([]rune(s))) }

// Remember adds a value and its base64 (too-short values are skipped: redacting them would mangle every message).
func (l Literals) Remember(value string) {
	if utf16Len(value) < 4 {
		return
	}
	l[value] = struct{}{}
	l[base64.StdEncoding.EncodeToString([]byte(value))] = struct{}{}
}

// Redact replaces every remembered plaintext (and its base64) in text, longest first.
func (l Literals) Redact(text string) string {
	if len(l) == 0 {
		return text
	}
	keys := make([]string, 0, len(l))
	for k := range l {
		keys = append(keys, k)
	}
	sort.SliceStable(keys, func(i, j int) bool { return utf16Len(keys[i]) > utf16Len(keys[j]) })
	out := text
	for _, k := range keys {
		out = strings.ReplaceAll(out, k, "[redacted]")
	}
	return out
}

// SecretsResult is applyCommandSecrets' outcome. Values is the values-mode tree (nil when there are none).
type SecretsResult struct {
	OK       bool
	Rejected bool
	Message  string
	Lines    []string
	Values   map[string]any
}

// SecretsOptions are ApplyCommandSecrets' inputs.
type SecretsOptions struct {
	Kube           kube.Client
	Namespace      string
	SopsAgeKeyFile string
	// Literals collects plaintext found while applying, for redaction.
	Literals Literals
	// Wait is how long to wait for ESO to create a Secret a values-mode key reads (default 60 s).
	Wait, Poll time.Duration
	Sleep      func(time.Duration)
}

type decryptedSecret struct {
	name   string
	secret map[string]any
	keys   []string
	values map[string]string
}

func stringsOf(m map[string]any) map[string]any {
	out := map[string]any{}
	for _, k := range core.SortedKeys(m) {
		if s, ok := m[k].(string); ok {
			out[k] = s
		}
	}
	return out
}

// toSecret is the decrypted manifest as the Secret to apply: only what a Secret needs, checked against the signed
// name and namespace. A problem string when it isn't one.
func toSecret(tree map[string]any, name, namespace string, literals Literals) (*decryptedSecret, string) {
	meta, _ := tree["metadata"].(map[string]any)
	if tree["apiVersion"] != "v1" || tree["kind"] != "Secret" {
		return nil, "not a v1 Secret after decryption"
	}
	if obj.Get(meta, "name") != name || obj.Get(meta, "namespace") != namespace {
		return nil, fmt.Sprintf("decrypted Secret is %s/%s, not %s/%s", core.JSString(obj.Get(meta, "namespace")), core.JSString(obj.Get(meta, "name")), namespace, name)
	}
	if _, has := tree["data"]; has {
		return nil, "decrypted Secret has data (only stringData is accepted)"
	}
	sd, ok := tree["stringData"].(map[string]any)
	if !ok || len(sd) == 0 {
		return nil, "decrypted Secret has no stringData"
	}
	values := map[string]string{}
	keys := core.SortedKeys(sd)
	data := map[string]any{}
	for _, k := range keys {
		v, ok := sd[k].(string)
		if !ok {
			return nil, fmt.Sprintf("stringData.%s isn't a string", k)
		}
		values[k] = v
		literals.Remember(v)
		data[k] = base64.StdEncoding.EncodeToString([]byte(v))
	}
	labels := map[string]any{}
	if m, ok := obj.Get(meta, "labels").(map[string]any); ok {
		labels = stringsOf(m)
	}
	labels["app.kubernetes.io/managed-by"] = "charthouse"
	md := map[string]any{"name": name, "namespace": namespace, "labels": labels}
	if m, ok := obj.Get(meta, "annotations").(map[string]any); ok {
		if a := stringsOf(m); len(a) > 0 {
			md["annotations"] = a
		}
	}
	typ, ok := tree["type"].(string)
	if !ok {
		typ = "Opaque"
	}
	return &decryptedSecret{name: name, keys: keys, values: values, secret: map[string]any{"apiVersion": "v1", "kind": "Secret", "metadata": md, "type": typ, "data": data}}, ""
}

func kubeHint(err error, what string) string {
	switch status := kube.StatusOf(err); {
	case status == 403:
		return fmt.Sprintf(" (the agent lacks RBAC to apply %s here: bind deploy/agent/direct/rbac-direct.yaml in this namespace)", what)
	case status == 404 && what == "ExternalSecrets":
		return " (is the External Secrets Operator installed?)"
	case status == 409:
		return " (another field manager owns these fields; Charthouse never forces)"
	}
	return ""
}

// ApplyCommandSecrets applies a verified command's secrets part. Everything that can fail without touching the
// cluster (key, decryption, shapes) is checked before the first write.
func ApplyCommandSecrets(ctx context.Context, part map[string]any, o SecretsOptions) SecretsResult {
	lines := []string{}
	fail := func(rejected bool, message string) SecretsResult {
		return SecretsResult{Rejected: rejected, Message: message, Lines: lines}
	}
	sops := obj.Slice(part, "sopsSecrets")
	externals := obj.Slice(part, "externalSecrets")
	valueRefs := obj.Slice(part, "values")

	// 1. Decrypt every SOPS document in memory first: no key or a bad document refuses the command before anything
	// is applied.
	var decrypted []*decryptedSecret
	if len(sops) > 0 {
		ids, problem := ReadAgeIdentities(o.SopsAgeKeyFile)
		if problem != "" {
			return fail(false, fmt.Sprintf("Can't apply %d SOPS-encrypted Secret(s): %s. Nothing was applied.", len(sops), problem))
		}
		for _, d := range sops {
			name := obj.Str(d, "name")
			tree, err := core.DecryptSops(obj.Str(d, "document"), ids)
			if err != nil {
				// DecryptSops errors name paths and causes, never values.
				return fail(false, fmt.Sprintf("Can't decrypt the SOPS Secret %s (%s): %s. Nothing was applied.", name, obj.Str(d, "scope"), err.Error()))
			}
			s, problem := toSecret(tree, name, o.Namespace, o.Literals)
			if problem != "" {
				return fail(true, fmt.Sprintf("SOPS Secret %s: %s. Nothing was applied.", name, problem))
			}
			decrypted = append(decrypted, s)
		}
	}
	type external struct {
		name, path string
		obj        map[string]any
	}
	var ext []external
	for _, e := range externals {
		name := obj.Str(e, "name")
		doc := core.SingleDocument(obj.Str(e, "manifest"))
		apiVersion, ok := doc["apiVersion"].(string)
		if doc == nil || doc["kind"] != "ExternalSecret" || !ok {
			return fail(true, fmt.Sprintf("ExternalSecret %s: not exactly one ExternalSecret document. Nothing was applied.", name))
		}
		meta, _ := doc["metadata"].(map[string]any)
		if obj.Get(meta, "name") != name || obj.Get(meta, "namespace") != o.Namespace {
			return fail(true, fmt.Sprintf("ExternalSecret %s isn't %s/%s. Nothing was applied.", name, o.Namespace, name))
		}
		ext = append(ext, external{name, "/apis/" + apiVersion + "/namespaces/" + url.PathEscape(o.Namespace) + "/externalsecrets/" + url.PathEscape(name), doc})
	}

	// 2. ExternalSecrets as-is, then the decrypted Secrets.
	for _, e := range ext {
		if _, err := o.Kube.Apply(ctx, e.path, e.obj, fieldManager, false); err != nil {
			return fail(false, o.Literals.Redact(fmt.Sprintf("ExternalSecret %s: %s%s", e.name, err.Error(), kubeHint(err, "ExternalSecrets"))))
		}
		lines = append(lines, "externalsecret.external-secrets.io/"+e.name+" serverside-applied")
	}
	for _, d := range decrypted {
		path := "/api/v1/namespaces/" + url.PathEscape(o.Namespace) + "/secrets/" + url.PathEscape(d.name)
		if _, err := o.Kube.Apply(ctx, path, d.secret, fieldManager, false); err != nil {
			return fail(false, o.Literals.Redact(fmt.Sprintf("Secret %s: %s%s", d.name, err.Error(), kubeHint(err, "Secrets"))))
		}
		lines = append(lines, fmt.Sprintf("secret/%s serverside-applied (decrypted in-cluster, %d keys)", d.name, len(d.keys)))
	}

	// 3. values mode: each key from its Secret (in precedence order: later wins), as one values tree for Helm.
	if len(valueRefs) == 0 {
		return SecretsResult{OK: true, Lines: lines}
	}
	fromSops := map[string]map[string]string{}
	for _, d := range decrypted {
		fromSops[d.name] = d.values
	}
	sleep := o.Sleep
	if sleep == nil {
		sleep = func(d time.Duration) {
			select {
			case <-time.After(d):
			case <-ctx.Done():
			}
		}
	}
	wait, poll := o.Wait, o.Poll
	if wait == 0 {
		wait = 60 * time.Second
	}
	if poll == 0 {
		poll = 2 * time.Second
	}
	cache := map[string]map[string]string{}
	tree := map[string]any{}
	for _, v := range valueRefs {
		secret, key, target := obj.Str(v, "secret"), obj.Str(v, "key"), obj.Str(v, "targetPath")
		data := fromSops[secret]
		if data == nil {
			data = cache[secret]
		}
		if _, has := data[key]; !has {
			deadline := time.Now().Add(wait)
			for {
				got, err := o.Kube.Get(ctx, "/api/v1/namespaces/"+url.PathEscape(o.Namespace)+"/secrets/"+url.PathEscape(secret))
				if err != nil {
					return fail(false, o.Literals.Redact(fmt.Sprintf("Can't read Secret %s for values: %s%s", secret, err.Error(), kubeHint(err, "Secrets"))))
				}
				raw, _ := obj.Get(got, "data").(map[string]any)
				if _, has := raw[key]; has && raw[key] != nil {
					data = map[string]string{}
					for k, b := range raw {
						s, _ := b.(string)
						dec, _ := core.DecodeBase64Lenient(s)
						data[k] = strings.ToValidUTF8(string(dec), string(rune(0xFFFD)))
						o.Literals.Remember(data[k])
					}
					cache[secret] = data
					break
				}
				if !time.Now().Before(deadline) {
					return fail(false, fmt.Sprintf("Secret %s has no key %s after %d s (has the External Secrets Operator synced it?).", secret, key, int(math.Round(wait.Seconds()))))
				}
				sleep(poll)
			}
		}
		tree = core.SetPath(tree, target, data[key])
	}
	noun := "keys"
	if len(valueRefs) == 1 {
		noun = "key"
	}
	lines = append(lines, fmt.Sprintf("%d values-mode %s passed to helm in memory", len(valueRefs), noun))
	return SecretsResult{OK: true, Lines: lines, Values: tree}
}
