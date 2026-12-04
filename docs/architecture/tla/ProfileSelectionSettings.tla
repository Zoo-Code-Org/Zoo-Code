---- MODULE ProfileSelectionSettings ----
\* Models API.setConfiguration (src/extension/api.ts) choosing a provider profile.
\* Source: a settings payload from an API caller. Sink: the profile pair that
\* ClineProvider.getState hands to the view (the pin plus the shared store).
\*
\* Failure A (PR 1552, review row 4784335507, Major, Data Integrity & Integration,
\* created 2026-12-03T12:00:48Z): a payload that names a profile and no provider
\* setting wrote the name into the shared store and dropped the view pin. The view
\* then showed the new name while it used another profile provider and credentials.
\*
\* Failure B (PR 1552, review row 4784331748, Major, Data Integrity & Integration,
\* created 2026-12-03T12:00:25Z): a payload that names provider settings and names no
\* profile drops this view's pair, so the name in force stays the shared one, while the
\* record write lands on the built-in name. A task that records the profile in force
\* then reopens on the settings that profile stored, not on the settings just written.
\*
\* Invariant SettingsFollowSelection: in a settled state the settings in force
\* belong to the profile that the name in force names.
\* Invariant NoIntermediateMismatch: no reachable state shows the new name over the
\* old profile's settings, not even between the steps of one selection.
\* Invariant ExplicitSettingsPathUnchanged: while a payload's settings are claimed in
\* force for a profile, the settings in force for that profile are those settings.
\* Invariant RecordFollowsSelection (row B): the record a settings payload just wrote
\* is named by the profile the name in force names. Any other target updates a record
\* nothing is using and leaves the record the selection names holding other settings.
\* Invariant DisplayOnlyKeepsFallbackRecord (row B, the half the fix must not cross): a
\* write that named no provider setting and no profile keeps its record target on the
\* built-in name, because a record write replaces the record it targets.
\*
\* Modeled: the name, the settings and the profile they belong to, the view pin, a
\* sibling write and a sibling activation, and - for row B - which record a write lands
\* on (recordName) and what that write carried (lastRecordKind: "settings", "display",
\* "activation" or "none"). A selection that performs no record write is modeled as
\* applying the record of the profile it selects, which is what the code claims when it
\* posts the state without a record write. A settings payload is one model value: its
\* owner and its kind. No parser is copied. Not modeled: the fields a record keeps when
\* a payload replaces it, the secret hand-back, the record wipe, the mode mapping, the
\* task rebuild, write failure and rollback.
\*
\* Variants (configs): the fixed model sets all five flags FALSE. OldNameOnly is the
\* code before row A. SplitActivation splits one selection into a name step and a
\* settings step, which is how the parent writes the two orders. RerouteExplicit sends
\* a payload's settings through the selection path, so the payload settings are lost.
\* DefaultTarget is the code before row B: a payload that names provider settings and no
\* profile writes the built-in record. ResolveDisplay is the sabotage of the boundary
\* row B draws: a display-only write retargets its record onto the profile in force.
\*
\* Expected before the runs: DefaultTarget violates RecordFollowsSelection on the row's
\* scenario, and ResolveDisplay violates DisplayOnlyKeepsFallbackRecord. The fixed model
\* passes all five. The three row-A variants still violate the invariant each was built
\* for. A pass is a model result, not a proof about the code.
\*
\* Actual after the runs: the fixed model passes all five invariants (757 states
\* generated, 54 distinct, depth 4). OldNameOnly violates SettingsFollowSelection (2
\* distinct states, depth 2); TLC stops there, so that run says nothing about
\* NoIntermediateMismatch for that variant. SplitActivation violates
\* NoIntermediateMismatch at depth 2 on the mid-state (2 distinct). RerouteExplicit
\* violates ExplicitSettingsPathUnchanged (3 distinct, depth 2). DefaultTarget violates
\* RecordFollowsSelection at depth 2 (5 distinct) on the scenario the row names: store C
\* in force over a view pinned to A, then a nameless provider-settings write leaves the
\* name in force at C while the record written is the one named "default". ResolveDisplay
\* violates DisplayOnlyKeepsFallbackRecord at depth 2 (10 distinct): the same store C,
\* and a write that named no provider setting replaces C's record. Each of the five
\* invariants fails in some variant, so none of them is vacuous.
\* Replay: the OldNameOnly trace is row A's scenario. The pre-fix code measured the same
\* shape: name B with provider openai (scratch log cellC-mech-probe5.log, row Mech1552
\* HEAD). The fixed code measured name B with provider anthropic and model-b (rows
\* Mech1552 NOINVALIDATE and Mech1552 INVALIDATEBEFORE in the same log). The
\* RerouteExplicit trace matches the row that keeps the record write for a payload that
\* names provider settings. The DefaultTarget trace is row B's scenario: the spec row
\* "writes the record of the profile the shared selection names when the payload names
\* only provider settings" is red on the parent blob (scratch log cellL-cornerB2.log) and
\* green on the fix (cellL-cornerC2.log), and it reads the record store, not a call list.
\* Cost: the largest run is 757 states generated / 54 distinct; every config finishes in
\* about one second of wall clock (java -XX:+UseParallelGC -cp tla2tools.jar tlc2.TLC
\* -config ProfileSelectionSettings.cfg ProfileSelectionSettings). Agent time is not
\* measured.
\* Review ratchet (PR 1552, thread 4784335507): added (the three invariants of row A
\* come from that row); covered (none: no spec of this subsystem existed here before);
\* gap (the record wipe and the mode mapping, which this model does not express).
\* Review ratchet (PR 1552, thread 4784331748): covered (none of the 294 .tla files in
\* this folder owned which record a settings write targets - a grep for saveConfig,
\* recordName, record target and upsertProviderProfile found only RequestyConsent.tla,
\* line 3, naming upsertProviderProfile as an install step, and no model carried a
\* record-target variable); added (RecordFollowsSelection, DisplayOnlyKeepsFallbackRecord,
\* the SettingsWithoutName action, recordName and lastRecordKind, and the DefaultTarget
\* and ResolveDisplay variants); gap (the fields a record keeps when a payload replaces
\* it and the secret hand-back, both left to ProviderSettingsManager's own tests).

EXTENDS Integers, Sequences, FiniteSets

CONSTANTS Names,              \* Profiles that have a record.
          Ghost,              \* A name with no record.
          OldNameOnly,        \* TRUE: the code before the fix.
          SplitActivation,    \* TRUE: a name step and a settings step.
          RerouteExplicit,    \* TRUE: a payload settings write applies the record.
          DefaultTarget,      \* TRUE: a nameless settings payload writes the fallback record.
          ResolveDisplay      \* TRUE: even a display-only write retargets its record.

ASSUME Names # {}

VARIABLES storeName,          \* The name in the shared store.
          storeSettings,      \* The settings in the shared store: owner and kind.
          viewName,           \* This view's pin. NoName: the view follows the store.
          viewSettings,       \* This view's settings. NoSettings: follow the store.
          payloadFor,         \* The profile whose payload settings the code claims in force.
          recordName,         \* The name whose record the last record write replaced.
          lastRecordKind,     \* "none", "settings" or "display": what that write carried.
          phase               \* "idle": every write is whole. "split": between two steps.

NoName == "noName"

DefaultName == "default"

\* The names whose record a record write can target: the profiles plus the built-in one.
RecordNames == Names \cup {DefaultName}

Kinds == {"record", "payload"}

\* A settings value says which profile it belongs to and whether a payload carried it.
Settings == Names \times Kinds

NoSettings == <<NoName, "record">>

vars == <<storeName, storeSettings, viewName, viewSettings, payloadFor, recordName, lastRecordKind, phase>>

TypeOK ==
  /\ storeName \in Names
  /\ storeSettings \in Settings
  /\ viewName \in Names \cup {NoName}
  /\ viewSettings \in Settings \cup {NoSettings}
  /\ payloadFor \in Names \cup {NoName}
  /\ recordName \in RecordNames \cup {NoName}
  /\ lastRecordKind \in {"none", "activation", "settings", "display"}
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
  /\ recordName = NoName
  /\ lastRecordKind = "none"
  /\ phase = "idle"

\* A payload that names a profile and no provider setting. The fix applies the
\* selected record with its name in one write; the old code wrote the name alone.
\* The activation paths write no record of their own: the settings a view shows after a
\* selection come from the record of the profile it selected. The model records that as the
\* record applied, under the same name, so a selection never claims settings from one profile while
\* a record of another name did the work. "activation" keeps it out of Invariant 4, which is about
\* the record write a settings payload performs.
RecordAppliedForSelection(n) ==
  /\ recordName' = n
  /\ lastRecordKind' = "activation"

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
  /\ UNCHANGED recordName
  /\ lastRecordKind' = "none"

\* A write that names no profile setting and no name changes neither selection, yet it still
\* writes a record: the fixed code keeps that target on the built-in name, while ResolveDisplay
\* retargets it onto the profile in force, which replaces a profile from a payload that named no
\* provider setting at all.
DisplayOnlyWrite ==
  /\ phase = "idle"
  /\ IF ResolveDisplay
       THEN /\ recordName' = storeName
             /\ lastRecordKind' = "display"
       ELSE /\ recordName' = DefaultName
             /\ lastRecordKind' = "display"
  /\ UNCHANGED <<storeName, storeSettings, viewName, viewSettings, payloadFor, phase>>

\* A name with no record rejects and writes nothing (the setActiveProfile contract).
RejectUnknown(n) ==
  /\ n = Ghost
  /\ phase = "idle"
  /\ UNCHANGED vars

\* The shape this finding is about: a payload that names provider settings and no profile.
\* The name in force stays, the view drops its pair so the name in force is the shared one,
\* and the record write must land on that name. DefaultTarget is the code before the fix:
\* it wrote the built-in record while the name in force kept pointing at another profile.
SettingsWithoutName ==
  /\ phase = "idle"
  /\ storeName \in Names
  /\ IF DefaultTarget
       THEN /\ recordName' = DefaultName
       ELSE /\ recordName' = storeName
  /\ lastRecordKind' = "settings"
  /\ storeSettings' = <<storeName, "payload">>
  /\ viewName' = NoName
  /\ viewSettings' = NoSettings
  /\ payloadFor' = storeName
  /\ UNCHANGED <<storeName, phase>>

Next ==
  (\E n \in Names :
     /\ (  SelectNameOnly(n)
        \/ SelectExplicitSettings(n)
        \/ SiblingSelectRecord(n)
        \/ SettingsWithoutName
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

\* Invariant 4 (PR 1552, review row 4784331748). The record a settings payload just wrote is
\* the profile the name in force names. Writing it under another name updates a record
\* nothing is using while the record the selection names keeps the settings the payload
\* replaced, and a task that records that name reopens on the other provider.
RecordFollowsSelection ==
  lastRecordKind = "settings" => recordName = effName

\* Invariant 5 (same row, the half the fix must not cross). A write that named no provider
\* setting and no profile must leave its record target on the built-in name: moving it onto
\* the profile in force replaces that profile from a payload that named no provider setting.
DisplayOnlyKeepsFallbackRecord ==
  lastRecordKind = "display" => recordName = DefaultName

====
