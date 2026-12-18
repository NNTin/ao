# Conflict playbook

How to resolve each kind of conflict, the places where upstream is known to
have moved under the fork, and the searches that find fork behaviour broken by
a merge that reported no conflict. Add what you learn; delete what stops being
true. Each entry in "Known moves" carries the release it was seen in.

## Contents

- [By kind of file](#by-kind-of-file)
- [Audit: breakage without a conflict](#audit-breakage-without-a-conflict)
- [Failures that are not the fork](#failures-that-are-not-the-fork)
- [Known moves](#known-moves)
- [Owner decisions](#owner-decisions)

## By kind of file

`scripts/fork-overlap.sh` prints one of these kinds next to every file.

### generated

`backend/internal/httpd/apispec/openapi.yaml`, `frontend/src/api/schema.ts`.

Never merge these by hand: both are thousands of lines and any hand edit is
overwritten by the next generation. Take upstream's copy, resolve the Go source
conflicts first (`controllers/dto.go` is the input), then regenerate:

```bash
git checkout --theirs backend/internal/httpd/apispec/openapi.yaml frontend/src/api/schema.ts
# ...resolve backend source conflicts...
npm ci && npm run api   # from the repository root; root npm ci brings openapi-typescript
git diff --stat      # the only fork difference: ControllersIdentityAuth and IdentityResponse.auth
```

Upstream's `go test ./internal/httpd/...` checks the spec against the DTOs.

### lockfile

`package-lock.json`, `go.sum`. Take upstream's. The fork adds no dependency
(the verifier uses the standard library; the apps use modules already present).
If a fork change ever adds one, record it in the inventory and reinstall after
taking upstream's lockfile.

### translations

`frontend/src/renderer/i18n/*.json`. Upstream rewrites hundreds of lines per
release, so a conflict here is noise around one fork key. Take upstream's copy
of each file and add `remote.authentikHint` again, next to the other `remote.*`
keys, in every locale. In v0.15.8 the locales merged without a conflict, but
upstream had added `tr.json`, which needed the key by hand (ten locales now):
compare `ls frontend/src/renderer/i18n` with the inventory row after every merge. `frontend/src/nntin/wiring.test.ts` fails for any locale
that lacks it, including a locale upstream adds later.

### upstream-test

A test file upstream owns. Take upstream's copy, then run it against the merged
code. If it passes, leave it identical to upstream. If a test fails because the
fork changes what it asserts, apply the smallest adaptation: `it.skip` on the
same line with a `// NNTin fork:` comment that names the replacement test.
Keep the list in `docs/nntin/testing.md` and inventory section F current. A
test that fails for another reason is a real regression in the merge.

A new upstream test file can also fail at import, with `__DEV__ is not defined`
from `expo-modules-core`: it renders a screen that now loads the fork's
`lib/oidc.ts`, which imports `expo-secure-store`. The adaptation is one line,
`vi.mock("./oidc", …)`, as in `settings-sheet.test.tsx`. Run the whole mobile
`lib` suite after a merge to find them (v0.15.8: `root-stack.test.tsx`,
`ManualConnectSheet.test.tsx`).

### source

A file with fork hunks. Open its inventory row and read what the fork needs
before reading the conflict. Then start from upstream's side and add the fork's
behaviour to it, rather than patching upstream's changes into the fork's old
copy: upstream's version is the one that will keep changing. Keep each hunk
small and marked with an `NNTin fork` comment, so the next merge can find it.

When upstream deleted or renamed the file, find where its job went
(`git log --diff-filter=R --follow`, or search for a function name), move the
hunk there, and update the inventory row and any wiring guard pattern.

## Audit: breakage without a conflict

Git only reports conflicts where both sides edited the same lines. Upstream can
add a new code path that bypasses the fork's behaviour without touching a fork
line. After the merge compiles, search for these and read every hit that is new
since the last release:

```bash
# Desktop: a saved host's credential must come from currentBearer/bearerFor.
git grep -n 'entry\.password\|\.password}`' -- frontend/src/main | grep -v '\.test\.'
# Desktop: nothing may require an AO Cloud session for remote hosts.
git grep -n 'requireAccount\|status === "authenticated"\|status !== "authenticated"' -- frontend/src/main.ts frontend/src/main/remotes-main.ts frontend/src/renderer | grep -i 'remote\|host' | grep -v '\.test\.'
# Mobile: an Authorization header must come from bearerHeader.
git grep -n 'Bearer \${' -- packages/mobile/lib packages/mobile/app | grep -v '\.test\.\|bearer\.ts'
# Daemon: every way to authenticate on the remote listener must honour OIDC mode.
git grep -n 'PasswordMatches\|accountHash()\|currentHash()' -- backend/internal/httpd | grep -v _test.go
```

A new hit is not always a bug (a password host still sends its password), but
each one needs a decision. Add a search here when a merge teaches you one.

Upstream also has tests that count or scan every file under `frontend/src` and
`packages`, the fork's included. They are listed in
`frontend/scripts/ci-vitest-always-run.txt`, and `scripts/verify-merge.sh`
runs them. The one that bit (on `main`, after the v0.15.8 merge):
`src/shared/bare-error-ratchet.test.ts` caps plain `new Error(...)` at a
baseline that only goes down. Fork code throws `AoError` from
`packages/shared/telemetry/ao-error.ts` with a stable `UPPER_SNAKE` code (the
desktop's `OidcSignInError` and the mobile `OIDC_*` codes), never a plain
`Error`; never raise the baseline.

Hits that are expected, as of `v0.15.8`. Anything else is new; update this
list after each merge.

| Search | Expected hits | Why they are fine |
| --- | --- | --- |
| Desktop credential | `remote-credentials.ts` (2) | The one place that chooses between token and password. |
| | `remote-request.ts`: `bearer: string = entry.password` | Default for password hosts; signed-in hosts pass a token. |
| | `remote-proxy.ts`: `originKey`; `remote-registry.ts` (2); `remotes-store.ts` | The password as a cache key or saved field, not sent as a credential. |
| | `remotes-main.ts`: `Bearer ${entry.password}` in `linkAccountHost` | Runs only with an AO Cloud session, which the fork does not use. |
| | `remotes-main.ts`: `pairOwnToken`, `pairOrReuse`/`remember`, the update and connect paths (5) | Upstream's device pairing sends the typed secret to the pairing route. A signed-in host has an empty password, so it never pairs (`holdsPairingPassword`, and add/update branch before pairing). |
| | `remote-request.ts`: `readAuthErrorCode` | Runs only for a saved device token with a fallback password. |
| | `remotes-store.ts`: `holdsPairingPassword`, `holdsAccountToken`, `applyRemoteChanges` | Classify or copy the saved credential; send nothing. |
| Desktop AO Cloud session | `remotes-main.ts`: the `requireAccount` dependency and its two calls | `main.ts` passes a function that never throws. |
| | `RemoteHostsSettings.tsx` (2), `useRemoteHosts.ts` (1): `status === "authenticated"` | These gate what is sent to AO Cloud, not remote hosts. |
| Mobile Authorization | `accountHosts.ts` (3), `cloud/client.ts` (4) | AO Cloud requests, unused without an account. |
| | `deviceToken.ts`: the pairing request | Sends a typed pairing secret; `isPairingSecret` is false for a blank password, so a signed-in machine never pairs. |
| Daemon credential checks | `auth.go`: the hash helpers, and `PasswordMatches` in upstream's `authenticate` | OIDC mode calls `authenticateOIDC` instead. |
| | `controllers/mobile.go` (3), `lan_listener.go` (4) | Account-token issuing and password rotation, behind the listener's authentication. In OIDC mode a device can still be issued an account token (`IssueAccountTokenForDevice`); the listener refuses it in that mode. |

Then run the fork suites. A failing behaviour test means fork behaviour
changed. A failing wiring guard means its hunk was dropped or moved: restore
the behaviour first, then update the pattern.

## Failures that are not the fork

Before blaming a merge for a failing upstream test, check this list. To test a
new suspect, put upstream's version of the file under test in place
(`git show <base tag>:<path>`), run the test, and restore the file: a test that
fails the same way without fork code is an environment problem.

| Test | Where | Cause |
| --- | --- | --- |
| **Go** workflow › `lint` | GitHub, when the `golangci-lint` cache is cold (first run in the repository, or after the cache was evicted) | The log says `0 issues.` and then `Timeout exceeded`: the linter needs longer than the 5 minutes `backend/.golangci.yml` allows without a cache. The run saves the cache, so re-run the job (`gh run rerun <run id> --failed`). A real finding is listed with a file and line. |
| `src/main/remote-proxy.test.ts` › "startRemoteProxy over HTTP/2" › "verifies the host once per upstream session, before the credential" | Node 22 on the NUC | A hook times out after 10 s, also with upstream's unmodified `remote-proxy.ts` (checked on `v0.14.10` and `v0.15.8`). CI runs the desktop tests on Node 24. |
| `src/renderer/components/WindowTitlebar.test.tsx` › "renders custom Windows controls…", "shows only View and Help in the top menu", "shows shell debugging actions only in development" | The NUC | Time out or miss a menu item, also on pure upstream `v0.15.8` (checked in a worktree of the tag). The fork does not touch the title bar. |
| **CI** workflow › `go / storage-race` | GitHub | `internal/storage/sqlite` hits the 10-minute test limit under the race detector (`TestTimestampCloseProducesStandaloneDatabase`). The fork does not touch storage, and upstream's own `main` failed 3 of its last 10 CI runs on 2026-12-01. Re-run the job. |
| **Deploy docs to GitHub Pages** | GitHub, on the fork | Pages is not enabled on `NNTin/ao`, so `configure-pages` cannot create the site. Turn Pages on or disable the workflow in the fork's settings; it says nothing about the merge. |
| `internal/httpd/controllers` › `TestGetIdentityExposesNothingBeyondIDAndVersion` | A shell with the fork's `AO_REMOTE_AUTH`/`AO_OIDC_*` variables set (the NUC's) | The router advertises the sign-in from the environment, so the probe carries `auth`. Run upstream's Go tests with `env -u AO_REMOTE_AUTH -u AO_OIDC_ISSUER -u AO_OIDC_AUDIENCES -u AO_OIDC_CLIENT_ID -u AO_OIDC_REQUIRED_GROUP -u AO_TRUSTED_PROXIES`; it passes. |
| Any run of all of `frontend/src/main` | A machine where the Electron binary never downloaded (`node_modules/electron/dist` missing) | A test starts `electron/install.js`, and the download can stall for good. It held the shared heavy-job slot for 22 minutes on 2026-11-15. Run named test files, with `ELECTRON_SKIP_BINARY_DOWNLOAD=1` and a `timeout`. |

## Known moves

### Seen in v0.16.1 (2026-12-18)

- The named agent credential and `CredentialOIDC` coexist in
  `requestscope/scope.go`. Use the same token registry and grant gate in both
  listener modes. Keep upstream's token-specific error, lockout behavior,
  and preview-cookie restriction. Preserve expiry on tracked connections.
- Automation webhooks use upstream's separate authenticated POST route.
  Test that an OIDC listener reaches the webhook handler without an
  Authentik token and that other methods still require listener auth.
- Check every new WebSocket or host request for a raw saved password.
  The localhost tunnel and host update requests both need the fork's bearer
  helper. The attention controller's desktop credential list needs OIDC.
  Remote computer-use calls still require a separately paired device as
  upstream specifies.
- Desktop host removal now uses `removeRemoteHost`. Pass a Cloud URL only for
  an authenticated Cloud session so local removal works without an account.
- Mobile manual identity and endpoint refresh use upstream's timed request
  wrapper. Keep the identity sign-in metadata and `bearerHeader` inside it.
  Authentik discovery and token exchanges also use the wrapper so a dropped
  connection cannot hold up launch. The early launch connection uses
  `loadConfig`, which awaits `initOidc`.
- The container enables LAN access with `ao remote on --lan-only`.
  Upstream keeps `ao remote-host enable` as an alias.

### Seen in v0.15.0 to v0.15.8 (merged 2026-12-01)

The forecast for `v0.15.1` held: merging `v0.15.8` conflicted in the same 14
files, 29 hunks. Releases v0.15.2 to v0.15.8 changed no authentication; what
they changed near the fork is marked below.

**Daemon.** Upstream added per-device tokens and one-time pairing codes
(upstream PR #8081).

- `httpd/auth.go`: `authMiddleware` calls `state.authenticate(tok,
  isDevicePairing(r))`, which returns a `requestscope.Credential` (password,
  account, device, pairing code). The fork's OIDC mode is `authenticateOIDC`
  beside it, chosen in the middleware when a verifier is set; upstream's
  `authenticate` is unchanged. The refusal branch for OIDC mode sits before
  upstream's `passwordRefused` branch.
- An Authentik token needs its own credential kind, `CredentialOIDC` in
  `requestscope/scope.go`. Upstream's `PairDevice` issues a device token to any
  `password` or `pairing-code` credential, so reusing either would let an
  Authentik sign-in mint a permanent device token. Upstream code that switches
  on the kind is listed by
  `git grep -n 'CredentialFrom\|requestscope.Credential[A-Z]' -- backend | grep -v _test.go`;
  in v0.15.8 only `client_time_zone_middleware.go` needed the new kind.
- The lockout key is `lockoutKey(clientSourceVia(r, verifier))`.
- `lan_listener.go`: `UseDeviceCredentials`, `SetPasswordLoginDisabled`,
  `DisconnectCredential`, `ConnectedCredentials` land where `SetOIDC` was; keep
  both. `daemon.go` calls `UseDeviceCredentials` just before the fork's OIDC
  block, which is the right order.
- `go.mod` pins toolchain `go1.27.4`; Go 1.27.1 downloads it by itself.

**Desktop.** (upstream PR #8082)

- `main/remotes-main.ts`: add and update go through `pairOrReuse`. On add, a
  blank password takes the fork's branch instead of pairing (an explicit
  `if/else`; `remember` runs only for a paired entry). On update, the fork's
  block runs before upstream's `editable.password !== undefined` branch and
  clears a blank password, so a signed-in host never pairs. `editable` is now
  built field by field, which also drops `oidc` from the renderer's changes.
- `main/remotes-store.ts`: both seal steps are kept, upstream's outermost:
  `openRefreshToken(unseal(...))` on read, `seal(sealRefreshToken(entry))` on
  write. The simpler alternative (one cipher, delete the fork's) is still open;
  the seal tests decide whether it keeps the behaviour.
- `main.ts`: keep upstream's `setPasswordCipher`/`sealSavedPasswords` and
  `cloudRequest`; the fork replaces `requireAccount`/`getAccountId` and adds
  `openExternal`, `configureRemoteTokens`, `protectRefreshTokens`.
- `RemoteHostsSettings.tsx`: the save path calls
  `aoBridge.remotes.linkAccountHost`; the fork adds `status === "authenticated"`.
- The password field's label is "Pairing code or password". The fork's
  settings tests select by label and were updated; the hint placeholder stays.
- `src/nntin/remotes-ipc.test.ts`: upstream made `cloudRequest` a required
  dependency (the harness passes one that throws), and a typed password is
  first offered to `POST /api/v1/remote-host/devices`. The password-host test
  now pins both requests by method and path.
- Adapted upstream tests: the `toBeRequired()` line conflicted as forecast;
  take upstream's and replace the new assertion with the fork comment.

**Mobile.** (upstream PR #8083)

- `lib/ManualConnectSheet.tsx` is a SwiftUI form with
  `ManualConnectSheet.android.tsx` beside it; take upstream's file. The connect
  logic is in `lib/useManualConnect.ts`, where the sign-in branch now lives
  (both platforms); the wiring guards point there. The fork's copy is now only
  the password placeholder, in both sheets.
- `lib/deviceToken.ts`: `isPairingSecret("")` is false, so a signed-in machine
  is never paired. Every upstream pairing call is gated by it.
- `lib/hosts.ts`: `removeHost` deletes the fallback token too; keep both calls.
- `app/_layout.tsx`: only the imports conflicted.

**CI.** `ci.yml` with `scripts/ci-lanes.mjs` decides which tests a pull
request runs, and `frontend/scripts/ci-vitest-always-run.txt` lists tests that
read source files instead of importing them. `nntin-fork.yml` runs the fork
suites on every pull request regardless. Adding `src/nntin/wiring.test.ts` to
that list was not done.

## Owner decisions

Some choices change what the fork guarantees, and only the fork's owner can
make them. When a merge reaches one that is not answered here, stop and ask;
do not pick silently. Record every answer with its date.

### Answered

**Device tokens in OIDC mode: support them** (owner, 2026-11-15; built in the
merge of v0.15.8 on 2026-12-01).

OIDC mode now behaves as follows:

- The remote listener in OIDC mode accepts a verified Authentik token **or** a
  device token. A removed device gets upstream's `DEVICE_REVOKED`.
- A device gets its token with a one-time pairing code from
  `ao remote-host pair`, so the pairing route accepts a pairing code in OIDC
  mode.
- The shared pairing password stays refused in OIDC mode, on every route
  including the pairing route. That is why the fork exists, and it is what
  upstream's `require-device-credentials on` does. The account token stays
  refused: the fork uses no AO Cloud account.
- Not included unless the owner asks: trading an Authentik token for a device
  token automatically. It would turn every Authentik sign-in into a permanent
  credential.

What changes with it, to say plainly when the merge is reported: a paired
device keeps its access until `ao remote-host devices revoke`, whatever
Authentik says. Disabling a user in Authentik no longer cuts off devices that
user paired.

Tests, in `backend/nntin/remote_listener_test.go`:
`TestOIDCModeAcceptsVerifiedAccessTokensAndDeviceTokens` (renamed from
`TestOIDCModeAcceptsOnlyVerifiedAccessTokens`), `TestOIDCModeRefusesARevokedDevice`,
and `TestOIDCModePairsADeviceOnlyWithAPairingCode`, which drives upstream's real
`PairDevice` handler. Every refusal other than a revoked device still answers
`INVALID_TOKEN`.

**Refresh token at rest: encrypt it** (owner, 2026-11-15; done on v0.14.10).
`remote-oidc-seal.ts` and `remote-oidc-keychain.ts` encrypt the desktop's
refresh token with the OS keychain. How it meets upstream's password
encryption is under "Known moves", Desktop.

**Scoped agent tokens in OIDC mode** (owner, 2026-12-18). Accept tokens from
the daemon's agent token registry with upstream's grant, expiry, and revocation
rules. Keep Authentik, paired-device tokens, and one-time pairing codes.

**Automation webhooks in OIDC mode** (owner, 2026-12-18). Allow upstream's
secret-authenticated automation webhook POST route. Public routing remains a
deployment setting.

### Open

None.
