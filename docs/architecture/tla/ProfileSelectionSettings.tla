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
\* Failure C (PR 1552, review row 4795553796, Major, Data Integrity & Integration, created
\* 2026-12-04T05:02:12Z): the record write row B retargets replaced the record it targeted
\* instead of keeping the fields the payload never named, so a credential-only update
\* dropped the model field the selected profile stored, on the record the write now lands
\* on that profile. The fix hands ProviderSettingsManager the fields to keep; this model
\* carries the dimension row B's ratchet left as a gap.
\*
\* Failure D (PR 1552, review row 4795553792, Minor, Data Integrity & Integration, created
\* 2026-12-04T05:02:12Z): a settings payload that names provider settings and no profile read
\* the shared selection after two awaits - the shared write and the view-pair invalidation -
\* so a sibling activation landing during either await moved the record target onto the
\* profile that activation just selected, while the shared store carried that profile
\* settings and this payload settings landed in its record. The fix reads the selection
\* before the first await, so the record target and the settings write are resolved against
\* one selection; this model carries the two-step call and that guarantee.
\*
\* Invariant SettingsFollowSelection: in a settled state the settings in force
\* belong to the profile that the name in force names.
\* Invariant NoIntermediateMismatch: no reachable state shows the new name over the
\* old profile's settings, not even between the steps of one selection.
\* Invariant ExplicitSettingsPathUnchanged: while a payload's settings are claimed in
\* force for a profile, the settings in force for that profile are those settings.
\* Invariant RecordFollowsSelection (row B): the record a settings payload just wrote is
\* named by the profile the name in force names. Any other target updates a record nothing
\* is using and leaves the record the selection names holding other settings. Row D
\* qualifies it: the claim is read in a settled state, and for a call no sibling
\* activation interrupted, because a sibling landing between the two steps of a settings
\* write moves the profile in force to itself.
\* Invariant DisplayOnlyKeepsFallbackRecord (row B, the half the fix must not cross): a
\* write that named no provider setting and no profile keeps its record target on the
\* built-in name, because retargeting it onto the profile in force would write that
\* profile's record from a payload that named no provider setting.
\* Invariant PartialWriteKeepsUnmentionedFields (row C): the record a settings payload
\* wrote keeps the fields that payload never named.
\* Invariant RecordTargetFollowsCallStart (row D): the record a settings write wrote is
\* the profile the selection named when the call started, so the record write and the
\* settings write are resolved against one selection.
\*
\* Modeled: the name, the settings and the profile they belong to, the view pin, a
\* sibling write and a sibling activation, - for row B - which record a write lands on
\* (recordName) and what that write carried (lastRecordKind: "settings", "display",
\* "activation" or "none"), - for row C - which fields the record the last write targeted
\* holds (recordFields) and which fields that write named (payloadNames), and - for row D
\* - a settings write as two steps a sibling activation can land between (phase "midcall"),
\* the selection the call started with (callStartName), the target the first step resolved
\* (pendingTarget) and whether a sibling interrupted (siblingMidCall). A selection that
\* performs no record write is modeled as applying the record of the profile it selects,
\* which is what the code claims when it posts the state without a record write. A
\* settings payload is one model value: its owner, its kind and the fields it names. No
\* parser is copied. Not modeled: the secret hand-back, the record wipe, the mode mapping,
\* the task rebuild, write failure and rollback, a second settings write overlapping the
\* first, and the queue serialization row D's other remedy would give.
\*
\* Variants (configs): the fixed model sets all seven flags FALSE. OldNameOnly is the
\* code before row A. SplitActivation splits one selection into a name step and a
\* settings step, which is how the parent writes the two orders. RerouteExplicit sends
\* a payload's settings through the selection path, so the payload settings are lost.
\* DefaultTarget is the code before row B: a payload that names provider settings and no
\* profile writes the built-in record. ResolveDisplay is the sabotage of the boundary
\* row B draws: a display-only write retargets its record onto the profile in force.
\* ReplaceOmittedFields is the code before row C: a record write replaces the record and
\* the fields the payload never named are gone. LateTargetRead is the code before row D:
\* the record target is read at the second step, so a sibling activation landing between
\* the two steps moves the target onto the profile it just selected.
\*
\* Expected before the runs: DefaultTarget violates RecordFollowsSelection on the row's
\* scenario, ResolveDisplay violates DisplayOnlyKeepsFallbackRecord, ReplaceOmittedFields
\* violates PartialWriteKeepsUnmentionedFields on the row's scenario, and LateTargetRead
\* violates RecordTargetFollowsCallStart on the row's scenario: a settings write whose
\* first step resolves no target, a sibling activation landing between the two steps, then
\* the record write reading the selection the sibling moved. The fixed model passes all
\* seven. The three row-A variants still violate the invariant each was built for. A pass
\* is a model result, not a proof about the code.
\*
\* Actual after the runs: the fixed model passes all seven invariants (3961 states
\* generated, 384 distinct, depth 8). LateTargetRead violates
\* RecordTargetFollowsCallStart at depth 4 (154 distinct): store C in force over a view
\* pinned to A, a settings write whose first step resolves no target, a sibling activation
\* landing on A between the two steps, then the record write landing on A while the call
\* started at C. ReplaceOmittedFields violates PartialWriteKeepsUnmentionedFields at depth
\* 3 (57 distinct): the credential-only write leaves the record holding the credential
\* alone. OldNameOnly violates SettingsFollowSelection (2 distinct states, depth 2); TLC
\* stops there, so that run says nothing about NoIntermediateMismatch for that variant.
\* SplitActivation violates NoIntermediateMismatch at depth 2 on the mid-state (2
\* distinct). RerouteExplicit violates ExplicitSettingsPathUnchanged (3 distinct, depth
\* 2). DefaultTarget violates RecordFollowsSelection at depth 3 (57 distinct) on the
\* scenario the row names: store C in force over a view pinned to A, then a nameless
\* provider-settings write leaves the name in force at C while the record written is the
\* one named "default". ResolveDisplay violates DisplayOnlyKeepsFallbackRecord at depth 2
\* (11 distinct): the same store C, and a write that named no provider setting replaces C's
\* record. Each of the seven invariants fails in some variant, so none of them is vacuous.
\* Replay: the OldNameOnly trace is row A's scenario. The pre-fix code measured the same
\* shape: name B with provider openai (scratch log cellC-mech-probe5.log, row Mech1552
\* HEAD). The fixed code measured name B with provider anthropic and model-b (rows
\* Mech1552 NOINVALIDATE and Mech1552 INVALIDATEBEFORE in the same log). The
\* RerouteExplicit trace matches the row that keeps the record write for a payload that
\* names provider settings. The DefaultTarget trace is row B's scenario: the spec row
\* "writes the record of the profile the shared selection names when the payload names
\* only provider settings" is red on the parent blob (scratch log cellL-cornerB2.log) and
\* green on the fix (cellL-cornerC2.log), and it reads the record store, not a call list.
\* The ReplaceOmittedFields trace is row C's scenario: store C in force over a view pinned
\* to A, then the credential-only settings write that names one field of the record. The
\* LateTargetRead trace is row D's scenario: store C in force over a view pinned to A, a
\* settings write whose first step resolves no target, a sibling activation landing on A
\* between the two steps, then the record write landing on A.
\* Cost: the largest run is 3961 states generated / 384 distinct (the fingerprint
\* collision estimate is 7.4E-14); every config finishes in
\* about one second of wall clock (java -XX:+UseParallelGC -cp tla2tools.jar tlc2.TLC
\* -config ProfileSelectionSettings.cfg ProfileSelectionSettings). Agent time is not
\* measured.
\* Review ratchet (PR 1552, thread 4784335507): added (the three invariants of row A
\* come from that row); covered (none: no spec of this subsystem existed here before);
\* gap (the record wipe and the mode mapping, which this model does not express).
\* Review ratchet (PR 1552, thread 4795553796): added (PartialWriteKeepsUnmentionedFields,
\* recordFields, payloadNames, the RecordFieldsAfter rule and the ReplaceOmittedFields
\* variant); covered (the field retention this row names - "the fields a record keeps when
\* a payload replaces it", which thread 4784331748's ratchet left as a gap - is now a model
\* dimension, and the credential-only update has a spec row of its own in
\* extension/__tests__/api-configuration.spec.ts); gap (the secret hand-back, the record
\* wipe, the mode mapping, the task rebuild, write failure and rollback, all still left to
\* ProviderSettingsManager's own tests).
\* Review ratchet (PR 1552, thread 4795553792): added (RecordTargetFollowsCallStart,
\* callStartName, pendingTarget, siblingMidCall, the two-step SettingsCallStart /
\* SettingsCallRecord actions and the LateTargetRead variant); covered (the mid-call
\* selection race this row names, which the model now expresses as two steps a sibling
\* activation can land between, and RecordFollowsSelection, which row B stated
\* unconditionally and which now holds for a settled state no sibling interrupted); gap (a
\* second settings write overlapping the first, which the model forbids by guarding the
\* call on phase = "idle", and the queue serialization this row's other remedy would
\* give, which the model does not express).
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
          ResolveDisplay,     \* TRUE: even a display-only write retargets its record.
          ReplaceOmittedFields,  \* TRUE: a record write replaces the record and drops the fields
                                \* the payload never named, as the code before the fix did.
          LateTargetRead        \* TRUE: the record target is read at the second step of a settings
                                \* write, as the code before the fix did, so a sibling activation
                                \* landing between the two steps moves the target onto the profile
                                \* it just selected while the shared store carries its settings.

ASSUME Names # {}

VARIABLES storeName,          \* The name in the shared store.
          storeSettings,      \* The settings in the shared store: owner and kind.
          viewName,           \* This view's pin. NoName: the view follows the store.
          viewSettings,       \* This view's settings. NoSettings: follow the store.
          payloadFor,         \* The profile whose payload settings the code claims in force.
          recordName,         \* The name whose record the last record write replaced.
          lastRecordKind,     \* "none", "settings" or "display": what that write carried.
          phase,              \* "idle": every write is whole. "split": between two steps.
          recordFields,       \* The fields the record the last write targeted holds.
          payloadNames,       \* The fields the payload the last write carried named.
          callStartName,      \* The selection the last settings write call started with.
          pendingTarget,      \* The record target a settings call resolved at its first step.
          siblingMidCall      \* TRUE: a sibling activation landed between two steps of the call.

NoName == "noName"

DefaultName == "default"

\* The names whose record a record write can target: the profiles plus the built-in one.
RecordNames == Names \cup {DefaultName}

Kinds == {"record", "payload"}

\* The fields a record carries: one non-secret field the caller may or may not name, and a
\* secret. A credential-only update - the payload row 4795553796 names - carries only the
\* secret, so the model asks what a record write leaves of the field it never named.
Model == "model"

Credential == "credential"

Fields == {Model, Credential}

NonSecret == {Model}

\* A settings value says which profile it belongs to and whether a payload carried it.
Settings == Names \times Kinds

NoSettings == <<NoName, "record">>

vars == <<storeName, storeSettings, viewName, viewSettings, payloadFor, recordName, lastRecordKind, phase, recordFields, payloadNames, callStartName, pendingTarget, siblingMidCall>>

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
  /\ recordFields = Fields
  /\ payloadNames = Fields
  /\ callStartName = NoName
  /\ pendingTarget = NoName
  /\ siblingMidCall = FALSE

\* A payload that names a profile and no provider setting. The fix applies the
\* selected record with its name in one write; the old code wrote the name alone.
\* The activation paths write no record of their own: the settings a view shows after a
\* selection come from the record of the profile it selected. The model records that as the
\* record applied, under the same name, so a selection never claims settings from one profile while
\* a record of another name did the work. "activation" keeps it out of Invariant 4, which is about
\* the record write a settings payload performs.
\* What a record write leaves of the record it targeted. A write that names every field leaves
\* every field. A partial write names what it changes: the fixed contract keeps the fields it
\* never named, and ReplaceOmittedFields is the code before that fix, where the write replaces
\* the record and the fields it never named are gone.
RecordFieldsAfter(named) ==
  IF ReplaceOmittedFields THEN named ELSE named \cup (recordFields \ named)

RecordAppliedForSelection(n) ==
  /\ recordName' = n
  /\ lastRecordKind' = "activation"
  /\ recordFields' = Fields
  /\ payloadNames' = Fields
  /\ callStartName' = callStartName
  /\ pendingTarget' = NoName
  /\ siblingMidCall' = siblingMidCall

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
  \* A display-only write claims no field retention of its own: Invariant 6 reads the settings
  \* writes and this one is not one, so the record it targets keeps what it held.
  /\ UNCHANGED <<recordFields, payloadNames>>
  /\ UNCHANGED <<callStartName, pendingTarget, siblingMidCall>>

\* A name with no record rejects and writes nothing (the setActiveProfile contract).
RejectUnknown(n) ==
  /\ n = Ghost
  /\ phase = "idle"
  /\ UNCHANGED vars

\* The shape this finding is about: a payload that names provider settings and no profile.
\* The call is two steps - the shared write and the view-pair invalidation, then the record
\* write - because a sibling activation can land between them. The fixed code resolves the
\* record target at the first step, so the record write and the shared write are resolved
\* against one selection; LateTargetRead is the code before the fix, which reads the
\* selection at the second step and lands the payload on whatever profile a sibling
\* activation just selected, while the shared store carries that profile settings.
\* DefaultTarget is row B code: it wrote the built-in record while the name in force kept
\* pointing at another profile.
SettingsCallStart ==
  /\ phase = "idle"
  /\ storeName \in Names
  /\ storeSettings' = <<storeName, "payload">>
  /\ viewName' = NoName
  /\ viewSettings' = NoSettings
  /\ payloadFor' = storeName
  /\ callStartName' = storeName
  /\ pendingTarget' = IF LateTargetRead THEN NoName ELSE storeName
  /\ siblingMidCall' = FALSE
  /\ phase' = "midcall"
  /\ UNCHANGED <<storeName, recordName, lastRecordKind, recordFields, payloadNames>>

\* The second step: the record write. The fixed code writes the target it resolved at the
\* first step, so the record and the shared write name one profile even when a sibling
\* activation moved the selection between the two steps; LateTargetRead reads the selection
\* here instead, which is the race row 4795553792 names.
SettingsCallRecord ==
  /\ phase = "midcall"
  /\ IF DefaultTarget
       THEN /\ recordName' = DefaultName
       ELSE /\ IF LateTargetRead
               THEN /\ recordName' = storeName
               ELSE /\ recordName' = pendingTarget
  /\ lastRecordKind' = "settings"
  /\ payloadNames' = {Credential}
  /\ recordFields' = RecordFieldsAfter({Credential})
  /\ pendingTarget' = NoName
  /\ phase' = "idle"
  /\ UNCHANGED <<storeName, storeSettings, viewName, viewSettings, payloadFor,
                callStartName, siblingMidCall>>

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
\* replaced, and a task that records that name reopens on the other provider. Round 4
\* qualifies it: when a sibling activation lands between the two steps of a settings write,
\* the profile in force at the end of the call is that activation, and the record the call
\* wrote can only be named by the selection the call started with (Invariant 7). The claim
\* is kept for a settled state, and for the call no sibling activation interrupted: a second
\* settings write starting while the first one is between its two steps retires nothing, so
\* the claim it reads belongs to the call that finished.
RecordFollowsSelection ==
  (lastRecordKind = "settings" /\ phase = "idle" /\ ~siblingMidCall) => recordName = effName

\* Invariant 5 (same row, the half the fix must not cross). A write that named no provider
\* setting and no profile must leave its record target on the built-in name: moving it onto
\* the profile in force replaces that profile from a payload that named no provider setting.
DisplayOnlyKeepsFallbackRecord ==
  lastRecordKind = "display" => recordName = DefaultName

\* Invariant 6 (PR 1552, review row 4795553796, Major, Data Integrity & Integration, created
\* 2026-12-04T05:02:12Z). A settings payload names the fields it changes and leaves the rest of
\* the record alone, so the record it writes keeps the fields it never named. ReplaceOmittedFields
\* is the code before that fix, and the shape row 4784331748's retarget made reachable: a
\* credential-only update wrote the selected profile's record and dropped the model field it
\* stored, where before the retarget the same payload wrote the built-in record and left the
\* selected profile alone.
PartialWriteKeepsUnmentionedFields ==
  lastRecordKind = "settings" => (NonSecret \ payloadNames) \subseteq recordFields

\* Invariant 7 (PR 1552, review row 4795553792, Minor, Data Integrity & Integration, created
\* 2026-12-04T05:02:12Z). A settings write resolves its record target and its settings write
\* against one selection: the record it writes is the profile the selection named when the
\* call started. LateTargetRead is the code before the fix, which reads the selection at the
\* second step, so a sibling activation landing between the two steps moves the target onto
\* the profile it just selected while the shared store carries that profile settings. The
\* claim is read in a settled state: a second settings write starting while the first is
\* between its two steps has already moved callStartName to its own selection.
RecordTargetFollowsCallStart ==
  (lastRecordKind = "settings" /\ phase = "idle") => recordName = callStartName

====
