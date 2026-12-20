// Package obj reads fields out of decoded JSON objects (map[string]any) without panicking: the agent only ever
// reads the fields it names, and a missing or mistyped field reads as absent, like optional chaining in TypeScript.
package obj

import (
	"encoding/json"
	"math"
	"strconv"
)

// Get walks keys through nested maps; nil when any step is missing or not a map.
func Get(v any, keys ...string) any {
	for _, k := range keys {
		m, ok := v.(map[string]any)
		if !ok {
			return nil
		}
		v = m[k]
	}
	return v
}

// Map is Get as a map (nil when absent or not a map).
func Map(v any, keys ...string) map[string]any {
	m, _ := Get(v, keys...).(map[string]any)
	return m
}

// Slice is Get as a slice (nil when absent or not a slice).
func Slice(v any, keys ...string) []any {
	s, _ := Get(v, keys...).([]any)
	return s
}

// Str is Get as a string ("" when absent or not a string).
func Str(v any, keys ...string) string {
	s, _ := Get(v, keys...).(string)
	return s
}

// StrOK is Str plus whether the field is a string at all.
func StrOK(v any, keys ...string) (string, bool) {
	s, ok := Get(v, keys...).(string)
	return s, ok
}

// Bool is Get as a bool (false when absent or not a bool).
func Bool(v any, keys ...string) bool {
	b, _ := Get(v, keys...).(bool)
	return b
}

// Num returns a JSON number as float64 (from float64, int64, int or json.Number).
func Num(v any, keys ...string) (float64, bool) {
	return AsNum(Get(v, keys...))
}

// AsNum is Num on a value.
func AsNum(v any) (float64, bool) {
	switch x := v.(type) {
	case float64:
		return x, true
	case int64:
		return float64(x), true
	case int:
		return float64(x), true
	case int32:
		return float64(x), true
	case json.Number:
		f, err := strconv.ParseFloat(string(x), 64)
		return f, err == nil
	}
	return 0, false
}

// Int is TypeScript's `int` helper in the agent: a finite, non-negative number, floored; false otherwise.
func Int(v any, keys ...string) (int, bool) {
	f, ok := Num(v, keys...)
	if !ok || math.IsNaN(f) || math.IsInf(f, 0) || f < 0 {
		return 0, false
	}
	return int(math.Floor(f)), true
}

// StringMap reads a map of strings (labels, annotations); non-string values are skipped.
func StringMap(v any, keys ...string) map[string]string {
	m := Map(v, keys...)
	if m == nil {
		return nil
	}
	out := make(map[string]string, len(m))
	for k, e := range m {
		if s, ok := e.(string); ok {
			out[k] = s
		}
	}
	return out
}

// Strings reads a list of strings; non-strings are skipped.
func Strings(v any, keys ...string) []string {
	var out []string
	for _, e := range Slice(v, keys...) {
		if s, ok := e.(string); ok {
			out = append(out, s)
		}
	}
	return out
}

// Has reports whether the key path exists (even with a null value).
func Has(v any, keys ...string) bool {
	if len(keys) == 0 {
		return v != nil
	}
	m := Map(v, keys[:len(keys)-1]...)
	if m == nil {
		return false
	}
	_, ok := m[keys[len(keys)-1]]
	return ok
}

// Clone deep-copies a JSON tree.
func Clone(v any) any {
	switch x := v.(type) {
	case map[string]any:
		out := make(map[string]any, len(x))
		for k, e := range x {
			out[k] = Clone(e)
		}
		return out
	case []any:
		out := make([]any, len(x))
		for i, e := range x {
			out[i] = Clone(e)
		}
		return out
	default:
		return v
	}
}

// Truthy is JavaScript truthiness for JSON values.
func Truthy(v any) bool {
	switch x := v.(type) {
	case nil:
		return false
	case bool:
		return x
	case string:
		return x != ""
	case float64:
		return x != 0 && !math.IsNaN(x)
	case int64:
		return x != 0
	case int:
		return x != 0
	}
	return true
}
