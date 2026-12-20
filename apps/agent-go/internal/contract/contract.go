// Package contract validates JSON against the agent ↔ hub contract (schema/agent-contract.schema.json, generated
// from the zod schemas in packages/contracts by scripts/schema.ts). Used by tests only.
package contract

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"sync"

	"github.com/santhosh-tekuri/jsonschema/v6"
)

var (
	once    sync.Once
	schemas map[string]*jsonschema.Schema
	loadErr error
)

func load() {
	_, file, _, _ := runtime.Caller(0)
	path := filepath.Join(filepath.Dir(file), "..", "..", "schema", "agent-contract.schema.json")
	raw, err := os.ReadFile(path)
	if err != nil {
		loadErr = err
		return
	}
	doc, err := jsonschema.UnmarshalJSON(bytes.NewReader(raw))
	if err != nil {
		loadErr = err
		return
	}
	schemas = map[string]*jsonschema.Schema{}
	for name, s := range doc.(map[string]any) {
		if name == "$comment" {
			continue
		}
		c := jsonschema.NewCompiler()
		url := "urn:charthouse:" + name
		if err := c.AddResource(url, s); err != nil {
			loadErr = err
			return
		}
		sch, err := c.Compile(url)
		if err != nil {
			loadErr = fmt.Errorf("%s: %w", name, err)
			return
		}
		schemas[name] = sch
	}
}

// Validate checks v (any Go value; marshalled to JSON first) against the named contract schema.
func Validate(name string, v any) error {
	once.Do(load)
	if loadErr != nil {
		return loadErr
	}
	sch, ok := schemas[name]
	if !ok {
		return fmt.Errorf("no schema %s", name)
	}
	raw, err := json.Marshal(v)
	if err != nil {
		return err
	}
	doc, err := jsonschema.UnmarshalJSON(bytes.NewReader(raw))
	if err != nil {
		return err
	}
	return sch.Validate(doc)
}
