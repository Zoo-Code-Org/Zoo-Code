---- MODULE TaskCatalogSelection ----
(* Source: task history provider identity. Sink: createTaskWithHistoryItemUnlocked.
   Expect an unavailable saved profile or inline snapshot to refuse restore without changing selection.
   Review ratchet for #3092: added inline source after Claude reported fallback on restore. *)
(* Cost: two provider sources and two availability cases. Resolution is an oracle. *)
(* Settings Save must use its selected profile when the chat has inline settings. *)
(* Result: base passed in 16 distinct states. Restore and Settings Save fallback failed in 5 and 10 states. *)
CONSTANT Fallback
VARIABLES exists, active, result, source, settingsSource
vars == <<exists, active, result, source, settingsSource>>
Init == /\ source \in {"saved", "inline"} /\ exists \in BOOLEAN /\ active = "current" /\ result = "pending" /\ settingsSource = "pending"
Restore == /\ result = "pending"
           /\ result' = IF exists THEN source ELSE IF Fallback THEN active ELSE "unavailable"
           /\ UNCHANGED <<exists, active, source, settingsSource>>
SaveSettings == /\ settingsSource = "pending"
                /\ settingsSource' = IF Fallback /\ source = "inline" THEN source ELSE active
                /\ UNCHANGED <<exists, active, result, source>>
Spec == Init /\ [][Restore \/ SaveSettings]_vars
SettingsUseSelectedProfile == settingsSource \in {"pending", active}
TaskUsesSavedProfile == /\ active = "current"
                        /\ result = "pending" \/ result = IF exists THEN source ELSE "unavailable"
====
