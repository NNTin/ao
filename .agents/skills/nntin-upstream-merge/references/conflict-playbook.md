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
npm run api          # from the repository root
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
keys, in every locale. `frontend/src/nntin/wiring.test.ts` fails for any locale
that lacks it, including a locale upstream adds later.

### upstream-test

A test file upstream owns. Take upstream's copy, then run it against the merged
code. If it passes, leave it identical to upstream. If a test fails because the
fork changes what it asserts, apply the smallest adaptation: `it.skip` on the
same line with a `// NNTin fork:` comment that names the replacement test.
Keep the list in `docs/nntin/testing.md` and inventory section F current. A
test that fails for another reason is a real regression in the merge.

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

Hits that are expected, as of `v0.14.10`. Anything else is new; update this
list after each merge.

| Search | Expected hits | Why they are fine |
| --- | --- | --- |
| Desktop credential | `remote-credentials.ts` (2) | The one place that chooses between token and password. |
| | `remote-request.ts`: `bearer: string = entry.password` | Default for password hosts; signed-in hosts pass a token. |
| | `remote-proxy.ts`: `originKey`; `remote-registry.ts` (2); `remotes-store.ts` | The password as a cache key or saved field, not sent as a credential. |
| | `remotes-main.ts`: account-host import check, and `Bearer ${entry.password}` when issuing an account token | Both run only with an AO Cloud session, which the fork does not use. |
| Desktop AO Cloud session | `remotes-main.ts`: the `requireAccount` dependency and its two calls | `main.ts` passes a function that never throws. |
| | `RemoteHostsSettings.tsx` (2), `useRemoteHosts.ts` (1): `status === "authenticated"` | These gate what is sent to AO Cloud, not remote hosts. |
| Mobile Authorization | `accountHosts.ts` (3) | AO Cloud account requests, unused without an account. |
| Daemon credential checks | `auth.go`: the hash helpers, and `PasswordMatches` in the branch that runs without a verifier | OIDC mode never reaches that branch. |
| | `controllers/mobile.go` (3), `lan_listener.go` (4) | Account-token issuing and password rotation, behind the listener's authentication. |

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
| `src/main/remote-proxy.test.ts` › "startRemoteProxy over HTTP/2" › "verifies the host once per upstream session, before the credential" | Node 22 on the NUC | A hook times out after 10 s, also with upstream's unmodified `remote-proxy.ts` (checked on `v0.14.10`). CI runs the desktop tests on Node 24. |
| Any run of all of `frontend/src/main` | A machine where the Electron binary never downloaded (`node_modules/electron/dist` missing) | A test starts `electron/install.js`, and the download can stall for good. It held the shared heavy-job slot for 22 minutes on 2026-11-15. Run named test files, with `ELECTRON_SKIP_BINARY_DOWNLOAD=1` and a `timeout`. |

## Known moves

### Seen in v0.15.0 and v0.15.1 (forecast of 2026-11-15, not yet merged)

These come from a trial merge of `v0.15.1` into the fork at `v0.14.10`: 14
conflicted files, 26 hunks (`scripts/fork-overlap.sh v0.15.1`). They are
predictions until a real merge confirms them; correct this section when it
does.

