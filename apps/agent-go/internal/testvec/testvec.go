// Package testvec reads testdata/vectors.json for tests, expanding the test-only age identities that
// the vectors carry as "test-age-identity:<n>" (32 bytes of n, bech32 as age encodes identities).
// The vectors never carry a key-shaped string; these identities protect nothing.
package testvec

import (
	"os"
	"regexp"
	"strconv"
	"strings"
	"testing"
)

var placeholder = regexp.MustCompile(`test-age-identity:([0-9]+)`)

// Read returns vectors.json (relative to a package two levels below the module root) with identities expanded.
func Read(t testing.TB) []byte {
	t.Helper()
	b, err := os.ReadFile("../../testdata/vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	return placeholder.ReplaceAllFunc(b, func(m []byte) []byte {
		n, _ := strconv.Atoi(string(placeholder.FindSubmatch(m)[1]))
		return []byte(AgeIdentity(byte(n)))
	})
}

// AgeIdentity is the age X25519 identity whose secret is 32 bytes of n.
func AgeIdentity(n byte) string {
	data := make([]byte, 32)
	for i := range data {
		data[i] = n
	}
	return strings.ToUpper(bech32Encode("age-secret-key-", data))
}

const charset = "qpzry9x8gf2tvdw0s3jn54khce6mua7l"

func polymod(values []byte) uint32 {
	gen := [5]uint32{0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3}
	chk := uint32(1)
	for _, v := range values {
		top := chk >> 25
		chk = (chk&0x1ffffff)<<5 ^ uint32(v)
		for i := 0; i < 5; i++ {
			if (top>>uint(i))&1 == 1 {
				chk ^= gen[i]
			}
		}
	}
	return chk
}

func bech32Encode(hrp string, data []byte) string {
	// 8-bit groups to 5-bit words, padded.
	var words []byte
	acc, bits := 0, 0
	for _, b := range data {
		acc = acc<<8 | int(b)
		bits += 8
		for bits >= 5 {
			bits -= 5
			words = append(words, byte(acc>>bits&31))
		}
	}
	if bits > 0 {
		words = append(words, byte(acc<<(5-bits)&31))
	}
	var exp []byte
	for i := 0; i < len(hrp); i++ {
		exp = append(exp, hrp[i]>>5)
	}
	exp = append(exp, 0)
	for i := 0; i < len(hrp); i++ {
		exp = append(exp, hrp[i]&31)
	}
	mod := polymod(append(append(exp, words...), 0, 0, 0, 0, 0, 0)) ^ 1
	var sb strings.Builder
	sb.WriteString(hrp)
	sb.WriteByte('1')
	for _, w := range words {
		sb.WriteByte(charset[w])
	}
	for i := 0; i < 6; i++ {
		sb.WriteByte(charset[(mod>>uint(5*(5-i)))&31])
	}
	return sb.String()
}
