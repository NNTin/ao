package nntin_test

// NNTin fork: the verifier for Authentik-issued access tokens (oidcauth).

import (
	"context"
	"encoding/base64"
	"errors"
	"net"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/oidcauth"
)

func (ti *testIssuer) verifier(now func() time.Time) *oidcauth.Verifier {
	cfg := ti.config()
	cfg.Now = now
	return oidcauth.New(cfg)
}

func TestVerifyAcceptsValidTokens(t *testing.T) {
	ti := newTestIssuer(t)
	now := time.Now()
	v := ti.verifier(func() time.Time { return now })
	for _, tc := range []struct{ alg, kid string }{{"RS256", rsaKid}, {"ES256", ecKid}} {
		claims, err := v.Verify(context.Background(), ti.sign(t, tc.alg, tc.kid, ti.claims(now)))
		if err != nil {
			t.Fatalf("%s: %v", tc.alg, err)
		}
		if claims.Subject != "u1" || claims.Username != "nntin" || claims.ExpiresAt.Unix() != now.Add(10*time.Minute).Unix() {
			t.Fatalf("%s: unexpected claims %+v", tc.alg, claims)
		}
	}
	// Audience given as an array, second configured audience.
	if _, err := v.Verify(context.Background(), ti.sign(t, "RS256", rsaKid, with(ti.claims(now), "aud", []string{"something-else", "secondary-client"}))); err != nil {
		t.Fatal(err)
	}
	if hits := ti.jwksHits.Load(); hits != 1 {
		t.Fatalf("JWKS fetched %d times, want 1 (cached)", hits)
	}
}

func TestVerifyRejects(t *testing.T) {
	ti := newTestIssuer(t)
	now := time.Now()
	v := ti.verifier(func() time.Time { return now })
	valid := ti.claims(now)
	rsaTok := ti.sign(t, "RS256", rsaKid, valid)
	parts := strings.Split(rsaTok, ".")
	tampered := parts[0] + "." + base64.RawURLEncoding.EncodeToString([]byte(`{"iss":"`+ti.issuer+`","aud":"ao-client","exp":9999999999,"groups":["ao-users"],"sub":"evil"}`)) + "." + parts[2]
	cases := []struct {
		name  string
		token string
		want  error
	}{
		{"not a jwt", "abc", oidcauth.ErrMalformed},
		{"alg none", ti.sign(t, "none", rsaKid, valid), oidcauth.ErrAlgorithm},
		{"alg HS256", ti.sign(t, "HS256", rsaKid, valid), oidcauth.ErrAlgorithm},
		{"tampered payload", tampered, oidcauth.ErrSignature},
		{"RS256 header with EC key", ti.sign(t, "RS256", ecKid, valid), oidcauth.ErrSignature},
		{"unknown kid", ti.sign(t, "RS256", "nope", valid), oidcauth.ErrUnknownKey},
		{"wrong issuer", ti.sign(t, "RS256", rsaKid, with(valid, "iss", "https://evil.example/")), oidcauth.ErrIssuer},
		{"wrong audience", ti.sign(t, "RS256", rsaKid, with(valid, "aud", "other")), oidcauth.ErrAudience},
		{"no audience", ti.sign(t, "RS256", rsaKid, with(valid, "aud", nil)), oidcauth.ErrAudience},
		{"expired", ti.sign(t, "RS256", rsaKid, with(valid, "exp", now.Add(-time.Minute).Unix())), oidcauth.ErrExpired},
		{"no exp", ti.sign(t, "RS256", rsaKid, with(valid, "exp", nil)), oidcauth.ErrExpired},
		{"not yet valid", ti.sign(t, "RS256", rsaKid, with(valid, "nbf", now.Add(time.Hour).Unix())), oidcauth.ErrExpired},
		{"issued in the future", ti.sign(t, "RS256", rsaKid, with(valid, "iat", now.Add(time.Hour).Unix())), oidcauth.ErrExpired},
		{"missing group", ti.sign(t, "RS256", rsaKid, with(valid, "groups", []string{"other"})), oidcauth.ErrGroup},
		{"no groups claim", ti.sign(t, "RS256", rsaKid, with(valid, "groups", nil)), oidcauth.ErrGroup},
	}
	for _, tc := range cases {
		if _, err := v.Verify(context.Background(), tc.token); !errors.Is(err, tc.want) {
			t.Errorf("%s: got %v, want %v", tc.name, err, tc.want)
		}
	}
}

