---
name: nntin-upstream-merge
description: Merge a new upstream agent-orchestrator release into the NNTin fork of AO by hand, keeping the fork's Authentik sign-in, account-free remote hosts and own app identity working, and then improve this skill from what the merge taught. Use this whenever the user wants to update, sync, upgrade, rebase or merge the fork with upstream, agent-orchestrator or a new AO version (vX.Y.Z); asks how far behind the fork is or what a merge would cost; hits conflicts or failing `nntin` tests after pulling upstream; or adds, changes or removes any `NNTin fork` code, since the inventory and tests here must change with it. Use it for dry runs and forecasts too.
---

# Merge upstream into the NNTin fork

The fork is a handful of commits on top of an upstream release. Upstream lands
dozens of commits a day, many in the same remote-access files the fork edits,
so a merge is part mechanical and part re-engineering. This skill holds what
earlier merges learned. Following it is half the job; the other half is the
last step, which writes what this merge taught back into the skill.

Design of the fork: `docs/nntin/authentik-remote-auth.md`. Its tests:
`docs/nntin/testing.md`.

## Ground rules

- **Merge stable releases only** (tags like `v0.15.1`, no suffix). The daemon
  and both apps must run the same release line, and nightlies change under you.
- **Work on a branch** named `nntin/merge-<tag>`. `main` is what gets built and
  deployed, so it moves only when the merge is verified.
- **Commit, push and open a pull request only when the user asked for it.**
- **Upstream is read-only.** Never push to the `upstream` remote, and never
  change a local upstream clone you fetch from.
- **Never weaken a fork test to get a green run.** The suites are the only
  proof that the fork still does what it exists for. If you think a test is
  wrong, say why and ask.
- **On the NUC, one heavy command at a time, each with a time limit.** Builds,
  installs and test suites share one slot through `ao-heavy`;
  `scripts/run-fork-tests.sh` already uses it. A command that hangs keeps the
  slot and blocks every other project, so run local test commands under
  `timeout`, and look at the process tree when one overruns instead of waiting.

## Before you start

Read the last two entries of `references/merge-log.md` and all of
`references/conflict-playbook.md`. They say what moved last time, which
searches catch silent breakage, and what the owner has decided or still has to
decide.

Set up the machine with `scripts/setup.sh` (`--check` only reports). It finds
Go, or prints how to install the version `backend/go.mod` names (the NUC has no
system Go; a user install under `~/.local/share/go<version>` works and the
scripts find it), and runs `npm ci` in the root, `frontend/`,
`packages/product-ui/` and `packages/mobile/`. Run it again after the merge:
upstream's lockfiles change.

A routine release, where the forecast shows no new kind of change, is:

```bash
export AO_UPSTREAM=<local upstream clone>            # optional, saves the download
scripts/setup.sh && scripts/fork-status.sh           # steps 1-2 start
scripts/check-inventory.sh && scripts/verify-merge.sh --fast
scripts/fork-overlap.sh <tag>                        # step 3: report it
git switch -c nntin/merge-<tag> && git merge --no-ff --no-commit <tag>
# resolve (step 5), audit (step 7), then:
scripts/setup.sh && scripts/verify-merge.sh          # steps 6 and 8
scripts/check-inventory.sh                           # after step 9
```

Keep a scratch notes file for this merge outside the repository. Write down
every surprise as it happens: a step here that was wrong or missing, a conflict
the playbook did not predict, a command that failed, time lost. Step 12 is
written from those notes, and they are much easier to take than to reconstruct.

## Steps

The scripts are in `.agents/skills/nntin-upstream-merge/scripts/`, written
`scripts/` below. Run them from anywhere inside the repository. They fetch
upstream's release tags themselves: the fork's remote carries none past the
first, and without them a fresh clone finds the wrong base. Set `AO_UPSTREAM`
to a local upstream clone to fetch without downloading.

