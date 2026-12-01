package nntin_test

import (
	"crypto"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"maps"
	"math/big"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/oidcauth"
)

// Names the fixtures share with the tests.
const (
	testAudience = "ao-client"
	testGroup    = "ao-users"
	rsaKid       = "rsa1"
	ecKid        = "ec1"
)

// signingKeys are generated once per test binary: a 2048-bit RSA key takes
// long enough under -race that one per test would dominate the run. Two RSA
// keys exist so two issuers can hold different keys.
var signingKeys = sync.OnceValue(func() (keys struct {
	rsa [2]*rsa.PrivateKey
	ec  *ecdsa.PrivateKey
}) {
	for i := range keys.rsa {
		key, err := rsa.GenerateKey(rand.Reader, 2048)
		if err != nil {
			panic(err)
		}
		keys.rsa[i] = key
	}
	ec, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		panic(err)
	}
	keys.ec = ec
	return keys
})

// testIssuer stands in for one Authentik OIDC provider: discovery, a JWKS with
// an RSA and an EC key, and a signer for access tokens.
type testIssuer struct {
	srv      *httptest.Server
	issuer   string
	rsaKey   *rsa.PrivateKey
	ecKey    *ecdsa.PrivateKey
	jwksHits atomic.Int32
	// extraKid, when set, makes the JWKS also publish the RSA key under that
	// key id, as a provider does after rotating its signing key.
	extraKid atomic.Pointer[string]
	// offCurveEC makes the JWKS publish EC coordinates that are not a point on
	// P-256, which a verifier must not accept as a key.
	offCurveEC atomic.Bool
}

// newTestIssuer starts a provider that signs with the first RSA key.
func newTestIssuer(t *testing.T) *testIssuer { return newTestIssuerWithKey(t, 0) }

// newSecondIssuer starts a provider with a different RSA key, like the
// separate Authentik provider aogram's service account signs in to.
func newSecondIssuer(t *testing.T) *testIssuer { return newTestIssuerWithKey(t, 1) }

func newTestIssuerWithKey(t *testing.T, key int) *testIssuer {
	t.Helper()
	keys := signingKeys()
	ti := &testIssuer{rsaKey: keys.rsa[key], ecKey: keys.ec}
	mux := http.NewServeMux()
	ti.srv = httptest.NewTLSServer(mux)
	t.Cleanup(ti.srv.Close)
	ti.issuer = ti.srv.URL + "/application/o/ao/"
	mux.HandleFunc("/application/o/ao/.well-known/openid-configuration", func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]string{"issuer": ti.issuer, "jwks_uri": ti.srv.URL + "/application/o/ao/jwks/"})
	})
	mux.HandleFunc("/application/o/ao/jwks/", func(w http.ResponseWriter, _ *http.Request) {
		ti.jwksHits.Add(1)
		b64 := base64.RawURLEncoding.EncodeToString
		rsaJWK := func(kid string) map[string]string {
			return map[string]string{"kty": "RSA", "kid": kid, "use": "sig", "n": b64(ti.rsaKey.N.Bytes()), "e": b64(big.NewInt(int64(ti.rsaKey.E)).Bytes())}
		}
		x, y := pad32(ti.ecKey.X.Bytes()), pad32(ti.ecKey.Y.Bytes())
		if ti.offCurveEC.Load() {
			x, y = pad32([]byte{1}), pad32([]byte{1})
		}
		keys := []map[string]string{
			rsaJWK(rsaKid),
			{"kty": "EC", "kid": ecKid, "crv": "P-256", "x": b64(x), "y": b64(y)},
		}
		if extra := ti.extraKid.Load(); extra != nil {
			keys = append(keys, rsaJWK(*extra))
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

// config is a verifier configuration that trusts this issuer.
func (ti *testIssuer) config() oidcauth.Config {
	return oidcauth.Config{
		Issuers:       []string{ti.issuer},
		Audiences:     []string{testAudience, "aogram-client"},
		ClientID:      testAudience,
		RequiredGroup: testGroup,
		HTTPClient:    ti.srv.Client(),
	}
}

// claims are the claims of a token a member of the required group gets.
func (ti *testIssuer) claims(now time.Time) map[string]any {
	return map[string]any{
		"iss": ti.issuer, "sub": "u1", "aud": testAudience, "preferred_username": "nntin",
		"exp": now.Add(10 * time.Minute).Unix(), "iat": now.Unix(), "groups": []string{testGroup},
	}
}

// sign returns a compact JWS over claims. An algorithm the issuer has no key
// for gets a junk signature, which is what an attacker could produce.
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

// token is an RS256 access token that expires at exp. Each change is applied
// to the claims before signing; a nil value removes the claim.
func (ti *testIssuer) token(t *testing.T, exp time.Time, changes ...map[string]any) string {
	t.Helper()
	claims := ti.claims(time.Now())
	claims["exp"] = exp.Unix()
	for _, change := range changes {
		for k, v := range change {
			if v == nil {
				delete(claims, k)
			} else {
				claims[k] = v
			}
		}
	}
	return ti.sign(t, "RS256", rsaKid, claims)
}

// with returns a copy of claims with one claim replaced, or removed when the
// value is nil.
func with(claims map[string]any, k string, v any) map[string]any {
	out := maps.Clone(claims)
	if v == nil {
		delete(out, k)
	} else {
		out[k] = v
	}
	return out
}