// A provider's key list is input from the network. Coordinates that are not a
// point on the curve are dropped, and the other keys keep working.
func TestVerifyIgnoresAnECKeyThatIsNotOnTheCurve(t *testing.T) {
	ti := newTestIssuer(t)
	ti.offCurveEC.Store(true)
	now := time.Now()
	v := ti.verifier(func() time.Time { return now })
	if _, err := v.Verify(context.Background(), ti.sign(t, "ES256", ecKid, ti.claims(now))); !errors.Is(err, oidcauth.ErrUnknownKey) {
		t.Fatalf("token for the off-curve key: got %v, want ErrUnknownKey", err)
	}
	if _, err := v.Verify(context.Background(), ti.sign(t, "RS256", rsaKid, ti.claims(now))); err != nil {
		t.Fatalf("token for the RSA key beside it: %v", err)
	}
}

// When the provider cannot be reached at all, the error says so and keeps the
// cause.
func TestVerifyReportsAnUnreachableProvider(t *testing.T) {
	ti := newTestIssuer(t)
	now := time.Now()
	v := ti.verifier(func() time.Time { return now })
	token := ti.sign(t, "RS256", rsaKid, ti.claims(now))
	ti.srv.Close()
	_, err := v.Verify(context.Background(), token)
	if !errors.Is(err, oidcauth.ErrNoKeysFetched) {
		t.Fatalf("got %v, want ErrNoKeysFetched", err)
	}
	var netErr net.Error
	if !errors.As(err, &netErr) {
		t.Fatalf("error %v does not carry the network failure", err)
	}
}

// A clock a little off between Authentik and the daemon must not reject a
// token, but the allowance is small.
func TestVerifyAllowsSmallClockSkew(t *testing.T) {
	ti := newTestIssuer(t)
	now := time.Now()
	v := ti.verifier(func() time.Time { return now })
	justExpired := ti.sign(t, "RS256", rsaKid, with(ti.claims(now), "exp", now.Add(-10*time.Second).Unix()))
	if _, err := v.Verify(context.Background(), justExpired); err != nil {
		t.Fatalf("expired 10s ago: %v, want accepted within the leeway", err)
	}
	longExpired := ti.sign(t, "RS256", rsaKid, with(ti.claims(now), "exp", now.Add(-2*time.Minute).Unix()))
	if _, err := v.Verify(context.Background(), longExpired); !errors.Is(err, oidcauth.ErrExpired) {
		t.Fatalf("expired 2m ago: got %v, want ErrExpired", err)
	}
}

func TestUnknownKidRefetchIsRateLimited(t *testing.T) {
	ti := newTestIssuer(t)
	now := time.Now()
	v := ti.verifier(func() time.Time { return now })
	if _, err := v.Verify(context.Background(), ti.sign(t, "RS256", rsaKid, ti.claims(now))); err != nil {
		t.Fatal(err)
	}
	// Rotation: the issuer starts publishing a new kid.
	rotatedKid := "rsa2"
	ti.extraKid.Store(&rotatedKid)
	rotated := ti.sign(t, "RS256", rotatedKid, ti.claims(now))
	if _, err := v.Verify(context.Background(), rotated); !errors.Is(err, oidcauth.ErrUnknownKey) {
		t.Fatalf("right after a fetch: got %v, want ErrUnknownKey (no refetch yet)", err)
	}
	if hits := ti.jwksHits.Load(); hits != 1 {
		t.Fatalf("JWKS fetched %d times, want 1: an unknown kid must not refetch at once", hits)
	}
	// A minute later the verifier may ask again, and finds the rotated key
	// without a restart.
	now = now.Add(time.Minute)
	if _, err := v.Verify(context.Background(), rotated); err != nil {
		t.Fatalf("a minute later: %v", err)
	}
	if hits := ti.jwksHits.Load(); hits != 2 {
		t.Fatalf("JWKS fetched %d times, want 2", hits)
	}
}

