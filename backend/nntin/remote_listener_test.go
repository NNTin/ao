package nntin_test

// NNTin fork: the remote listener in OIDC mode. Every test goes through a real
// listener, as the desktop app, the phone and aogram do.

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/httpd"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/controllers"
	"github.com/aoagents/agent-orchestrator/backend/internal/mobilebridge"
	"github.com/aoagents/agent-orchestrator/backend/internal/oidcauth"
)

const (
	testHostID   = "h_test"
	pairingPass  = "pairpass"
	accountToken = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	apiPath      = "/api/v1/sessions"
	previewPath  = "/api/v1/sessions/s1/preview/files/index.html"
	loopback     = "127.0.0.1"
)

// One request per connection, so a test that closes connections on the server
// never meets a pooled one.
var client = &http.Client{Transport: &http.Transport{DisableKeepAlives: true}, Timeout: 10 * time.Second}

type remoteListener struct {
	m    *httpd.LANManager
	port int
}

// startListener puts the real remote listener in front of a stand-in for the
// daemon's router: the real identity probe, and 200 for every other route. A
// nil verifier leaves the listener in password mode. allInterfaces binds as
// `ao remote-host enable` does, which a test needs to arrive from an address
// that is not loopback.
func startListener(t *testing.T, v *oidcauth.Verifier, allInterfaces bool) *remoteListener {
	t.Helper()
	var auth *controllers.IdentityAuth
	if v != nil {
		auth = &controllers.IdentityAuth{Type: "oidc", Issuer: v.Issuer(), ClientID: v.ClientID()}
	}
	identity := chi.NewRouter()
	(&controllers.IdentityController{HostID: testHostID, Auth: auth}).Register(identity)
	mux := http.NewServeMux()
	mux.Handle("/api/v1/identity", http.StripPrefix("/api/v1", identity))
	mux.HandleFunc("/", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) })

	m := httpd.NewMobileLAN(mux, testHostID, 0, nil, nil)
	m.SetPasswordHash(mobilebridge.HashPassword(pairingPass))
	m.SetAccountTokenHash(mobilebridge.HashPassword(accountToken))
	if v != nil {
		m.SetOIDC(v)
	}
	start := m.StartLoopback
	if allInterfaces {
		start = m.Start
	}
	port, err := start(0)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = m.Stop(ctx)
	})
	return &remoteListener{m: m, port: port}
}

type reply struct {
	status int
	header http.Header
	body   []byte
	// code is the API error code, when the body is an error envelope.
	code string
}

func (l *remoteListener) get(t *testing.T, host, path string, header map[string]string) reply {
	t.Helper()
	req, err := http.NewRequest(http.MethodGet, "http://"+net.JoinHostPort(host, strconv.Itoa(l.port))+path, nil)
	if err != nil {
		t.Fatal(err)
	}
	for k, v := range header {
		req.Header.Set(k, v)
	}
	resp, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	var envelope struct {
		Code string `json:"code"`
	}
	_ = json.Unmarshal(body, &envelope)
	return reply{status: resp.StatusCode, header: resp.Header, body: body, code: envelope.Code}
}

// via sends an API request that reaches the listener from peer on behalf of
// visitor, the address a reverse proxy reports in CF-Connecting-IP. An empty
// bearer sends no credential.
func (l *remoteListener) via(t *testing.T, peer, visitor, bearer string) reply {
	t.Helper()
	header := map[string]string{}
	if visitor != "" {
		header["CF-Connecting-IP"] = visitor
	}
	if bearer != "" {
		header["Authorization"] = "Bearer " + bearer
	}
	return l.get(t, peer, apiPath, header)
}

// as sends an API request for visitor through a loopback peer, the way
// cloudflared reaches the listener.
func (l *remoteListener) as(t *testing.T, visitor, bearer string) reply {
	t.Helper()
	return l.via(t, loopback, visitor, bearer)
}

// rawConn is one kept-alive connection, to observe when the listener closes it.
type rawConn struct {
	conn net.Conn
	r    *bufio.Reader
}

// open dials the listener and authenticates a first request on the connection.
func (l *remoteListener) open(t *testing.T, bearer string) *rawConn {
	t.Helper()
	conn, err := net.Dial("tcp", net.JoinHostPort(loopback, strconv.Itoa(l.port)))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	c := &rawConn{conn: conn, r: bufio.NewReader(conn)}
	if status := c.request(t, bearer); status != http.StatusOK {
		t.Fatalf("first request on a new connection: got %d, want 200", status)
	}
	return c
}

