---- MODULE ProfileRecordTarget ----

\* Models the record target of profile settings writes: which record a write lands
\* on, what fields it keeps, and the boundary a display-only write must not cross.

\* ProfileSelectionSettings.tla EXTENDS this module with the selection rules, the
\* shared store, the view pin, the reader projection and Invariants 1 to 3.

\* Code markers: branch docs/tla-gap-fix-view-state. Target policy: the write paths
\* live on vps2/f1c-webview-identity; main 4095df1516 names other targets.

\* Failure B (PR 1552 row 4784331748, Major): a payload naming provider settings
\* and no profile writes the built-in record while the name in force stays shared.

\* Failure C (PR 1552 row 4795553796, Major): the row B retarget replaced the
\* record it targeted, so a credential-only update dropped the stored model field.

\* Failure D (PR 1552 row 4795553792, Minor): the target was read after two awaits,
\* so a sibling activation landing between them moved the record target onto its own.

\* The fix resolves both writes against one selection before the first await;
\* this model carries the two-step call and that guarantee.

\* Invariants defined here: RecordFollowsSelection, DisplayOnlyKeepsFallbackRecord
\* (row B); PartialWriteKeepsUnmentionedFields (row C); RecordTargetFollowsCallStart (row D).

\* Configs: none of its own; the eight ProfileSelectionSettings.cfg* runs cover it.

\* Expected: DefaultTarget violates RecordFollowsSelection and ResolveDisplay
\* violates DisplayOnlyKeepsFallbackRecord.

\* ReplaceOmittedFields violates PartialWriteKeepsUnmentionedFields and
\* LateTargetRead violates RecordTargetFollowsCallStart; the fixed model passes all seven.

\* Result: the fixed model passes all seven invariants (3961 states, 384 distinct,
\* depth 8); each variant violates only the invariant its row names.

\* Counts (distinct, depth): DefaultTarget 57, 3; ResolveDisplay 11, 2;
\* ReplaceOmittedFields 57, 3; LateTargetRead 154, 4.

\* Cost: no runs of its own; each ProfileSelectionSettings config takes about one second.

\* Ratchet row B (thread 4784331748): added RecordFollowsSelection,
\* DisplayOnlyKeepsFallbackRecord, SettingsWithoutName, DefaultTarget, ResolveDisplay.

\* Ratchet row C (thread 4795553796): added PartialWriteKeepsUnmentionedFields,
\* payloadNames, RecordFieldsAfter and ReplaceOmittedFields; covered row B kept-fields gap.

\* Ratchet row D (thread 4795553792): added RecordTargetFollowsCallStart, callStartName,
\* pendingTarget, siblingMidCall, the two-step actions, LateTargetRead; covered the mid-call race.

\* Gaps left: the secret hand-back, the record wipe, the mode mapping, the task
\* rebuild, write failure and rollback, and a second overlapping settings write.

\* Ratchet (PR 2959, thread 5015448839): 1 added, 0 covered, 0 gap.

\* Row A record stands in ProfileSelectionSettings.tla; the split changed no rule.

EXTENDS Integers, Sequences, FiniteSets

CONSTANTS Names,              \* Profiles that have a record.
          Ghost               \* A name with no record.

\* The four record-target flags default FALSE here; each variant maps one to TRUE.
DefaultTarget == FALSE        \* TRUE: a nameless settings payload writes the fallback record.
ResolveDisplay == FALSE       \* TRUE: even a display-only write retargets its record.

\* TRUE: a record write replaces the record and drops the fields
\* the payload never named, as the code before the fix did.

ReplaceOmittedFields == FALSE

\* TRUE: the record target is read at the second step of a settings
\* write, as the code before the fix did, so a sibling activation


\* landing between the two steps moves the target onto the profile
\* it just selected while the shared store carries its settings.

LateTargetRead == FALSE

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

\* What a reader sees: the pin wins over the shared store, as getState does.
effName == IF viewName # NoName THEN viewName ELSE storeName

effSettings == IF viewSettings # NoSettings THEN viewSettings ELSE storeSettings

Matches == effSettings[1] = effName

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
