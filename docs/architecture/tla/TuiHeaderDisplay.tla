---- MODULE TuiHeaderDisplay ----
\* Models the TUI header identity in apps/cli/src/ui: the store wiring in
\* hooks/useMessageHandlers.ts (state branch) and the sink in
\* ui/headerIdentity.ts resolveHeaderIdentity, used by App.tsx for Header props.
\* Source: a "state" message from the extension carrying an apiConfiguration.
\* Sink: the provider, model and reasoning effort the Header renders.
\* Failure: the TUI header shows the built-in default model from the CLI
\* flags while an imported provider profile serves the session, so the user
\* cannot see which model answers. Two defects can cause it. The state
\* handler never writes the report into the store. Or the sink lets the
\* flag defaults win over the stored profile.
\* Invariant: ProfileShownWhenReported. When the store holds a reported
\* profile, the header shows the profile model, never the flag default.
\* Invariant: FlagShownWhenUnreported. With no report, the header shows
\* the flag default. The fallback must survive, or the header shows junk
\* for flag-driven sessions.
\* Sabotage variants, each fails exactly the invariant named in its cfg:
\*   NoStoreWrite   - StoreWrite drops every report. ProfileShownWhenReported.
\*   FlagsWin       - Sink prefers the flag default. ProfileShownWhenReported.
\*   NoFlagFallback - Sink loses the flag fallback. FlagShownWhenUnreported.
\* Expected before the run: the base cfg holds; the three variants fail.
\* Findings: the unfixed code broke ProfileShownWhenReported twice. The
\* store setter had no caller, and the header read only the flag defaults.
\* The fix wires the report into the store and prefers it per field.
\* Cost: base 2 distinct states, under 1 second per cfg.
\* Review: 0 covered, 0 added, 0 gap (first version, PR for issue 2822).
\* Not modeled: provider name, reasoning effort and the mode field. The
\* per-field rule is the same one for all three; the model field pins it.

EXTENDS Naturals

CONSTANTS
    StoreWrite(_),  \* wiring gate: the handler writes the report (or not)
    Sink(_, _)      \* display gate: (stored, reported) -> shown model

VARIABLES reported, stored, shownModel

vars == <<reported, stored, shownModel>>

FlagModel == "flag-default-model"
ProfileModel == "profile-model"
OtherModel == "no-flag-fallback-model"

\* Fixed operators. The state handler writes every reported profile. The
\* header prefers the stored profile and falls back to the flag default.
StoreWriteFixed(r) == r
SinkFixed(s, r) == IF s THEN ProfileModel ELSE FlagModel

\* Sabotage operators for the variant cfgs.
NoStoreWriteGate(r) == FALSE
FlagsWinSink(s, r) == FlagModel
NoFlagFallbackSink(s, r) == IF s THEN ProfileModel ELSE OtherModel

TypeOK ==
    /\ reported \in BOOLEAN
    /\ stored \in BOOLEAN
    /\ shownModel \in {FlagModel, ProfileModel, OtherModel}

Init ==
    /\ reported = FALSE
    /\ stored = FALSE
    /\ shownModel = FlagModel

\* One state message with a report arrives. The handler stores it or
\* drops it; the header renders from the store with the flag fallback.
Settle ==
    /\ reported' \in BOOLEAN
    /\ stored' = StoreWrite(reported')
    /\ shownModel' = Sink(stored', reported')
    /\ UNCHANGED <<>>

Next == Settle

Spec == Init /\ [][Next]_vars

ProfileShownWhenReported == reported => shownModel = ProfileModel

FlagShownWhenUnreported == ~reported => shownModel = FlagModel

====
