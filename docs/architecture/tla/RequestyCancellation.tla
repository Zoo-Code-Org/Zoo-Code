---- MODULE RequestyCancellation ----
\* Subsystem: RequestyHandler.createMessage in src/api/providers/requesty.ts.
\* Owner PR: #1538 (closes #2510, part of #616). The shared helpers landed on #1537.

\* NOTE: the owner PR is blocked; the awaiting-author label and the CHANGES_REQUESTED review stand.
\* Source: RequestyHandler.createMessage bridge + model lookup race. SDK retry sleep is an oracle.

\* Sink: the SDK request (including the between-retry waits) and the caller-facing settlement.
\* F1 A cancel settles only when the SDK finishes its retry sleep. -> CancelSettlesDuringRetryWait.

\* EXPECTED (before the run): base is clean over a tiny state space; I do NOT expect a new failure.
\* Configs: RequestyCancellation.cfg (Variant = Fixed) must pass. Must fail: LookupNotRaced.cfg

\* and CancelWaitsForSdk.cfg, both on CancelSettlesDuringRetryWait in a different race shape.
\* Adjacency: RequestyConsent and RequestyDialogHost cover the consent and dialog surfaces.

\* Ratchet: four resolved 2026-11-25 review threads, expressed here. Covered 4, added 0, gap 0.
\* Cost: about 6 agent minutes. FOUND: base passes (20 states); both variants violate as expected.

\* Gate: check.sh on main carries -noGenerateSpecTE (bot 2fc6e59c22); ran the pre-bot invocation.
EXTENDS Naturals

Variant == "Fixed"

VARIABLES cancelled, settled, racing, lookupDone, sdkSleeping

vars == <<cancelled, settled, racing, lookupDone, sdkSleeping>>

Init ==
  /\ cancelled = FALSE
  /\ settled = FALSE
  /\ racing = FALSE
  /\ lookupDone = FALSE
  /\ sdkSleeping = FALSE

\* The bridge starts the lookup/caller-signal race. Fixed starts it at bridge time;
\* LookupNotRaced awaits the lookup first; CancelWaitsForSdk never races.

Bridge ==
  /\ ~racing
  /\ Variant # "CancelWaitsForSdk"
  /\ (Variant # "LookupNotRaced" \/ lookupDone)
  /\ racing' = TRUE
  /\ UNCHANGED <<cancelled, settled, lookupDone, sdkSleeping>>

\* The model lookup runs.
Lookup ==
  /\ ~lookupDone
  /\ lookupDone' = TRUE
  /\ UNCHANGED <<cancelled, settled, racing, sdkSleeping>>

\* The SDK sleeps between retries. A free input (oracle).
SdkRetryWait ==
  /\ ~sdkSleeping
  /\ sdkSleeping' = TRUE
  /\ UNCHANGED <<cancelled, settled, racing, lookupDone>>

\* The SDK finishes the retry sleep and settles.
SdkWakes ==
  /\ sdkSleeping
  /\ sdkSleeping' = FALSE
  /\ settled' = TRUE
  /\ UNCHANGED <<cancelled, racing, lookupDone>>

\* The caller cancels. Fixed settles now (race live); LookupNotRaced waits for the race;
\* CancelWaitsForSdk does not settle; SdkWakes settles it.

Cancel ==
  /\ ~cancelled
  /\ (Variant = "Fixed" => racing)
  /\ cancelled' = TRUE
  /\ settled' = racing
  /\ UNCHANGED <<lookupDone, sdkSleeping, racing>>

Next == Bridge \/ Lookup \/ SdkRetryWait \/ SdkWakes \/ Cancel

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ cancelled \in BOOLEAN /\ settled \in BOOLEAN /\ racing \in BOOLEAN
  /\ lookupDone \in BOOLEAN /\ sdkSleeping \in BOOLEAN

\* F1: once the caller cancels, the request settles now, not when the SDK wakes.
CancelSettlesDuringRetryWait == cancelled => settled

====
