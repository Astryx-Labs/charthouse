package core

// SOPS documents encrypted to age (core/sops.ts), the decrypt side only: the agent decrypts chart secrets in memory
// with its age key; the hub never can. The format is the one sops 3.x writes and core/sops encryptSops produces:
// AES-256-GCM leaves `ENC[AES256_GCM,data:…,iv:…,tag:…,type:…]` with a 32-byte IV and the key path joined with ":"
// (plus a trailing ":") as additional data, a SHA-512 MAC over every leaf in document order encrypted with the
// `lastmodified` timestamp as additional data, and the data key age-encrypted (armored) per recipient.

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/sha512"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"math"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"

	"filippo.io/age"
	"filippo.io/age/armor"
	"go.yaml.in/yaml/v3"

	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/jsonx"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/obj"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/yamlx"
)

// SecretEncryptedRegex is what Kubernetes Secret manifests use.
const SecretEncryptedRegex = "^(data|stringData)$"

var (
	reAgeRecipient = regexp.MustCompile(`^age1[02-9ac-hj-np-z]{58}$`)
	reAgeIdentity  = regexp.MustCompile(`^AGE-SECRET-KEY-1[02-9AC-HJ-NP-Z]{58}$`)
	reEnc          = regexp.MustCompile(`^ENC\[AES256_GCM,data:([A-Za-z0-9+/=]*),iv:([A-Za-z0-9+/=]+),tag:([A-Za-z0-9+/=]+),type:(str|int|float|bool|bytes)\]$`)
	reIntegerKey   = regexp.MustCompile(`^(0|[1-9]\d*)$`)
)

// IsAgeRecipient: an X25519 age public key.
func IsAgeRecipient(s string) bool { return reAgeRecipient.MatchString(strings.TrimSpace(s)) }

// IsAgeIdentity: an X25519 age private key line.
func IsAgeIdentity(s string) bool { return reAgeIdentity.MatchString(strings.TrimSpace(s)) }

// IsEncryptedValue: a sops-encrypted leaf.
func IsEncryptedValue(v any) bool {
	s, ok := v.(string)
	return ok && reEnc.MatchString(s)
}

type selector struct {
	re     *regexp.Regexp
	suffix string
}

func (s selector) selected(path []string) bool {
	if s.re != nil {
		for _, p := range path {
			if s.re.MatchString(p) {
				return true
			}
		}
		return false
	}
	for _, p := range path {
		if strings.HasSuffix(p, s.suffix) {
			return false
		}
	}
	return true
}

func selectorOf(meta map[string]any) (selector, error) {
	if re, ok := meta["encrypted_regex"].(string); ok && re != "" {
		c, err := regexp.Compile(re)
		if err != nil {
			return selector{}, fmt.Errorf("sops.encrypted_regex isn't a valid regular expression")
		}
		return selector{re: c}, nil
	}
	suffix := "_unencrypted"
	if s, ok := meta["unencrypted_suffix"].(string); ok && s != "" {
		suffix = s
	}
	return selector{suffix: suffix}, nil
}

// leafBytes is a leaf as sops stringifies it for the MAC.
func leafBytes(v any) []byte {
	switch x := v.(type) {
	case string:
		return []byte(x)
	case bool:
		if x {
			return []byte("True")
		}
		return []byte("False")
	case float64:
		if x == math.Trunc(x) && !math.IsInf(x, 0) {
			return []byte(jsonx.Number(x))
		}
		s := jsonx.Number(x)
		if strings.ContainsAny(s, "eE") {
			return []byte(strconv.FormatFloat(x, 'f', -1, 64))
		}
		return []byte(s)
	}
	return nil
}

func fromLeafBytes(b []byte, typ string) (any, error) {
	if !utf8.Valid(b) {
		return nil, errors.New("The encoded data was not valid for encoding utf-8")
	}
	s := string(b)
	switch typ {
	case "int":
		return parseIntJS(s), nil
	case "float":
		return parseFloatJS(s), nil
	case "bool":
		return strings.ToLower(s) == "true", nil
	}
	return s, nil
}

// parseIntJS / parseFloatJS: Number.parseInt(s, 10) / Number.parseFloat(s) on the leading number.
func parseIntJS(s string) any {
	s = strings.TrimLeft(s, jsWSChars)
	end := 0
	if end < len(s) && (s[end] == '+' || s[end] == '-') {
		end++
	}
	start := end
	for end < len(s) && s[end] >= '0' && s[end] <= '9' {
		end++
	}
	if end == start {
		return math.NaN()
	}
	f, _ := strconv.ParseFloat(s[:end], 64)
	return f
}