func (c *rawConn) request(t *testing.T, bearer string) int {
	t.Helper()
	_ = c.conn.SetDeadline(time.Now().Add(10 * time.Second))
	if _, err := fmt.Fprintf(c.conn, "GET %s HTTP/1.1\r\nHost: ao.test\r\nAuthorization: Bearer %s\r\n\r\n", apiPath, bearer); err != nil {
		t.Fatalf("write request: %v", err)
	}
	resp, err := http.ReadResponse(c.r, nil)
	if err != nil {
		t.Fatalf("read response: %v", err)
	}
	_, _ = io.Copy(io.Discard, resp.Body)
	_ = resp.Body.Close()
	return resp.StatusCode
}

// closedWithin reports whether the listener closes the connection within d.
func (c *rawConn) closedWithin(d time.Duration) bool {
	_ = c.conn.SetReadDeadline(time.Now().Add(d))
	_, err := c.r.ReadByte()
	var netErr net.Error
	return err != nil && (!errors.As(err, &netErr) || !netErr.Timeout())
}

func soon() time.Time { return time.Now().Add(5 * time.Minute) }

func TestOIDCModeAcceptsOnlyVerifiedAccessTokens(t *testing.T) {
	ti, stranger := newTestIssuer(t), newSecondIssuer(t)
	l := startListener(t, oidcauth.New(ti.config()), false)
	for i, tc := range []struct {
		name   string
		bearer string
		want   int
	}{
		{"valid access token", ti.token(t, soon()), http.StatusOK},
		{"connection password", pairingPass, http.StatusUnauthorized},
		{"AO account token", accountToken, http.StatusUnauthorized},
		{"expired token", ti.token(t, time.Now().Add(-5*time.Minute)), http.StatusUnauthorized},
		{"not in the required group", ti.token(t, soon(), map[string]any{"groups": []string{"other"}}), http.StatusUnauthorized},
		{"issued to another client", ti.token(t, soon(), map[string]any{"aud": "other"}), http.StatusUnauthorized},
		{"signed with another provider's key", stranger.token(t, soon(), map[string]any{"iss": ti.issuer}), http.StatusUnauthorized},
		{"not a token", "abc.def.ghi", http.StatusUnauthorized},
		{"no credential", "", http.StatusUnauthorized},
	} {
		// One visitor per case: five failures from one address lock it out.
		got := l.as(t, fmt.Sprintf("203.0.113.%d", i+1), tc.bearer)
		if got.status != tc.want {
			t.Errorf("%s: got %d, want %d", tc.name, got.status, tc.want)
			continue
		}
		if tc.want != http.StatusUnauthorized {
			continue
		}
		if got.code != "INVALID_TOKEN" {
			t.Errorf("%s: error code %q, want INVALID_TOKEN", tc.name, got.code)
		}
		if challenge := got.header.Get("WWW-Authenticate"); !strings.Contains(challenge, "invalid_token") {
			t.Errorf("%s: WWW-Authenticate %q, want a Bearer invalid_token challenge", tc.name, challenge)
		}
	}
}

// aogram signs in with its own Authentik provider (a service account), so the
// listener accepts tokens from every configured issuer.
func TestOIDCModeAcceptsEveryConfiguredIssuer(t *testing.T) {
	apps, aogram := newTestIssuer(t), newSecondIssuer(t)
	cfg := apps.config()
	cfg.Issuers = []string{apps.issuer, aogram.issuer}
	l := startListener(t, oidcauth.New(cfg), false)
	for name, ti := range map[string]*testIssuer{"apps": apps, "aogram": aogram} {
		if got := l.as(t, "", ti.token(t, soon())); got.status != http.StatusOK {
			t.Errorf("%s token: got %d, want 200", name, got.status)
		}
	}
}

// The apps read the identity probe before they hold any credential: it tells
// them which machine answered and where to sign in.
func TestIdentityProbeIsPublicAndAdvertisesTheSignIn(t *testing.T) {
	ti := newTestIssuer(t)
	l := startListener(t, oidcauth.New(ti.config()), false)
	// Even a locked-out visitor can still probe.
	for range 5 {
		l.as(t, "", "bad.token.here")
	}
	if got := l.as(t, "", ti.token(t, soon())); got.status != http.StatusTooManyRequests {
		t.Fatalf("after 5 bad tokens: got %d, want 429", got.status)
	}
	got := l.get(t, loopback, "/api/v1/identity", nil)
	if got.status != http.StatusOK {
		t.Fatalf("identity probe: got %d, want 200", got.status)
	}
	var body struct {
		HostID     string `json:"hostId"`
		APIVersion int    `json:"apiVersion"`
		Auth       *struct {
			Type     string `json:"type"`
			Issuer   string `json:"issuer"`
			ClientID string `json:"clientId"`
		} `json:"auth"`
	}
	if err := json.Unmarshal(got.body, &body); err != nil {
		t.Fatalf("identity body %s: %v", got.body, err)
	}
	if body.HostID != testHostID || body.APIVersion != controllers.MobileAPIVersion {
		t.Fatalf("identity %s", got.body)
	}
	if body.Auth == nil || body.Auth.Type != "oidc" || body.Auth.Issuer != ti.issuer || body.Auth.ClientID != testAudience {
		t.Fatalf("advertised sign-in %s, want oidc with issuer %s and client %s", got.body, ti.issuer, testAudience)
	}
}

