# Merge log

One entry per merge or forecast, newest first. Read the last two entries before
starting a merge. Write the entry for your own merge before you report it done;
the "Changes to this skill" line is what makes the next merge easier.

## Entry template

```markdown
## <date> — <base tag> → <target tag> — merged | abandoned | forecast only

- **Forecast:** <conflicted files> files, <hunks> hunks (`fork-overlap.sh`).
- **Actual:** <conflicted files> files, <hunks> hunks. <How it differed from the forecast.>
- **Time:** <rough hours>, of which <where most of it went>.
- **Hard parts:** <files or concepts that needed real re-engineering, and what was done.>
- **Breakage without a conflict:** <what the audit or the tests caught that Git did not.>
- **Fork tests:** <which failed after the merge and why; which guards were updated.>
- **Decisions:** <owner decisions taken, with the answer.>
- **Not done:** <anything left open, with where it is tracked.>
- **Changes to this skill:** <every edit made to SKILL.md, the references and the scripts, or "none needed" with a reason.>
```

## 2026-12-18 — v0.15.8 → v0.16.1 — merged

- **Forecast and actual merge.** Eight files and 14 conflicting hunks in both
  runs. The release includes 968 commits beyond the previous base.
- **Conflict resolution.** Kept upstream's IPC return value and update
  requests, the fork's Authentik token handling, and upstream's mobile
  connection timeouts. Changed container startup to the renamed LAN-only
  CLI command.
- **Audit.** The new localhost tunnel and host update requests needed the
  fork's bearer helpers. The new attention route needed to recognize the
  Authentik desktop credential. Local removal uses the shared upstream
  helper without requiring an AO Cloud session.
- **Owner decisions.** Keep Authentik, paired devices, and pairing codes,
  and accept scoped agent tokens and secret-authenticated automation
  webhooks. Work on `main` and check CI before cutting the client releases.
- **Validation.** Pre-merge build, vet, type checks, and all fork suites
  passed on Node 24. Added fork tests for agent grants and revocation,
  webhook dispatch, and Authentik credentials on host update requests.
  The upstream mobile request-layer check caught unbounded Authentik
  discovery and token exchange calls. Moved them to the shared request layer.
  GitHub lint caught a startup error that still used `fmt.Errorf`. Switched
  it to upstream's stack-recording error helper. Backported the upstream
  wall-clock correction for the archive retention test. Kept the upstream
  release permissions check intact by moving publication out of the public
  build workflows. The workflows still produce installer and checksum files.
- **Changes to this skill.** Added a temporary-worktree fallback to
  `fork-overlap.sh` and verified that it reports 8 files and 14 hunks on Git
  2.34. Updated the playbook, inventory, and command guidance for v0.16.1.
  Recorded the Android and Windows release workflows and scoped the
  upstream Pages and stable-release steps to repositories that use them.

## 2026-12-01 — v0.14.10 → v0.15.8 — merged

Local merge commit on `nntin/merge-v0.15.8` (`015f31784`); not pushed, no
pull request, as asked.

- **Forecast:** 14 files, 29 hunks (`fork-overlap.sh v0.15.8`); 34 files
  changed by both sides, 744 upstream commits.
- **Actual:** 14 files, 29 hunks, exactly as forecast. The `v0.15.1` forecast
  in the playbook named every hard file correctly.
- **Time:** about 2.5 hours, of which roughly an hour went to setup (no Go on
  the NUC, no `node_modules`, a slow upstream fetch) and test runs, and the
  rest to `auth.go`, `remotes-main.ts` and the new backend tests.
- **Hard parts:** `auth.go`: OIDC mode became `authenticateOIDC` beside
  upstream's `authenticate`, with a new `CredentialOIDC` kind so upstream's
  `PairDevice` cannot turn an Authentik token into a device token (two new
  fork-edited upstream files: `requestscope/scope.go`,
  `client_time_zone_middleware.go`). `remotes-main.ts`: the sign-in branch
  placed around upstream's `pairOrReuse`. `remotes-store.ts`: both seal steps
  chained. Mobile: sign-in moved into `useManualConnect.ts`.
- **Breakage without a conflict:** upstream added `tr.json`, which lacked
  `remote.authentikHint`; two new upstream mobile tests failed at import
  because they render screens that now load `lib/oidc.ts`; the fork's IPC test
  harness lacked upstream's new required `cloudRequest`. Audit searches found
  no bypass.
- **Fork tests:** after resolving, desktop failed 3 of 86: two settings tests
  selected the password field by its old label, and the password-host IPC test
  saw upstream's new pairing request. Fixed by the new label and by pinning
  both requests (method, path, credential). Backend gained the device-token
  tests the owner decision asked for; each was checked by breaking
  `authenticateOIDC` on purpose. Final: backend 28 tests and subtests pass,
  desktop 86/86, mobile 44/44. Upstream: Go `httpd`, `mobilebridge`,
  `oidcauth` pass (controllers only with the OIDC variables unset); named
  desktop files 238 pass, 1 known Node 22 failure, 2 skipped; mobile `lib`
  5222/5222.