func parseFloatJS(s string) any {
	s = strings.TrimLeft(s, jsWSChars)
	for end := len(s); end > 0; end-- {
		if f, err := strconv.ParseFloat(s[:end], 64); err == nil && !strings.ContainsAny(s[:end], "xXnN_iI") {
			return f
		}
	}
	if strings.HasPrefix(s, "Infinity") || strings.HasPrefix(s, "+Infinity") {
		return math.Inf(1)
	}
	if strings.HasPrefix(s, "-Infinity") {
		return math.Inf(-1)
	}
	return math.NaN()
}

// JSWhitespace is the set String#trim removes.
var JSWhitespace = jsWSChars

var jsWSChars = string([]rune{0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0xa0, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff})

func decryptLeaf(v string, block cipher.AEAD, aad string) (any, error) {
	if v == "" {
		return "", nil
	}
	where := aad
	if where == "" {
		where = "(mac)"
	}
	m := reEnc.FindStringSubmatch(v)
	if m == nil {
		return nil, fmt.Errorf("Not a sops-encrypted value at %s", where)
	}
	data, err1 := DecodeBase64Lenient(m[1])
	iv, err2 := DecodeBase64Lenient(m[2])
	tag, err3 := DecodeBase64Lenient(m[3])
	if err1 != nil || err2 != nil || err3 != nil || len(iv) != 32 || len(tag) != 16 {
		return nil, fmt.Errorf("Can't decrypt the value at %s: wrong key or tampered", where)
	}
	plain, err := block.Open(nil, iv, append(append([]byte{}, data...), tag...), []byte(aad))
	if err != nil {
		return nil, fmt.Errorf("Can't decrypt the value at %s: wrong key or tampered", where)
	}
	return fromLeafBytes(plain, m[4])
}

// sopsDoc is a document split into its body (an ordered mapping node without `sops`) and the sops block.
type sopsDoc struct {
	body *yaml.Node
	meta map[string]any
}

func splitSops(doc string) (*sopsDoc, error) {
	nodes, err := yamlx.ParseAll(doc)
	if err != nil {
		return nil, err
	}
	if len(nodes) > 1 {
		return nil, errors.New("Source contains multiple documents")
	}
	if len(nodes) == 0 || len(nodes[0].Content) == 0 || nodes[0].Content[0].Kind != yaml.MappingNode {
		return nil, errors.New("Not a sops document (no sops block)")
	}
	root := nodes[0].Content[0]
	if _, err := yamlx.ToJS(root); err != nil { // duplicate keys and the like
		return nil, err
	}
	body := &yaml.Node{Kind: yaml.MappingNode}
	var meta map[string]any
	for i := 0; i+1 < len(root.Content); i += 2 {
		k, _ := yamlx.KeyString(root.Content[i])
		if k == "sops" {
			v, _ := yamlx.ToJS(root.Content[i+1])
			meta, _ = v.(map[string]any)
			if meta == nil {
				return nil, errors.New("Not a sops document (no sops block)")
			}
			continue
		}
		body.Content = append(body.Content, root.Content[i], root.Content[i+1])
	}
	if meta == nil {
		return nil, errors.New("Not a sops document (no sops block)")
	}
	return &sopsDoc{body: body, meta: meta}, nil
}

// walkLeaves visits leaves in document order (list items keep their parent's path); onLeaf returns the new value.
func walkLeaves(n *yaml.Node, path []string, intKeys bool, onLeaf func(v any, path []string) (any, error)) (any, error) {
	if n.Kind == yaml.AliasNode {
		n = n.Alias
	}
	switch n.Kind {
	case yaml.SequenceNode:
		out := make([]any, 0, len(n.Content))
		for _, c := range n.Content {
			v, err := walkLeaves(c, path, intKeys, onLeaf)
			if err != nil {
				return nil, err
			}
			out = append(out, v)
		}
		return out, nil
	case yaml.MappingNode:
		out := map[string]any{}
		for i := 0; i+1 < len(n.Content); i += 2 {
			k, err := yamlx.KeyString(n.Content[i])
			if err != nil {
				return nil, err
			}
			if intKeys && reIntegerKey.MatchString(k) {
				return nil, fmt.Errorf("Integer-like key %s isn't supported", jsonx.Quote(k))
			}
			p := append(append([]string{}, path...), k)
			v, err := walkLeaves(n.Content[i+1], p, intKeys, onLeaf)
			if err != nil {
				return nil, err
			}
			out[k] = v
		}
		return out, nil
	case yaml.ScalarNode:
		v := yamlx.Scalar(n)
		switch v.(type) {
		case string, float64, bool:
			return onLeaf(v, path)
		}
		return v, nil
	}
	return nil, nil
}

