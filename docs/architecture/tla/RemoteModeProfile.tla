---- MODULE RemoteModeProfile ----
\* Models ClineProvider.handleModeSwitch with the guard that a remote session passes.
\* Source: the profile that the new mode owns, which the user can edit at any time. Sink: the profile the task runs on.
\* Failure: a remote mode switch moves the task to a provider that remote control cannot use, which ends the session.
\* Invariant StaysOnRequired: the task keeps a profile of the required provider.
\* Invariant UsesMatch: a profile of the required provider that does not change is applied.
\* Property Finishes: each switch ends with the new mode on.
\* The values are "required", "other" and "missing". "missing" is a mode with no profile, or one without a provider.
\* The first check lets "missing" pass, as isOnProvider does. The check on the loaded profile then keeps the current one.
\* RemoteModeProfileMC.tla holds the model-checking settings. Each variant there turns off one or both checks.
\* Result: "None" and "Once" fail StaysOnRequired. "Once" fails when an edit lands between the check and the load. Both checks hold.
\* Review: 0 covered, 1 added (PR 2014, CodeRabbit: provider change between the check and the activation), 2 gap.
\* The gaps are another task that the user opens during the switch, and the profile name that the store keeps after
\* a refusal. ClineProvider.sticky-mode.spec.ts tests them.
\* Scope: the setting lockApiConfigAcrossModes is off, which is its default. handleModeSwitch reads it once at the
\* start. When it is on, every switch keeps the current profile, so UsesMatch does not apply. The same spec tests it.
\* Findings about this file: 2 (the first check refused "missing", which the code lets pass; the settings were in this file).
\* Not modeled: the organization allow-list. The same two checks read it.
\* Configs: RemoteModeProfile.cfg must pass. Must fail: .None (no check) and .Once (only the first check), on StaysOnRequired.
\* Cost: each run takes under 5 seconds. Agent time is not measured.

VARIABLES owned, first, edited, step, keep, active
vars == <<owned, first, edited, step, keep, active>>

Providers == {"required", "other", "missing"}
Usable(p) == p = "required"
OnProvider(p) == p \in {"required", "missing"}

\* The check before the switch, and the check on the loaded profile. Each one that is true keeps the current profile.
KeepsBefore(p) == ~OnProvider(p)
KeepsLoaded(p) == ~Usable(p)

\* The session is on, so the current profile has the required provider. "current" is that profile.
Init == /\ owned \in Providers /\ first = owned /\ edited = FALSE /\ step = "check" /\ keep = FALSE /\ active = "current"

\* The user saves another provider in the profile that the new mode owns.
Edit(p) == /\ step # "done" /\ p # owned
           /\ owned' = p /\ edited' = TRUE
           /\ UNCHANGED <<first, step, keep, active>>

Check == /\ step = "check"
         /\ keep' = KeepsBefore(owned)
         /\ step' = "apply"
         /\ UNCHANGED <<owned, first, edited, active>>

\* The switch loads the profile and applies it. A missing profile keeps the current one.
Apply == /\ step = "apply"
         /\ active' = IF keep \/ owned = "missing" \/ KeepsLoaded(owned) THEN "current" ELSE owned
         /\ step' = "done"
         /\ UNCHANGED <<owned, first, edited, keep>>

Next == (\E p \in Providers : Edit(p)) \/ Check \/ Apply

Spec == Init /\ [][Next]_vars /\ WF_vars(Check) /\ WF_vars(Apply)

TypeOK == /\ {owned, first} \subseteq Providers /\ edited \in BOOLEAN /\ keep \in BOOLEAN
          /\ step \in {"check", "apply", "done"} /\ active \in {"current", "required", "other"}

StaysOnRequired == active # "other"
UsesMatch == step = "done" /\ ~edited /\ first = "required" => active = "required"
Finishes == <>(step = "done")

====
