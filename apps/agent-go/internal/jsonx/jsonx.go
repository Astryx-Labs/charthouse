// Package jsonx writes JSON exactly as JavaScript's JSON.stringify does, so the Go agent hashes and signs the same
// bytes as the TypeScript hub (packages/core): numbers as JS Number#toString, strings escaped like JSON.stringify,
// object keys in one of two orders:
//
//   - Sorted: every key sorted by UTF-16 code units (core/commands canonicalJson builds the string itself).
//   - JSOrder: what Object.fromEntries of sorted keys gives (core/drift sortKeys, core/release-drift
//     canonicalJson): integer-like keys ("0", "17") first in numeric order, then the rest sorted.
//
// Values are the shapes encoding/json and client-go produce: nil, bool, string, float64, int64, int, json.Number,
// []any and map[string]any. Every number goes through float64 first, like JSON.parse in JS.
package jsonx

import (
	"encoding/json"
	"fmt"
	"math"
	"sort"
	"strconv"
	"strings"
	"unicode/utf16"
	"unicode/utf8"
)

// KeyOrder chooses how object keys are ordered.
type KeyOrder int

const (
	// Sorted orders every key by UTF-16 code units.
	Sorted KeyOrder = iota
	// JSOrder puts integer-like keys first (ascending numerically), then the others by UTF-16 code units.
	JSOrder
)

// Stringify returns the JSON text of v with keys in the given order.
func Stringify(v any, order KeyOrder) (string, error) {
	var b strings.Builder
	if err := write(&b, v, order); err != nil {
		return "", err
	}
	return b.String(), nil
}

// MustStringify is Stringify for values known to be JSON (panics otherwise).
func MustStringify(v any, order KeyOrder) string {
	s, err := Stringify(v, order)
	if err != nil {
		panic(err)
	}
	return s
}

func write(b *strings.Builder, v any, order KeyOrder) error {
	switch x := v.(type) {
	case nil:
		b.WriteString("null")
	case bool:
		if x {
			b.WriteString("true")
		} else {
			b.WriteString("false")
		}
	case string:
		b.WriteString(Quote(x))
	case float64:
		if math.IsNaN(x) || math.IsInf(x, 0) {
			return fmt.Errorf("canonicalJson: non-finite number")
		}
		b.WriteString(Number(x))
	case float32:
		return write(b, float64(x), order)
	case int:
		b.WriteString(Number(float64(x)))
	case int32:
		b.WriteString(Number(float64(x)))
	case int64:
		b.WriteString(Number(float64(x)))
	case uint64:
		b.WriteString(Number(float64(x)))
	case json.Number:
		f, err := strconv.ParseFloat(string(x), 64)
		if err != nil {
			return fmt.Errorf("canonicalJson: bad number %q", string(x))
		}
		b.WriteString(Number(f))
	case []any:
		b.WriteByte('[')
		for i, e := range x {
			if i > 0 {
				b.WriteByte(',')
			}
			if err := write(b, e, order); err != nil {
				return err
			}
		}
		b.WriteByte(']')
	case []string:
		b.WriteByte('[')
		for i, e := range x {
			if i > 0 {
				b.WriteByte(',')
			}
			b.WriteString(Quote(e))
		}
		b.WriteByte(']')
	case map[string]any:
		keys := make([]string, 0, len(x))
		for k := range x {
			keys = append(keys, k)
		}
		SortKeys(keys, order)
		b.WriteByte('{')
		for i, k := range keys {
			if i > 0 {
				b.WriteByte(',')
			}
			b.WriteString(Quote(k))
			b.WriteByte(':')
			if err := write(b, x[k], order); err != nil {
				return err
			}
		}
		b.WriteByte('}')
	case map[string]string:
		m := make(map[string]any, len(x))
		for k, s := range x {
			m[k] = s
		}
		return write(b, m, order)
	default:
		return fmt.Errorf("canonicalJson: unsupported %T", v)
	}
	return nil
}

// SortKeys orders object keys in place.
func SortKeys(keys []string, order KeyOrder) {
	sort.SliceStable(keys, func(i, j int) bool {
		a, b := keys[i], keys[j]
		if order == JSOrder {
			ai, aok := arrayIndex(a)
			bi, bok := arrayIndex(b)
			if aok && bok {
				return ai < bi
			}
			if aok != bok {
				return aok
			}
		}
		return Less16(a, b)
	})
}

// arrayIndex reports whether a JS engine treats key as an array index (canonical numeric string below 2^32-1),
// which property enumeration lists first, in ascending order.
func arrayIndex(k string) (uint64, bool) {
	if k == "" || len(k) > 10 || (len(k) > 1 && k[0] == '0') {
		return 0, false
	}
	for i := 0; i < len(k); i++ {
		if k[i] < '0' || k[i] > '9' {
			return 0, false
		}
	}
	n, err := strconv.ParseUint(k, 10, 64)
	if err != nil || n >= 4294967295 {
		return 0, false
	}
	return n, true
}

