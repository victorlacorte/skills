# Native subagents

Workers are the current harness's own subagents. Read [the harness file](../roles.md#harnesses) whose native spawn tool you have: its Defaults and Native spawning sections, which also say how to wait.

Native spawning cannot set a working directory or access: subagents act within the session's, directed by the brief's absolute paths. Before dispatch, confirm the session allows what [the assignment](../roles.md#assignments) needs, or report a blocker.

Recovery: a native subagent does not survive its session, so an item left `running` has no recovery; follow the workflow's lost-attempt rule. Usage is in the harness file's Usage and timing section.
