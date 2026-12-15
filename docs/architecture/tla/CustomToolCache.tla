------------------------- MODULE CustomToolCache -------------------------
(* Sources: CustomToolRegistry.import and runEsbuild. Sink: import(bundle.mjs).
Failure: A reader imports a partial, loose, or unchecked bundle. A failed writer leaves a pending file. *)
(* VisibleIsReady: Readers see only complete, private, checked bundles.
FailedIsClean: Failed writers leave no pending file. The compiler and filesystem checks are oracles. *)
(* Expectation: Direct publication fails VisibleIsReady. Keeping a failed writer in pending fails FailedIsClean.
Findings: Replay of old publication fails 3 of 4 cases. No false alarm found. The model does not prove the code. *)
(* Path normalization, cleanup guards, and the Windows constructor rule are fixed inputs, not state.
Runtime tests check them. Round 11 removed their constant-only invariants. *)
(* Review ratchet, PR #2485, all custom tool cache specs: Added 19, covered 7, gap 13 across eleven rounds.
Rounds 1 to 9: added 14, covered 2, gap 12. Gaps cover test routing, defaults, module placement, and PR metadata. *)
(* Round 10, supplied review at 0c14b2cf13: Added 4 (1 to 4), covered 5 (5 to 9), gap 1 (10, PR structure).
CustomToolLoadReport added finding 2. CustomToolCacheRecovery records findings 1, 3, and 4. *)
(* Round 11, local review: 2 findings about the spec files. Added 1, gap 0.
Nine invariants restated a constant: six here, two in CustomToolImport, one in CustomToolLoadReport. *)
(* Round 11 result: Those invariants, both modules, and five sabotage configs are removed.
FailedIsClean could not fail. CleanFailedPending and KeepPending make it fail. This is the added check. *)
(* TLC, round 11: CustomToolCache.cfg passes both invariants (49 states). Direct fails VisibleIsReady (2 states).
KeepPending fails FailedIsClean (5 states). Each run takes under 2 seconds. *)
(* Cost: One agent per round, about 3 to 10 minutes each. Round 11 took about 15 minutes, no delegates.
Gate: check.sh CustomToolCache. The runner selects CustomToolCacheMC for the writer bound. *)
EXTENDS Naturals, TLC
CONSTANTS AtomicPublish, CleanFailedPending, Writers
VARIABLES phase, published, pending
vars == <<phase, published, pending>>
Init == /\ phase = [w \in Writers |-> "idle"]
        /\ published = "absent"
        /\ pending = {}
Start(w) == /\ phase[w] = "idle"
            /\ phase' = [phase EXCEPT ![w] = "writing"]
            /\ pending' = pending \cup {w}
            /\ published' = IF AtomicPublish THEN published ELSE "partial"
Finish(w) == /\ phase[w] = "writing"
             /\ phase' = [phase EXCEPT ![w] = "complete"]
             /\ published' = IF AtomicPublish THEN published ELSE "readable"
             /\ UNCHANGED pending
Restrict(w) == /\ phase[w] = "complete"
               /\ phase' = [phase EXCEPT ![w] = "private"]
               /\ UNCHANGED <<published, pending>>
Check(w) == /\ phase[w] = "private"
            /\ phase' = [phase EXCEPT ![w] = "checked"]
            /\ UNCHANGED <<published, pending>>
Publish(w) == /\ phase[w] = "checked"
              /\ phase' = [phase EXCEPT ![w] = "done"]
              /\ published' = "ready"
              /\ pending' = pending \ {w}
Fail(w) == /\ phase[w] \in {"writing", "complete", "private", "checked"}
           /\ phase' = [phase EXCEPT ![w] = "failed"]
           /\ pending' = IF CleanFailedPending THEN pending \ {w} ELSE pending
           /\ UNCHANGED published
Next == \E w \in Writers : Start(w) \/ Finish(w) \/ Restrict(w) \/ Check(w) \/ Publish(w) \/ Fail(w)
Spec == Init /\ [][Next]_vars
VisibleIsReady == published \in {"absent", "ready"}
FailedIsClean == \A w \in Writers : phase[w] = "failed" => w \notin pending
=============================================================================
