# Fork inventory

Every path that differs from the upstream release the fork is based on, with
what the fork needs there. A merge is resolved from this map: when a file
conflicts or moves, the "Fork needs" column says what has to be true
afterwards, whatever the code looks like by then.

`scripts/check-inventory.sh` compares this file with the real diff. Keep the
row format (`| \`path\` | ... |`); a path ending in `/` covers everything below
it. Update the rows in the same change that alters fork code.

Last checked against: `v0.14.10`.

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

With `AO_REMOTE_AUTH=oidc` the remote listener accepts only a verified
Authentik access token. Tests: `backend/nntin/`.

| Path | Kind | Fork needs |
| --- | --- | --- |
| `backend/internal/oidcauth/` | new | The verifier: RS256/ES256 only, issuer allowlist, audience, expiry with 30 s leeway, required group, JWKS cache with rate-limited refetch, `ConfigFromEnv`, `TrustedProxy`. Standard library only; the fork adds no Go dependency. |
| `backend/internal/httpd/auth.go` | edit | In OIDC mode: a request authenticates only with a token the verifier accepts; the connection password and the account token are refused; a refusal answers 401 `INVALID_TOKEN` with `WWW-Authenticate: Bearer error="invalid_token"`; a request with no token does not count toward the lockout; the token's expiry is recorded on the connection. The lockout's client address also trusts `CF-Connecting-IP` from peers in `AO_TRUSTED_PROXIES`. Without a verifier, behaviour is upstream's. |
| `backend/internal/httpd/lan_listener.go` | edit | `SetOIDC`/`OIDC` on `LANManager` (switching mode closes connections and resets lockouts); `lanConn.expires`; a sweep every 15 s that closes connections whose token expired. |
| `backend/internal/httpd/controllers/identity.go` | edit | The public identity probe returns `auth: {type: "oidc", issuer, clientId}` in OIDC mode and no `auth` otherwise. `IdentityAuthFromEnv` reads it from the environment: first issuer, client id. |
| `backend/internal/httpd/controllers/dto.go` | edit | `IdentityResponse.Auth` and the `IdentityAuth` type. |
| `backend/internal/httpd/api.go` | edit | One line: the identity controller is built with `Auth: controllers.IdentityAuthFromEnv()`. |
| `backend/internal/daemon/daemon.go` | edit | Right after the remote listener is created: read `oidcauth.ConfigFromEnv`; an error stops the daemon (no fallback to password mode); a config calls `lan.SetOIDC`. Must run before the listener is restored or enabled. |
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
| `frontend/src/main/remote-proxy.ts` | edit | Every upstream request and the tunnel WebSocket send `currentBearer(entry)`, not `entry.password`. A signed-in host gets a token before the proxy starts, renewal while it runs, and renewal stops on close. |
| `frontend/src/main/remote-request.ts` | edit | `readRemoteIdentityDetails` returns the advertised sign-in with the host id; `probeRemote` takes the Bearer value to send. |
| `frontend/src/main/remotes-main.ts` | edit | Add: a blank password requires an advertised sign-in, signs in, and saves the refresh token in the entry. Update: a signed-in host whose token cannot be renewed signs in again. Remove: forgets the host's tokens. Probes use `bearerFor`. Deps `identityAuth` and `openExternal`. |
| `frontend/src/main/remotes-store.ts` | edit | `RemoteEntry.oidc`; `applyRemoteChanges` keeps it through edits and writes no `oidc` key for password hosts. Every entry passes through `openRefreshToken` when the file is read and `sealRefreshToken` when it is written. |
| `frontend/src/renderer/i18n/` | edit | One key in each of the nine locale files: `remote.authentikHint`. |

## C. Desktop: no AO Cloud account, no auto-update

Tests: `frontend/src/nntin/`.

