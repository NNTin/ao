// Package oidcauth verifies OpenID Connect access tokens (JWTs) for the
// authenticated remote listener. NNTin fork: remote hosts authenticate with
// Authentik instead of the shared connection password. See
// docs/nntin/authentik-remote-auth.md.
//
// Only asymmetric signatures are accepted (RS256, ES256). Keys come from the
// issuer's JWKS, found through OIDC discovery and cached; an unknown key id
// triggers a rate-limited refetch so key rotation needs no restart.
package oidcauth

import (
	"context"
	"crypto"
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net"
	"net/http"
	"os"
	"slices"
	"strings"
	"sync"
	"time"
)

// Environment variables that configure OIDC mode.
const (
	EnvMode           = "AO_REMOTE_AUTH"         // "oidc" enables this package
	EnvIssuer         = "AO_OIDC_ISSUER"         // comma-separated; the first is advertised to the apps
	EnvAudiences      = "AO_OIDC_AUDIENCES"      // comma-separated accepted aud values (client ids)
	EnvClientID       = "AO_OIDC_CLIENT_ID"      // public client id advertised to the apps
	EnvRequiredGroup  = "AO_OIDC_REQUIRED_GROUP" // group every token must carry (empty: none)
	EnvTrustedProxies = "AO_TRUSTED_PROXIES"     // CIDRs whose CF-Connecting-IP is trusted for lockouts
)

// Config is the verifier configuration.
type Config struct {
	// Issuers are the accepted token issuers (one per Authentik provider). The
	// first is the one the apps sign in with.
	Issuers        []string
	Audiences      []string
	ClientID       string
	RequiredGroup  string
	TrustedProxies []*net.IPNet
	Leeway         time.Duration
	HTTPClient     *http.Client
	Now            func() time.Time
}

// ConfigFromEnv returns nil, nil when OIDC mode is off.
func ConfigFromEnv(getenv func(string) string) (*Config, error) {
	if getenv == nil {
		getenv = os.Getenv
	}
	mode := strings.TrimSpace(getenv(EnvMode))
	if mode == "" || mode == "password" {
		return nil, nil
	}
	if mode != "oidc" {
		return nil, fmt.Errorf("%s=%q: want oidc or password", EnvMode, mode)
	}
	cfg := &Config{
		ClientID:      strings.TrimSpace(getenv(EnvClientID)),
		RequiredGroup: strings.TrimSpace(getenv(EnvRequiredGroup)),
	}
	for _, iss := range strings.Split(getenv(EnvIssuer), ",") {
		if iss = strings.TrimSpace(iss); iss != "" {
			if !strings.HasPrefix(iss, "https://") {
				return nil, fmt.Errorf("%s must list https URLs", EnvIssuer)
			}
			cfg.Issuers = append(cfg.Issuers, iss)
		}
	}
	if len(cfg.Issuers) == 0 {
		return nil, fmt.Errorf("%s is required", EnvIssuer)
	}
	for _, aud := range strings.Split(getenv(EnvAudiences), ",") {
		if aud = strings.TrimSpace(aud); aud != "" {
			cfg.Audiences = append(cfg.Audiences, aud)
		}
	}
	for _, cidr := range strings.Split(getenv(EnvTrustedProxies), ",") {
		if cidr = strings.TrimSpace(cidr); cidr == "" {
			continue
		}
		_, n, err := net.ParseCIDR(cidr)
		if err != nil {
			return nil, fmt.Errorf("%s: %w", EnvTrustedProxies, err)
		}
		cfg.TrustedProxies = append(cfg.TrustedProxies, n)
	}
	if len(cfg.Audiences) == 0 {
		return nil, fmt.Errorf("%s is required", EnvAudiences)
	}
	if cfg.ClientID == "" {
		cfg.ClientID = cfg.Audiences[0]
	}
	return cfg, nil
}

// Claims are the verified token facts the daemon uses.
type Claims struct {
	Subject   string
	Username  string
	Groups    []string
	Audience  []string
	ExpiresAt time.Time
}

// Errors returned by Verify. They never contain the token.
var (
	ErrMalformed     = errors.New("oidc: malformed token")
	ErrAlgorithm     = errors.New("oidc: unsupported signing algorithm")
	ErrUnknownKey    = errors.New("oidc: unknown signing key")
	ErrSignature     = errors.New("oidc: invalid signature")
	ErrIssuer        = errors.New("oidc: wrong issuer")
	ErrAudience      = errors.New("oidc: wrong audience")
	ErrExpired       = errors.New("oidc: token expired or not yet valid")
	ErrGroup         = errors.New("oidc: required group missing")
	ErrNoKeysFetched = errors.New("oidc: no signing keys available")
)

// Verifier checks access tokens against the issuers' keys.
type Verifier struct {
	cfg  Config
	sets map[string]*keySet // by issuer
}

// keySet is one issuer's cached JWKS.
type keySet struct {
	issuer      string
	mu          sync.Mutex
	jwksURI     string
	keys        map[string]crypto.PublicKey
	fetchedAt   time.Time
	lastAttempt time.Time
}

