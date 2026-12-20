// Package yamlx parses YAML into the plain trees JavaScript's `yaml` package (YAML 1.2 core schema) gives the
// TypeScript code this agent was ported from: maps with string keys, lists, strings, float64 numbers, booleans and
// null. Timestamps stay strings, `<<` is an ordinary key, duplicate keys are an error, aliases are resolved.
package yamlx

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"math"
	"strconv"
	"strings"

	"go.yaml.in/yaml/v3"
)

// MaxAliasExpansion bounds alias expansion (a "billion laughs" document is refused, like the yaml package's maxAliasCount).
const MaxAliasExpansion = 100_000

// ParseAll parses every document of a YAML stream into nodes (document nodes).
func ParseAll(text string) ([]*yaml.Node, error) {
	dec := yaml.NewDecoder(strings.NewReader(text))
	var out []*yaml.Node
	for {
		var n yaml.Node
		err := dec.Decode(&n)
		if errors.Is(err, io.EOF) {
			return out, nil
		}
		if err != nil {
			return nil, err
		}
		out = append(out, &n)
	}
}

// Documents parses every document into plain trees (empty documents are nil).
func Documents(text string) ([]any, error) {
	nodes, err := ParseAll(text)
	if err != nil {
		return nil, err
	}
	out := make([]any, 0, len(nodes))
	for _, n := range nodes {
		v, err := ToJS(n)
		if err != nil {
			return nil, err
		}
		out = append(out, v)
	}
	return out, nil
}

// Parse parses a single-document YAML text into a plain tree (nil for an empty document).
func Parse(text string) (any, error) {
	nodes, err := ParseAll(text)
	if err != nil {
		return nil, err
	}
	if len(nodes) == 0 {
		return nil, nil
	}
	if len(nodes) > 1 {
		return nil, fmt.Errorf("source contains multiple documents")
	}
	return ToJS(nodes[0])
}

// ToJS converts a node to a plain tree.
func ToJS(n *yaml.Node) (any, error) {
	budget := MaxAliasExpansion
	return toJS(n, &budget)
}

func toJS(n *yaml.Node, budget *int) (any, error) {
	if n == nil {
		return nil, nil
	}
	*budget--
	if *budget < 0 {
		return nil, fmt.Errorf("excessive aliasing")
	}
	switch n.Kind {
	case yaml.DocumentNode:
		if len(n.Content) == 0 {
			return nil, nil
		}
		return toJS(n.Content[0], budget)
	case yaml.AliasNode:
		return toJS(n.Alias, budget)
	case yaml.SequenceNode:
		out := make([]any, 0, len(n.Content))
		for _, c := range n.Content {
			v, err := toJS(c, budget)
			if err != nil {
				return nil, err
			}
			out = append(out, v)
		}
		return out, nil
	case yaml.MappingNode:
		out := make(map[string]any, len(n.Content)/2)
		for i := 0; i+1 < len(n.Content); i += 2 {
			k, err := KeyString(n.Content[i])
			if err != nil {
				return nil, err
			}
			if _, dup := out[k]; dup {
				return nil, fmt.Errorf("line %d: map keys must be unique (%q)", n.Content[i].Line, k)
			}
			v, err := toJS(n.Content[i+1], budget)
			if err != nil {
				return nil, err
			}
			out[k] = v
		}
		return out, nil
	case yaml.ScalarNode:
		return Scalar(n), nil
	}
	return nil, fmt.Errorf("unsupported YAML node")
}

// KeyString is a mapping key as the string JavaScript would use for it.
func KeyString(k *yaml.Node) (string, error) {
	if k.Kind == yaml.AliasNode {
		k = k.Alias
	}
	if k.Kind != yaml.ScalarNode {
		return "", fmt.Errorf("line %d: only scalar map keys are supported", k.Line)
	}
	switch v := Scalar(k).(type) {
	case nil:
		return "", nil
	case string:
		return v, nil
	case bool:
		if v {
			return "true", nil
		}
		return "false", nil
	case float64:
		return strconv.FormatFloat(v, 'f', -1, 64), nil
	}
	return k.Value, nil
}

