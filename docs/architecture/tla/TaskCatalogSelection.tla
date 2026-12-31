---- MODULE TaskCatalogSelection ----
(* Source: task history provider identity. Sink: createTaskWithHistoryItemUnlocked.
   Expect an unavailable saved profile or inline snapshot to refuse restore without changing selection.
   Review ratchet for #3092: added inline source after Claude reported fallback on restore. *)
(* Cost: two provider sources and two availability cases. Resolution is an oracle. *)
(* Result: base passed in 8 states. Fallback violated the invariant in 5 states. *)
CONSTANT Fallback
VARIABLES exists, active, result, source
vars == <<exists, active, result, source>>
Init == /\ source \in {"saved", "inline"} /\ exists \in BOOLEAN /\ active = "current" /\ result = "pending"
Restore == /\ result = "pending"
           /\ result' = IF exists THEN source ELSE IF Fallback THEN active ELSE "unavailable"
           /\ UNCHANGED <<exists, active, source>>
Spec == Init /\ [][Restore]_vars
TaskUsesSavedProfile == /\ active = "current"
                        /\ result = "pending" \/ result = IF exists THEN source ELSE "unavailable"
====
