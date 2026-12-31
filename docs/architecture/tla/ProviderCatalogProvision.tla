---- MODULE ProviderCatalogProvision ----
(* Source: ProviderCatalogStore.open and provision. Sink: a second legacy import.
   Expect the first reservation or a surviving secret to block reimport.
   Cost: one attempt and one retry. Storage reads and locks are oracles. *)
(* Result: base passed in 6 states. IgnoreReservation violated NoReimport in 5 states. *)
CONSTANT IgnoreReservation
VARIABLES reserved, secret, phase, reimport
vars == <<reserved, secret, phase, reimport>>
Init == /\ reserved = FALSE /\ secret = FALSE /\ phase = "fresh" /\ reimport = FALSE
Reserve == /\ phase = "fresh" /\ phase' = "pending" /\ reserved' = TRUE
           /\ UNCHANGED <<secret, reimport>>
Settle == /\ phase = "pending" /\ phase' = "settled" /\ secret' \in BOOLEAN
          /\ UNCHANGED <<reserved, reimport>>
Retry == /\ phase = "settled" /\ phase' = "done"
         /\ reimport' = (~secret /\ (~reserved \/ IgnoreReservation))
         /\ UNCHANGED <<secret, reserved>>
Spec == Init /\ [][Reserve \/ Settle \/ Retry]_vars
NoReimport == ~reimport
====
