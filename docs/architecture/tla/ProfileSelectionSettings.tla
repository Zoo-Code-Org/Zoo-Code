---- MODULE ProfileSelectionSettings ----
\* Models API.setConfiguration (src/extension/api.ts) choosing a provider profile.
\* Source: a settings payload from an API caller. Sink: the profile pair that
\* ClineProvider.getState hands to the view (the pin plus the shared store).
\*
\* Failure (PR 1552, review row 4784335507, Major, Data Integrity & Integration,
\* created 2026-12-03T12:00:48Z): a payload that names a profile and no provider
\* setting wrote the name into the shared store and dropped the view pin. The view
\* then showed the new name while it used another profile provider and credentials.
\*
\* Invariant SettingsFollowSelection: in a settled state the settings in force
\* belong to the profile that the name in force names.
\* Invariant NoIntermediateMismatch: no reachable state shows the new name over the
\* old profile's settings, not even between the steps of one selection.
\* Invariant ExplicitSettingsPathUnchanged: while a payload's settings are claimed in
\* force for a profile, the settings in force for that profile are those settings.
\*
\* Modeled: the name, the settings and the profile they belong to, the view pin, a
\* sibling write and a sibling activation. Not modeled: the record wipe, the mode
\* mapping, the task rebuild, the secret store, write failure and rollback. A
\* settings payload is one model value: its owner and its kind. No parser is copied.
\*
\* Variants (configs): the fixed model sets all three flags FALSE. OldNameOnly is the
\* code before the fix. SplitActivation splits one selection into a name step and a
\* settings step, which is how the parent writes the two orders. RerouteExplicit sends
\* a payload's settings through the selection path, so the payload settings are lost.
\*
\* Expected before the runs: OldNameOnly violates SettingsFollowSelection and
\* NoIntermediateMismatch on the thread scenario (name B, settings C). SplitActivation
\* violates NoIntermediateMismatch on the mid-state and settles clean. RerouteExplicit
\* violates ExplicitSettingsPathUnchanged. The fixed model passes all three. A pass is
\* a model result, not a proof about the code.
\*
\* Actual after the runs: the fixed model passes all three invariants (166 states generated,
\* 15 distinct, depth 3). OldNameOnly violates SettingsFollowSelection at depth 2: from
\* the thread scenario it selects A, drops the pin, and leaves the store settings at C.
\* SplitActivation violates NoIntermediateMismatch at depth 2 on the mid-state; TLC stops
\* there, so that run says nothing about the settled state. RerouteExplicit violates
\* ExplicitSettingsPathUnchanged at depth 2. Each invariant fails in some variant, so
\* none of them is vacuous.
\* Replay: the OldNameOnly trace is the row's scenario. The pre-fix code measured the same
\* shape: name B with provider openai (scratch log cellC-mech-probe5.log, row Mech1552
\* HEAD). The fixed code measured name B with provider anthropic and model-b (rows Mech1552
\* NOINVALIDATE and Mech1552 INVALIDATEBEFORE in the same log). The RerouteExplicit trace
\* matches the row that keeps the record write for a payload that names provider settings.
\* Cost: the largest run is 166 states; each config finishes in well under one second
\* (java -XX:+UseParallelGC -cp tla2tools.jar tlc2.TLC). Agent time is not measured.
\* Review ratchet (PR 1552, thread 4784335507): added (the three invariants above come
\* from this row); covered (none: no spec of this subsystem existed here before); gap
\* (the record wipe and the mode mapping, which this model does not express).

EXTENDS Integers, Sequences, FiniteSets

CONSTANTS Names,              \* Profiles that have a record.
          Ghost,              \* A name with no record.
          OldNameOnly,        \* TRUE: the code before the fix.
          SplitActivation,    \* TRUE: a name step and a settings step.
          RerouteExplicit     \* TRUE: a payload settings write applies the record.

ASSUME Names # {}

VARIABLES storeName,          \* The name in the shared store.
          storeSettings,      \* The settings in the shared store: owner and kind.
          viewName,           \* This view's pin. NoName: the view follows the store.
          viewSettings,       \* This view's settings. NoSettings: follow the store.
          payloadFor,         \* The profile whose payload settings the code claims in force.
          phase               \* "idle": every write is whole. "split": between two steps.

NoName == "noName"

Kinds == {"record", "payload"}

\* A settings value says which profile it belongs to and whether a payload carried it.
Settings == Names \times Kinds

NoSettings == <<NoName, "record">>

vars == <<storeName, storeSettings, viewName, viewSettings, payloadFor, phase>>