func aadOf(path []string) string { return strings.Join(path, ":") + ":" }

// DecryptSops decrypts a sops document with age identities and verifies its MAC. Errors name paths and causes,
// never values.
func DecryptSops(doc string, identities []string) (map[string]any, error) {
	d, err := splitSops(doc)
	if err != nil {
		return nil, err
	}
	var ids []age.Identity
	for _, raw := range identities {
		s := strings.TrimSpace(raw)
		if s == "" {
			continue
		}
		if !IsAgeIdentity(s) {
			return nil, errors.New("Not an age identity (AGE-SECRET-KEY-1…)")
		}
		id, err := age.ParseX25519Identity(s)
		if err != nil {
			return nil, errors.New("Not an age identity (AGE-SECRET-KEY-1…)")
		}
		ids = append(ids, id)
	}
	if len(ids) == 0 {
		return nil, errors.New("No age identity given")
	}
	var dataKey []byte
	for _, entry := range obj.Slice(d.meta, "age") {
		enc, _ := obj.Get(entry, "enc").(string)
		r, err := age.Decrypt(armor.NewReader(strings.NewReader(enc)), ids...)
		if err != nil {
			continue
		}
		k, err := io.ReadAll(io.LimitReader(r, 1024))
		if err != nil {
			continue
		}
		dataKey = k
		break
	}
	if dataKey == nil {
		return nil, errors.New("None of the given age identities is a recipient of this document")
	}
	if len(dataKey) != 32 {
		return nil, errors.New("The data key isn't 32 bytes")
	}
	block, err := aes.NewCipher(dataKey)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCMWithNonceSize(block, 32)
	if err != nil {
		return nil, err
	}
	sel, err := selectorOf(d.meta)
	if err != nil {
		return nil, err
	}
	h := sha512.New()
	plain, err := walkLeaves(d.body, nil, true, func(v any, path []string) (any, error) {
		out := v
		if s, ok := v.(string); ok && sel.selected(path) {
			var err error
			if out, err = decryptLeaf(s, gcm, aadOf(path)); err != nil {
				return nil, err
			}
		}
		h.Write(leafBytes(out))
		return out, nil
	})
	if err != nil {
		return nil, err
	}
	mac, _ := d.meta["mac"].(string)
	lastmodified := JSString(d.meta["lastmodified"])
	if d.meta["lastmodified"] == nil {
		lastmodified = "undefined"
	}
	expected, err := decryptLeaf(mac, gcm, lastmodified)
	if err != nil {
		return nil, err
	}
	if expected != strings.ToUpper(hex.EncodeToString(h.Sum(nil))) {
		return nil, errors.New("MAC mismatch: the document was modified after encryption")
	}
	return plain.(map[string]any), nil
}

// SopsCheck is checkSopsDocument's result.
type SopsCheck struct {
	OK           bool
	Problems     []string
	Recipients   []string
	LastModified string
}

