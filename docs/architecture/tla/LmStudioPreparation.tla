---- MODULE LmStudioPreparation ----
\* Source: forceFullModelDetailsLoad calls flushModels after a load in fetchers/lmstudio.ts.
\* Sink: flushModels in modelCache.ts must fetch a catalog from after the load.
\* Sources: getLMStudioModels preview failures and performPreparationTasks in ClineProvider.ts.
\* Sinks: committed metadata, the owned controller signal and the task controller slot.
\* Failure: a post-load refresh joins a pre-load flight and returns stale context.
\* Failure: a failed preview clears metadata, or cleanup clears another operation's controller.
\* Expect: Code holds. JoinOld, PreviewClear, NoAbort and ClearReplacement must fail.
\* PR #2170, findings 5 and 6: added the cancellation boundary and the history restore guard.
\* Finding 16 is covered by OwnedCleanup. Finding 19 corrects this header.
\* Failure: startup runs after cancellation, or history restore repeats the cancelled load.
\* Expect: UnfixedStart schedules a cancelled task. UnfixedRestore repeats a load.
\* Round counts: 1 covered (16), 2 added (5, 6), and 4 gaps (19–22).
\* Finding 19 is a header correction. Finding 20 needs the shared delegation model.
\* Findings 21 and 22 concern the progress control and error notification.
\* Result: Code holds in 80 states. All six variants violate an invariant.
\* Not modeled: shared-flight cancellation and refresh tickets. LmStudioLoad models those rules.
\* The old request's result is an oracle. Both loaded and stale context are valid responses.
\* Replay tests: modelCache.spec.ts, lmstudio.test.ts and ClineProvider.spec.ts.
\* Replay: ClineProvider.spec.ts cancels a held POST for new and saved tasks.
\* Cost: this model and its variants take under 10 seconds to check.
\* Simplification: one phase orders the boundaries. Input oracles replace HTTP and task setup.
EXTENDS Naturals
CONSTANT Mode
VARIABLES phase, oldVersion, returned, metadata, replaced, slot, aborted, cancelled, history, started, loadedAgain
vars == <<phase, oldVersion, returned, metadata, replaced, slot, aborted, cancelled, history, started, loadedAgain>>

Init == /\ phase = "load" /\ oldVersion \in {0, 1}
        /\ returned = 0 /\ metadata = TRUE /\ replaced \in BOOLEAN
        /\ slot = IF replaced THEN "replacement" ELSE "owned"
        /\ aborted = FALSE
        /\ cancelled \in BOOLEAN /\ history \in BOOLEAN
        /\ started = FALSE /\ loadedAgain = FALSE

\* The server load has finished. A new request sees version 1.
Refresh == /\ phase = "load"
           /\ returned' = IF Mode = "JoinOld" THEN oldVersion ELSE 1
           /\ phase' = "preview"
           /\ UNCHANGED <<oldVersion, metadata, replaced, slot, aborted, cancelled, history, started, loadedAgain>>

\* A failed settings preview cannot change committed runtime metadata.
Preview == /\ phase = "preview"
           /\ metadata' = (Mode # "PreviewClear")
           /\ phase' = "cleanup"
           /\ UNCHANGED <<oldVersion, returned, replaced, slot, aborted, cancelled, history, started, loadedAgain>>

Cleanup == /\ phase = "cleanup"
           /\ aborted' = (Mode # "NoAbort")
           /\ slot' = IF replaced /\ Mode # "ClearReplacement" THEN "replacement" ELSE "empty"
           /\ phase' = "startup"
           /\ UNCHANGED <<oldVersion, returned, metadata, replaced, cancelled, history, started, loadedAgain>>
Startup == /\ phase = "startup"
           /\ started' = (~cancelled \/ Mode = "UnfixedStart")
           /\ loadedAgain' = (cancelled /\ history /\ Mode = "UnfixedRestore")
           /\ phase' = "done"
           /\ UNCHANGED <<oldVersion, returned, metadata, replaced, slot, aborted, cancelled, history>>
Next == Refresh \/ Preview \/ Cleanup \/ Startup
Spec == Init /\ [][Next]_vars
PostLoadFresh == phase # "load" => returned = 1
PreviewPreserves == metadata
OwnedCleanup == phase \in {"startup", "done"} => aborted /\ slot = (IF replaced THEN "replacement" ELSE "empty")
CancelledPreparation == phase = "done" /\ cancelled => ~started
CancelRestoreSkipsLoad == phase = "done" /\ cancelled /\ history => ~loadedAgain
====