const (
	keyRefreshInterval = time.Hour
	minRefetchInterval = 30 * time.Second
	maxBodyBytes       = 1 << 20
)

// New returns a verifier. Keys are fetched lazily on first use.
func New(cfg Config) *Verifier {
	if cfg.Leeway == 0 {
		cfg.Leeway = 30 * time.Second
	}
	if cfg.HTTPClient == nil {
		cfg.HTTPClient = &http.Client{Timeout: 10 * time.Second}
	}
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	v := &Verifier{cfg: cfg, sets: map[string]*keySet{}}
	for _, iss := range cfg.Issuers {
		v.sets[iss] = &keySet{issuer: iss}
	}
	return v
}

// Issuer returns the issuer the apps sign in with.
func (v *Verifier) Issuer() string { return v.cfg.Issuers[0] }

// ClientID returns the public client id the apps sign in with.
func (v *Verifier) ClientID() string { return v.cfg.ClientID }

// TrustedProxy reports whether ip may supply the client address in CF-Connecting-IP.
func (v *Verifier) TrustedProxy(ip net.IP) bool {
	for _, n := range v.cfg.TrustedProxies {
		if n.Contains(ip) {
			return true
		}
	}
	return false
}

// LooksLikeJWT reports whether tok has the three-part compact JWS shape.
func LooksLikeJWT(tok string) bool { return strings.Count(tok, ".") == 2 }

// Verify checks signature and claims and returns the claims on success.
func (v *Verifier) Verify(ctx context.Context, token string) (*Claims, error) {
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		return nil, ErrMalformed
	}
	var header struct {
		Alg string `json:"alg"`
		Kid string `json:"kid"`
	}
	if err := decodeSegment(parts[0], &header); err != nil {
		return nil, ErrMalformed
	}
	if header.Alg != "RS256" && header.Alg != "ES256" {
		return nil, ErrAlgorithm
	}
	sig, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil {
		return nil, ErrMalformed
	}
	// The issuer picks the key set, so it is checked against the allowlist
	// before anything is fetched; the signature then covers it.
	var unverified struct {
		Iss string `json:"iss"`
	}
	if err := decodeSegment(parts[1], &unverified); err != nil {
		return nil, ErrMalformed
	}
	set, ok := v.sets[unverified.Iss]
	if !ok {
		return nil, ErrIssuer
	}
	key, err := v.key(ctx, set, header.Kid)
	if err != nil {
		return nil, err
	}
	digest := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
	switch k := key.(type) {
	case *rsa.PublicKey:
		if header.Alg != "RS256" || rsa.VerifyPKCS1v15(k, crypto.SHA256, digest[:], sig) != nil {
			return nil, ErrSignature
		}
	case *ecdsa.PublicKey:
		if header.Alg != "ES256" || k.Curve != elliptic.P256() || len(sig) != 64 {
			return nil, ErrSignature
		}
		r, s := new(big.Int).SetBytes(sig[:32]), new(big.Int).SetBytes(sig[32:])
		if !ecdsa.Verify(k, digest[:], r, s) {
			return nil, ErrSignature
		}
	default:
		return nil, ErrAlgorithm
	}

	var raw struct {
		Iss      string          `json:"iss"`
		Sub      string          `json:"sub"`
		Aud      json.RawMessage `json:"aud"`
		Exp      *float64        `json:"exp"`
		Nbf      *float64        `json:"nbf"`
		Iat      *float64        `json:"iat"`
		Groups   []string        `json:"groups"`
		Username string          `json:"preferred_username"`
	}
	if err := decodeSegment(parts[1], &raw); err != nil {
		return nil, ErrMalformed
	}
	if raw.Iss != set.issuer {
		return nil, ErrIssuer
	}
	aud, err := audiences(raw.Aud)
	if err != nil {
		return nil, ErrMalformed
	}
	if !slices.ContainsFunc(aud, func(a string) bool { return slices.Contains(v.cfg.Audiences, a) }) {
		return nil, ErrAudience
	}
	now := v.cfg.Now()
	if raw.Exp == nil {
		return nil, ErrExpired
	}
	exp := time.Unix(int64(*raw.Exp), 0)
	if now.After(exp.Add(v.cfg.Leeway)) {
		return nil, ErrExpired
	}
	if raw.Nbf != nil && now.Add(v.cfg.Leeway).Before(time.Unix(int64(*raw.Nbf), 0)) {
		return nil, ErrExpired
	}
	if raw.Iat != nil && now.Add(v.cfg.Leeway).Before(time.Unix(int64(*raw.Iat), 0)) {
		return nil, ErrExpired
	}
	if v.cfg.RequiredGroup != "" && !slices.Contains(raw.Groups, v.cfg.RequiredGroup) {
		return nil, ErrGroup
	}
	return &Claims{Subject: raw.Sub, Username: raw.Username, Groups: raw.Groups, Audience: aud, ExpiresAt: exp}, nil
}