func TestConfigFromEnv(t *testing.T) {
	env := func(m map[string]string) func(string) string { return func(k string) string { return m[k] } }
	for _, off := range []map[string]string{nil, {oidcauth.EnvMode: "password"}} {
		if cfg, err := oidcauth.ConfigFromEnv(env(off)); cfg != nil || err != nil {
			t.Fatalf("%v: got %v %v, want password mode (nil, nil)", off, cfg, err)
		}
	}
	cfg, err := oidcauth.ConfigFromEnv(env(map[string]string{
		oidcauth.EnvMode: "oidc", oidcauth.EnvIssuer: "https://auth.example/application/o/ao/",
		oidcauth.EnvAudiences: "ao-client, secondary-client", oidcauth.EnvRequiredGroup: "ao-users", oidcauth.EnvTrustedProxies: "172.21.0.0/16",
	}))
	if err != nil {
		t.Fatal(err)
	}
	if cfg.ClientID != "ao-client" || len(cfg.Audiences) != 2 || cfg.RequiredGroup != "ao-users" || len(cfg.Issuers) != 1 {
		t.Fatalf("unexpected config %+v", cfg)
	}
	v := oidcauth.New(*cfg)
	if !v.TrustedProxy(net.ParseIP("172.21.0.5")) || v.TrustedProxy(net.ParseIP("10.0.0.1")) {
		t.Fatal("trusted proxy check")
	}
	if v.Issuer() != "https://auth.example/application/o/ao/" || v.ClientID() != "ao-client" {
		t.Fatalf("advertised sign-in: issuer %q client %q", v.Issuer(), v.ClientID())
	}
	for _, bad := range []map[string]string{
		{oidcauth.EnvMode: "magic"},
		{oidcauth.EnvMode: "oidc", oidcauth.EnvIssuer: "http://plain/", oidcauth.EnvAudiences: "a"},
		{oidcauth.EnvMode: "oidc", oidcauth.EnvIssuer: "https://ok/, http://plain/", oidcauth.EnvAudiences: "a"},
		{oidcauth.EnvMode: "oidc", oidcauth.EnvAudiences: "a"},
		{oidcauth.EnvMode: "oidc", oidcauth.EnvIssuer: "https://auth.example/"},
		{oidcauth.EnvMode: "oidc", oidcauth.EnvIssuer: "https://auth.example/", oidcauth.EnvAudiences: "a", oidcauth.EnvTrustedProxies: "nope"},
	} {
		if _, err := oidcauth.ConfigFromEnv(env(bad)); err == nil {
			t.Errorf("expected error for %v", bad)
		}
	}
}

// The deployment names two Authentik providers: the first is the one the apps
// sign in with, and its client id is what the daemon advertises.
func TestConfigFromEnvAdvertisesTheFirstIssuerAndTheClientID(t *testing.T) {
	env := map[string]string{
		oidcauth.EnvMode:      "oidc",
		oidcauth.EnvIssuer:    "https://auth.example/application/o/ao-remote/, https://auth.example/application/o/ao-secondary/",
		oidcauth.EnvAudiences: "secondary-client,ao-client",
		oidcauth.EnvClientID:  "ao-client",
	}
	cfg, err := oidcauth.ConfigFromEnv(func(k string) string { return env[k] })
	if err != nil {
		t.Fatal(err)
	}
	v := oidcauth.New(*cfg)
	if v.Issuer() != "https://auth.example/application/o/ao-remote/" || v.ClientID() != "ao-client" {
		t.Fatalf("advertised sign-in: issuer %q client %q", v.Issuer(), v.ClientID())
	}
	if len(cfg.Issuers) != 2 {
		t.Fatalf("issuers %v, want both", cfg.Issuers)
	}
}

func TestVerifyAcceptsEachConfiguredIssuer(t *testing.T) {
	apps, secondary := newTestIssuer(t), newSecondIssuer(t)
	now := time.Now()
	// Both test servers share httptest's certificate, so one client trusts both.
	v := oidcauth.New(oidcauth.Config{
		Issuers:    []string{apps.issuer + "x/", apps.issuer, secondary.issuer},
		Audiences:  []string{testAudience},
		HTTPClient: apps.srv.Client(),
		Now:        func() time.Time { return now },
	})
	for name, ti := range map[string]*testIssuer{"apps": apps, "secondary": secondary} {
		if _, err := v.Verify(context.Background(), ti.sign(t, "RS256", rsaKid, ti.claims(now))); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
	}
	// A token signed by one issuer's key but claiming the other issuer fails.
	if _, err := v.Verify(context.Background(), apps.sign(t, "RS256", rsaKid, with(apps.claims(now), "iss", secondary.issuer))); !errors.Is(err, oidcauth.ErrSignature) {
		t.Fatalf("cross-issuer token: got %v, want ErrSignature", err)
	}
	if apps.jwksHits.Load() != 1 || secondary.jwksHits.Load() != 1 {
		t.Fatalf("JWKS hits apps=%d secondary=%d", apps.jwksHits.Load(), secondary.jwksHits.Load())
	}
}

func TestLooksLikeJWT(t *testing.T) {
	for tok, want := range map[string]bool{"a.b.c": true, "pairpass": false, "a.b": false, "a.b.c.d": false, "": false} {
		if got := oidcauth.LooksLikeJWT(tok); got != want {
			t.Errorf("LooksLikeJWT(%q) = %v, want %v", tok, got, want)
		}
	}
}