| Path | Kind | Fork needs |
| --- | --- | --- |
| `frontend/src/shared/remote-account.ts` | new | `LOCAL_REMOTE_ACCOUNT`, the account id for hosts saved without an AO Cloud session. |
| `frontend/src/main.ts` | edit | `registerRemotesIpc` gets `requireAccount` that never throws, `getAccountId` falling back to `LOCAL_REMOTE_ACCOUNT`, and `openExternal`. `configureRemoteTokens` saves a rotated refresh token to `remotes.json`. `protectRefreshTokens` turns on encryption of saved refresh tokens. `initAutoUpdates` returns at once (`FORK_DISABLES_AUTO_UPDATES`). |
| `frontend/src/renderer/components/settings/RemoteHostsSettings.tsx` | edit | No "sign in to AO Cloud" gate; hosts load once the session state is known; the password field is optional with the Authentik hint; a host is sent to, or deleted from, AO Cloud only with an AO Cloud session. |
| `frontend/src/renderer/hooks/useRemoteHosts.ts` | edit | Enabled without a session; account id falls back to `LOCAL_REMOTE_ACCOUNT`; the AO Cloud host list is read only with a session. |
| `frontend/src/renderer/routes/_shell.tsx` | edit | A remote host's route is left only when remote hosts are turned off, not when the AO Cloud session is missing. |

## D. Mobile: Authentik sign-in

Connecting manually with a blank password signs in. Tests:
`packages/mobile/nntin/`.

| Path | Kind | Fork needs |
| --- | --- | --- |
| `packages/mobile/lib/oidc.ts` | new | PKCE through `expo-web-browser` with redirect `ao-nntin://auth/callback`; refresh token in SecureStore per host id; access tokens in memory, renewed every 30 s when within 90 s of expiry; `initOidc` never rejects. |
| `packages/mobile/lib/oidcIdentity.ts` | new | Parses the identity probe's `auth`. No native modules. |
| `packages/mobile/lib/oidcState.ts` | new | In-memory sign-in state shared by request helpers and `oidc.ts`. No native modules. |
| `packages/mobile/lib/bearer.ts` | new | `bearerHeader`: a signed-in machine sends its access token or no header at all; others send the password. |
| `packages/mobile/lib/config.ts` | edit | `authHeaders` uses `bearerHeader`; `loadConfig` awaits `initOidc` before reading storage. |
| `packages/mobile/lib/connectRuntime.ts` | edit | `probeIdentityDetails` returns the advertised sign-in; `fetchAdvertisedEndpoints` uses `bearerHeader`. |
| `packages/mobile/lib/hosts.ts` | edit | `removeHost` calls `forgetOidc`. |
| `packages/mobile/lib/ManualConnectSheet.tsx` | edit | Blank password and an advertised sign-in: run `signInToHost`, stop if the user cancels, save the machine under its host id. Copy mentions Authentik. |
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
| `frontend/src/renderer/hooks/useRemoteHosts.test.tsx` | adapted | `it.skip` on "requires AO sign-in and disconnects remote hosts on sign-out". |
| `packages/mobile/lib/settings-sheet.test.tsx` | adapted | One line: `vi.mock("./oidc", () => ({ initOidc: async () => {} }))`. |

## G. Fork-only files

They cannot conflict. A merge still has to keep them working.

| Path | Kind | Fork needs |
| --- | --- | --- |
| `backend/nntin/` | new | Daemon acceptance tests. |
| `frontend/src/nntin/` | new | Desktop acceptance tests. |
| `packages/mobile/nntin/` | new | Mobile acceptance tests. |
| `.github/workflows/nntin-fork.yml` | new | CI for the three suites. Upstream's workflow files stay untouched. |
| `docs/nntin/` | new | Design, build and test documentation. `authentik-remote-auth.md` names the upstream release the fork is based on. |
| `.agents/skills/nntin-upstream-merge/` | new | This skill. |
| `.agents/skills/.gitignore` | new | Re-includes this skill. Upstream's root `.gitignore` ignores every skill it does not list by name; this file avoids editing it. |
| `.claude/skills/nntin-upstream-merge/` | new | Pointer to this skill for Claude Code. |
