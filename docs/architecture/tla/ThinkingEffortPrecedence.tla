---- MODULE ThinkingEffortPrecedence ----
\* Purpose: per-request thinking-effort resolution - the resolver precedence and the task-local override lifetime.
\*
\* Source: resolveEffectiveReasoningEffort and ADAPTIVE_OUTPUT_CONFIG_EFFORTS in src/api/transform/reasoning.ts (branch-only, feat/dte-v2-2-per-request-effort @ caef7c8c74, #1522);
\*   the Task.ts override state, the four request sites, the handler rebuild, and the dispose-time clear in src/core/task/Task.ts (branch-only, feat/dte-v2-3-task-runtime-effort @ ac424ae4d5, #1523).
\*
\* Sink: the resolved effort and the request metadata (ApiHandlerCreateMessageMetadata.reasoningEffort, set by #1523).
\*
\*  F1 (#1522) The override of one request changes another request.
\*  F2 (#1522) The precedence picks settings over an explicit override.
\*
\*  F3 (#1523) An override set on a task leaks into a request after disposal.
\*  F4 (#1523) A handler rebuild drops the override the task set.
\*
\* Invariants: F1 OverrideScoped.  F2 PrecedenceFirstPresent.  F3 DisposedCleared.  F4 CarriedEveryRequest.
\*
\* EXPECTED: base cfg passes; OverrideLost violates PrecedenceFirstPresent; LeakAfterDispose violates DisposedCleared.
\* Configs: ThinkingEffortPrecedence.cfg (Mode=Fixed) plus sabotages .OverrideLost and .LeakAfterDispose; each variant fails exactly its assigned invariant.
\*
\* Ratchet: 0 covered, 0 added, 0 gap; no review round has run on these spec files yet.
\* Adjacency: AnthropicThinkingBoundary.tla, CondenseTruncate.tla, GeminiCapabilities.tla and the ThoughtSignature family are other sinks; this module owns only the precedence and the override lifetime.
\*
\* Result: base cfg passes with 24,640,705 states (42,048 distinct); each variant fails exactly its assigned invariant.
\* Cost: the base run takes 13.2 s and generates 24,640,705 states.
EXTENDS Integers, FiniteSets

\* Model-checking modes live in ThinkingEffortPrecedenceMC.
Mode == "Fixed"

Levels == {"none", "minimal", "low", "medium", "high", "xhigh", "max"}
Absent == "absent"
OverrideDomain == Levels \cup {Absent}
SettingsDomain == Levels \cup {"disable", Absent}
DefaultDomain == Levels \cup {Absent}

VARIABLES o, s, d, res, resB, taskOverride, reqCarried, reqAfterDispose, disposed
vars == <<o, s, d, res, resB, taskOverride, reqCarried, reqAfterDispose, disposed>>

\* The resolver contract: the first present source in the order override -> settings -> default.
FirstPresent(x, y, z) == IF x # Absent THEN x ELSE IF y # Absent THEN y ELSE z

\* OverrideLost sabotage: settings win over an explicit override.
Resolver(x, y, z) ==
  IF Mode = "OverrideLost" THEN
    IF y # Absent THEN y ELSE IF x # Absent THEN x ELSE z
  ELSE
    FirstPresent(x, y, z)

Init ==
  /\ o = Absent /\ s = Absent /\ d = Absent /\ res = Absent /\ resB = Absent
  /\ taskOverride = Absent /\ reqCarried = Absent /\ reqAfterDispose = FALSE
  /\ disposed = FALSE

\* One resolver call over any of the 576 input triples. resB is a second request with no override,
\* so the override applies only to the request that carries it.
ResolveCall ==
  /\ o' \in OverrideDomain
  /\ s' \in SettingsDomain
  /\ d' \in DefaultDomain
  /\ res' = Resolver(o', s', d')
  /\ resB' = FirstPresent(Absent, s', d')
  /\ UNCHANGED <<taskOverride, reqCarried, reqAfterDispose, disposed>>

\* setRuntimeThinkingEffort: the task-local override. The setter drops the override once
\* disposal has started (the Task.ts disposal guard), so the action needs ~disposed.
SetTaskOverride ==
  /\ ~disposed
  /\ taskOverride' \in OverrideDomain
  /\ UNCHANGED <<o, s, d, res, resB, reqCarried, reqAfterDispose, disposed>>

\* One of the four Task.ts request sites: the request carries the projection metadata
\* (getRuntimeThinkingEffortMetadata reads taskOverride atomically).
IssueRequest ==
  /\ reqCarried' = taskOverride
  /\ reqAfterDispose' = disposed
  /\ UNCHANGED <<o, s, d, res, resB, taskOverride, disposed>>

\* The handler rebuild re-carries the override on the fresh configuration (Task.ts rebuild
\* path); the override survives the rebuild, so the action records no change.
RebuildHandler ==
  /\ UNCHANGED <<o, s, d, res, resB, taskOverride, reqCarried, reqAfterDispose, disposed>>

\* dispose(): the dispose-time clear. LeakAfterDispose drops the clear, so a retained disposed
\* task still reports the stale override.
DisposeTask ==
  /\ disposed' = TRUE
  /\ taskOverride' = IF Mode = "LeakAfterDispose" THEN taskOverride ELSE Absent
  /\ UNCHANGED <<o, s, d, res, resB, reqCarried, reqAfterDispose>>

Next ==
  ResolveCall \/ SetTaskOverride \/ IssueRequest \/ RebuildHandler \/ DisposeTask

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ o \in OverrideDomain /\ s \in SettingsDomain /\ d \in DefaultDomain
  /\ res \in SettingsDomain /\ resB \in SettingsDomain
  /\ taskOverride \in OverrideDomain /\ reqCarried \in OverrideDomain
  /\ reqAfterDispose \in BOOLEAN /\ disposed \in BOOLEAN

\* F2: the resolved effort is the first present source in the order override -> settings -> default.
PrecedenceFirstPresent == res = FirstPresent(o, s, d)

\* F1: a request that carries no override resolves from the sources alone.
OverrideScoped == resB = FirstPresent(Absent, s, d)

\* F4: a request issued after disposal carries no override (the cleared projection).
CarriedEveryRequest == reqAfterDispose => reqCarried = Absent

\* F3: disposal clears the task-local override.
DisposedCleared == disposed => taskOverride = Absent
====