- **Decisions:** device tokens in OIDC mode built as decided on 2026-11-15.
  Choice made within it: refusals other than a revoked device keep
  `INVALID_TOKEN`, and a refused password still counts toward the lockout.
- **Not done:** step 11 (rebuild and deploy), since `main` did not move. Small
  open edges, for the owner: (1) in OIDC mode a paired device can still be
  issued an AO account token, which the listener refuses in that mode; (2) on
  the desktop, typing a pairing code into a signed-in host's edit form pairs a
  device token, but the saved Authentik sign-in keeps taking precedence; (3)
  editing a signed-in machine on the phone goes through upstream's edit path,
  which the fork never adapted (unchanged from before).
- **Changes to this skill:** SKILL.md: setup before step 2 (Go install,
  `npm ci` in four places including the root, which `npm run api` needs),
  step 3 runs `git log` in the upstream clone, step 8 unsets the OIDC
  variables for upstream's Go tests and runs all of mobile `lib`.
  `check-inventory.sh` takes its base from `MERGE_HEAD` during a merge, so
  step 9 can pass before the commit. Playbook: "Known moves" rewritten from
  forecast to facts, audit table for v0.15.8, two non-fork failures, the
  import failure of new upstream mobile tests, the device-token decision marked
  built. Inventory: rows for the new and moved hunks, "Last checked against"
  v0.15.8. New wiring guards: the time-zone middleware's `CredentialOIDC` and
  both connect forms' Authentik placeholder.
  Follow-up the same day, at the owner's request to make the next update easy:
  `scripts/setup.sh` (toolchain check and `npm ci` in four places) and
  `scripts/verify-merge.sh` (steps 6 and 8 in one run, with a summary that
  marks known non-fork failures) replace the hand-typed command blocks;
  `fork-overlap.sh` now lists upstream commits about remote access that touch
  fork-edited files, fork-edited files upstream moved, and new locales;
  `lib.sh` fetches upstream's release tags, because the fork's remote carries
  only `v0.14.10` and a fresh clone would otherwise take that as the base.
  SKILL.md gained a short command sequence for a routine release.
  Pushed to `main` (owner's request). CI there: **NNTin fork** passed, but
  upstream's `bare-error-ratchet` failed (926 plain `Error`s against a
  baseline of 917, all 9 from the fork's mobile `oidc.ts`), which no local
  step had run. Fixed by `AoError` with `OIDC_*` codes, and
  `verify-merge.sh` now runs upstream's source-reading test list. Also not the
  fork: `go / storage-race` timed out in untouched storage code, and the docs
  Pages deploy has no Pages site on the fork.

## 2026-11-15 — v0.14.10 → v0.15.1 — forecast only

No merge was made. The fork's owner chose to keep the fork and merge by hand at
a later date; this entry records the starting point.

- **Forecast:** 14 files, 26 hunks (`fork-overlap.sh v0.15.1`, run in a scratch
  clone). Upstream was 252 commits ahead after nine days; 32 files were changed
  by both sides. Before the fork's tests were moved out of upstream's test
  files the same merge showed 27 hunks.
- **Actual:** not merged.
- **Hard parts expected:** `httpd/auth.go` (upstream moved authentication into
  `authState.authenticate`), `main/remotes-main.ts` (add and update rebuilt
  around device-token exchange), `ManualConnectSheet.tsx` (rewritten, logic
  moved to `useManualConnect.ts`). Details in `conflict-playbook.md`.
- **Fork tests:** before this date the fork's tests sat inside upstream's test
  files and packages, where they conflicted too. They now live in
  `backend/nntin/`, `frontend/src/nntin/` and `packages/mobile/nntin/`, use
  exported API, and were checked by breaking fork hunks on purpose: each break
  failed at least one test. `frontend/src/main/remotes-main.test.ts` is
  identical to upstream again.
- **Decisions:** the owner answered two the same day. Device tokens are to be
  supported in OIDC mode once a release that has them is merged. The desktop's
  refresh token is to be encrypted at rest, which was done on `v0.14.10`
  (`remote-oidc-seal.ts`, `remote-oidc-keychain.ts`). Both are under "Owner
  decisions" in `conflict-playbook.md`.
- **Not done:** the merge itself.
- **Also fixed:** upstream's Go lint (`golangci-lint` v2.13.2) reported four
  findings in `backend/internal/oidcauth/oidcauth.go`, which would have failed
  upstream's lint job on the fork. The packages the fork edits now report none.
- **Changes to this skill:** the skill was created with this entry. The scripts
  were run against a scratch clone with `v0.15.1` fetched; steps 5 to 10 of
  SKILL.md have never been executed and are the most likely to need correction.
  The first correction came the same day. Step 8 said to run all of
  `frontend/src/main`; doing that hung in an Electron download and held the
  NUC's shared job slot for 22 minutes. Step 8 now names the test files and
  sets a time limit, `run-fork-tests.sh` limits each suite, the ground rules
  ask for a time limit on every local run, and the playbook gained "Failures
  that are not the fork", which also covers the Go lint job timing out on a
  cold cache in this repository's first CI run.