**Daemon.** Upstream added per-device tokens and one-time pairing codes
(upstream PR #8081).

- `httpd/auth.go`: `authMiddleware` no longer compares hashes inline. It calls
  `state.authenticate(tok, isDevicePairing(r))`, which returns a
  `requestscope.Credential` (kinds: password, account, device, pairing code),
  and stores it in the request context. `authState` gained `devices`, `codes`
  and `passwordOff`. Re-port the OIDC branch around or inside `authenticate`;
  the fork's inline `if verifier != nil { ... } else { ... }` no longer has a
  place to go. New error codes exist (`DEVICE_REVOKED`,
  `DEVICE_CREDENTIAL_REQUIRED`); OIDC mode must still answer `INVALID_TOKEN`.
- `httpd/auth.go`: the lockout key is now `lockoutKey(clientSource(r))`
  (IPv6 grouped by /64). Keep the trusted-proxy rule inside the client-source
  step.
- `httpd/lan_listener.go`: new methods next to `SetOIDC`; `start()` gained
  lines near the expiry sweep goroutine.
- New route `POST /api/v1/remote-host/devices` exchanges a pairing code or the
  password for a device token. The owner wants device tokens to work in OIDC
  mode; see "Owner decisions" below for what that means in `authenticate`.

**Desktop.** (upstream PR #8082)

- `main/remotes-main.ts`: add and update go through `pairOrReuse`, which trades
  what the user typed for a device token (`pairDevice` in `remote-request.ts`).
  The fork's "blank password means sign in" branch has to sit before that
  exchange, and a signed-in host must skip it.
- `main/remotes-store.ts`: `RemoteEntry` gained `sealedPassword`,
  `accountToken`, `fallbackPassword`, `sealedFallbackPassword`; saved passwords
  are encrypted with the OS keychain (`setPasswordCipher`, `seal`, `unseal`,
  `sealSavedPasswords`). Upstream changed the same two lines the fork changes
  for the refresh token: `readRemotes` maps entries through `unseal`, and
  `writeRemotes` through `seal`. Keep both steps: upstream's first, then the
  fork's `openRefreshToken` on read; the fork's `sealRefreshToken`, then
  upstream's on write. Simpler, once it works: encrypt the refresh token inside
  upstream's `seal`/`unseal` with upstream's cipher, and delete
  `setRefreshTokenCipher` and the cipher half of `remote-oidc-keychain.ts`. The
  fork's seal tests decide whether either way kept the behaviour.
- `main.ts`: `registerRemotesIpc` gained a `cloudRequest` dependency right next
  to the fork's `requireAccount`/`getAccountId` lines. The sign-in message now
  reads "Sign in to Orchestrator Cloud to use remote hosts." Upstream's
  `setPasswordCipher(...)` and `sealSavedPasswords(...)` calls land beside the
  fork's `protectRefreshTokens(...)` line, and `cloud-auth.ts` now exports
  `protectedStorageAvailable`, which can replace the copy in
  `remote-oidc-keychain.ts`.
- `RemoteHostsSettings.tsx`: the save path calls
  `aoBridge.remotes.linkAccountHost` instead of issuing a token in the
  renderer. It must stay behind "has an AO Cloud session".
- The password field's label changed from "Connection password" to "Pairing
  code or password". The fork's tests in
  `frontend/src/nntin/remote-hosts-settings.test.tsx` find the field by its
  label and need the new one; decide what the Authentik hint should say beside
  it.
- Of the adapted upstream tests, both `it.skip` lines merge cleanly. Two small
  conflicts remain: the line that replaced `toBeRequired()` in
  `RemoteHostsSettings.test.tsx` (upstream edited the same assertion), and the
  `vi.mock("./oidc", …)` line in `packages/mobile/lib/settings-sheet.test.tsx`
  (upstream removed the neighbouring mocks). Take upstream's side, then check
  whether the adaptation is still needed.

**Mobile.** (upstream PR #8083)

- `lib/ManualConnectSheet.tsx` was rewritten as an iOS form, with
  `ManualConnectSheet.android.tsx` beside it; the connect logic moved to
  `lib/useManualConnect.ts`. Re-port the sign-in branch there, once, so both
  platforms get it. Update the guard in `packages/mobile/nntin/wiring.test.ts`.
- Upstream now has its own `ManualConnectSheet.source.test.ts` and
  `ManualConnectSheet.test.tsx`. If they assert the password is required, they
  are candidates for inventory section F.
- `lib/deviceToken.ts` exchanges a pairing secret for a device token
  (`isPairingSecret`). A signed-in machine has no pairing secret; make sure it
  is not treated as one.

**CI.** `ci.yml` with `scripts/ci-lanes.mjs` now decides which tests a pull
request runs, and `frontend/scripts/ci-vitest-always-run.txt` lists tests that
read source files instead of importing them. `nntin-fork.yml` runs the fork
suites on every pull request regardless. If upstream's lanes should run the
wiring guards too, add `src/nntin/wiring.test.ts` to that list.

## Owner decisions

Some choices change what the fork guarantees, and only the fork's owner can
make them. When a merge reaches one that is not answered here, stop and ask;
do not pick silently. Record every answer with its date.

### Answered

**Device tokens in OIDC mode: support them** (owner, 2026-11-15; applies from
the merge of v0.15.0 or later, where device tokens first exist).

Until that merge, OIDC mode accepts only a verified Authentik token. After it:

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
user paired. aogram may hold a device token instead of its service account.

Tests: `TestOIDCModeAcceptsOnlyVerifiedAccessTokens` in
`backend/nntin/remote_listener_test.go` asserts the old rule. Change it with
the behaviour (a device token is accepted, a revoked one gets `DEVICE_REVOKED`,
the pairing password and the account token still get 401), and rename it. That
is a decided change, not a weakened test.

**Refresh token at rest: encrypt it** (owner, 2026-11-15; done on v0.14.10).
`remote-oidc-seal.ts` and `remote-oidc-keychain.ts` encrypt the desktop's
refresh token with the OS keychain. How it meets upstream's password
encryption is under "Known moves", Desktop.

### Open

None.
