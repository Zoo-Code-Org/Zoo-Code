---- MODULE ProviderAbortErrors ----
\* Subsystem: shared abort, timeout, and error helpers that provider catches report.
\* Owner PRs: #2800 (u0 of #2799) and #2627 (U0b of #2486). One module for both.
\* Source: createAbortError, createTimeoutError, getRequestTimeoutMs (on main), and
\* handleOpenAIRequestError (added by #2800, not on main yet).
\* Sink: the contract error that the provider catch reports (kind, phase, cause).
\* Oracles: classifier verdict, HTTP status value, and whether a failure is in hand.
\* Builder and report are two stages; a dropped field fails its stage invariant.
\* F1 A report drops its phase or cause. -> ReportKeepsPhaseAndCause.
\* F2 An HTTP failure loses its identity to a racing abort. -> HttpIdentitySurvivesRacingAbort.
\* F3 A deadline report names the wrong phase. -> PhaseNamedPerCallSite.
\* F4 A deadline report drops the cause or invents one. -> CauseKeptWhenAttributed.
\* F5 Two modules assemble the same timeout report. -> SingleHome.
\* F6 Without a settled HTTP status, the later signal overrides the first. -> FirstSignalWins.
\* Modeled: two phase-naming deadline paths, kept cause, first signal, racing HTTP status,
\* and the phaseless export. Input rule: causeIn names a cause only when a failure is in hand.
\* Fixed is the target state: on main, abort-signal.ts still exports phaseless
\* createTimeoutError(providerName) (friendli.ts, lm-studio.ts, qwen-code.ts, and
\* thoughtSignatureDrain.ts call it). PR #2627 removes that duplicate.
\* EXPECTED (before the run): base is clean over a small state space; I do not expect
\* a new failure. A clean base run is data, not a miss.
\* Configs: ProviderAbortErrors.cfg (Variant = Fixed via MC FixedMode, all seven invariants)
\* must pass. Must fail: AbortOverridesDeadline, CauseSwapped, DropCause, DropReportCause,
\* LoseHttpIdentity, PhaselessDuplicate, and WrongPhase (one target invariant each).
\* Adjacency: StreamReadCancellation covers Task reads; this module covers catch reports.
\* Ratchet: #2801 added 1 (terminal HTTP status in HttpIdentitySurvivesRacingAbort).
\* Round 2026-12-13 (#2962): added 2 (timeout yields to settled HTTP status; two opaque
\* cause identities with a swap control). Moving Fixed to MC was a layout fix.
\* Round 2026-12-23 (#3164): fixed 6 spec findings (source origin, Fixed target state and
\* #2627, header block join, ratchet total, two sabotage variants, exact TLC command).
\* Round 2026-12-29 (#3164, #2800): added 1 (first-signal-wins order in FirstSignalWins,
\* with AbortOverridesDeadline variant).
\* Totals: covered 0, added 4, gap 0 (plus 6 spec findings in #3164).
\* Cost: about 10 agent minutes. FOUND: base passes (304 distinct, 835 generated, depth 8).
\* Variants fail target invariant (distinct/gen/depth): AbortOverridesDeadline 36/48/4,
\* CauseSwapped 87/154/5, DropCause 87/154/5, DropReportCause 164/339/6,
\* LoseHttpIdentity 67/108/4, PhaselessDuplicate 32/40/4, WrongPhase 83/141/5.
\* Gate: TLA_JAR=<jar> ./check.sh ProviderAbortErrors (runs per config:
\* java -XX:+UseParallelGC -cp <jar> tlc2.TLC -noGenerateSpecTE -metadir <tmp> -config <cfg> ProviderAbortErrorsMC.tla).
EXTENDS Naturals

CONSTANTS Sites, Variant

VARIABLES deadlineAt, hadCause, causeIn, named, home, builtPhase, builtCause,
          repKind, repPhase, repCause, httpArrived, abortFired, httpAtReport, firstSignal

vars == <<deadlineAt, hadCause, causeIn, named, home, builtPhase, builtCause,
          repKind, repPhase, repCause, httpArrived, abortFired, httpAtReport, firstSignal>>

\* The phase each path names (#2627): the catalog wait, the post-wait guard.
PhaseOf(s) == IF s = "catalog" THEN "model discovery" ELSE "completion request"

\* The swap control replaces one supplied cause with the other (#2962).
OtherCause(c) == IF c = "causeA" THEN "causeB" ELSE IF c = "causeB" THEN "causeA" ELSE c

Init ==
  /\ deadlineAt = "none"
  /\ hadCause = FALSE
  /\ causeIn = "none"
  /\ named = "none"
  /\ home = "none"
  /\ builtPhase = "none"
  /\ builtCause = "none"
  /\ repKind = "none"
  /\ repPhase = "none"
  /\ repCause = "none"
  /\ httpArrived = FALSE
  /\ abortFired = FALSE
  /\ httpAtReport = FALSE
  /\ firstSignal = "none"

\* A deadline is seen on one path; record it if it is the first signal (#2800).
SeeDeadline(path) ==
  /\ deadlineAt = "none"
  /\ path \in Sites
  /\ deadlineAt' = path
  /\ hadCause' \in BOOLEAN
  /\ firstSignal' = IF firstSignal = "none" THEN "deadline" ELSE firstSignal
  /\ UNCHANGED <<causeIn, named, home, builtPhase, builtCause, repKind, repPhase,
                repCause, httpArrived, abortFired, httpAtReport>>

\* The call site names the phase of the path that saw the deadline (#2627 rule).
\* WrongPhase picks the other phase to test PhaseNamedPerCallSite.
NamePhase ==
  /\ deadlineAt # "none"
  /\ named' = IF Variant = "WrongPhase"
              THEN (IF deadlineAt = "catalog" THEN "completion request" ELSE "model discovery")
              ELSE PhaseOf(deadlineAt)
  /\ UNCHANGED <<deadlineAt, hadCause, causeIn, home, builtPhase, builtCause, repKind,
                repPhase, repCause, httpArrived, abortFired, httpAtReport, firstSignal>>

\* The caller passes the cause argument only when a failure is in hand (input rule).
PassCause ==
  /\ hadCause
  /\ home = "none"
  /\ repKind = "none"
  /\ causeIn = "none"
  /\ causeIn' \in {"none", "causeA", "causeB"}
  /\ UNCHANGED <<deadlineAt, hadCause, named, home, builtPhase, builtCause, repKind,
                repPhase, repCause, httpArrived, abortFired, httpAtReport, firstSignal>>

\* The single home: request-timeout.ts assembles the report from the arguments.
\* DropCause discards the cause argument; CauseSwapped replaces its identity; the report
\* side stays faithful to the builder.

BuildTimeout ==
  /\ deadlineAt # "none"
  /\ named # "none"
  /\ home = "none"
  /\ home' = "requestTimeout"
  /\ builtPhase' = named
  /\ builtCause' = IF Variant = "DropCause" THEN "none"
                   ELSE IF (Variant = "CauseSwapped" /\ causeIn # "none") THEN OtherCause(causeIn)
                   ELSE causeIn
  /\ UNCHANGED <<deadlineAt, hadCause, causeIn, named, repKind, repPhase, repCause,
                httpArrived, abortFired, httpAtReport, firstSignal>>

\* The phase-less duplicate in abort-signal.ts (#2627 removes it): no phase or cause.
\* Modeled only under PhaselessDuplicate; Fixed is the target state after #2627.

BuildPhaseless ==
  /\ Variant = "PhaselessDuplicate"
  /\ deadlineAt # "none"
  /\ named # "none"
  /\ home = "none"
  /\ home' = "phaseless"
  /\ builtPhase' = "none"
  /\ builtCause' = "none"
  /\ UNCHANGED <<deadlineAt, hadCause, causeIn, named, repKind, repPhase, repCause,
                httpArrived, abortFired, httpAtReport, firstSignal>>

\* A terminal HTTP status settles, and the caller abort races it. Both are inputs.
HttpArrives ==
  /\ httpArrived = FALSE
  /\ httpArrived' = TRUE
  /\ UNCHANGED <<deadlineAt, hadCause, causeIn, named, home, builtPhase, builtCause,
                repKind, repPhase, repCause, abortFired, httpAtReport, firstSignal>>

\* The caller presses stop; record it if it is the first signal (#2800).
AbortFires ==
  /\ abortFired = FALSE
  /\ abortFired' = TRUE
  /\ firstSignal' = IF firstSignal = "none" THEN "abort" ELSE firstSignal
  /\ UNCHANGED <<deadlineAt, hadCause, causeIn, named, home, builtPhase, builtCause,
                repKind, repPhase, repCause, httpArrived, httpAtReport>>

\* The catch reports HTTP status first, then the first signal (#2800).
\* LoseHttpIdentity drops HTTP; AbortOverridesDeadline lets abort beat an earlier deadline.
ReportRace ==
  /\ repKind = "none"
  /\ httpArrived \/ (abortFired /\ (firstSignal = "abort" \/ Variant = "AbortOverridesDeadline"))
  /\ repKind' = IF httpArrived
                THEN (IF Variant = "LoseHttpIdentity" /\ abortFired THEN "abort" ELSE "http")
                ELSE "abort"
  /\ repPhase' = "none"
  /\ repCause' = IF repKind' = "abort" THEN causeIn ELSE "none"
  /\ httpAtReport' = httpArrived
  /\ UNCHANGED <<deadlineAt, hadCause, causeIn, named, home, builtPhase, builtCause,
                httpArrived, abortFired, firstSignal>>

\* The catch reports the deadline when it is the first signal and no HTTP status settled.
\* DropReportCause drops builtCause to test ReportKeepsPhaseAndCause.
ReportTimeout ==
  /\ deadlineAt # "none"
  /\ home # "none"
  /\ repKind = "none"
  /\ ~httpArrived
  /\ firstSignal = "deadline"
  /\ repKind' = "timeout"
  /\ repPhase' = builtPhase
  /\ repCause' = IF Variant = "DropReportCause" THEN "none" ELSE builtCause
  /\ httpAtReport' = httpArrived
  /\ UNCHANGED <<deadlineAt, hadCause, causeIn, named, home, builtPhase, builtCause,
                httpArrived, abortFired, firstSignal>>

Next ==
  (\E path \in Sites : SeeDeadline(path))
  \/ NamePhase \/ PassCause \/ BuildTimeout \/ BuildPhaseless
  \/ HttpArrives \/ AbortFires \/ ReportRace \/ ReportTimeout

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ deadlineAt \in (Sites \cup {"none"})
  /\ hadCause \in BOOLEAN /\ abortFired \in BOOLEAN /\ httpArrived \in BOOLEAN
  /\ causeIn \in {"none", "causeA", "causeB"} /\ builtCause \in {"none", "causeA", "causeB"}
  /\ repCause \in {"none", "causeA", "causeB"}
  /\ named \in {"none", "model discovery", "completion request"}
  /\ builtPhase \in {"none", "model discovery", "completion request"}
  /\ repPhase \in {"none", "model discovery", "completion request"}
  /\ home \in {"none", "requestTimeout", "phaseless"}
  /\ repKind \in {"none", "timeout", "abort", "http"}
  /\ httpAtReport \in BOOLEAN
  /\ firstSignal \in {"none", "abort", "deadline"}

\* F1: the report keeps the phase and the cause that classified it.
ReportKeepsPhaseAndCause ==
  /\ (repKind = "timeout" => /\ repPhase = builtPhase /\ repCause = builtCause)
  /\ (repKind = "abort" => repCause = causeIn)

\* F2: a settled HTTP status beats a concurrent abort for identity.
HttpIdentitySurvivesRacingAbort == httpAtReport => repKind = "http"

\* F3: a timeout report names the phase of the path that saw the deadline.
PhaseNamedPerCallSite ==
  repKind = "timeout" => repPhase = PhaseOf(deadlineAt)

\* F4: the builder keeps the cause argument; unset stays unset, set stays set.
CauseKeptWhenAttributed == home # "none" => builtCause = causeIn

\* F5: every timeout report is assembled by the single home.
SingleHome == home \in {"none", "requestTimeout"}

\* F6: when no HTTP status settled, the first signal wins (#2800).
FirstSignalWins ==
  ~httpAtReport => /\ (repKind = "timeout" => firstSignal = "deadline")
                   /\ (repKind = "abort" => firstSignal = "abort")

====
