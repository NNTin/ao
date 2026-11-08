package oidcauth

import (
	"context"
	"crypto"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

type testIssuer struct {
	srv      *httptest.Server
	issuer   string
	rsaKey   *rsa.PrivateKey
	ecKey    *ecdsa.PrivateKey
	jwksHits atomic.Int32
	extraKid string // when set, the JWKS also publishes the RSA key under this kid
}

func newTestIssuer(t *testing.T) *testIssuer {
	t.Helper()
	ti := &testIssuer{}
	var err error
	if ti.rsaKey, err = rsa.GenerateKey(rand.Reader, 2048); err != nil {
		t.Fatal(err)
	}
	if ti.ecKey, err = ecdsa.GenerateKey(elliptic.P256(), rand.Reader); err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	ti.srv = httptest.NewTLSServer(mux)
	t.Cleanup(ti.srv.Close)
	ti.issuer = ti.srv.URL + "/application/o/ao/"
	mux.HandleFunc("/application/o/ao/.well-known/openid-configuration", func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]string{"issuer": ti.issuer, "jwks_uri": ti.srv.URL + "/application/o/ao/jwks/"})
	})
	mux.HandleFunc("/application/o/ao/jwks/", func(w http.ResponseWriter, r *http.Request) {
		ti.jwksHits.Add(1)
		b64 := base64.RawURLEncoding.EncodeToString
		keys := []map[string]string{
			{"kty": "RSA", "kid": "rsa1", "use": "sig", "n": b64(ti.rsaKey.N.Bytes()), "e": b64(big.NewInt(int64(ti.rsaKey.E)).Bytes())},
			{"kty": "EC", "kid": "ec1", "crv": "P-256", "x": b64(pad32(ti.ecKey.X.Bytes())), "y": b64(pad32(ti.ecKey.Y.Bytes()))},
		}
		if ti.extraKid != "" {
			keys = append(keys, map[string]string{"kty": "RSA", "kid": ti.extraKid, "n": b64(ti.rsaKey.N.Bytes()), "e": b64(big.NewInt(int64(ti.rsaKey.E)).Bytes())})
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"keys": keys})
	})
	return ti
}

func pad32(b []byte) []byte {
	out := make([]byte, 32)
	copy(out[32-len(b):], b)
	return out
}

func (ti *testIssuer) verifier(now func() time.Time) *Verifier {
	return New(Config{
		Issuers:       []string{ti.issuer},
		Audiences:     []string{"ao-client", "aogram-client"},
		RequiredGroup: "ao-users",
		HTTPClient:    ti.srv.Client(),
		Now:           now,
	})
}

func (ti *testIssuer) sign(t *testing.T, alg, kid string, claims map[string]any) string {
	t.Helper()
	enc := func(v any) string {
		b, err := json.Marshal(v)
		if err != nil {
			t.Fatal(err)
		}
		return base64.RawURLEncoding.EncodeToString(b)
	}
	signingInput := enc(map[string]string{"alg": alg, "kid": kid, "typ": "JWT"}) + "." + enc(claims)
	digest := sha256.Sum256([]byte(signingInput))
	var sig []byte
	switch alg {
	case "RS256":
		s, err := rsa.SignPKCS1v15(rand.Reader, ti.rsaKey, crypto.SHA256, digest[:])
		if err != nil {
			t.Fatal(err)
		}
		sig = s
	case "ES256":
		r, s, err := ecdsa.Sign(rand.Reader, ti.ecKey, digest[:])
		if err != nil {
			t.Fatal(err)
		}
		sig = append(pad32(r.Bytes()), pad32(s.Bytes())...)
	default:
		sig = []byte("x")
	}
	return signingInput + "." + base64.RawURLEncoding.EncodeToString(sig)
}