// Less16 compares strings like JavaScript's `<`: by UTF-16 code units.
func Less16(a, b string) bool {
	if isASCII(a) && isASCII(b) {
		return a < b
	}
	ua, ub := utf16.Encode([]rune(a)), utf16.Encode([]rune(b))
	for i := 0; i < len(ua) && i < len(ub); i++ {
		if ua[i] != ub[i] {
			return ua[i] < ub[i]
		}
	}
	return len(ua) < len(ub)
}

// Compare16 is Less16 as a three-way comparison (for sort.Slice and localeCompare-free orderings).
func Compare16(a, b string) int {
	if a == b {
		return 0
	}
	if Less16(a, b) {
		return -1
	}
	return 1
}

func isASCII(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] >= utf8.RuneSelf {
			return false
		}
	}
	return true
}

const hexDigits = "0123456789abcdef"

// Quote escapes a string like JSON.stringify: `"` and `\`, the short escapes for \b \f \n \r \t, other control
// characters as \u00xx (lower-case hex), everything else as is (no HTML escaping, U+2028/2029 unescaped).
func Quote(s string) string {
	var b strings.Builder
	b.Grow(len(s) + 2)
	b.WriteByte('"')
	for _, r := range s { // invalid UTF-8 decodes to U+FFFD, as a JS string would hold it
		switch r {
		case '"':
			b.WriteString(`\"`)
		case '\\':
			b.WriteString(`\\`)
		case '\b':
			b.WriteString(`\b`)
		case '\f':
			b.WriteString(`\f`)
		case '\n':
			b.WriteString(`\n`)
		case '\r':
			b.WriteString(`\r`)
		case '\t':
			b.WriteString(`\t`)
		default:
			if r < 0x20 {
				b.WriteString(`\u00`)
				b.WriteByte(hexDigits[r>>4])
				b.WriteByte(hexDigits[r&0xf])
			} else {
				b.WriteRune(r)
			}
		}
	}
	b.WriteByte('"')
	return b.String()
}

// Number formats a float64 like JavaScript's Number#toString (ECMAScript Number::toString, radix 10).
func Number(f float64) string {
	if f == 0 {
		return "0" // also -0
	}
	if math.IsNaN(f) {
		return "NaN"
	}
	if math.IsInf(f, 1) {
		return "Infinity"
	}
	if math.IsInf(f, -1) {
		return "-Infinity"
	}
	sign := ""
	if f < 0 {
		sign = "-"
		f = -f
	}
	// Shortest round-tripping digits: d.ddddde±x.
	e := strconv.FormatFloat(f, 'e', -1, 64)
	mant, exp, _ := strings.Cut(e, "e")
	digits := strings.Replace(mant, ".", "", 1)
	x, _ := strconv.Atoi(exp)
	k := len(digits)
	n := x + 1 // position of the decimal point relative to the digits
	var out string
	switch {
	case k <= n && n <= 21:
		out = digits + strings.Repeat("0", n-k)
	case 0 < n && n <= 21:
		out = digits[:n] + "." + digits[n:]
	case -6 < n && n <= 0:
		out = "0." + strings.Repeat("0", -n) + digits
	default:
		s := "+"
		if n-1 < 0 {
			s = "-"
		}
		ex := n - 1
		if ex < 0 {
			ex = -ex
		}
		if k == 1 {
			out = digits + "e" + s + strconv.Itoa(ex)
		} else {
			out = digits[:1] + "." + digits[1:] + "e" + s + strconv.Itoa(ex)
		}
	}
	return sign + out
}

// Normalize turns a decoded JSON tree into the plain shapes Stringify handles (json.Number and integers to float64,
// typed maps and slices to their generic forms). Useful before comparing trees that came from different decoders.
func Normalize(v any) any {
	switch x := v.(type) {
	case map[string]any:
		out := make(map[string]any, len(x))
		for k, e := range x {
			out[k] = Normalize(e)
		}
		return out
	case []any:
		out := make([]any, len(x))
		for i, e := range x {
			out[i] = Normalize(e)
		}
		return out
	case json.Number:
		f, _ := strconv.ParseFloat(string(x), 64)
		return f
	case int:
		return float64(x)
	case int32:
		return float64(x)
	case int64:
		return float64(x)
	case float32:
		return float64(x)
	case map[string]string:
		out := make(map[string]any, len(x))
		for k, e := range x {
			out[k] = e
		}
		return out
	case []string:
		out := make([]any, len(x))
		for i, e := range x {
			out[i] = e
		}
		return out
	default:
		return v
	}
}

// DecodeJS decodes JSON text the way JSON.parse would for our purposes: numbers as float64, objects as
// map[string]any (duplicate keys: last wins, like JS).
func DecodeJS(data []byte) (any, error) {
	var v any
	if err := json.Unmarshal(data, &v); err != nil {
		return nil, err
	}
	return v, nil
}
