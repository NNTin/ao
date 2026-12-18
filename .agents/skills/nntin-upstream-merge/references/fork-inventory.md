# Fork inventory

Every path that differs from the upstream release the fork is based on, with
what the fork needs there. A merge is resolved from this map: when a file
conflicts or moves, the "Fork needs" column says what has to be true
afterwards, whatever the code looks like by then.

`scripts/check-inventory.sh` compares this file with the real diff. Keep the
row format (`| \`path\` | ... |`); a path ending in `/` covers everything below
it. Update the rows in the same change that alters fork code.

Last checked against: `v0.16.1`.

## Contents

- [A. Daemon: Authentik tokens on the remote listener](#a-daemon-authentik-tokens-on-the-remote-listener)
- [B. Desktop: Authentik sign-in](#b-desktop-authentik-sign-in)
- [C. Desktop: no AO Cloud account, no auto-update](#c-desktop-no-ao-cloud-account-no-auto-update)
- [D. Mobile: Authentik sign-in](#d-mobile-authentik-sign-in)
- [E. Mobile: own app identity and build](#e-mobile-own-app-identity-and-build)
- [F. Upstream test files adapted to fork behaviour](#f-upstream-test-files-adapted-to-fork-behaviour)
- [G. Fork-only files](#g-fork-only-files)

Kinds: **new** (fork-only file, cannot conflict), **edit** (hunks in an
upstream file), **generated** (never merged by hand), **adapted** (upstream
test changed because the fork changes what it asserts).

## A. Daemon: Authentik tokens on the remote listener

With `AO_REMOTE_AUTH=oidc` the remote listener accepts a verified Authentik
access token, paired-device token, or scoped agent token. It pairs devices
only with a one-time code.
Tests: `backend/nntin/`.

| Path | Kind | Fork needs |
| --- | --- | --- |
| `backend/internal/oidcauth/` | new | The verifier: RS256/ES256 only, issuer allowlist, audience, expiry with 30 s leeway, required group, JWKS cache with rate-limited refetch, `ConfigFromEnv`, `TrustedProxy`. Standard library only; the fork adds no Go dependency. |
| `backend/internal/httpd/auth.go` | edit | `authState.oidc`; `authenticateOIDC` beside upstream's `authenticate`, chosen in `authMiddleware` when a verifier is set. In OIDC mode: a request authenticates with a token the verifier accepts (credential kind `oidc`), a device token, a scoped agent token checked by upstream's grant gate, or on the pairing route a pairing code; the connection password and the account token are refused; a removed device answers 401 `DEVICE_REVOKED` without counting toward the lockout; unknown, revoked, or expired agent tokens answer 401 `AGENT_TOKEN_INVALID` without counting toward the lockout; other refusals answer 401 `INVALID_TOKEN` with `WWW-Authenticate: Bearer error="invalid_token"`; a request with no token does not count toward the lockout; the Authentik or agent token's expiry is recorded on the connection. The lockout's client address (`clientSourceVia`, inside upstream's `lockoutKey`) also trusts `CF-Connecting-IP` from peers in `AO_TRUSTED_PROXIES`. Without a verifier, behaviour is upstream's. |
| `backend/internal/httpd/requestscope/scope.go` | edit | `CredentialOIDC`, the kind an Authentik token authenticates as. It must not be `password` or `pairing-code`: upstream's `PairDevice` issues a device token for those. |
| `backend/internal/httpd/controllers/attention.go` | edit | Recognizes `CredentialOIDC` as a desktop credential for upstream attention reporting. |
| `backend/internal/httpd/client_time_zone_middleware.go` | edit | `trustedTimeZoneReporter` trusts `CredentialOIDC` like the other full credentials. |
| `backend/internal/httpd/lan_listener.go` | edit | `SetOIDC`/`OIDC` on `LANManager`, after upstream's `ConnectedCredentials` (switching mode closes connections and resets lockouts); `lanConn.expires`; a sweep every 15 s that closes connections whose token expired, started in `start()`. |
| `backend/internal/httpd/controllers/identity.go` | edit | The public identity probe returns `auth: {type: "oidc", issuer, clientId}` in OIDC mode and no `auth` otherwise. `IdentityAuthFromEnv` reads it from the environment: first issuer, client id. |
| `backend/internal/httpd/controllers/dto.go` | edit | `IdentityResponse.Auth` and the `IdentityAuth` type. |
| `backend/internal/httpd/api.go` | edit | One line: the identity controller is built with `Auth: controllers.IdentityAuthFromEnv()`. |
| `backend/internal/daemon/daemon.go` | edit | Right after the remote listener is created and `UseDeviceCredentials` is called: read `oidcauth.ConfigFromEnv`; an error stops the daemon (no fallback to password mode); a config calls `lan.SetOIDC`. Must run before the listener is restored or enabled. |
| `backend/internal/httpd/apispec/openapi.yaml` | generated | Carries `ControllersIdentityAuth` and `IdentityResponse.auth`. Regenerate with `npm run api`. |
| `frontend/src/api/schema.ts` | generated | Same, as TypeScript types. Regenerate with `npm run api`. |

## B. Desktop: Authentik sign-in

Adding a host with a blank password signs in with the provider the host
advertises. Tests: `frontend/src/nntin/`.

| Path | Kind | Fork needs |
| --- | --- | --- |
| `frontend/src/main/remote-oidc.ts` | new | Authorization code + PKCE in the system browser with a loopback redirect; `RemoteTokenManager` (renew 90 s before expiry, one refresh shared by concurrent callers, rotated refresh token persisted, no request to the provider when the saved token could not be decrypted). |
| `frontend/src/main/remote-oidc-seal.ts` | new | The refresh token is written to `remotes.json` encrypted when a cipher is set and in plaintext otherwise; it is decrypted only in memory; a token another keychain encrypted is kept on disk and reported as an empty `refreshToken` with `sealedRefreshToken`. No Electron import. |
| `frontend/src/main/remote-oidc-keychain.ts` | new | Supplies the cipher from Electron `safeStorage` (not the Linux fixed-key fallback) and, once the app is ready, encrypts tokens that were saved in plaintext. |
| `frontend/src/main/remote-credentials.ts` | new | `currentBearer`/`bearerFor`: an entry with `oidc` sends its access token, never its password; other entries send the password. |
| `frontend/src/main/remote-proxy.ts` | edit | Every upstream request, the mux WebSocket, and localhost tunnels send `currentBearer(entry)`, not `entry.password`. A signed-in host gets a token before the proxy starts, renewal while it runs, and renewal stops on close. |
| `frontend/src/main/remote-request.ts` | edit | `readRemoteIdentityDetails` returns the advertised sign-in with the host id; `probeRemote` takes the Bearer value to send. The remote update requests obtain their credential through `bearerFor`. |
| `frontend/src/main/remotes-main.ts` | edit | Add: a blank password skips upstream's device pairing (`pairOrReuse`), requires an advertised sign-in, signs in, and saves the refresh token in the entry; a typed secret goes through upstream's pairing unchanged. Update: before upstream's pairing branch, a signed-in host saved without a password keeps its sign-in and signs in again if its token cannot be renewed. Remove: forgets the host's tokens. Probes use `bearerFor` (`probeWithCredential`). Deps `identityAuth` and `openExternal`. |
| `frontend/src/main/remotes-store.ts` | edit | `RemoteEntry.oidc`; `applyRemoteChanges` keeps it through edits and writes no `oidc` key for password hosts. On read, upstream's `unseal` then `openRefreshToken`; on write, `sealRefreshToken` then upstream's `seal`. |
| `frontend/src/renderer/i18n/` | edit | One key in each locale file (ten as of v0.15.8, `tr.json` added upstream): `remote.authentikHint`. |

## C. Desktop: no AO Cloud account, no auto-update

Tests: `frontend/src/nntin/`.

| Path | Kind | Fork needs |
| --- | --- | --- |
| `frontend/src/shared/remote-account.ts` | new | `LOCAL_REMOTE_ACCOUNT`, the account id for hosts saved without an AO Cloud session. |
| `frontend/src/main.ts` | edit | `registerRemotesIpc` gets `requireAccount` that never throws, `getAccountId` falling back to `LOCAL_REMOTE_ACCOUNT`, and `openExternal` (upstream's `cloudRequest` stays). `configureRemoteTokens` saves a rotated refresh token to `remotes.json`. `protectRefreshTokens` turns on encryption of saved refresh tokens, after upstream's `setPasswordCipher`/`sealSavedPasswords`. `initAutoUpdates` returns at once (`FORK_DISABLES_AUTO_UPDATES`). |
| `frontend/src/renderer/components/settings/RemoteHostsSettings.tsx` | edit | No "sign in to AO Cloud" gate; hosts load once the session state is known; the password field is optional with the Authentik hint; a host is linked to (`linkAccountHost`), or deleted from, AO Cloud only with an AO Cloud session. Local removal uses upstream's shared `removeRemoteHost` helper. |
| `frontend/src/renderer/hooks/useRemoteHosts.ts` | edit | Enabled without a session; account id falls back to `LOCAL_REMOTE_ACCOUNT`; the AO Cloud host list is read only with a session. |
| `frontend/src/renderer/routes/_shell.tsx` | edit | A remote host's route is left only when remote hosts are turned off, not when the AO Cloud session is missing. |

## D. Mobile: Authentik sign-in

Connecting manually with a blank password signs in. Tests:
`packages/mobile/nntin/`.

| Path | Kind | Fork needs |
| --- | --- | --- |
| `packages/mobile/lib/oidc.ts` | new | PKCE through `expo-web-browser` with redirect `ao-nntin://auth/callback`. Discovery and token exchange use the timed request layer. The refresh token stays in SecureStore per host ID. Access tokens stay in memory and renew every 30 s when within 90 s of expiry. `initOidc` never rejects. Errors use `AoError` with `OIDC_*` codes for the upstream bare-error check. |
| `packages/mobile/lib/oidcIdentity.ts` | new | Parses the identity probe's `auth`. No native modules. |
| `packages/mobile/lib/oidcState.ts` | new | In-memory sign-in state shared by request helpers and `oidc.ts`. No native modules. |
| `packages/mobile/lib/bearer.ts` | new | `bearerHeader`: a signed-in machine sends its access token or no header at all; others send the password. |
| `packages/mobile/lib/config.ts` | edit | `authHeaders` uses `bearerHeader`; `loadConfig` awaits `initOidc` before reading storage. |
| `packages/mobile/lib/connectRuntime.ts` | edit | `probeIdentityDetails` returns the advertised sign-in using upstream's bounded request; `fetchAdvertisedEndpoints` uses `bearerHeader` in the same request wrapper. |
| `packages/mobile/lib/hosts.ts` | edit | `removeHost` calls `forgetOidc`. |
| `packages/mobile/lib/useManualConnect.ts` | edit | The connect logic for both platforms' forms (upstream v0.15.x). Blank password and an advertised sign-in (`probeIdentityDetails`): run `signInToHost`, stop if the user cancels, save the machine under its host id. A blank password is never a pairing secret, so upstream's device pairing is skipped. |
| `packages/mobile/lib/ManualConnectSheet.tsx` | edit | iOS form: the password placeholder mentions Authentik. |
| `packages/mobile/lib/ManualConnectSheet.android.tsx` | edit | Android form: the same placeholder. |
| `packages/mobile/app/_layout.tsx` | edit | The app is not ready until `initOidc` has resolved. |

## E. Mobile: own app identity and build

Tests: `packages/mobile/nntin/app-identity.test.ts`, `wiring.test.ts`.

| Path | Kind | Fork needs |
| --- | --- | --- |
| `packages/mobile/app.json` | edit | Name `AO (NNTin)`; Android package and iOS bundle id `xyz.nntin.ao`; scheme list includes `ao-nntin`; `updates` is `{ "enabled": false }`. Take upstream's other changes (version, plugins, permissions). |
| `packages/mobile/.gitignore` | edit | Ignores `/build/`. |
| `packages/mobile/scripts/nntin-build-apk.sh` | new | Docker build of a signed arm64 APK; key in `~/.config/ao-android`. |

## F. Upstream test files adapted to fork behaviour

Fork tests never go in these files. Keep each difference as small as it is now
so upstream's edits merge. Also listed in `docs/nntin/testing.md`.

| Path | Kind | Fork needs |
| --- | --- | --- |
| `frontend/src/renderer/components/settings/RemoteHostsSettings.test.tsx` | adapted | `it.skip` on "does not expose saved hosts or pairing controls before account sign-in"; the `toBeRequired()` assertion in "explains how to re-pair a saved host without an identity" replaced by a comment. |
| `packages/mobile/lib/root-stack.test.tsx` | adapted | One line: `vi.mock("./oidc", () => ({ initOidc: async () => {} }))`. |
| `packages/mobile/lib/ManualConnectSheet.test.tsx` | adapted | The `./connectRuntime` mock also returns `probeIdentityDetails` built from the test's `probeIdentity` with `auth: null`; one line `vi.mock("./oidc", …)`. |
| `frontend/src/renderer/hooks/useRemoteHosts.test.tsx` | adapted | `it.skip` on "requires AO sign-in and disconnects remote hosts on sign-out". |
| `packages/mobile/lib/settings-sheet.test.tsx` | adapted | One line: `vi.mock("./oidc", () => ({ initOidc: async () => {} }))`. |
| `backend/internal/service/session/kept_artifacts_test.go` | adapted | Backport the upstream retention test's wall-clock fix so its simulated time stays ahead of SQLite's actual archive timestamp. |

## G. Fork-only files

They cannot conflict. A merge still has to keep them working.

| Path | Kind | Fork needs |
| --- | --- | --- |
| `backend/nntin/` | new | Daemon acceptance tests. |
| `frontend/src/nntin/` | new | Desktop acceptance tests. |
| `packages/mobile/nntin/` | new | Mobile acceptance tests. |
| `.github/workflows/nntin-fork.yml` | new | CI for the three fork suites. |
| `.github/workflows/nntin-release.yml` | new | On `main`: the image `ghcr.io/nntin/ao:sha-<commit>` and the chart `oci://ghcr.io/nntin/charts/ao` `0.1.0-main.<run>` with that image's digest stamped in, which Flux in `NNTin/lair.nntin.xyz` follows. Pull requests check the chart. |
| `.github/workflows/nntin-apk.yml` | new | Manual release after CI passes. Signs the Android APK with the existing key and publishes it with a checksum to `android-v<version>-<run>`. |
| `.github/workflows/nntin-windows.yml` | new | Manual release after CI passes. Builds the unsigned Windows x64 installer from the tested revision and publishes it with a checksum to `desktop-v<version>-<commit>`. |
| `charts/ao/` | new | The Kubernetes chart: one Deployment (Recreate) with a kept home volume, the remote listener Service on 3011 only, `enableServiceLinks: false` (a Service named `ao` would set `AO_PORT`), OIDC settings from values, credentials only by Secret reference. `deploy/nntin/check-chart.sh` checks the contract. |
| `deploy/nntin/` | new | The image (`image/Dockerfile`, ported from nntin-labs `services/ao`), `fetch-release.sh` (upstream AppImage, SHA-256 checked) and `UPSTREAM_VERSION`, which must name the release the fork is based on (`scripts/check-inventory.sh` checks it). |
| `docs/nntin/` | new | Design, build and test documentation. `authentik-remote-auth.md` names the upstream release the fork is based on. |
| `.agents/skills/nntin-upstream-merge/` | new | This skill. |
| `.agents/skills/.gitignore` | new | Re-includes this skill. Upstream's root `.gitignore` ignores every skill it does not list by name; this file avoids editing it. |
| `.claude/skills/nntin-upstream-merge/` | new | Pointer to this skill for Claude Code. |
| `.github/workflows/deploy-docs.yml` | edit | Builds the docs on NNTin/ao, which has no Pages site. Pages upload and deployment only run elsewhere. |
| `.github/workflows/release-latest-guard.yml` | edit | The upstream stable-release asset check skips NNTin/ao, which publishes separately named client releases. |
