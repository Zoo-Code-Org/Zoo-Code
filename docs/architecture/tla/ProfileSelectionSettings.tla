---- MODULE ProfileSelectionSettings ----

\* Models API.setConfiguration (src/extension/api.ts) choosing a provider profile.

\* Source: a settings payload from an API caller. Sink: the profile pair that
\* ClineProvider.getState hands to the view (the pin plus the shared store).

\* Code markers: branch docs/tla-gap-fix-view-state. Target policy: the write paths
\* live on vps2/f1c-webview-identity; main 4095df1516 names other targets.

\* Failure A (PR 1552 row 4784335507, Major): a payload naming a profile and no
\* provider setting wrote the name into the shared store and dropped the view pin.

\* The view then showed the new name while it used another profile provider
\* and credentials.

\* Invariants: SettingsFollowSelection (settled settings belong to the name in
\* force), NoIntermediateMismatch (no state shows a new name over old settings),

\* ExplicitSettingsPathUnchanged (a payload settings claim holds while in force);
\* TypeOK is the state rule.

\* Modeled: the name, the settings and their owner, the view pin, a sibling
\* write and a sibling activation, and what a record write lands on and keeps.

\* A settings payload is one model value (owner, kind, named fields); no parser
\* is copied; a selection with no record write applies the record it selects.

\* Not modeled: the secret hand-back, the record wipe, the mode mapping, the
\* task rebuild, write failure and rollback, an overlapping second write, and

\* the queue serialization row D other remedy would give.

\* Variants (configs): the fixed model leaves all seven flags FALSE.

\* OldNameOnly is the code before row A; SplitActivation splits one selection
\* into a name step and a settings step, as the parent writes the two orders.

\* RerouteExplicit sends a payload settings through the selection path, so the
\* payload settings are lost.

\* DefaultTarget is the code before row B: a payload naming provider settings
\* and no profile writes the built-in record.

\* ResolveDisplay sabotages the row B boundary: a display-only write retargets
\* its record onto the profile in force.

\* ReplaceOmittedFields is the code before row C: the record write replaces the
\* record and the fields the payload never named are gone.

\* LateTargetRead is the code before row D: the target is read at the second
\* step, so a sibling activation landing between the steps moves it.

\* Expected: the fixed model passes all seven variants; each pre-fix variant
\* violates the invariant its row names, on the row scenario.

\* A pass is a model result, not a proof about the code.

\* Result: the fixed model passes all seven invariants (3961 states generated,
\* 384 distinct, depth 8); each invariant fails in some variant, so none is vacuous.

\* Counts (distinct, depth): OldNameOnly 2, 2; SplitActivation 2, 2;
\* RerouteExplicit 3, 2; DefaultTarget 57, 3; ResolveDisplay 11, 2;

\* ReplaceOmittedFields 57, 3; LateTargetRead 154, 4. Each violation lands on the
\* scenario that row names.

\* Replay: the OldNameOnly trace is row A scenario, measured in scratch log
\* cellC-mech-probe5.log (row Mech1552 HEAD); the fixed code measured a clean pair.

\* The DefaultTarget trace is row B: the api-configuration.spec.ts row is red on
\* the parent blob (cellL-cornerB2.log) and green on the fix (cellL-cornerC2.log).

\* The ReplaceOmittedFields and LateTargetRead traces are row C and row D
\* scenarios: the credential-only write, and the two-step call a sibling interrupts.

\* Cost: the largest run is 3961 states generated / 384 distinct (fingerprint
\* collision estimate 7.4E-14); every config finishes in about one second of

\* wall clock (java -XX:+UseParallelGC -cp tla2tools.jar tlc2.TLC -config ...).

\* Review ratchet (PR 1552, thread 4784335507): 0 covered - no spec of this
\* subsystem existed here before; 3 added (the row A invariants); 1 gap

\* (the record wipe and the mode mapping).

\* The record-target write rules, Invariants 4 to 7 and the write-path flag
\* defaults live in ProfileRecordTarget.tla, which this module EXTENDS. No rule moved.

\* MC: the base cfg keeps Names and Ghost; each variant maps one flag to TRUE
\* through ProfileSelectionSettingsMC.

\* The write-path flag defaults live in ProfileRecordTarget.tla; the selection
\* flag defaults live here.

\* Configs: ProfileSelectionSettings.cfg must pass. Must fail: .OldNameOnly,
\* .SplitActivation, .RerouteExplicit, .DefaultTarget, .ResolveDisplay,

