---- MODULE TuiHeaderDisplay ----
\* Models the TUI header identity in apps/cli/src/ui: the store wiring in
\* hooks/useMessageHandlers.ts (state branch) and the sink in
\* ui/headerIdentity.ts resolveHeaderIdentity, used by App.tsx for Header props.
\* Source: a "state" message from the extension. It either carries an
\* apiConfiguration report (with or without a model id) or omits it.
\* Sink: the provider, model and reasoning effort the Header renders.
\* Failure: the TUI header shows the built-in default model from the CLI
\* flags while an imported provider profile serves the session, so the
\* user cannot see which model answers. Three defects can cause it. The
\* state handler never writes the report into the store. Or the sink lets
\* the flag defaults win over the stored profile. Or the sink reads only
\* report presence and shows a profile model the stored report does not
\* carry (a report can have an apiProvider but no model key).
\* Invariant: ReportStored. Every arrived report reaches the store.
\* Invariant: ProfileShownWhenReported. A stored complete report (with a
\* model id) shows the profile model, never the flag default.
\* Invariant: FlagShownWhenUnreported. With an empty store, the header
\* shows the flag default. The fallback must survive, or the header shows
\* junk for flag-driven sessions.
\* Invariant: IncompleteReportShowsFlagModel. A stored report without a
\* model id shows the flag default for the model field. The resolver test
\* "falls back per field when the report misses a field" pins this.
\* Invariant: StorePersistsOnOmit. A stored profile survives a state
\* message that omits apiConfiguration (the if (newApiConfiguration) guard).
\* Sabotage variants, each fails exactly the invariant named in its cfg:
\*   NoStoreWrite    - the write path drops every report. ReportStored.
\*   FlagsWin        - Sink prefers the flag default. ProfileShownWhenReported.
\*   NoFlagFallback  - Sink loses the flag fallback. FlagShownWhenUnreported.
\*   NoModelFallback - Sink reads only report presence (first-round sink
\*                     shape, PR 2845 thread 4804615826).
\*                     IncompleteReportShowsFlagModel.
\*   ResetOnOmit     - the write fires for omission too (first-round
\*                     Settle shape, PR 2845 thread 4804615839).
\*                     StorePersistsOnOmit.
\* Expected before the run: the base cfg holds; the five variants fail.
\* Findings: the unfixed code broke ProfileShownWhenReported twice. The
\* store setter had no caller, and the header read only the flag defaults.
\* The fix wires the report into the store and prefers it per field.
\* Cost: base 5 distinct states, under 1 second per cfg.
\* Review: 0 covered, 2 added, 1 test-only (PR 2845 round 1).
\*   Thread 4804615826 added IncompleteReportShowsFlagModel and the
\*   model-key input rule. Thread 4804615839 added StorePersistsOnOmit
\*   and the OmitConfig action. Thread 4804615809 is a unit-test ask;
\*   its behavior rides StorePersistsOnOmit here.
\* Not modeled: provider name, reasoning effort and the mode field. The
\* per-field rule is the same one for all three; the model field pins it.

EXTENDS Naturals

CONSTANTS
    StoreUpdate(_, _),  \* wiring gate: (report arrived, prev store) -> store
    Sink(_, _)         \* display gate: (stored, profile has model) -> model

VARIABLES reported, stored, profileModel, shownModel, everStored

vars == <<reported, stored, profileModel, shownModel, everStored>>

FlagModel == "flag-default-model"
ProfileModel == "profile-model"
OtherModel == "no-flag-fallback-model"

\* Fixed operators. The handler stores an arrived report and keeps the
\* store when the message omits the configuration. The header shows the
\* profile model only for a stored report that carries a model id.
StoreUpdateFixed(report, prev) == IF report THEN TRUE ELSE prev
SinkFixed(s, m) == IF s /\ m THEN ProfileModel ELSE FlagModel

\* Sabotage operators for the variant cfgs.
NoStoreWriteGate(report, prev) == IF report THEN FALSE ELSE prev
ResetOnOmitGate(report, prev) == IF report THEN TRUE ELSE FALSE
FlagsWinSink(s, m) == FlagModel
NoFlagFallbackSink(s, m) == IF s /\ m THEN ProfileModel ELSE IF s THEN FlagModel ELSE OtherModel
StoredProfileWinsSink(s, m) == IF s THEN ProfileModel ELSE FlagModel

TypeOK ==
    /\ reported \in BOOLEAN
    /\ stored \in BOOLEAN
    /\ profileModel \in BOOLEAN
    /\ shownModel \in {FlagModel, ProfileModel, OtherModel}
    /\ everStored \in BOOLEAN

Init ==
    /\ reported = FALSE
    /\ stored = FALSE
    /\ profileModel = FALSE
    /\ shownModel = FlagModel
    /\ everStored = FALSE

\* A state message arrives. StoreReport: it carries an apiConfiguration
\* report with (m = TRUE) or without (m = FALSE) a model id. OmitConfig:
\* it has no apiConfiguration, so the handler guard keeps the store.
StoreReport(m) ==
    /\ reported' = TRUE
    /\ stored' = StoreUpdate(TRUE, stored)
    /\ profileModel' = (stored' /\ m)
    /\ shownModel' = Sink(stored', profileModel')
    /\ everStored' = (everStored \/ stored')

OmitConfig ==
    /\ reported' = FALSE
    /\ stored' = StoreUpdate(FALSE, stored)
    /\ profileModel' = (stored' /\ profileModel)
    /\ shownModel' = Sink(stored', profileModel')
    /\ everStored' = (everStored \/ stored')

Next == StoreReport(TRUE) \/ StoreReport(FALSE) \/ OmitConfig

Spec == Init /\ [][Next]_vars

\* Every arrived report is in the store.
ReportStored == reported => stored

\* A stored complete report shows the profile model.
ProfileShownWhenReported == (reported /\ profileModel) => shownModel = ProfileModel

\* An empty store shows the flag default.
FlagShownWhenUnreported == ~stored => shownModel = FlagModel

\* A stored report without a model id shows the flag default.
IncompleteReportShowsFlagModel == (stored /\ ~profileModel) => shownModel = FlagModel

\* Once a profile has been stored, the store always holds one: a state
\* message that omits the configuration never clears it.
StorePersistsOnOmit == everStored => stored

====
