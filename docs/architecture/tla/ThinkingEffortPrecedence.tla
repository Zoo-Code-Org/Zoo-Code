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
\* Invariants: F1 OverrideScoped.  F2 PrecedenceFirstPresent.  F3 DisposedCleared and CarriedEveryRequest.  F4 RebuildKeepsOverride.

\*
\* EXPECTED: base cfg passes; OverrideLost violates PrecedenceFirstPresent; LeakAfterDispose violates DisposedCleared; RebuildDrop violates RebuildKeepsOverride; SiblingLeak violates OverrideScoped.

\* Configs: ThinkingEffortPrecedence.cfg (Mode=Fixed) plus sabotages .OverrideLost, .LeakAfterDispose, .RebuildDrop and .SiblingLeak; each variant fails exactly its assigned invariant.
\*

\* Ratchet: PR #2969 review round. 2 covered, 2 added, 0 gap. The MC-module and comment-length
\* findings are covered by head. The rebuild finding added RebuildKeepsOverride, the sibling one a rule.

\* Adjacency: AnthropicThinkingBoundary.tla, CondenseTruncate.tla, GeminiCapabilities.tla and the ThoughtSignature family are other sinks; this module owns only the precedence and the override lifetime.

\*
\* Result: base cfg passes with 45,941,761 states (78,336 distinct); each variant fails exactly its assigned invariant.

\* Cost: the base run takes 9.8 s and generates 45,941,761 states.
EXTENDS Integers, FiniteSets

\* Model-checking modes live in ThinkingEffortPrecedenceMC.
Mode == "Fixed"

Levels == {"none", "minimal", "low", "medium", "high", "xhigh", "max"}
Absent == "absent"
OverrideDomain == Levels \cup {Absent}
SettingsDomain == Levels \cup {"disable", Absent}
DefaultDomain == Levels \cup {Absent}

VARIABLES o, s, d, res, resB, taskOverride, reqCarried, reqAfterDispose, reqAfterRebuild,
          disposed, expected, delivered
vars == <<o, s, d, res, resB, taskOverride, reqCarried, reqAfterDispose, reqAfterRebuild,
          disposed, expected, delivered>>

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
  /\ reqAfterRebuild = FALSE /\ disposed = FALSE /\ expected = Absent /\ delivered = Absent

\* One resolver call over any of the 576 input triples. The sibling request runs the same resolver,
\* so the SiblingLeak sabotage fails OverrideScoped when it leaks the override.

ResolveCall ==
  /\ o' \in OverrideDomain
  /\ s' \in SettingsDomain
  /\ d' \in DefaultDomain
  /\ res' = Resolver(o', s', d')
  /\ resB' = Resolver(IF Mode = "SiblingLeak" THEN o' ELSE Absent, s', d')
  /\ UNCHANGED <<taskOverride, reqCarried, reqAfterDispose, reqAfterRebuild, disposed, expected,
                 delivered>>

\* setRuntimeThinkingEffort: the task-local override. The setter drops the override once
\* disposal has started (the Task.ts disposal guard), so the action needs ~disposed.

SetTaskOverride ==
  /\ ~disposed
  /\ taskOverride' \in OverrideDomain
  /\ expected' = Absent
  /\ delivered' = Absent
  /\ reqAfterRebuild' = FALSE
  /\ UNCHANGED <<o, s, d, res, resB, reqCarried, reqAfterDispose, disposed>>

\* One of the four Task.ts request sites: the request carries the projection metadata
\* (getRuntimeThinkingEffortMetadata reads taskOverride atomically).

IssueRequest ==
  /\ reqCarried' = taskOverride
  /\ reqAfterDispose' = disposed
  /\ reqAfterRebuild' = (expected # Absent /\ ~disposed)
  /\ UNCHANGED <<o, s, d, res, resB, taskOverride, disposed, expected, delivered>>

\* The handler rebuild captures the override the task set and delivers it on the fresh
\* configuration. The RebuildDrop sabotage drops both the delivered value and taskOverride,
\* so the rebuild loses it.

RebuildHandler ==
  /\ expected' = taskOverride
  /\ delivered' = IF Mode = "RebuildDrop" THEN Absent ELSE taskOverride
  /\ taskOverride' = IF Mode = "RebuildDrop" THEN Absent ELSE taskOverride
  /\ reqAfterRebuild' = FALSE
  /\ UNCHANGED <<o, s, d, res, resB, reqCarried, reqAfterDispose, disposed>>

\* dispose(): the dispose-time clear. LeakAfterDispose drops the clear, so a retained disposed
\* task still reports the stale override.

DisposeTask ==
  /\ disposed' = TRUE
  /\ taskOverride' = IF Mode = "LeakAfterDispose" THEN taskOverride ELSE Absent
  /\ expected' = Absent
  /\ delivered' = Absent
  /\ reqAfterRebuild' = FALSE
  /\ UNCHANGED <<o, s, d, res, resB, reqCarried, reqAfterDispose>>

Next ==
  ResolveCall \/ SetTaskOverride \/ IssueRequest \/ RebuildHandler \/ DisposeTask

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ o \in OverrideDomain /\ s \in SettingsDomain /\ d \in DefaultDomain
  /\ res \in SettingsDomain /\ resB \in SettingsDomain
  /\ taskOverride \in OverrideDomain /\ reqCarried \in OverrideDomain
  /\ expected \in OverrideDomain /\ delivered \in SettingsDomain
  /\ reqAfterDispose \in BOOLEAN /\ reqAfterRebuild \in BOOLEAN /\ disposed \in BOOLEAN

\* F2: the resolved effort is the first present source in the order override -> settings -> default.
PrecedenceFirstPresent ==
  /\ (o # Absent) => res = o
  /\ (o = Absent /\ s # Absent) => res = s
  /\ (o = Absent /\ s = Absent) => res = d

\* F1: a request that carries no override resolves from the sources alone.
OverrideScoped == resB = FirstPresent(Absent, s, d)

\* F3: a request issued after disposal carries no override (the cleared projection).
CarriedEveryRequest == reqAfterDispose => reqCarried = Absent

\* F3: disposal clears the task-local override.
DisposedCleared == disposed => taskOverride = Absent

\* F4: a rebuild keeps the task override, both in the delivered value and for later requests.
RebuildKeepsOverride ==
  /\ delivered = expected
  /\ reqAfterRebuild => reqCarried = expected
====
