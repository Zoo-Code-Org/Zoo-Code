---- MODULE ProviderAbortErrors ----
\* Subsystem: the shared abort, timeout and error helpers the provider catches report.
\* Owner PRs: #2800 (u0 of #2799) and #2627 (U0b of #2486). One module for both.

\* Source: createAbortError, createTimeoutError, handleOpenAIRequestError, getRequestTimeoutMs.
\* Sink: the contract error the provider catch reports to the caller (kind, phase, cause).

\* The classifier verdict, the HTTP status value and "failure in hand" are oracles.
\* Builder and report are two stages; a dropped builder field fails CauseKeptWhenAttributed.

\* F1 A report reaches the caller without its phase or cause. -> ReportKeepsPhaseAndCause.
\* F2 An HTTP failure loses its identity to a racing abort. -> HttpIdentitySurvivesRacingAbort.

\* F3 A deadline report names a phase other than the seeing path. -> PhaseNamedPerCallSite.
\* F4 A deadline report discards the cause or invents one. -> CauseKeptWhenAttributed.

\* F5 Two modules assemble the same timeout report. -> SingleHome.
\* Modeled: two deadline paths that name a phase, the kept cause, the racing HTTP status,

\* the phase-less export. Input rule: causeIn names a cause only when a failure is in hand.
\* EXPECTED (before the run): base is clean over a small state space; I do NOT expect a new

\* failure. A clean base run is data, not a miss.
\* Configs: ProviderAbortErrors.cfg (Variant = Fixed via the MC FixedMode, all six invariants)
\* must pass. Must fail: DropCause.cfg, PhaselessDuplicate.cfg, LoseHttpIdentity.cfg,
\* CauseSwapped.cfg, one target invariant each.
\* Adjacency: StreamReadCancellation covers Task-side reads; this module covers the catch report.

\* Ratchet: #2801 terminal-status finding added to HttpIdentitySurvivesRacingAbort.
\* Round 2026-12-13 (#2962): added 2 (timeout report yields to a settled HTTP status; two
\* opaque cause identities with a swap control); the Fixed default moved to the MC module.
\* Totals: covered 0, added 4, gap 0.
\* Cost: about 10 agent minutes. FOUND: base passes (232 states); CauseSwapped, DropCause,
\* PhaselessDuplicate and LoseHttpIdentity violate their named invariant (73, 73, 28, 63 states).

\* Gate: check.sh on main carries -noGenerateSpecTE (bot 2fc6e59c22); ran the pre-bot invocation.
EXTENDS Naturals

CONSTANTS Sites, Variant

VARIABLES deadlineAt, hadCause, causeIn, named, home, builtPhase, builtCause,
          repKind, repPhase, repCause, httpArrived, abortFired, httpAtReport

vars == <<deadlineAt, hadCause, causeIn, named, home, builtPhase, builtCause,
          repKind, repPhase, repCause, httpArrived, abortFired, httpAtReport>>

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

\* A deadline is seen on one path; whether a failure was in hand is a free input.
SeeDeadline(path) ==
  /\ deadlineAt = "none"
  /\ path \in Sites
  /\ deadlineAt' = path
  /\ hadCause' \in BOOLEAN
  /\ UNCHANGED <<causeIn, named, home, builtPhase, builtCause, repKind, repPhase,
                repCause, httpArrived, abortFired, httpAtReport>>

\* The call site names the phase of the path that saw the deadline (#2627 rule).
NamePhase ==
  /\ deadlineAt # "none"
  /\ named' = PhaseOf(deadlineAt)
  /\ UNCHANGED <<deadlineAt, hadCause, causeIn, home, builtPhase, builtCause, repKind,
                repPhase, repCause, httpArrived, abortFired, httpAtReport>>

\* The caller passes the cause argument only when a failure is in hand (input rule).
PassCause ==
  /\ hadCause
  /\ home = "none"
  /\ repKind = "none"
  /\ causeIn = "none"
  /\ causeIn' \in {"none", "causeA", "causeB"}
  /\ UNCHANGED <<deadlineAt, hadCause, named, home, builtPhase, builtCause, repKind,
                repPhase, repCause, httpArrived, abortFired, httpAtReport>>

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
                httpArrived, abortFired, httpAtReport>>

\* The phase-less duplicate from abort-signal.ts: no phase argument, no cause argument.
\* Reachable only when the export comes back (PhaselessDuplicate).

BuildPhaseless ==
  /\ Variant = "PhaselessDuplicate"
  /\ deadlineAt # "none"
  /\ named # "none"
  /\ home = "none"
  /\ home' = "phaseless"
  /\ builtPhase' = "none"
  /\ builtCause' = "none"
  /\ UNCHANGED <<deadlineAt, hadCause, causeIn, named, repKind, repPhase, repCause,
                httpArrived, abortFired, httpAtReport>>

\* A terminal HTTP status settles, and the caller abort races it. Both are inputs.
HttpArrives ==
  /\ httpArrived = FALSE
  /\ httpArrived' = TRUE
  /\ UNCHANGED <<deadlineAt, hadCause, causeIn, named, home, builtPhase, builtCause,
                repKind, repPhase, repCause, abortFired, httpAtReport>>

AbortFires ==
  /\ abortFired = FALSE
  /\ abortFired' = TRUE
  /\ UNCHANGED <<deadlineAt, hadCause, causeIn, named, home, builtPhase, builtCause,
                repKind, repPhase, repCause, httpArrived, httpAtReport>>

\* The catch reports the race. Fixed keeps the settled HTTP status over a racing abort;
\* LoseHttpIdentity lets the abort overwrite it.

ReportRace ==
  /\ repKind = "none"
  /\ abortFired \/ httpArrived
  /\ repKind' = IF httpArrived
                THEN (IF Variant = "LoseHttpIdentity" /\ abortFired THEN "abort" ELSE "http")
                ELSE "abort"
  /\ repPhase' = "none"
  /\ repCause' = IF repKind' = "abort" THEN causeIn ELSE "none"
  /\ httpAtReport' = httpArrived
  /\ UNCHANGED <<deadlineAt, hadCause, causeIn, named, home, builtPhase, builtCause,
                httpArrived, abortFired>>

\* The catch reports the deadline as a timeout error, keeping the builder's fields.
\* A settled HTTP status beats the pending timeout report; the snapshot records arrival.
ReportTimeout ==
  /\ deadlineAt # "none"
  /\ home # "none"
  /\ repKind = "none"
  /\ ~httpArrived
  /\ repKind' = "timeout"
  /\ repPhase' = builtPhase
  /\ repCause' = builtCause
  /\ httpAtReport' = httpArrived
  /\ UNCHANGED <<deadlineAt, hadCause, causeIn, named, home, builtPhase, builtCause,
                httpArrived, abortFired>>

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

====
