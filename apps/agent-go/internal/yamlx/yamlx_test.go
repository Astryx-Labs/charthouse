package yamlx

import (
	"testing"

	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/jsonx"
)

func TestCoreSchema(t *testing.T) {
	v, err := Parse(`
a: 1
b: "1"
c: 1.5e3
d: true
e: yes
f: ~
g: 2026-12-01
h: 0o17
i: 0x1f
j: 0777
k: [1, two, null]
"<<": x
`)
	if err != nil {
		t.Fatal(err)
	}
	got := jsonx.MustStringify(v, jsonx.Sorted)
	want := `{"<<":"x","a":1,"b":"1","c":1500,"d":true,"e":"yes","f":null,"g":"2026-12-01","h":15,"i":31,"j":777,"k":[1,"two",null]}`
	if got != want {
		t.Errorf("got  %s\nwant %s", got, want)
	}
}

func TestDuplicateKeysAndDocuments(t *testing.T) {
	if _, err := Parse("a: 1\na: 2\n"); err == nil {
		t.Error("duplicate keys must fail")
	}
	docs, err := Documents("a: 1\n---\n---\nb: 2\n")
	if err != nil || len(docs) != 3 || docs[1] != nil {
		t.Fatalf("documents %v %v", docs, err)
	}
	if _, err := Parse("a: [1\n"); err == nil {
		t.Error("bad YAML must fail")
	}
}