func TestLockoutCountsInvalidTokensPerVisitor(t *testing.T) {
	ti := newTestIssuer(t)
	l := startListener(t, oidcauth.New(ti.config()), false)
	const attacker, owner, idle = "203.0.113.7", "198.51.100.4", "192.0.2.9"
	for range 5 {
		l.as(t, attacker, "bad.token.here")
	}
	got := l.as(t, attacker, ti.token(t, soon()))
	if got.status != http.StatusTooManyRequests || got.code != "LOCKED_OUT" {
		t.Fatalf("attacker after 5 bad tokens: got %d %s, want 429 LOCKED_OUT", got.status, got.code)
	}
	if got := l.as(t, owner, ti.token(t, soon())); got.status != http.StatusOK {
		t.Fatalf("another visitor: got %d, want 200", got.status)
	}
	// A request without a token is not a guess. The apps send none while a
	// token renews, and must not lock themselves out doing so.
	for range 10 {
		l.as(t, idle, "")
	}
	if got := l.as(t, idle, ti.token(t, soon())); got.status != http.StatusOK {
		t.Fatalf("after 10 requests without a token: got %d, want 200", got.status)
	}
}

// Behind Traefik every request arrives from Traefik's address. The lockout
// counts the visitor Cloudflare reports only when that peer is listed in
// AO_TRUSTED_PROXIES; from anyone else the header would let an attacker choose
// whom to lock out.
func TestLockoutTrustsTheForwardedAddressOnlyFromTrustedProxies(t *testing.T) {
	peer := nonLoopbackIPv4(t)
	ti := newTestIssuer(t)
	const attacker, owner = "203.0.113.7", "198.51.100.4"
	lockOut := func(l *remoteListener) {
		for range 5 {
			l.via(t, peer.String(), attacker, "bad.token.here")
		}
	}

	t.Run("trusted proxy", func(t *testing.T) {
		cfg := ti.config()
		cfg.TrustedProxies = []*net.IPNet{{IP: peer, Mask: net.CIDRMask(32, 32)}}
		l := startListener(t, oidcauth.New(cfg), true)
		lockOut(l)
		if got := l.via(t, peer.String(), attacker, ti.token(t, soon())); got.status != http.StatusTooManyRequests {
			t.Fatalf("attacker: got %d, want 429", got.status)
		}
		if got := l.via(t, peer.String(), owner, ti.token(t, soon())); got.status != http.StatusOK {
			t.Fatalf("owner behind the same proxy: got %d, want 200", got.status)
		}
	})

	t.Run("untrusted peer", func(t *testing.T) {
		l := startListener(t, oidcauth.New(ti.config()), true)
		lockOut(l)
		// The header is ignored, so the failures count against the peer itself.
		if got := l.via(t, peer.String(), owner, ti.token(t, soon())); got.status != http.StatusTooManyRequests {
			t.Fatalf("same peer naming another visitor: got %d, want 429", got.status)
		}
	})
}

// nonLoopbackIPv4 returns one of this machine's own addresses. A connection to
// it arrives from that same address, which stands in for a reverse proxy.
func nonLoopbackIPv4(t *testing.T) net.IP {
	t.Helper()
	addrs, err := net.InterfaceAddrs()
	if err != nil {
		t.Skipf("no interface addresses: %v", err)
	}
	for _, addr := range addrs {
		ipNet, ok := addr.(*net.IPNet)
		if !ok {
			continue
		}
		if ip := ipNet.IP.To4(); ip != nil && !ip.IsLoopback() && !ip.IsLinkLocalUnicast() {
			return ip
		}
	}
	t.Skip("this machine has no IPv4 address besides loopback")
	return nil
}

// A stream opened with a token outlives the token unless the listener ends it:
// terminals and event streams stay connected for hours.
func TestConnectionClosesWhenItsTokenExpires(t *testing.T) {
	if testing.Short() {
		t.Skip("waits for the listener's 15-second expiry sweep")
	}
	ti := newTestIssuer(t)
	l := startListener(t, oidcauth.New(ti.config()), false)
	lasting := ti.token(t, time.Now().Add(10*time.Minute))
	expiring := l.open(t, ti.token(t, time.Now().Add(2*time.Second)))
	control := l.open(t, lasting)

	if !expiring.closedWithin(40 * time.Second) {
		t.Fatal("connection still open after its token expired")
	}
	// The sweep closes expired connections only.
	if status := control.request(t, lasting); status != http.StatusOK {
		t.Fatalf("connection with a valid token: got %d, want 200", status)
	}
}

