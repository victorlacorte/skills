# Review round

Local code review of a branch's commits by a fleet of cheap subagents, coordinated by the session that invokes the skill.

## Language

**Review round**:
One run of the skill over a commit range the orchestrator chooses: one report per reviewer, then their triage. Fixing findings is outside it.
_Avoid_: Review pass, review batch

**Reviewer**:
A subagent that reads code and writes one report, never changing source files.
_Avoid_: Worker, review agent

**Pair**:
A module and its test file, reviewed together by one reviewer.
_Avoid_: Module unit, couple

**Review unit**:
The neighboring changed paths one reviewer owns, with the unchanged partners of their pairs.
_Avoid_: Chunk, slice, scope

**Brief**:
The prompt a reviewer receives, rendered from the round's review units.
_Avoid_: Prompt, instructions

**Report**:
The Markdown file a reviewer writes with its findings.
_Avoid_: Results, output

**Triage**:
The orchestrator's pass over a round's reports that merges duplicates, checks findings against the code and gives each one an outcome.
_Avoid_: Reduce, summary

**Outcome**:
The decision triage gives a finding: Fix (confirmed and in scope), Dismiss (wrong or moot, with evidence) or Ask (needs the user's decision).
_Avoid_: Verdict, status