func checkSops(d *sopsDoc) SopsCheck {
	var problems []string
	meta := d.meta
	ageEntries := obj.Slice(meta, "age")
	if len(ageEntries) == 0 {
		problems = append(problems, "sops.age: no age recipients")
	}
	var recipients []string
	for _, e := range ageEntries {
		m, _ := e.(map[string]any)
		r, ok := m["recipient"].(string)
		if m == nil || !ok || !IsAgeRecipient(r) {
			problems = append(problems, "sops.age: a recipient isn't an age public key")
		} else if enc, ok := m["enc"].(string); !ok || !strings.Contains(enc, "-----BEGIN AGE ENCRYPTED FILE-----") {
			problems = append(problems, "sops.age: no encrypted data key for "+r)
		}
		if ok && m != nil {
			recipients = append(recipients, r)
		}
	}
	var extra []string
	for _, k := range []string{"kms", "gcp_kms", "azure_kv", "hc_vault", "pgp"} {
		if l, ok := meta[k].([]any); ok && len(l) > 0 {
			extra = append(extra, k)
		}
	}
	if len(extra) > 0 {
		problems = append(problems, "sops: only age is supported (found "+strings.Join(extra, ", ")+")")
	}
	lm, lmOK := meta["lastmodified"].(string)
	if _, ok := ParseJSDate(lm); !lmOK || !ok {
		problems = append(problems, "sops.lastmodified missing")
	}
	if !IsEncryptedValue(meta["mac"]) {
		problems = append(problems, "sops.mac missing or not encrypted")
	}
	if _, ok := meta["version"].(string); !ok {
		problems = append(problems, "sops.version missing")
	}
	if v, present := meta["encrypted_regex"]; present {
		if _, ok := v.(string); !ok {
			problems = append(problems, "sops.encrypted_regex isn't a string")
		}
	}
	sel, err := selectorOf(meta)
	encrypted := 0
	if err != nil {
		problems = append(problems, err.Error())
	} else {
		_, _ = walkLeaves(d.body, nil, false, func(v any, path []string) (any, error) {
			if sel.selected(path) {
				if IsEncryptedValue(v) {
					encrypted++
				} else {
					problems = append(problems, strings.Join(path, ".")+": plaintext where sops encrypts")
				}
			}
			return v, nil
		})
	}
	if encrypted == 0 && len(problems) == 0 {
		problems = append(problems, "Nothing is encrypted")
	}
	return SopsCheck{OK: len(problems) == 0, Problems: problems, Recipients: recipients, LastModified: lm}
}

// SecretDocumentCheck is checkSecretDocument's result.
type SecretDocumentCheck struct {
	SopsCheck
	Name, Namespace string
	Keys            []string
}

// CheckSecretDocument: a v1 Secret, stringData only, every value sops-encrypted to age recipients (core/sops).
func CheckSecretDocument(doc string) SecretDocumentCheck {
	parsed, err := yamlx.Parse(doc)
	if err != nil {
		first, _, _ := strings.Cut(err.Error(), "\n")
		return SecretDocumentCheck{SopsCheck: SopsCheck{Problems: []string{"Not valid YAML: " + first}}}
	}
	var base SopsCheck
	if d, err := splitSops(doc); err != nil {
		base = SopsCheck{Problems: []string{err.Error()}}
	} else {
		base = checkSops(d)
	}
	problems := append([]string{}, base.Problems...)
	m, _ := parsed.(map[string]any)
	meta := obj.Map(m, "metadata")
	if m["apiVersion"] != "v1" || m["kind"] != "Secret" {
		problems = append(problems, "Must be a v1 Secret manifest")
	}
	if _, present := m["data"]; present {
		problems = append(problems, "Use stringData, not data")
	}
	if obj.Get(m, "sops", "encrypted_regex") != SecretEncryptedRegex {
		problems = append(problems, "sops.encrypted_regex must be "+SecretEncryptedRegex)
	}
	stringData := obj.Map(m, "stringData")
	if len(stringData) == 0 {
		problems = append(problems, "stringData has no keys")
	}
	keys := SortedKeys(stringData)
	for _, k := range keys {
		if !SecretKeyRe.MatchString(k) {
			problems = append(problems, k+": not a valid Secret key")
		}
		if !IsEncryptedValue(stringData[k]) {
			problems = append(problems, "stringData."+k+": not encrypted")
		}
	}
	name, _ := meta["name"].(string)
	namespace, _ := meta["namespace"].(string)
	if name == "" || !reDNSSubdomain.MatchString(name) {
		problems = append(problems, "metadata.name missing or invalid")
	}
	if namespace == "" || !reDNSLabel.MatchString(namespace) {
		problems = append(problems, "metadata.namespace missing or invalid")
	}
	var uniq []string
	seen := map[string]bool{}
	for _, p := range problems {
		if !seen[p] {
			seen[p] = true
			uniq = append(uniq, p)
		}
	}
	base.OK = len(uniq) == 0
	base.Problems = uniq
	return SecretDocumentCheck{SopsCheck: base, Name: name, Namespace: namespace, Keys: keys}
}

// SetPath is core/secrets setPath: a copy of values with the dotted path set (non-map parents replaced).
func SetPath(values map[string]any, path string, value any) map[string]any {
	head, rest, nested := strings.Cut(path, ".")
	out := make(map[string]any, len(values)+1)
	for k, v := range values {
		out[k] = v
	}
	if !nested {
		out[head] = value
		return out
	}
	child, _ := out[head].(map[string]any)
	if child == nil {
		child = map[string]any{}
	}
	out[head] = SetPath(child, rest, value)
	return out
}