1. **See where the fork stands.** `scripts/fork-status.sh` prints the release
   the fork is based on, its own commits, and the newest stable release. That
   release is the target unless the user named another.

2. **Check the starting point.** Run `scripts/check-inventory.sh` and
   `scripts/verify-merge.sh --fast` (compile, type checks, the three fork
   suites). Both must pass before the merge. Otherwise you
   cannot tell damage the merge did from damage that was already there. Fix or
   report what fails first.

3. **Forecast.** `scripts/fork-overlap.sh <tag>` lists the files both sides
   changed, the upstream commits about remote access or sign-in that touch
   fork-edited files, fork-edited files upstream moved or deleted, new locale
   files, and the conflicts of a merge computed in memory, without touching the
   working tree. Older Git versions use a temporary detached worktree.
   Read the pull requests of the listed commits that change how a
   host authenticates or pairs (`gh pr view <n> --repo OrchestratorInc/agent-orchestrator`),
   and skim `gh release view <tag> --repo OrchestratorInc/agent-orchestrator`.

   Tell the user the size (files, hunks), the hard parts, and anything under
   "Owner decisions" in the playbook that this release brings into play: an
   answered decision that now has to be built, or a new question. Get an answer
   to a new question before you resolve the files it affects.

4. **Start the merge.**

   ```bash
   git switch -c nntin/merge-<tag>
   git merge --no-ff --no-commit <tag>
   ```

