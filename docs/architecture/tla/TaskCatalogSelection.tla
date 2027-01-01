---- MODULE TaskCatalogSelection ----
(* Source: task history provider identity. Sink: createTaskWithHistoryItemUnlocked.
   Expect an unavailable saved profile or inline snapshot to refuse restore without changing selection.
   Review ratchet for #3092: added inline source after Claude reported fallback on restore. *)
(* Cost: two provider sources and two availability cases. Resolution is an oracle. *)
(* Settings Save must use its selected profile when the chat has inline settings. *)
(* Review ratchet: an unintended live task rebind failed ImplicitActionsKeepInlineTask in 11 distinct states. *)
(* Result: Base passed in 24 distinct states. Restore fallback, lost snapshot and Settings Save fallback failed in 5, 20 and 11 states. *)
CONSTANTS Fallback, KeepInlineSnapshot, RebindOnSave
VARIABLES exists, active, result, source, settingsSource, detached, taskProvider
vars == <<exists, active, result, source, settingsSource, detached, taskProvider>>
Init == /\ source \in {"saved", "inline"} /\ exists \in BOOLEAN /\ active = "current" /\ result = "pending" /\ settingsSource = "pending" /\ detached = FALSE /\ taskProvider = source
(* A child returns, or parent restoration follows failed child startup. *)
DetachTask == /\ source = "inline" /\ ~detached /\ result = "pending"
               /\ detached' = TRUE /\ UNCHANGED <<exists, active, result, source, settingsSource, taskProvider>>
Restore == /\ result = "pending"
           /\ result' = IF exists /\ (~detached \/ KeepInlineSnapshot) THEN source ELSE IF Fallback THEN active ELSE "unavailable"
           /\ UNCHANGED <<exists, active, source, settingsSource, detached, taskProvider>>
SaveSettings == /\ settingsSource = "pending"
                /\ taskProvider' = IF RebindOnSave THEN active ELSE taskProvider
                /\ settingsSource' = IF Fallback /\ source = "inline" THEN source ELSE active
                /\ UNCHANGED <<exists, active, result, source, detached>>
(* Mode, rename and delete can select a new saved profile without a request to rebind the task. *)
ActivateAutomatically == /\ taskProvider' = IF RebindOnSave THEN active ELSE taskProvider
                         /\ UNCHANGED <<exists, active, result, source, settingsSource, detached>>
Spec == Init /\ [][DetachTask \/ Restore \/ SaveSettings \/ ActivateAutomatically]_vars
SettingsUseSelectedProfile == settingsSource \in {"pending", active}
ImplicitActionsKeepInlineTask == source = "inline" => taskProvider = source
TaskUsesSavedProfile == /\ active = "current"
                        /\ result = "pending" \/ result = IF exists THEN source ELSE "unavailable"
====
