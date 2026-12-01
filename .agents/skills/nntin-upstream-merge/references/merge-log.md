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
