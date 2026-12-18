package nntin_test

// NNTin fork: the remote listener in OIDC mode. Every test goes through a real
// listener, as the desktop and mobile apps do.

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/access"
	"github.com/aoagents/agent-orchestrator/backend/internal/config"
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
	pairPath     = "/api/v1/remote-host/devices"
	loopback     = "127.0.0.1"
)

// One request per connection, so a test that closes connections on the server
// never meets a pooled one.
var client = &http.Client{Transport: &http.Transport{DisableKeepAlives: true}, Timeout: 10 * time.Second}

type remoteListener struct {
	m    *httpd.LANManager
	port int
	// The daemon's device tokens and one-time pairing codes (upstream v0.15.0).
	devices *mobilebridge.AccessDevices
	codes   *mobilebridge.PairingCodes
	// paired records each device the pairing route issued a token for.
	paired *pairingBridge
}

// pairingBridge stands in for the daemon's bridge behind upstream's real
// PairDevice handler. Only PairDevice is ever called.
type pairingBridge struct {
	*controllers.BridgeService
	codes []string
}

func (b *pairingBridge) PairDevice(code, _, _ string) (controllers.PairDeviceResponse, error) {
	b.codes = append(b.codes, code)
	return controllers.PairDeviceResponse{HostID: testHostID, DeviceID: "dev_test", Token: mobilebridge.DeviceTokenPrefix + "issued"}, nil
}

// startListener puts the real remote listener in front of a stand-in for the
// daemon's router: the real identity probe, upstream's real device pairing
// handler, and 200 for every other route. Device tokens and pairing codes are
// on, as in the daemon. A
// nil verifier leaves the listener in password mode. allInterfaces binds as
// `ao remote on --lan-only` does, which a test needs to arrive from an address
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
	hooks := chi.NewRouter()
	(&controllers.AutomationsController{}).RegisterHook(hooks)
	mux.Handle("/hooks/", hooks)
	paired := &pairingBridge{}
	mux.HandleFunc("POST "+pairPath, (&controllers.MobileController{Bridge: paired}).PairDevice)
	mux.HandleFunc("/", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) })

	devices, err := mobilebridge.LoadAccessDevices(filepath.Join(t.TempDir(), "devices.json"))
	if err != nil {
		t.Fatal(err)
	}
	codes := mobilebridge.NewPairingCodes(time.Now)
	m := httpd.NewMobileLAN(mux, testHostID, 0, nil, nil)
	m.UseDeviceCredentials(devices, codes)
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
	return &remoteListener{m: m, port: port, devices: devices, codes: codes, paired: paired}
}

// pair sends the pairing request a device makes with bearer, through a loopback peer.
func (l *remoteListener) pair(t *testing.T, visitor, bearer string) reply {
	t.Helper()
	req, err := http.NewRequest(http.MethodPost, "http://"+net.JoinHostPort(loopback, strconv.Itoa(l.port))+pairPath, strings.NewReader(`{"name":"phone","platform":"android"}`))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("CF-Connecting-IP", visitor)
	req.Header.Set("Authorization", "Bearer "+bearer)
	resp, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	var envelope struct {
		Code string `json:"code"`
	}
	_ = json.Unmarshal(body, &envelope)
	return reply{status: resp.StatusCode, header: resp.Header, body: body, code: envelope.Code}
}

// device registers a paired device and returns its token.
func (l *remoteListener) device(t *testing.T) (mobilebridge.AccessDevice, string) {
	t.Helper()
	device, token, err := l.devices.Issue("phone", "android", time.Now())
	if err != nil {
		t.Fatal(err)
	}
	return device, token
}