// Scalar resolves a scalar like the YAML 1.2 core schema.
func Scalar(n *yaml.Node) any {
	if n.Style&(yaml.DoubleQuotedStyle|yaml.SingleQuotedStyle|yaml.LiteralStyle|yaml.FoldedStyle) != 0 {
		return n.Value
	}
	switch n.Tag {
	case "!!str", "!!binary", "!!timestamp":
		return n.Value
	case "!!null":
		return nil
	case "!!bool":
		switch n.Value {
		case "true", "True", "TRUE":
			return true
		case "false", "False", "FALSE":
			return false
		}
		return n.Value
	case "!!int", "!!float":
		if f, ok := coreNumber(n.Value); ok {
			return f
		}
		return n.Value
	}
	if n.Tag != "" && n.Tag != "!" && !strings.HasPrefix(n.Tag, "!!") {
		return n.Value // a custom tag: its plain value
	}
	switch n.Value {
	case "", "~", "null", "Null", "NULL":
		return nil
	case "true", "True", "TRUE":
		return true
	case "false", "False", "FALSE":
		return false
	}
	if f, ok := coreNumber(n.Value); ok {
		return f
	}
	return n.Value
}

// coreNumber parses the YAML 1.2 core schema's int and float forms.
func coreNumber(s string) (float64, bool) {
	switch s {
	case ".inf", ".Inf", ".INF", "+.inf", "+.Inf", "+.INF":
		return math.Inf(1), true
	case "-.inf", "-.Inf", "-.INF":
		return math.Inf(-1), true
	case ".nan", ".NaN", ".NAN":
		return math.NaN(), true
	}
	if strings.HasPrefix(s, "0o") {
		if v, err := strconv.ParseUint(s[2:], 8, 64); err == nil {
			return float64(v), true
		}
		return 0, false
	}
	if strings.HasPrefix(s, "0x") {
		if v, err := strconv.ParseUint(s[2:], 16, 64); err == nil {
			return float64(v), true
		}
		return 0, false
	}
	if !isCoreDecimal(s) {
		return 0, false
	}
	f, err := strconv.ParseFloat(s, 64)
	return f, err == nil
}

// isCoreDecimal: [-+]?[0-9]+ or [-+]?(\.[0-9]+|[0-9]+(\.[0-9]*)?)([eE][-+]?[0-9]+)?
func isCoreDecimal(s string) bool {
	i := 0
	if i < len(s) && (s[i] == '+' || s[i] == '-') {
		i++
	}
	digits := 0
	for i < len(s) && s[i] >= '0' && s[i] <= '9' {
		i++
		digits++
	}
	frac := 0
	if i < len(s) && s[i] == '.' {
		i++
		for i < len(s) && s[i] >= '0' && s[i] <= '9' {
			i++
			frac++
		}
		if digits == 0 && frac == 0 {
			return false
		}
	} else if digits == 0 {
		return false
	}
	if i < len(s) && (s[i] == 'e' || s[i] == 'E') {
		i++
		if i < len(s) && (s[i] == '+' || s[i] == '-') {
			i++
		}
		e := 0
		for i < len(s) && s[i] >= '0' && s[i] <= '9' {
			i++
			e++
		}
		if e == 0 {
			return false
		}
	}
	return i == len(s)
}

// Stringify writes a plain tree as YAML (block style, keys sorted by yaml.v3).
func Stringify(v any) (string, error) {
	var b bytes.Buffer
	enc := yaml.NewEncoder(&b)
	enc.SetIndent(2)
	if err := enc.Encode(v); err != nil {
		return "", err
	}
	if err := enc.Close(); err != nil {
		return "", err
	}
	return b.String(), nil
}