TypeOK ==
  /\ storeName \in Names
  /\ storeSettings \in Settings
  /\ viewName \in Names \cup {NoName}
  /\ viewSettings \in Settings \cup {NoSettings}
  /\ payloadFor \in Names \cup {NoName}
  /\ phase \in {"idle", "split"}

\* What a reader sees: the pin wins over the shared store, as getState does.
effName == IF viewName # NoName THEN viewName ELSE storeName

effSettings == IF viewSettings # NoSettings THEN viewSettings ELSE storeSettings

Matches == effSettings[1] = effName

\* The thread scenario: this view pins A, the store carries C.
Init ==
  /\ storeName = "C"
  /\ storeSettings = <<"C", "record">>
  /\ viewName = "A"
  /\ viewSettings = <<"A", "record">>
  /\ payloadFor = NoName
  /\ phase = "idle"

\* A payload that names a profile and no provider setting. The fix applies the
\* selected record with its name in one write; the old code wrote the name alone.
SelectNameOnly(n) ==
  /\ n \in Names
  /\ phase = "idle"
  /\ IF OldNameOnly
       THEN /\ storeName' = n
             /\ storeSettings' = storeSettings
             /\ viewName' = NoName
             /\ viewSettings' = NoSettings
             /\ payloadFor' = NoName
             /\ phase' = phase
       ELSE IF SplitActivation
            THEN /\ storeName' = n
                  /\ storeSettings' = storeSettings
                  /\ viewName' = NoName
                  /\ viewSettings' = NoSettings
                  /\ payloadFor' = NoName
                  /\ phase' = "split"
            ELSE /\ storeName' = n
                  /\ storeSettings' = <<n, "record">>
                  /\ viewName' = n
                  /\ viewSettings' = <<n, "record">>
                  /\ payloadFor' = NoName
                  /\ phase' = phase

\* The second step of the split variant: the settings arrive after the name.
ApplySelectedRecord ==
  /\ phase = "split"
  /\ storeSettings' = <<storeName, "record">>
  /\ viewName' = storeName
  /\ viewSettings' = <<storeName, "record">>
  /\ phase' = "idle"
  /\ UNCHANGED <<storeName, payloadFor>>

\* A payload that names provider settings for a profile: the settings travel with it,
\* and the view drops its pair so it follows the store. RerouteExplicit applies the
\* stored record instead of the payload, which is the sabotage this invariant checks.
SelectExplicitSettings(n) ==
  /\ n \in Names
  /\ phase = "idle"
  /\ storeName' = n
  /\ IF RerouteExplicit
       THEN /\ storeSettings' = <<n, "record">>
       ELSE /\ storeSettings' = <<n, "payload">>
  /\ viewName' = NoName
  /\ viewSettings' = NoSettings
  /\ payloadFor' = n
  /\ phase' = phase

\* Another view activates a profile. The store changes; a view pinned to that profile
\* follows the new settings, and another pin keeps its own pair.
SiblingSelectRecord(n) ==
  /\ n \in Names
  /\ phase = "idle"
  /\ storeName' = n
  /\ storeSettings' = <<n, "record">>
  /\ payloadFor' = NoName
  /\ IF viewName = n
       THEN /\ viewSettings' = <<n, "record">>
       /\ viewName' = n
       ELSE UNCHANGED <<viewName, viewSettings>>
  /\ phase' = phase

\* A write that names no profile setting and no name changes neither half.
DisplayOnlyWrite ==
  /\ phase = "idle"
  /\ UNCHANGED vars

\* A name with no record rejects and writes nothing (the setActiveProfile contract).
RejectUnknown(n) ==
  /\ n = Ghost
  /\ phase = "idle"
  /\ UNCHANGED vars

Next ==
  (\E n \in Names :
     /\ (  SelectNameOnly(n)
        \/ SelectExplicitSettings(n)
        \/ SiblingSelectRecord(n)
        )
     )
  \/ (phase = "split" /\ ApplySelectedRecord)
  \/ (phase = "idle" /\ (DisplayOnlyWrite \/ RejectUnknown(Ghost)))

Spec == Init /\ [][Next]_vars

\* Invariant 1. A settled state hands the reader settings that belong to the name it
\* hands the reader.
SettingsFollowSelection == (phase = "idle") => Matches

\* Invariant 2. No state, settled or not, shows a new name over another profile.
NoIntermediateMismatch == Matches

\* Invariant 3. While the code claims a payload's settings for a profile, those
\* settings are the ones in force.
ExplicitSettingsPathUnchanged ==
  payloadFor # NoName => effSettings = <<effName, "payload">>

====
