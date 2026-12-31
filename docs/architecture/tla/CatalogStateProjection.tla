---- MODULE CatalogStateProjection ----
(* Source: an optional catalog and its active profile. Sink: ClineProvider.getState, createTask and synchronous public API reads.
   A configured catalog with no usable selection must not revive legacy settings.
   Cost: two storage modes and two read outcomes. The catalog read is an oracle. *)
(* Result: base passed in 8 states. LegacyFallback failed CatalogIsAuthoritative in 7 states. *)
CONSTANT LegacyFallback
VARIABLES enabled, readable, source
vars == <<enabled, readable, source>>
Init == /\ enabled \in BOOLEAN /\ readable \in BOOLEAN /\ source = "pending"
Project == /\ source = "pending"
           /\ source' = IF enabled /\ readable THEN "catalog"
                        ELSE IF ~enabled \/ LegacyFallback THEN "legacy" ELSE "unavailable"
           /\ UNCHANGED <<enabled, readable>>
Invalidate == /\ enabled /\ source = "catalog"
              /\ source' = "unavailable" /\ readable' = FALSE
              /\ UNCHANGED enabled
Spec == Init /\ [][Project \/ Invalidate]_vars
CatalogIsAuthoritative == enabled => source # "legacy"
====
