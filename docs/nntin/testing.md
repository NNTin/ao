# Tests for the fork's changes (NNTin fork)

The tests that cover what this fork adds to
[OrchestratorInc/agent-orchestrator](https://github.com/OrchestratorInc/agent-orchestrator)
live in their own folders, one per component. Nothing in those folders applies
to upstream, and no fork test lives anywhere else.

| Component | Folder | Covers |
| --- | --- | --- |
| Daemon (Go) | `backend/nntin/` | Token verifier, the remote listener in OIDC mode (Authentik and device tokens, pairing only with a one-time code), the identity probe's sign-in advertisement, lockout behind a trusted proxy, closing connections whose token expired |
| Desktop app | `frontend/src/nntin/` | Authentik sign-in and token renewal, the refresh token encrypted at rest, which credential each host is sent, adding/editing/removing a signed-in host, remote hosts without an AO Cloud account, auto-update off |
| Mobile app | `packages/mobile/nntin/` | Authentik sign-in and renewal on the phone, request headers, the app's own identity (package id, URL scheme, no over-the-air updates), the APK build script |

There is one folder per component because each component's toolchain only sees
files inside it: Go refuses imports of `backend/internal/...` from outside
`backend/`, and each npm package resolves its test dependencies from its own
`node_modules`.

What the fork changes, and why, is in
[authentik-remote-auth.md](authentik-remote-auth.md).

## Run them

```bash
# Daemon. Add -short to skip the 15-second expiry test.
cd backend && go test -race -count=1 ./nntin/...

# Desktop app. Needs `npm ci` in frontend/ and in packages/product-ui/.
cd frontend && npx vitest run src/nntin

# Mobile app. Needs `npm ci` in packages/mobile/.
cd packages/mobile && npx vitest run nntin
```

Go 1.27.1 or newer and Node.js 24 (20 or newer for the mobile package), as for
the rest of the repository.

## CI

`.github/workflows/nntin-fork.yml` runs the three suites, plus formatting and
`go vet` for the daemon and the TypeScript check for both apps, on every push to
`main` and on every pull request. It is the only workflow file that belongs to
the fork. Its last job, **NNTin fork tests**, passes only when all three suites
pass; that is the check to require.

The folders also sit inside the paths upstream's own workflows test
(`go test ./...`, the frontend and mobile vitest runs), so those run the fork
tests too.

## Two kinds of test

**Behaviour tests** call the fork's code the way a client does: the daemon
tests send HTTP requests to a real listener, the desktop tests drive the IPC
handlers against a stand-in host, provider and browser. They use only exported
API, so they survive an upstream refactor. When one fails, the fork's behaviour
changed.

**Wiring guards** (`wiring_test.go`, `wiring.test.ts`) read source files. They
exist for hunks that no test can call: daemon start-up, `main.ts`, React Native
screens, generated types, the APK script. A guard fails when a merge drops or
moves its hunk. To fix one, find where the code went, restore the behaviour,
then update the pattern. Do not loosen a pattern only to make it pass.

## Upstream test files the fork touches

Fork tests never go into upstream's test files. Six upstream test files still
differ from upstream, because the fork changes the behaviour they assert or
loads a module their mocks do not cover:

| File | Difference | Reason |
| --- | --- | --- |
| `frontend/src/renderer/components/settings/RemoteHostsSettings.test.tsx` | One test is `it.skip`, one assertion is replaced by a comment | The fork removes the AO Cloud sign-in requirement and makes the password optional |
| `frontend/src/renderer/hooks/useRemoteHosts.test.tsx` | One test is `it.skip` | The fork removes the AO Cloud sign-in requirement |
| `packages/mobile/lib/settings-sheet.test.tsx` | One added `vi.mock("./oidc", …)` line | The layout under test now loads saved sign-ins |
| `packages/mobile/lib/root-stack.test.tsx` | One added `vi.mock("./oidc", …)` line | The same layout |
| `packages/mobile/lib/ManualConnectSheet.test.tsx` | The `./connectRuntime` mock also provides `probeIdentityDetails` (from the test's own `probeIdentity`, with no sign-in); one added `vi.mock("./oidc", …)` line | The connect form reads the advertised sign-in and can start one |
| `backend/internal/service/session/kept_artifacts_test.go` | Move the test clock forward from the actual archive time | The v0.16.1 fixture used a fixed date with a database timestamp from the wall clock. The test still checks deletion and artifact retention. |

Each skipped test keeps upstream's body, so upstream's later edits to it merge
without a conflict. The fork's replacement for each is in the fork folder named
in the comment on that line.

## Adding a test

- Put it in the component's `nntin` folder, never next to upstream's tests.
- Test through exported API. If the code has no seam, add a wiring guard and say
  in its `why` which behaviour is at risk.
- When a fork change makes an upstream test wrong, skip that test in place with
  a one-line `// NNTin fork:` comment, add the replacement in the fork folder,
  and add a row to the table above.
