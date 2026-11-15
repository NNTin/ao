---
name: nntin-upstream-merge
description: Merge a new upstream agent-orchestrator release into the NNTin fork of AO by hand, keeping the fork's Authentik sign-in, account-free remote hosts and own app identity working, and then improve this skill from what the merge taught. Use this whenever the user wants to update, sync, upgrade, rebase or merge the fork with upstream, agent-orchestrator or a new AO version (vX.Y.Z); asks how far behind the fork is or what a merge would cost; hits conflicts or failing `nntin` tests after pulling upstream; or adds, changes or removes any `NNTin fork` code, since the inventory and tests here must change with it. Use it for dry runs and forecasts too.
---

# Merge upstream into the NNTin fork

Read and follow [`../../../.agents/skills/nntin-upstream-merge/SKILL.md`](../../../.agents/skills/nntin-upstream-merge/SKILL.md) completely before fetching, merging or resolving anything. That file is the canonical cross-agent workflow for this repository, and its scripts and reference files live beside it.