// pairingCode issues a one-time code, as `ao remote pair` does.
func (l *remoteListener) pairingCode(t *testing.T) string {
	t.Helper()
	code, _, err := l.codes.Issue()
	if err != nil {
		t.Fatal(err)
	}
	return code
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

// OIDC mode accepts a verified Authentik access token or a device token, and
// nothing else: the pairing password and the AO account token are refused
// (owner decision of 2026-11-15, built with the merge of v0.15.8).
func TestOIDCModeAcceptsVerifiedAccessTokensAndDeviceTokens(t *testing.T) {
	ti, stranger := newTestIssuer(t), newSecondIssuer(t)
	l := startListener(t, oidcauth.New(ti.config()), false)
	_, deviceToken := l.device(t)
	for i, tc := range []struct {
		name   string
		bearer string
		want   int
	}{
		{"valid access token", ti.token(t, soon()), http.StatusOK},
		{"device token", deviceToken, http.StatusOK},
		{"connection password", pairingPass, http.StatusUnauthorized},
		{"AO account token", accountToken, http.StatusUnauthorized},
		{"expired token", ti.token(t, time.Now().Add(-5*time.Minute)), http.StatusUnauthorized},
		{"not in the required group", ti.token(t, soon(), map[string]any{"groups": []string{"other"}}), http.StatusUnauthorized},
		{"issued to another client", ti.token(t, soon(), map[string]any{"aud": "other"}), http.StatusUnauthorized},
		{"signed with another provider's key", stranger.token(t, soon(), map[string]any{"iss": ti.issuer}), http.StatusUnauthorized},
		{"not a token", "abc.def.ghi", http.StatusUnauthorized},
		{"no credential", "", http.StatusUnauthorized},
		{"pairing code outside the pairing route", l.pairingCode(t), http.StatusUnauthorized},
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

// A removed device is told so, rather than to sign in, and is not counted as a guess.
func TestOIDCModeRefusesARevokedDevice(t *testing.T) {
	ti := newTestIssuer(t)
	l := startListener(t, oidcauth.New(ti.config()), false)
	device, token := l.device(t)
	if got := l.as(t, "203.0.113.1", token); got.status != http.StatusOK {
		t.Fatalf("before revoking: got %d, want 200", got.status)
	}
	if _, _, err := l.devices.Revoke(device.ID); err != nil {
		t.Fatal(err)
	}
	for range 6 {
		got := l.as(t, "203.0.113.1", token)
		if got.status != http.StatusUnauthorized || got.code != "DEVICE_REVOKED" {
			t.Fatalf("revoked device: got %d %q, want 401 DEVICE_REVOKED", got.status, got.code)
		}
	}
	if got := l.as(t, "203.0.113.1", ti.token(t, soon())); got.status != http.StatusOK {
		t.Errorf("after a revoked device's requests, a valid token from the same visitor: got %d, want 200 (not locked out)", got.status)
	}
}

// A device gets its token with a one-time code from `ao remote pair`.
// Neither the pairing password nor an Authentik sign-in can pair one: an
// Authentik token would otherwise become a credential Authentik cannot revoke.
func TestOIDCModePairsADeviceOnlyWithAPairingCode(t *testing.T) {
	ti := newTestIssuer(t)
	l := startListener(t, oidcauth.New(ti.config()), false)
	code := l.pairingCode(t)
	for i, tc := range []struct {
		name   string
		bearer string
		status int
		code   string
	}{
		{"pairing password", pairingPass, http.StatusUnauthorized, "INVALID_TOKEN"},
		{"AO account token", accountToken, http.StatusUnauthorized, "INVALID_TOKEN"},
		{"Authentik access token", ti.token(t, soon()), http.StatusForbidden, "DEVICE_PAIRING"},
	} {
		got := l.pair(t, fmt.Sprintf("203.0.113.%d", i+1), tc.bearer)
		if got.status != tc.status || got.code != tc.code {
			t.Errorf("%s: got %d %q, want %d %q", tc.name, got.status, got.code, tc.status, tc.code)
		}
	}
	if len(l.paired.codes) != 0 {
		t.Fatalf("a device was paired without a pairing code: %v", l.paired.codes)
	}
	if got := l.pair(t, "203.0.113.9", code); got.status != http.StatusOK {
		t.Fatalf("pairing code: got %d (%s), want 200", got.status, got.body)
	}
	if len(l.paired.codes) != 1 || l.paired.codes[0] != code {
		t.Errorf("pairing code: bridge saw %v, want [%s]", l.paired.codes, code)
	}
}

// The listener accepts tokens from every configured issuer.
func TestOIDCModeAcceptsEveryConfiguredIssuer(t *testing.T) {
	apps, secondary := newTestIssuer(t), newSecondIssuer(t)
	cfg := apps.config()
	cfg.Issuers = []string{apps.issuer, secondary.issuer}
	l := startListener(t, oidcauth.New(cfg), false)
	for name, ti := range map[string]*testIssuer{"apps": apps, "secondary": secondary} {
		if got := l.as(t, "", ti.token(t, soon())); got.status != http.StatusOK {
			t.Errorf("%s token: got %d, want 200", name, got.status)
		}
	}
}

// The apps read the identity probe before they hold any credential: it tells
// them which machine answered and where to sign in.
func TestOIDCModeEnforcesAgentTokenGrants(t *testing.T) {
	ti := newTestIssuer(t)
	registry, err := access.LoadRegistry(access.TokensPath(t.TempDir()))
	if err != nil {
		t.Fatal(err)
	}
	grant, err := access.NewGrant(access.LevelRead, []string{"test-project"}, time.Now().Add(time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	token, secret, err := registry.Create("test-reader", grant, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	router := httpd.NewRouterWithControl(config.Config{}, log, nil, httpd.APIDeps{Access: registry}, httpd.ControlDeps{})
	lan := httpd.NewMobileLAN(router, testHostID, 0, log, nil)
	lan.UseAgentTokens(registry)
	lan.SetOIDC(oidcauth.New(ti.config()))
	port, err := lan.StartLoopback(0)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = lan.Stop(ctx)
	})
	request := func(method, path, credential string) (int, string) {
		t.Helper()
		req, err := http.NewRequest(method, "http://"+net.JoinHostPort(loopback, strconv.Itoa(port))+path, nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer "+credential)
		res, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		body, err := io.ReadAll(res.Body)
		if err != nil {
			t.Fatal(err)
		}
		return res.StatusCode, string(body)
	}
	const whoami = "/api/v1/access/whoami"
	if code, body := request(http.MethodGet, whoami, secret); code != http.StatusOK || !strings.Contains(body, `"kind":"token"`) {
		t.Fatalf("scoped agent was not recognized: %d %s", code, body)
	}
	if code, body := request(http.MethodGet, "/api/v1/sessions", secret); code != http.StatusForbidden || !strings.Contains(body, "GRANT_REFUSED") {
		t.Fatalf("project-scoped token could list all sessions: %d %s", code, body)
	}
	if code, body := request(http.MethodGet, "/api/v1/loopback-tunnel?port=1", secret); code != http.StatusForbidden || !strings.Contains(body, "GRANT_REFUSED") {
		t.Fatalf("token reached the loopback tunnel: %d %s", code, body)
	}
	if _, revoked, err := registry.Revoke(token.ID); err != nil || !revoked {
		t.Fatalf("could not revoke test token: %v", err)
	}
	for range 6 {
		if code, body := request(http.MethodGet, whoami, secret); code != http.StatusUnauthorized || !strings.Contains(body, "AGENT_TOKEN_INVALID") {
			t.Fatalf("revoked agent token did not get AGENT_TOKEN_INVALID: %d %s", code, body)
		}
	}
	if code, body := request(http.MethodGet, whoami, ti.token(t, soon())); code != http.StatusOK {
		t.Fatalf("revoked agent token attempts prevented Authentik sign-in: %d %s", code, body)
	}
}

func TestOIDCModeRoutesAutomationHooksToTheirOwnAuthentication(t *testing.T) {
	ti := newTestIssuer(t)
	l := startListener(t, oidcauth.New(ti.config()), false)
	url := "http://" + net.JoinHostPort(loopback, strconv.Itoa(l.port)) + "/hooks/test_key"
	for _, tc := range []struct {
		method string
		status int
		code   string
	}{
		// With no automation service, the real hook handler reports that
		// hooks are unavailable. The listener must let it handle this POST.
		{http.MethodPost, http.StatusNotImplemented, "HOOKS_UNAVAILABLE"},
		{http.MethodGet, http.StatusUnauthorized, "INVALID_TOKEN"},
	} {
		t.Run(tc.method, func(t *testing.T) {
			req, err := http.NewRequest(tc.method, url, nil)
			if err != nil {
				t.Fatal(err)
			}
			res, err := client.Do(req)
			if err != nil {
				t.Fatal(err)
			}
			defer res.Body.Close()
			var body struct {
				Code string `json:"code"`
			}
			if err := json.NewDecoder(res.Body).Decode(&body); err != nil {
				t.Fatal(err)
			}
			if res.StatusCode != tc.status || body.Code != tc.code {
				t.Fatalf("got %d %s, want %d %s", res.StatusCode, body.Code, tc.status, tc.code)
			}
		})
	}
}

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