func TestSwitchingModeClosesConnectionsAndRestoresPasswordMode(t *testing.T) {
	ti := newTestIssuer(t)
	v := oidcauth.New(ti.config())
	l := startListener(t, v, false)
	token := ti.token(t, soon())
	if l.m.OIDC() != v {
		t.Fatal("OIDC verifier not set")
	}
	conn := l.open(t, token)

	l.m.SetOIDC(nil)
	if l.m.OIDC() != nil {
		t.Fatal("OIDC verifier still set")
	}
	if !conn.closedWithin(5 * time.Second) {
		t.Fatal("a connection authenticated in OIDC mode survived the switch to password mode")
	}
	if got := l.as(t, "203.0.113.1", pairingPass); got.status != http.StatusOK {
		t.Fatalf("password in password mode: got %d, want 200", got.status)
	}
	if got := l.as(t, "203.0.113.2", token); got.status != http.StatusUnauthorized || got.code != "BAD_PASSWORD" {
		t.Fatalf("access token in password mode: got %d %s, want 401 BAD_PASSWORD", got.status, got.code)
	}

	l.m.SetOIDC(v)
	if got := l.as(t, "203.0.113.3", pairingPass); got.status != http.StatusUnauthorized || got.code != "INVALID_TOKEN" {
		t.Fatalf("password back in OIDC mode: got %d %s, want 401 INVALID_TOKEN", got.status, got.code)
	}
	if got := l.as(t, "203.0.113.4", token); got.status != http.StatusOK {
		t.Fatalf("access token back in OIDC mode: got %d, want 200", got.status)
	}
}

// Without AO_REMOTE_AUTH the fork behaves as upstream does.
func TestPasswordModeIsUnchangedWithoutOIDC(t *testing.T) {
	ti := newTestIssuer(t)
	l := startListener(t, nil, false)
	if got := l.as(t, "203.0.113.1", pairingPass); got.status != http.StatusOK {
		t.Fatalf("connection password: got %d, want 200", got.status)
	}
	if got := l.as(t, "203.0.113.2", accountToken); got.status != http.StatusOK {
		t.Fatalf("account token: got %d, want 200", got.status)
	}
	if got := l.as(t, "203.0.113.3", ti.token(t, soon())); got.status != http.StatusUnauthorized || got.code != "BAD_PASSWORD" {
		t.Fatalf("access token: got %d %s, want 401 BAD_PASSWORD", got.status, got.code)
	}
	var identity map[string]any
	if err := json.Unmarshal(l.get(t, loopback, "/api/v1/identity", nil).body, &identity); err != nil {
		t.Fatal(err)
	}
	if _, advertised := identity["auth"]; advertised || identity["hostId"] != testHostID {
		t.Fatalf("identity in password mode: %v, want the host id and no auth", identity)
	}
}

// A preview page's images, styles and scripts are fetched by a WebView that
// cannot send the Authorization header. The path-scoped cookie carries the
// access token for them, and stops working when the token expires.
func TestPreviewCookieCarriesTheAccessToken(t *testing.T) {
	ti := newTestIssuer(t)
	l := startListener(t, oidcauth.New(ti.config()), false)
	token := ti.token(t, soon())

	page := l.get(t, loopback, previewPath, map[string]string{"Authorization": "Bearer " + token})
	if page.status != http.StatusOK {
		t.Fatalf("preview page: got %d, want 200", page.status)
	}
	var cookie *http.Cookie
	for _, c := range (&http.Response{Header: page.header}).Cookies() {
		if c.Name == "ao_conn" {
			cookie = c
		}
	}
	if cookie == nil {
		t.Fatalf("no ao_conn cookie in %v", page.header.Values("Set-Cookie"))
	}
	if cookie.Value != token || cookie.Path != "/api/v1/sessions/s1/preview/files/" || !cookie.HttpOnly {
		t.Fatalf("cookie %+v, want the access token scoped to this session's preview files, HttpOnly", cookie)
	}

	withCookie := func(value string) map[string]string { return map[string]string{"Cookie": "ao_conn=" + value} }
	if got := l.get(t, loopback, "/api/v1/sessions/s1/preview/files/app.js", withCookie(token)); got.status != http.StatusOK {
		t.Fatalf("subresource with the cookie: got %d, want 200", got.status)
	}
	if got := l.get(t, loopback, apiPath, withCookie(token)); got.status != http.StatusUnauthorized {
		t.Fatalf("API route with only the cookie: got %d, want 401", got.status)
	}
	expired := ti.token(t, time.Now().Add(-5*time.Minute))
	if got := l.get(t, loopback, previewPath, withCookie(expired)); got.status != http.StatusUnauthorized {
		t.Fatalf("subresource with an expired token in the cookie: got %d, want 401", got.status)
	}
}