func (ti *testIssuer) claims(now time.Time) map[string]any {
	return map[string]any{
		"iss": ti.issuer, "sub": "u1", "aud": "ao-client", "preferred_username": "nntin",
		"exp": now.Add(10 * time.Minute).Unix(), "iat": now.Unix(), "groups": []string{"ao-users"},
	}
}

func TestVerifyAcceptsValidTokens(t *testing.T) {
	ti := newTestIssuer(t)
	now := time.Now()
	v := ti.verifier(func() time.Time { return now })
	for _, tc := range []struct{ alg, kid string }{{"RS256", "rsa1"}, {"ES256", "ec1"}} {
		claims, err := v.Verify(context.Background(), ti.sign(t, tc.alg, tc.kid, ti.claims(now)))
		if err != nil {
			t.Fatalf("%s: %v", tc.alg, err)
		}
		if claims.Subject != "u1" || claims.Username != "nntin" || claims.ExpiresAt.Unix() != now.Add(10*time.Minute).Unix() {
			t.Fatalf("%s: unexpected claims %+v", tc.alg, claims)
		}
	}
	// Audience given as an array, second configured audience (aogram).
	c := ti.claims(now)
	c["aud"] = []string{"something-else", "aogram-client"}
	if _, err := v.Verify(context.Background(), ti.sign(t, "RS256", "rsa1", c)); err != nil {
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
	with := func(k string, val any) map[string]any {
		c := map[string]any{}
		for key, value := range valid {
			c[key] = value
		}
		if val == nil {
			delete(c, k)
		} else {
			c[k] = val
		}
		return c
	}
	rsaTok := ti.sign(t, "RS256", "rsa1", valid)
	parts := strings.Split(rsaTok, ".")
	tampered := parts[0] + "." + base64.RawURLEncoding.EncodeToString([]byte(`{"iss":"`+ti.issuer+`","aud":"ao-client","exp":9999999999,"groups":["ao-users"],"sub":"evil"}`)) + "." + parts[2]
	cases := []struct {
		name  string
		token string
		want  error
	}{
		{"not a jwt", "abc", ErrMalformed},
		{"alg none", ti.sign(t, "none", "rsa1", valid), ErrAlgorithm},
		{"alg HS256", ti.sign(t, "HS256", "rsa1", valid), ErrAlgorithm},
		{"tampered payload", tampered, ErrSignature},
		{"RS256 header with EC key", ti.sign(t, "RS256", "ec1", valid), ErrSignature},
		{"unknown kid", ti.sign(t, "RS256", "nope", valid), ErrUnknownKey},
		{"wrong issuer", ti.sign(t, "RS256", "rsa1", with("iss", "https://evil.example/")), ErrIssuer},
		{"wrong audience", ti.sign(t, "RS256", "rsa1", with("aud", "other")), ErrAudience},
		{"no audience", ti.sign(t, "RS256", "rsa1", with("aud", nil)), ErrAudience},
		{"expired", ti.sign(t, "RS256", "rsa1", with("exp", now.Add(-time.Minute).Unix())), ErrExpired},
		{"no exp", ti.sign(t, "RS256", "rsa1", with("exp", nil)), ErrExpired},
		{"not yet valid", ti.sign(t, "RS256", "rsa1", with("nbf", now.Add(time.Hour).Unix())), ErrExpired},
		{"missing group", ti.sign(t, "RS256", "rsa1", with("groups", []string{"other"})), ErrGroup},
	}
	for _, tc := range cases {
		if _, err := v.Verify(context.Background(), tc.token); !errors.Is(err, tc.want) {
			t.Errorf("%s: got %v, want %v", tc.name, err, tc.want)
		}
	}
}

func TestUnknownKidRefetchIsRateLimited(t *testing.T) {
	ti := newTestIssuer(t)
	now := time.Now()
	v := ti.verifier(func() time.Time { return now })
	if _, err := v.Verify(context.Background(), ti.sign(t, "RS256", "rsa1", ti.claims(now))); err != nil {
		t.Fatal(err)
	}
	// Rotation: the issuer starts publishing a new kid.
	ti.extraKid = "rsa2"
	rotated := ti.sign(t, "RS256", "rsa2", ti.claims(now))
	if _, err := v.Verify(context.Background(), rotated); !errors.Is(err, ErrUnknownKey) {
		t.Fatalf("within the refetch interval: got %v, want ErrUnknownKey", err)
	}
	now = now.Add(minRefetchInterval)
	if _, err := v.Verify(context.Background(), rotated); err != nil {
		t.Fatalf("after the refetch interval: %v", err)
	}
	if hits := ti.jwksHits.Load(); hits != 2 {
		t.Fatalf("JWKS fetched %d times, want 2", hits)
	}
}

func TestConfigFromEnv(t *testing.T) {
	env := func(m map[string]string) func(string) string { return func(k string) string { return m[k] } }
	if cfg, err := ConfigFromEnv(env(nil)); cfg != nil || err != nil {
		t.Fatalf("unset mode: %v %v", cfg, err)
	}
	cfg, err := ConfigFromEnv(env(map[string]string{
		EnvMode: "oidc", EnvIssuer: "https://auth.example/application/o/ao/",
		EnvAudiences: "ao-client, aogram-client", EnvRequiredGroup: "ao-users", EnvTrustedProxies: "172.21.0.0/16",
	}))
	if err != nil {
		t.Fatal(err)
	}
	if cfg.ClientID != "ao-client" || len(cfg.Audiences) != 2 || cfg.RequiredGroup != "ao-users" || len(cfg.Issuers) != 1 {
		t.Fatalf("unexpected config %+v", cfg)
	}
	v := New(*cfg)
	if !v.TrustedProxy(net.ParseIP("172.21.0.5")) || v.TrustedProxy(net.ParseIP("10.0.0.1")) {
		t.Fatal("trusted proxy check")
	}
	for _, bad := range []map[string]string{
		{EnvMode: "magic"},
		{EnvMode: "oidc", EnvIssuer: "http://plain/", EnvAudiences: "a"},
		{EnvMode: "oidc", EnvIssuer: "https://ok/, http://plain/", EnvAudiences: "a"},
		{EnvMode: "oidc", EnvAudiences: "a"},
		{EnvMode: "oidc", EnvIssuer: "https://auth.example/"},
		{EnvMode: "oidc", EnvIssuer: "https://auth.example/", EnvAudiences: "a", EnvTrustedProxies: "nope"},
	} {
		if _, err := ConfigFromEnv(env(bad)); err == nil {
			t.Errorf("expected error for %v", bad)
		}
	}
}

func TestVerifyAcceptsEachConfiguredIssuer(t *testing.T) {
	apps, aogram := newTestIssuer(t), newTestIssuer(t)
	now := time.Now()
	client := apps.srv.Client()
	// Both test servers share httptest's certificate, so one client trusts both.
	v := New(Config{
		Issuers:    []string{apps.issuer + "x/", apps.issuer, aogram.issuer},
		Audiences:  []string{"ao-client"},
		HTTPClient: client,
		Now:        func() time.Time { return now },
	})
	for name, ti := range map[string]*testIssuer{"apps": apps, "aogram": aogram} {
		if _, err := v.Verify(context.Background(), ti.sign(t, "RS256", "rsa1", ti.claims(now))); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
	}
	// A token signed by one issuer's key but claiming the other issuer fails.
	forged := apps.claims(now)
	forged["iss"] = aogram.issuer
	if _, err := v.Verify(context.Background(), apps.sign(t, "RS256", "rsa1", forged)); !errors.Is(err, ErrSignature) {
		t.Fatalf("cross-issuer token: got %v, want ErrSignature", err)
	}
	if apps.jwksHits.Load() != 1 || aogram.jwksHits.Load() != 1 {
		t.Fatalf("JWKS hits apps=%d aogram=%d", apps.jwksHits.Load(), aogram.jwksHits.Load())
	}
}
