---- MODULE ProviderImportLock ----
(* PR #2990 review ratchet. Source: overlapping global and provider keys.
   Sink: import's withProviderSettingsMutation callback calls setValues.
   Failure: a global rateLimitSeconds reaches the provider writer again while
   its caller holds the non-reentrant provider lock.
   Expected: a normal export can supply the key. Filtering active keys before
   the global write prevents the nested acquisition. Complete profiles supply
   their own limits. Duplicate global values cannot change unrelated profiles.
   Input overlap is an oracle. The model does not repeat the settings schema.
   Unit replay uses a real ContextProxy and saved-profile manager. It checks
   unset, zero, and nonzero profile limits, with a timeout guard. It checks
   that a duplicate global value leaves an existing local profile unchanged.
   Results: base passes; overlapping-key sabotage fails. Both real-code
   original overlap cases time out before the fix; all three pass after it.
   Cost: about ten minutes for the counterexample and replay. The model is not code.
*)
CONSTANT FilterActiveGlobals
VARIABLES phase, hasOverlap, held
vars == <<phase,hasOverlap,held>>
Init == /\ phase = "start" /\ hasOverlap \in BOOLEAN /\ held = FALSE
Enter == /\ phase = "start" /\ phase' = "globals" /\ held' = TRUE /\ UNCHANGED hasOverlap
Globals == /\ phase = "globals"
           /\ phase' = IF hasOverlap /\ ~FilterActiveGlobals THEN "nested" ELSE "active"
           /\ UNCHANGED <<hasOverlap,held>>
Commit == /\ phase = "active" /\ phase' = "done" /\ held' = FALSE /\ UNCHANGED hasOverlap
Next == Enter \/ Globals \/ Commit
NoNestedProviderAcquire == ~(held /\ phase = "nested")
Spec == Init /\ [][Next]_vars
====
