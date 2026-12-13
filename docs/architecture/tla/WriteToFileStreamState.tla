---- MODULE WriteToFileStreamState ----
\* Write_to_file stream-state teardown (tool side). Source: WriteToFileTool.teardownAfterInvalidToolCall,
\* onParameterParseFailure, and the presentAssistantMessage nativeArgs guard. Sink: the per-task stream-state


\* map (captured once, released once) and the diff-stream release. revertRan is an oracle at #1931.
\* Failures F1..F4, one sentence each:


\*  F1  A call that ends before handle() releases stream state with no revert, so a save persists unapproved content.
\*  F2  The teardown warning fires on a successful revert, or does not fire on a failed one.


\*  F3  A teardown releases another task's per-task stream state.
\*  F4  A task with no streamed delta releases stream state while the view stays partial.


\* Invariants: F1 RevertBeforeRelease, F2 WarnOnlyOnFailedRevert, F3 NoCrossTaskRelease,
\* F4 NoDeltaNoRelease: a release implies a streamed delta; a partial view at release implies a delta.

\* The F4 state (partial view, no delta) is modeled by PartialView; .NoDeltaReleases reaches a no-delta release.
\* EXPECTED: base cfg passes clean; each variant violates only its named invariant; low hundreds of states.


\* Configs: WriteToFileStreamState.cfg (Mode TeardownFirst, must pass) plus variants .ReleaseBeforeRevert (F1),
\* .WarnAlways (F2), .CrossTaskRelease (F3), .NoDeltaReleases (F4); Mode default in the body, MC module maps variants.


\* Ratchet: PR 2963 rounds 2026-12-13 15:15 and 18:30: 2 covered, 6 added, 1 gap. Covered: MC placement by the
\* MC extraction. Added: clear detector, consumed report, release vacuity, F4 view, both ratchet records.

\* Gap: liveness (eventual warning after a failed revert; safety-only model, no fairness).

\* Result: EXPECTED held. Base cfg passes clean at 625 distinct states. Each variant fails exactly its named
\* invariant: .ReleaseBeforeRevert 27 states, .WarnAlways 14, .CrossTaskRelease 127, .NoDeltaReleases 35.

\* Null result plus ratchet growth. Cost: the ten-config gate ran about 9 s wall (TLC 2.19); authoring and
\* iteration about 25 agent minutes; ratchet fix about 30 agent minutes.


