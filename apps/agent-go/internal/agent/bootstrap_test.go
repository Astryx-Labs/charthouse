package agent

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/fakekube"
	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/kube"
)

// fakeHub honours each bootstrap token once and then accepts reports with the token it handed out.
func fakeHub(t *testing.T) (*httptest.Server, *[]string) {
	var mu sync.Mutex
	live := map[string]bool{"chboot_one": true}
	agentTokens := map[string]bool{}
	reports := []string{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		bearer := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.URL.Path == "/api/agent/bootstrap" && r.Method == "POST":
			if !live[bearer] {
				w.WriteHeader(401)
				_ = json.NewEncoder(w).Encode(map[string]string{"error": "Unknown, used or expired bootstrap token"})
				return
			}
			delete(live, bearer)
			tok := "chagent_" + string(rune('1'+len(agentTokens)))
			agentTokens[tok] = true
			_ = json.NewEncoder(w).Encode(map[string]string{"token": tok, "clusterId": "c1"})
		case r.URL.Path == "/api/agent/report" && r.Method == "POST":
			if !agentTokens[bearer] {
				w.WriteHeader(401)
				return
			}
			reports = append(reports, bearer)
			_ = json.NewEncoder(w).Encode(map[string]bool{"ok": true})
		default:
			w.WriteHeader(404)
		}
	}))
	t.Cleanup(srv.Close)
	return srv, &reports
}

type memStore struct {
	saved []string
	err   error
}

func (m *memStore) Save(_ context.Context, token string) error {
	if m.err != nil {
		return m.err
	}
	m.saved = append(m.saved, token)
	return nil
}

func TestBootstrapExchangesOnce(t *testing.T) {
	hub, _ := fakeHub(t)
	store := &memStore{}
	var logs []string
	tok, err := ResolveAgentToken(context.Background(), ResolveOptions{URL: hub.URL, BootstrapToken: "chboot_one", Store: store, Log: func(m string) { logs = append(logs, m) }})
	if err != nil || tok != "chagent_1" || strings.Join(store.saved, ",") != "chagent_1" {
		t.Fatalf("%q %v %v", tok, err, store.saved)
	}
	_, err = ResolveAgentToken(context.Background(), ResolveOptions{URL: hub.URL, BootstrapToken: "chboot_one", Store: store})
	if !IsBootstrapError(err) || !strings.Contains(err.Error(), "refused the bootstrap token (401: Unknown, used or expired bootstrap token)") || len(store.saved) != 1 {
		t.Errorf("%v %v", err, store.saved)
	}
}

func TestSavedTokenWins(t *testing.T) {
	called := false
	srv := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { called = true }))
	defer srv.Close()
	tok, err := ResolveAgentToken(context.Background(), ResolveOptions{URL: srv.URL, AgentToken: "chagent_saved", BootstrapToken: "chboot_x"})
	if tok != "chagent_saved" || err != nil || called {
		t.Error(tok, err, called)
	}
	if _, err := ResolveAgentToken(context.Background(), ResolveOptions{URL: "http://unused"}); !IsBootstrapError(err) || !strings.Contains(err.Error(), "CHARTHOUSE_AGENT_TOKEN") {
		t.Error(err)
	}
}

func TestFailedSaveKeepsGoing(t *testing.T) {
	hub, _ := fakeHub(t)
	var logs []string
	tok, err := ResolveAgentToken(context.Background(), ResolveOptions{URL: hub.URL, BootstrapToken: "chboot_one", Store: &memStore{err: errors.New("forbidden")}, Log: func(m string) { logs = append(logs, m) }})
	if tok != "chagent_1" || err != nil || !strings.Contains(strings.Join(logs, "\n"), "couldn't save the agent token (forbidden)") {
		t.Error(tok, err, logs)
	}
}

func TestSecretStorePatchesOneKey(t *testing.T) {
	c := fakekube.New(map[string]any{})
	defer c.Close()
	cfg, _ := kube.ConfigFromEnv(func(k string) string {
		if k == "KUBE_API_URL" {
			return c.URL()
		}
		return ""
	})
	k, _ := kube.New(cfg)
	if err := SecretTokenStore(k, "charthouse-agent", "charthouse-agent-token").Save(context.Background(), "chagent_1"); err != nil {
		t.Fatal(err)
	}
	w := c.Writes()
	b, _ := json.Marshal(w[0].Body)
	if len(w) != 1 || w[0].Method != "PATCH" || w[0].Path != "/api/v1/namespaces/charthouse-agent/secrets/charthouse-agent-token" || string(b) != `{"data":{"token":"`+base64.StdEncoding.EncodeToString([]byte("chagent_1"))+`"}}` || !strings.Contains(w[0].ContentType, "merge-patch") {
		t.Errorf("%+v %s", w, b)
	}
}
