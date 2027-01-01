---- MODULE ProviderCatalogProvision ----
(* Source: ProviderCatalogStore.open and provision. Sink: a second legacy import.
   An interrupted first migration may retry. A committed catalog or reset must never retry it.
   Cost: one reservation, one store outcome, one recover or reset and one later open. *)
(* Result: base passed in 5 distinct states. IgnoreReservation failed NoReimport in 6 distinct states. *)
CONSTANT IgnoreReservation
VARIABLES reservation, secret, attemptedImport
vars == <<reservation, secret, attemptedImport>>
Init == /\ reservation = "absent"
        /\ secret = "absent" /\ attemptedImport = FALSE
Reserve == /\ reservation = "absent" /\ secret = "absent"
           /\ reservation' = "initializing" /\ attemptedImport' = TRUE
           /\ UNCHANGED secret
Store == /\ reservation = "initializing" /\ secret = "absent"
         /\ secret' \in {"absent", "matching"}
         /\ UNCHANGED <<reservation, attemptedImport>>
Finalize == /\ reservation = "initializing" /\ secret = "matching"
            /\ reservation' = "ready" /\ attemptedImport' = FALSE
            /\ UNCHANGED secret
Reset == /\ reservation # "absent"
         /\ reservation' = "ready" /\ secret' \in {"absent", "matching"} /\ attemptedImport' = FALSE
Open == /\ reservation # "absent" /\ secret = "absent"
        /\ attemptedImport' = (reservation = "initializing" \/ IgnoreReservation)
        /\ UNCHANGED <<reservation, secret>>
Spec == Init /\ [][Reserve \/ Store \/ Finalize \/ Reset \/ Open]_vars
NoReimport == reservation = "ready" => ~attemptedImport
====
