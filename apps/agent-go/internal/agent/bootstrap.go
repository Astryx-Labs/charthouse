package agent

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"time"

	"github.com/Astryx-Labs/charthouse/apps/agent-go/internal/kube"
)

// First contact with a generated install (bootstrap.ts): the agent starts with a one-time bootstrap token
// (CHARTHOUSE_BOOTSTRAP_TOKEN, valid an hour) and trades it at POST /api/agent/bootstrap for the cluster's
// long-lived agent token. The hub refuses a used or expired bootstrap token, so it works exactly once.
//
// The long-lived token is kept in the Secret named by CHARTHOUSE_TOKEN_SECRET (charthouse-agent-token, in the
// agent's namespace: the only object the generated RBAC lets it patch). The Deployment reads it back as
// CHARTHOUSE_AGENT_TOKEN on the next start. If saving fails, the agent keeps working until it restarts and says so.

// TokenStore keeps the exchanged token for restarts.
type TokenStore interface {
	Save(ctx context.Context, token string) error
}

type secretTokenStore struct {
	kube            kube.Client
	namespace, name string
}

// SecretTokenStore keeps the token in a Secret in the agent's own namespace (a JSON merge patch of one key).
func SecretTokenStore(k kube.Client, namespace, name string) TokenStore {
	return secretTokenStore{k, namespace, name}
}

func (s secretTokenStore) Save(ctx context.Context, token string) error {
	_, err := s.kube.MergePatch(ctx, "/api/v1/namespaces/"+url.PathEscape(s.namespace)+"/secrets/"+url.PathEscape(s.name), kube.Object{"data": map[string]any{"token": base64.StdEncoding.EncodeToString([]byte(token))}})
	return err
}

// BootstrapError is a token problem the agent can't continue past.
type BootstrapError struct{ msg string }

func (e *BootstrapError) Error() string { return e.msg }

// ResolveOptions are ResolveAgentToken's inputs.
type ResolveOptions struct {
	URL            string
	AgentToken     string
	BootstrapToken string
	Store          TokenStore
	Client         *http.Client
	Log            func(string)
}

// ResolveAgentToken is the token to report with: CHARTHOUSE_AGENT_TOKEN when set (a restart, or a hand-made
// install), else the bootstrap token exchanged once. A *BootstrapError when there's neither, or the hub refuses.
func ResolveAgentToken(ctx context.Context, o ResolveOptions) (string, error) {
	log := o.Log
	if log == nil {
		log = func(string) {}
	}
	if o.AgentToken != "" {
		return o.AgentToken, nil
	}
	if o.BootstrapToken == "" {
		return "", &BootstrapError{"CHARTHOUSE_AGENT_TOKEN (or a CHARTHOUSE_BOOTSTRAP_TOKEN from a generated install) is required"}
	}
	client := o.Client
	if client == nil {
		client = http.DefaultClient
	}
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, o.URL+"/api/agent/bootstrap", nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("Authorization", "Bearer "+o.BootstrapToken)
	res, err := client.Do(req)
	if err != nil {
		return "", err
	}
	defer res.Body.Close()
	var body struct {
		Token     string `json:"token"`
		ClusterID string `json:"clusterId"`
		Error     string `json:"error"`
	}
	raw, _ := io.ReadAll(io.LimitReader(res.Body, 64<<10))
	_ = json.Unmarshal(raw, &body)
	if res.StatusCode < 200 || res.StatusCode > 299 || body.Token == "" {
		detail := ""
		if body.Error != "" {
			detail = ": " + body.Error
		}
		return "", &BootstrapError{fmt.Sprintf("The hub refused the bootstrap token (%d%s). It works once, within an hour: generate a new install from Charthouse.", res.StatusCode, detail)}
	}
	cluster := body.ClusterID
	if cluster == "" {
		cluster = "?"
	}
	log(fmt.Sprintf("[agent] exchanged the bootstrap token for cluster %s's agent token", cluster))
	if o.Store != nil {
		if err := o.Store.Save(ctx, body.Token); err != nil {
			log(fmt.Sprintf("[agent] couldn't save the agent token (%s): reporting works until this pod restarts; generate a new install from Charthouse then", err.Error()))
		} else {
			log("[agent] saved the agent token in its Secret for restarts")
		}
	}
	return body.Token, nil
}

// IsBootstrapError reports whether err is a *BootstrapError.
func IsBootstrapError(err error) bool {
	var b *BootstrapError
	return errors.As(err, &b)
}
