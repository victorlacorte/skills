---
name: orchestrate
description: Delegate implementation, research, codebase exploration and checks to fresh subagents, in the current harness or in another one through agent-dispatch as configured per project, then review their reports and changes.
disable-model-invocation: true
---

# Orchestrate

Needs Node 22.18 or later (type stripping on by default) and an authenticated `gh` on the machine that runs you, for the scripts under `references/core/scripts/`. Run `node <this skill's directory>/references/core/scripts/settings.ts` in the project checkout, then read [the delegation workflow](references/core/workflow.md) and follow it, starting with its Settings section.
