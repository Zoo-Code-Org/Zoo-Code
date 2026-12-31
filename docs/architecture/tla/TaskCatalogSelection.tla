---- MODULE TaskCatalogSelection ----
(* Source: saved task profile name. Sink: taskProviderSnapshot.
   Expect a missing named profile to refuse task start without changing selection. *)
(* Cost: one saved request and two availability cases. Resolution is an oracle. *)
(* Result: base passed in 4 states. Fallback violated the invariant in 3 states. *)
CONSTANT Fallback
VARIABLES exists, active, result
vars == <<exists, active, result>>
Init == /\ exists \in BOOLEAN /\ active = "current" /\ result = "pending"
Restore == /\ result = "pending"
           /\ result' = IF exists THEN "saved" ELSE IF Fallback THEN active ELSE "unavailable"
           /\ UNCHANGED <<exists, active>>
Spec == Init /\ [][Restore]_vars
TaskUsesSavedProfile == /\ active = "current"
                        /\ result = "pending" \/ result = IF exists THEN "saved" ELSE "unavailable"
====
