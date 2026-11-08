package httpd

// NNTin fork: the remote listener in OIDC mode.

import (
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/mobilebridge"
	"github.com/aoagents/agent-orchestrator/backend/internal/oidcauth"
)

type oidcFixture struct {
	key      *rsa.PrivateKey
	issuer   string
	verifier *oidcauth.Verifier
}

func newOIDCFixture(t *testing.T, trusted ...string) *oidcFixture {
	t.Helper()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	f := &oidcFixture{key: key}
	mux := http.NewServeMux()
	srv := httptest.NewTLSServer(mux)
	t.Cleanup(srv.Close)
	f.issuer = srv.URL + "/application/o/ao/"
	mux.HandleFunc("/application/o/ao/.well-known/openid-configuration", func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]string{"issuer": f.issuer, "jwks_uri": srv.URL + "/jwks"})
	})
	mux.HandleFunc("/jwks", func(w http.ResponseWriter, _ *http.Request) {
		b64 := base64.RawURLEncoding.EncodeToString
		_ = json.NewEncoder(w).Encode(map[string]any{"keys": []map[string]string{
			{"kty": "RSA", "kid": "k1", "n": b64(key.N.Bytes()), "e": b64(big.NewInt(int64(key.E)).Bytes())},
		}})
	})
	var proxies []*net.IPNet
	for _, cidr := range trusted {
		_, n, err := net.ParseCIDR(cidr)
		if err != nil {
			t.Fatal(err)
		}
		proxies = append(proxies, n)
	}
	f.verifier = oidcauth.New(oidcauth.Config{
		Issuers: []string{f.issuer}, Audiences: []string{"ao-client"}, RequiredGroup: "ao-users",
		TrustedProxies: proxies, HTTPClient: srv.Client(),
	})
	return f
}

func (f *oidcFixture) token(t *testing.T, exp time.Time) string {
	t.Helper()
	enc := func(v any) string {
		b, _ := json.Marshal(v)
		return base64.RawURLEncoding.EncodeToString(b)
	}
	in := enc(map[string]string{"alg": "RS256", "kid": "k1"}) + "." + enc(map[string]any{
		"iss": f.issuer, "aud": "ao-client", "sub": "u1", "exp": exp.Unix(), "groups": []string{"ao-users"},
	})
	d := sha256.Sum256([]byte(in))
	sig, err := rsa.SignPKCS1v15(rand.Reader, f.key, crypto.SHA256, d[:])
	if err != nil {
		t.Fatal(err)
	}
	return in + "." + base64.RawURLEncoding.EncodeToString(sig)
}

func oidcAuthUnderTest(f *oidcFixture, pw string) (http.Handler, *lockout) {
	st := &authState{}
	st.setHash(mobilebridge.HashPassword(pw))
	st.oidc.Store(f.verifier)
	lock := newLockout(time.Now)
	ok := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) })
	return authMiddleware(st, lock, nil)(ok), lock
}

func TestOIDCModeAcceptsValidTokenOnly(t *testing.T) {
	f := newOIDCFixture(t)
	h, _ := oidcAuthUnderTest(f, "pairpass")
	for _, tc := range []struct {
		name string
		auth string
		want int
	}{
		{"valid token", "Bearer " + f.token(t, time.Now().Add(5*time.Minute)), http.StatusOK},
		{"connection password refused", "Bearer pairpass", http.StatusUnauthorized},
		{"expired token", "Bearer " + f.token(t, time.Now().Add(-5*time.Minute)), http.StatusUnauthorized},
		{"no credential", "", http.StatusUnauthorized},
	} {
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req(tc.auth))
		if rec.Code != tc.want {
			t.Errorf("%s: got %d, want %d", tc.name, rec.Code, tc.want)
		}
		if tc.want == http.StatusUnauthorized && rec.Header().Get("WWW-Authenticate") == "" {
			t.Errorf("%s: missing WWW-Authenticate", tc.name)
		}
	}
}

func TestOIDCModeIdentityProbeStaysOpen(t *testing.T) {
	f := newOIDCFixture(t)
	h, _ := oidcAuthUnderTest(f, "pairpass")
	r := httptest.NewRequest(http.MethodGet, identityProbePath, nil)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, r)
	if rec.Code != http.StatusOK {
		t.Fatalf("identity probe: got %d", rec.Code)
	}
}

func TestOIDCModeLockoutCountsVisitorsBehindTrustedProxy(t *testing.T) {
	f := newOIDCFixture(t, "172.21.0.0/16")
	h, _ := oidcAuthUnderTest(f, "pairpass")
	viaProxy := func(visitor, auth string) int {
		r := reqFrom("172.21.0.9:443", auth)
		r.Header.Set("CF-Connecting-IP", visitor)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, r)
		return rec.Code
	}
	for range 5 {
		viaProxy("203.0.113.7", "Bearer bad.token.here")
	}
	if got := viaProxy("203.0.113.7", "Bearer "+f.token(t, time.Now().Add(time.Minute))); got != http.StatusTooManyRequests {
		t.Fatalf("attacker after 5 failures: got %d, want 429", got)
	}
	// The owner, a different visitor behind the same proxy, is not locked out.
	if got := viaProxy("198.51.100.4", "Bearer "+f.token(t, time.Now().Add(time.Minute))); got != http.StatusOK {
		t.Fatalf("other visitor: got %d, want 200", got)
	}
	// An untrusted peer cannot pick its lockout key with the header.
	r := reqFrom("10.9.9.9:1000", "Bearer bad.token.here")
	r.Header.Set("CF-Connecting-IP", "198.51.100.4")
	if src := clientSourceVia(r, f.verifier); src != "10.9.9.9" {
		t.Fatalf("untrusted peer source: %s", src)
	}
}

func TestOIDCModeRequestWithoutTokenDoesNotLockOut(t *testing.T) {
	f := newOIDCFixture(t)
	h, _ := oidcAuthUnderTest(f, "pairpass")
	for range 10 {
		h.ServeHTTP(httptest.NewRecorder(), req(""))
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req("Bearer "+f.token(t, time.Now().Add(time.Minute))))
	if rec.Code != http.StatusOK {
		t.Fatalf("got %d after tokenless requests, want 200", rec.Code)
	}
}

func TestLANManagerClosesConnectionsWithExpiredTokens(t *testing.T) {
	f := newOIDCFixture(t)
	m := NewMobileLAN(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	}), "h_test", 0, nil, nil)
	m.SetOIDC(f.verifier)
	if m.OIDC() != f.verifier {
		t.Fatal("OIDC verifier not set")
	}
	port, err := m.Start(0)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = m.Stop(t.Context()) })

	conn, err := net.Dial("tcp", net.JoinHostPort("127.0.0.1", itoa(port)))
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	tok := f.token(t, time.Now().Add(2*time.Second))
	if _, err := conn.Write([]byte("GET /api/v1/sessions HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer " + tok + "\r\n\r\n")); err != nil {
		t.Fatal(err)
	}
	buf := make([]byte, 512)
	_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	n, err := conn.Read(buf)
	if err != nil || string(buf[:12]) != "HTTP/1.1 200" {
		t.Fatalf("first response: %q %v", buf[:n], err)
	}
	m.mu.Lock()
	ln := m.ln
	m.mu.Unlock()
	ln.closeExpired(time.Now().Add(time.Minute))
	_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	if _, err := conn.Read(buf); err == nil {
		t.Fatal("connection still open after its token expired")
	}
}

func itoa(n int) string { return big.NewInt(int64(n)).String() }