func audiences(raw json.RawMessage) ([]string, error) {
	if len(raw) == 0 {
		return nil, nil
	}
	var one string
	if err := json.Unmarshal(raw, &one); err == nil {
		return []string{one}, nil
	}
	var many []string
	if err := json.Unmarshal(raw, &many); err != nil {
		return nil, err
	}
	return many, nil
}

func decodeSegment(seg string, out any) error {
	b, err := base64.RawURLEncoding.DecodeString(seg)
	if err != nil {
		return err
	}
	return json.Unmarshal(b, out)
}

// key returns the public key for kid, fetching the JWKS when it is stale or
// the key is unknown (at most once per minRefetchInterval).
func (v *Verifier) key(ctx context.Context, set *keySet, kid string) (crypto.PublicKey, error) {
	set.mu.Lock()
	defer set.mu.Unlock()
	now := v.cfg.Now()
	if k, ok := set.keys[kid]; ok && now.Sub(set.fetchedAt) < keyRefreshInterval {
		return k, nil
	}
	if set.keys == nil || now.Sub(set.lastAttempt) >= minRefetchInterval {
		set.lastAttempt = now
		if err := v.fetchKeys(ctx, set); err != nil && set.keys == nil {
			return nil, fmt.Errorf("%w: %v", ErrNoKeysFetched, err)
		}
	}
	if k, ok := set.keys[kid]; ok {
		return k, nil
	}
	// A token without kid is accepted only when the issuer publishes one key.
	if kid == "" && len(set.keys) == 1 {
		for _, k := range set.keys {
			return k, nil
		}
	}
	return nil, ErrUnknownKey
}

func (v *Verifier) fetchKeys(ctx context.Context, set *keySet) error {
	if set.jwksURI == "" {
		var disc struct {
			Issuer  string `json:"issuer"`
			JWKSURI string `json:"jwks_uri"`
		}
		if err := v.getJSON(ctx, strings.TrimSuffix(set.issuer, "/")+"/.well-known/openid-configuration", &disc); err != nil {
			return fmt.Errorf("discovery: %w", err)
		}
		if disc.Issuer != set.issuer {
			return fmt.Errorf("discovery issuer %q does not match configured issuer", disc.Issuer)
		}
		if !strings.HasPrefix(disc.JWKSURI, "https://") {
			return errors.New("discovery jwks_uri is not https")
		}
		set.jwksURI = disc.JWKSURI
	}
	var jwks struct {
		Keys []jwk `json:"keys"`
	}
	if err := v.getJSON(ctx, set.jwksURI, &jwks); err != nil {
		return fmt.Errorf("jwks: %w", err)
	}
	keys := map[string]crypto.PublicKey{}
	for _, k := range jwks.Keys {
		if k.Use != "" && k.Use != "sig" {
			continue
		}
		if pub, err := k.publicKey(); err == nil {
			keys[k.Kid] = pub
		}
	}
	if len(keys) == 0 {
		return errors.New("jwks has no usable signing keys")
	}
	set.keys = keys
	set.fetchedAt = v.cfg.Now()
	return nil
}

func (v *Verifier) getJSON(ctx context.Context, url string, out any) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return err
	}
	req.Header.Set("Accept", "application/json")
	resp, err := v.cfg.HTTPClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("GET %s: %s", url, resp.Status)
	}
	return json.NewDecoder(io.LimitReader(resp.Body, maxBodyBytes)).Decode(out)
}

type jwk struct {
	Kty string `json:"kty"`
	Kid string `json:"kid"`
	Use string `json:"use"`
	N   string `json:"n"`
	E   string `json:"e"`
	Crv string `json:"crv"`
	X   string `json:"x"`
	Y   string `json:"y"`
}

func (k jwk) publicKey() (crypto.PublicKey, error) {
	switch k.Kty {
	case "RSA":
		n, err := base64.RawURLEncoding.DecodeString(k.N)
		if err != nil {
			return nil, err
		}
		e, err := base64.RawURLEncoding.DecodeString(k.E)
		if err != nil {
			return nil, err
		}
		pub := &rsa.PublicKey{N: new(big.Int).SetBytes(n), E: int(new(big.Int).SetBytes(e).Int64())}
		if pub.N.BitLen() < 2048 {
			return nil, errors.New("rsa key shorter than 2048 bits")
		}
		return pub, nil
	case "EC":
		if k.Crv != "P-256" {
			return nil, errors.New("unsupported curve")
		}
		x, err := base64.RawURLEncoding.DecodeString(k.X)
		if err != nil {
			return nil, err
		}
		y, err := base64.RawURLEncoding.DecodeString(k.Y)
		if err != nil {
			return nil, err
		}
		if len(x) != 32 || len(y) != 32 {
			return nil, errors.New("invalid P-256 coordinates")
		}
		// crypto/ecdh rejects points that are not on the curve.
		if _, err := ecdh.P256().NewPublicKey(append(append([]byte{4}, x...), y...)); err != nil {
			return nil, err
		}
		return &ecdsa.PublicKey{Curve: elliptic.P256(), X: new(big.Int).SetBytes(x), Y: new(big.Int).SetBytes(y)}, nil
	}
	return nil, errors.New("unsupported key type")
}