\* Adjacency: StreamReadCancellation.tla shares the settlement pattern; RunStateKernel.tla keeps lifecycle ordering.
\* Not modeled: the guard catch and tool_result emission, owned-placeholder and abandoned-stream release (#1932).



Mode == "TeardownFirst"

\* Two tasks are enough for the identity and ordering interactions (folder run rule 4).
Tasks == {"t1", "t2"}

VARIABLES streamed, entry, released, releasedBy, reverted, warned, view, ended

vars == <<streamed, entry, released, releasedBy, reverted, warned, view, ended>>

\* reverted: none = no revert attempted, ok = revertChanges resolved, fail = it rejected.
RevertedDomain == {"none", "ok", "fail"}
ViewDomain == {"partial", "restored"}
ReleasedByDomain == Tasks \cup {"none"}

TypeOK ==
  /\ streamed \in [Tasks -> BOOLEAN]
  /\ entry \in [Tasks -> BOOLEAN]
  /\ released \in [Tasks -> BOOLEAN]
  /\ releasedBy \in [Tasks -> ReleasedByDomain]
  /\ reverted \in [Tasks -> RevertedDomain]
  /\ warned \in [Tasks -> BOOLEAN]
  /\ view \in [Tasks -> ViewDomain]
  /\ ended \in [Tasks -> BOOLEAN]

Init ==
  /\ streamed = [t \in Tasks |-> FALSE]
  /\ entry = [t \in Tasks |-> FALSE]
  /\ released = [t \in Tasks |-> FALSE]
  /\ releasedBy = [t \in Tasks |-> "none"]
  /\ reverted = [t \in Tasks |-> "none"]
  /\ warned = [t \in Tasks |-> FALSE]
  /\ view = [t \in Tasks |-> "restored"]
  /\ ended = [t \in Tasks |-> FALSE]

\* A delta streams: the map entry is captured and the view holds partial content.
\* The ~streamed guard keeps the capture once (sink rule).


Stream(t) ==
  /\ ~ended[t]
  /\ ~streamed[t]
  /\ streamed' = [streamed EXCEPT ![t] = TRUE]
  /\ entry' = [entry EXCEPT ![t] = TRUE]
  /\ view' = [view EXCEPT ![t] = "partial"]
  /\ UNCHANGED <<released, releasedBy, reverted, warned, ended>>

\* The diff view goes partial before any delta lands in the map: the F4 state.
\* The teardown can meet it, so the action is unconditional.


PartialView(t) ==
  /\ ~streamed[t]
  /\ view' = [view EXCEPT ![t] = "partial"]
  /\ UNCHANGED <<streamed, entry, released, releasedBy, reverted, warned, ended>>

\* The call ends before handle() runs: parse failure or the missing-nativeArgs guard.
CallEnds(t) ==
  /\ ~ended[t]
  /\ ended' = [ended EXCEPT ![t] = TRUE]
  /\ UNCHANGED <<streamed, entry, released, releasedBy, reverted, warned, view>>

\* The revert oracle: revertChanges is Promise<void> at #1931 landing, so the result is a
\* choice TLC tries (ok = resolved, fail = rejected).


RevertStep(t) ==
  /\ ended[t]
  /\ reverted[t] = "none"
  /\ \E r \in {"ok", "fail"} : reverted' = [reverted EXCEPT ![t] = r]
  /\ UNCHANGED <<streamed, entry, released, releasedBy, warned, view, ended>>

\* The release step. In the fixed mode it releases this task's captured entry after the
\* revert ran. Each variant mode relaxes exactly one rule and keeps the others.


ReleaseStep(t) ==
  /\ ended[t]
  /\ ~released[t]
  /\ \/ (Mode \in {"TeardownFirst", "WarnAlways"}
       /\ reverted[t] # "none"
       /\ entry[t]
       /\ released' = [released EXCEPT ![t] = TRUE]
       /\ releasedBy' = [releasedBy EXCEPT ![t] = t]
       /\ entry' = [entry EXCEPT ![t] = FALSE])
   \/ (Mode = "ReleaseFirst"
       /\ entry[t]
       /\ released' = [released EXCEPT ![t] = TRUE]
       /\ releasedBy' = [releasedBy EXCEPT ![t] = t]
       /\ entry' = [entry EXCEPT ![t] = FALSE])
   \/ (Mode = "CrossTask"
       /\ \E u \in Tasks \ {t} :
            /\ entry[u]
            /\ reverted[u] # "none"
            /\ ~released[u]
            /\ released' = [released EXCEPT ![u] = TRUE]
            /\ releasedBy' = [releasedBy EXCEPT ![u] = t]
            /\ entry' = [entry EXCEPT ![u] = FALSE])
   \/ (Mode = "NoDeltaReleases"
       /\ reverted[t] # "none"
       /\ released' = [released EXCEPT ![t] = TRUE]
       /\ releasedBy' = [releasedBy EXCEPT ![t] = t]
       /\ entry' = entry)
  /\ UNCHANGED <<streamed, warned, view, ended, reverted>>

\* The diff-stream release: the view is restored after the release step.
ResetStep(t) ==
  /\ ended[t]
  /\ view' = [view EXCEPT ![t] = "restored"]
  /\ UNCHANGED <<streamed, entry, released, releasedBy, reverted, warned, ended>>

\* The warning fires only on a failed revert in the fixed mode (F2).
WarnStep(t) ==
  /\ ended[t]
  /\ ~warned[t]
  /\ \/ (Mode = "WarnAlways"
       /\ warned' = [warned EXCEPT ![t] = TRUE])
   \/ (Mode # "WarnAlways"
       /\ reverted[t] = "fail"
       /\ warned' = [warned EXCEPT ![t] = TRUE])
  /\ UNCHANGED <<streamed, entry, released, releasedBy, reverted, view, ended>>

Next == \E t \in Tasks : (
  Stream(t) \/ CallEnds(t) \/ RevertStep(t) \/ ReleaseStep(t) \/ ResetStep(t) \/ WarnStep(t)
  \/ PartialView(t))

Spec == Init /\ [][Next]_vars

RevertBeforeRelease == \A t \in Tasks : released[t] => reverted[t] # "none"
WarnOnlyOnFailedRevert == \A t \in Tasks : warned[t] => reverted[t] = "fail"
NoCrossTaskRelease == \A t \in Tasks : released[t] => releasedBy[t] = t
NoDeltaNoRelease ==
  \A t \in Tasks : released[t] => streamed[t] /\ (view[t] = "restored" \/ streamed[t])

====
