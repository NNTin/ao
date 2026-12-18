package nntin_test

// NNTin fork: how the daemon is wired for OIDC. The verifier and the listener
// are tested by behaviour elsewhere in this package; the hunks below sit in
// daemon start-up and router construction, which have no seam a test can call.
//
// The guards read source. They are tripwires for a merge that drops a fork
// hunk: when one fails after an upstream merge, find where the code moved,
// restore the behaviour, then update the pattern here. Never loosen a pattern
// only to make it pass.

import (
	"os"
	"path/filepath"
	"regexp"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/controllers"
	"github.com/aoagents/agent-orchestrator/backend/internal/oidcauth"
)

func TestIdentityAuthFromEnv(t *testing.T) {
	set := func(t *testing.T, env map[string]string) {
		for _, key := range []string{oidcauth.EnvMode, oidcauth.EnvIssuer, oidcauth.EnvAudiences, oidcauth.EnvClientID, oidcauth.EnvRequiredGroup, oidcauth.EnvTrustedProxies} {
			t.Setenv(key, env[key])
		}
	}

	t.Run("oidc mode advertises the first issuer and the client id", func(t *testing.T) {
		set(t, map[string]string{
			oidcauth.EnvMode:      "oidc",
			oidcauth.EnvIssuer:    "https://auth.example/application/o/ao-remote/,https://auth.example/application/o/ao-secondary/",
			oidcauth.EnvAudiences: "ao-client,secondary-client",
		})
		auth := controllers.IdentityAuthFromEnv()
		if auth == nil || auth.Type != "oidc" || auth.Issuer != "https://auth.example/application/o/ao-remote/" || auth.ClientID != "ao-client" {
			t.Fatalf("advertised sign-in %+v", auth)
		}
	})

	t.Run("password mode advertises nothing", func(t *testing.T) {
		set(t, nil)
		if auth := controllers.IdentityAuthFromEnv(); auth != nil {
			t.Fatalf("advertised sign-in %+v, want none", auth)
		}
	})

	t.Run("a broken configuration advertises nothing", func(t *testing.T) {
		set(t, map[string]string{oidcauth.EnvMode: "oidc"})
		if auth := controllers.IdentityAuthFromEnv(); auth != nil {
			t.Fatalf("advertised sign-in %+v, want none", auth)
		}
	})
}

func TestDaemonWiringForOIDC(t *testing.T) {
	for _, guard := range []struct {
		file    string
		pattern string
		why     string
	}{
		{
			"../internal/daemon/daemon.go",
			`oidcauth\.ConfigFromEnv\(os\.Getenv\)`,
			"the daemon reads the OIDC configuration from its environment at start-up",
		},
		{
			"../internal/daemon/daemon.go",
			`(?s)oidcauth\.ConfigFromEnv\(os\.Getenv\)\s*if err != nil \{\s*return errors\.Errorf\("remote auth: %w", err\)`,
			"a broken OIDC configuration stops the daemon instead of falling back to password mode",
		},
		{
			"../internal/daemon/daemon.go",
			`lan\.SetOIDC\(oidcauth\.New\(\*oidcCfg\)\)`,
			"the remote listener is switched to OIDC before it is restored or enabled",
		},
		{
			"../internal/httpd/api.go",
			`IdentityController\{[^}]*Auth:\s*controllers\.IdentityAuthFromEnv\(\)`,
			"the identity probe advertises the sign-in to the apps",
		},
		{
			"../internal/httpd/apispec/openapi.yaml",
			`(?m)^    ControllersIdentityAuth:$`,
			"the API description carries the identity probe's auth field, which the desktop's generated types come from",
		},
		{
			"../internal/httpd/client_time_zone_middleware.go",
			`(?s)func trustedTimeZoneReporter.*case [^:]*requestscope\.CredentialOIDC[^:]*:\s*(// NNTin fork\s*)?return true`,
			"a client signed in with Authentik reports its time zone like any other full credential",
		},
	} {
		source, err := os.ReadFile(filepath.FromSlash(guard.file))
		if err != nil {
			t.Errorf("%s: %v", guard.file, err)
			continue
		}
		if !regexp.MustCompile(guard.pattern).Match(source) {
			t.Errorf("%s no longer matches %q.\nFork behaviour at risk: %s.", guard.file, guard.pattern, guard.why)
		}
	}
}