5. **Resolve by kind, cheapest first**, using the playbook's section for each:
   generated files (take upstream's now, regenerate in step 8), lockfiles,
   translations, upstream test files, then source files. For a source file,
   read its row in `references/fork-inventory.md` before the conflict. The row
   says what must be true afterwards; the conflict only shows what the lines
   used to look like. Start from upstream's side and add the fork's behaviour.

6. **Make it compile.** Run `scripts/setup.sh`. Regenerate with `npm run api`
   before the first type check if you took upstream's generated files during
   conflict resolution. Run `scripts/verify-merge.sh --fast` for Go build,
   vet and gofmt, both type checks, and the fork suites. A full
   `scripts/verify-merge.sh` includes those checks.

7. **Audit for breakage without a conflict.** Run the searches in the
   playbook's audit section and read every hit that is new in this release.

8. **Regenerate, then test, narrow to wide.** `scripts/verify-merge.sh`
   runs, in order and each under a time limit: the step 6 checks, the fork
   suites, `npm run api` with a check that the generated files differ from the
   release only by the fork's added identity `auth` field, upstream's Go tests
   for `httpd`, `mobilebridge` and `oidcauth` (with the fork's `AO_OIDC_*`
   variables unset, which otherwise fail upstream's identity test), the named
   desktop test files, and all of mobile `lib`. It ends with a PASS/FAIL line
   per step and the log of each failure, and marks the known Node 22
   remote-proxy timeout as not the fork. Stage the generated files if it says
   they changed.

   A failing behaviour test means the fork's behaviour changed. A failing
   wiring guard means its hunk was dropped or moved: restore the behaviour,
   then update the pattern.

   The desktop files are named in the script (`DESKTOP_TESTS`); extend the list
   when a merge moves the remote-host code. Do not run all of `src/main`
   locally: some tests there need the Electron binary, and on a machine where
   it never downloaded the run hangs in `node_modules/electron/install.js`.
   Leave upstream's full suites to CI. `references/conflict-playbook.md` lists
   tests and CI jobs known to fail for reasons that are not the fork.

9. **Bring the fork's documents up to date.** Update the inventory rows and its
   "Last checked against" line, the release named in
   `docs/nntin/authentik-remote-auth.md` and in `deploy/nntin/UPSTREAM_VERSION`
   (the image takes its runtime from that release), and the adapted-test table
   in `docs/nntin/testing.md`. `scripts/check-inventory.sh` must pass again; during
   an uncommitted merge it compares against the release being merged.

10. **Commit.** One merge commit, message `chore(nntin): merge upstream <tag>`;
    the step 12 edits may follow as a second commit on the branch. If the user
    asked for it, push the branch and open a pull request, or, if the owner
    says so, push straight to `main` after checking that it is a fast-forward
    (`git fetch origin && git merge-base --is-ancestor origin/main HEAD`). The
    check to watch is **NNTin fork tests** from `.github/workflows/nntin-fork.yml`
    (`gh run list --repo NNTin/ao --branch main --limit 3`).

11. **After `main` has the merge, rebuild what runs**, daemon and apps
    together, because the apps refuse a host with a different API version.
    Pushing `main` does most of it (`docs/nntin/kubernetes.md`): **NNTin
    release** publishes the image and the chart, which Flux in
    `NNTin/lair.nntin.xyz` rolls out. After the checks pass on the target
    revision, dispatch **NNTin APK** and **NNTin Windows** if client releases
    were requested. Download the signed APK and unsigned Windows installer,
    verify their checksums, and attach them to separate tagged releases from
    an authenticated release session. The public build jobs only upload
    artifacts. See `docs/nntin/android-build.md` and `docs/nntin/windows-build.md`.
    The Compose host in nntin-labs, while it
    runs, is rebuilt on the NUC with `services/ao/ao-rebuild.sh --version <tag>`.
    When the server is back online, verify that
    `https://<host>/api/v1/identity` shows `"auth":{"type":"oidc",…}`, the
    desktop and the phone sign in through Authentik.

12. **Improve this skill.** See below. The merge is not finished without it.

## Improve this skill

Every merge teaches something this skill did not know: a file that moved, a
step in the wrong order, a search that would have found the bug in a minute.
If that stays in one conversation, the next merge pays for it again. So the
last step of every run, including a forecast or a merge you abandoned, is to
edit the skill, in the same branch as the merge so both are reviewed together.

Go through your notes and do each of these:

- **Log.** Add an entry to `references/merge-log.md` from its template. Be
  specific under "Changes to this skill".
- **Playbook.** In "Known moves", turn forecasts for this release into facts,
  correct the ones that were wrong, and add what you found. Add an audit search
  for anything the tests caught that a search could have caught sooner. Record
  each owner decision with its answer. Delete entries for code that no longer
  exists.
- **Inventory.** Update paths, kinds and needs, then run
  `scripts/check-inventory.sh`.
- **Tests.** Anything that broke and no fork test noticed is a gap in the
  suites. Add the test: a behaviour test if the code has a seam, a wiring guard
  if it does not.
- **Scripts.** If you typed the same sequence of commands twice, put it in
  `scripts/`. If a script misreported, fix it.
- **This file.** Fix any step that was wrong, missing or out of order, and
  remove any that did nothing. Keep it short enough to read at the start of a
  merge; details belong in `references/`.

The same applies outside a merge. When fork code changes for any reason,
update the inventory and the tests in that change, so the next merge starts
from a true map.

## When it goes badly

- **Far more conflicts than forecast, or the fork's design no longer fits
  upstream's code.** Stop and describe the choice to the owner: re-port the
  fork's change onto the new structure, or move to upstream's mechanism. Merging
  the stable releases in between, one at a time, makes each step smaller.
- **Back out.** Before the merge commit, `git merge --abort` restores the
  branch. Log the attempt anyway.
- **A release changes how remote hosts authenticate.** Treat it as a design
  change, not a conflict. Read upstream's pull request for the change and raise
  what it means for the fork before writing code.

## Reference files

| File | Read it |
| --- | --- |
| `references/merge-log.md` | At the start (last two entries) and at the end (write yours). |
| `references/conflict-playbook.md` | Before resolving: rules per kind of file, the audit searches, known moves, owner decisions. |
| `references/fork-inventory.md` | Before resolving any source file, and whenever fork code changes. |