\* .ReplaceOmittedFields and .LateTargetRead.

EXTENDS ProfileRecordTarget

\* The three selection flags default FALSE here; each variant maps one to TRUE.
OldNameOnly == FALSE          \* TRUE: the code before the fix.
SplitActivation == FALSE      \* TRUE: a name step and a settings step.
RerouteExplicit == FALSE      \* TRUE: a payload settings write applies the record.

\* The thread scenario: this view pins A, the store carries C.
Init ==
  /\ storeName = "C"
  /\ storeSettings = <<"C", "record">>
  /\ viewName = "A"
  /\ viewSettings = <<"A", "record">>
  /\ payloadFor = NoName
  /\ recordName = NoName
  /\ lastRecordKind = "none"
  /\ phase = "idle"
  /\ recordFields = Fields
  /\ payloadNames = Fields
  /\ callStartName = NoName
  /\ pendingTarget = NoName
  /\ siblingMidCall = FALSE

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
             /\ RecordAppliedForSelection(n)
       ELSE IF SplitActivation
            THEN /\ storeName' = n
                  /\ storeSettings' = storeSettings
                  /\ viewName' = NoName
                  /\ viewSettings' = NoSettings
                  /\ payloadFor' = NoName
                  /\ phase' = "split"
                  /\ RecordAppliedForSelection(n)
            ELSE /\ storeName' = n
                  /\ storeSettings' = <<n, "record">>
                  /\ viewName' = n
                  /\ viewSettings' = <<n, "record">>
                  /\ payloadFor' = NoName
                  /\ phase' = phase
                  /\ RecordAppliedForSelection(n)

\* The second step of the split variant: the settings arrive after the name.
ApplySelectedRecord ==
  /\ phase = "split"
  /\ storeSettings' = <<storeName, "record">>
  /\ viewName' = storeName
  /\ viewSettings' = <<storeName, "record">>
  /\ phase' = "idle"
  /\ recordName' = storeName
  /\ lastRecordKind' = "activation"
  /\ recordFields' = Fields
  /\ payloadNames' = Fields
  /\ callStartName' = callStartName
  /\ pendingTarget' = NoName
  /\ siblingMidCall' = siblingMidCall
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
  /\ recordName' = n
  /\ lastRecordKind' = "settings"
  /\ payloadNames' = Fields
  /\ recordFields' = RecordFieldsAfter(Fields)
  /\ callStartName' = n
  /\ pendingTarget' = NoName
  /\ siblingMidCall' = siblingMidCall
  /\ phase' = phase

\* Another view activates a profile. The store changes; a view pinned to that profile
\* follows the new settings, and another pin keeps its own pair.

SiblingSelectRecord(n) ==
  /\ n \in Names
  /\ phase \in {"idle", "midcall"}
  /\ storeName' = n
  /\ storeSettings' = <<n, "record">>
  /\ payloadFor' = NoName
  /\ IF viewName = n
       THEN /\ viewSettings' = <<n, "record">>
       /\ viewName' = n
       ELSE UNCHANGED <<viewName, viewSettings>>
  /\ phase' = phase
  /\ UNCHANGED recordName
  /\ lastRecordKind' = "none"
  /\ recordFields' = Fields
  /\ payloadNames' = Fields
  /\ callStartName' = callStartName
  /\ pendingTarget' = pendingTarget
  /\ siblingMidCall' = IF phase = "midcall" THEN TRUE ELSE siblingMidCall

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
  \/ (phase = "idle" /\ SettingsCallStart)
  \/ (phase = "midcall" /\ SettingsCallRecord)
  \/ (phase = "split" /\ ApplySelectedRecord)
  \/ (phase = "idle" /\ (DisplayOnlyWrite \/ RejectUnknown(Ghost)))

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ storeName \in Names
  /\ storeSettings \in Settings
  /\ viewName \in Names \cup {NoName}
  /\ viewSettings \in Settings \cup {NoSettings}
  /\ payloadFor \in Names \cup {NoName}
  /\ recordName \in RecordNames \cup {NoName}
  /\ lastRecordKind \in {"none", "activation", "settings", "display"}
  /\ phase \in {"idle", "split", "midcall"}
  /\ recordFields \in SUBSET Fields
  /\ payloadNames \in SUBSET Fields
  /\ callStartName \in Names \cup {NoName}
  /\ pendingTarget \in RecordNames \cup {NoName}
  /\ siblingMidCall \in BOOLEAN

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
