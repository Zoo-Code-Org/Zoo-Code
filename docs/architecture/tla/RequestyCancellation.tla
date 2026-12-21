---- MODULE RequestyCancellation ----
\* Subsystem: RequestyHandler.completePrompt in src/api/providers/requesty.ts.
\* Owner PR: #1538 (closes #2510, part of #616). The shared helpers landed on #1537.

\* NOTE: the owner PR is blocked; the awaiting-author label and the CHANGES_REQUESTED review stand.
\* Source: RequestyHandler.completePrompt bridge + rejectOnAbort races on the lookup and the
\* SDK call. SDK retry sleep is an oracle.

\* Sink: the SDK request (including the between-retry waits) and the caller-facing settlement.
\* F1 A cancel settles only when the SDK finishes its retry sleep. -> CancelSettlesDuringRetryWait.

\* EXPECTED (before the run): base is clean over a tiny state space; I do NOT expect a new failure.
\* Configs: RequestyCancellation.cfg (Variant = Fixed) must pass. Must fail: LookupNotRaced.cfg

\* and CancelWaitsForSdk.cfg, both on CancelSettlesDuringRetryWait in a different race shape.
\* Adjacency: RequestyConsent and RequestyDialogHost cover the consent and dialog surfaces.

\* Ratchet: four resolved 2026-11-25 review threads, expressed here. Round 2026-12-13 (#2962):
\* added 2 (lookup and SDK races armed per phase; each variant fails at its own phase).
\* Totals: covered 4, added 2, gap 0.
\* Cost: about 6 agent minutes. FOUND: base passes (19 states); CancelWaitsForSdk violates F1 at 12
\* states during SDK sleep; LookupNotRaced violates F1 at 5 states during pending lookup.

\* Gate: check.sh on main carries -noGenerateSpecTE (bot 2fc6e59c22); ran the pre-bot invocation.
EXTENDS Naturals

Variant == "Fixed"

VARIABLES cancelled, settled, bridged, lookupDone, sdkSleeping, lookupRaced, sdkRaced

vars == <<cancelled, settled, bridged, lookupDone, sdkSleeping, lookupRaced, sdkRaced>>

Init ==
  /\ cancelled = FALSE
  /\ settled = FALSE
  /\ bridged = FALSE
  /\ lookupDone = FALSE
  /\ sdkSleeping = FALSE
  /\ lookupRaced = FALSE
  /\ sdkRaced = FALSE

\* The bridge arms the lookup race. LookupNotRaced leaves it unarmed; CancelWaitsForSdk keeps
\* it armed because its defect is the SDK race, armed at the retry wait below.

Bridge ==
  /\ ~bridged
  /\ bridged' = TRUE
  /\ lookupRaced' = (Variant # "LookupNotRaced")
  /\ UNCHANGED <<cancelled, settled, lookupDone, sdkSleeping, sdkRaced>>

\* The model lookup runs.
Lookup ==
  /\ ~lookupDone
  /\ lookupDone' = TRUE
  /\ UNCHANGED <<cancelled, settled, bridged, sdkSleeping, lookupRaced, sdkRaced>>

\* The retry wait starts: the pre-SDK scope ends and the SDK race arms here unless the
\* variant disables it. A free input (oracle) for the sleep itself.
SdkRetryWait ==
  /\ ~sdkSleeping
  /\ lookupDone
  /\ sdkSleeping' = TRUE
  /\ sdkRaced' = (Variant # "CancelWaitsForSdk")
  /\ lookupRaced' = FALSE
  /\ UNCHANGED <<cancelled, settled, bridged, lookupDone>>

\* The SDK finishes the retry sleep and settles.
SdkWakes ==
  /\ sdkSleeping
  /\ sdkSleeping' = FALSE
  /\ settled' = TRUE
  /\ UNCHANGED <<cancelled, bridged, lookupDone, lookupRaced, sdkRaced>>

\* The caller cancels after the bridge. An armed race settles now; an unarmed phase waits
\* (LookupNotRaced during the lookup; CancelWaitsForSdk during the SDK retry sleep).

Cancel ==
  /\ ~cancelled
  /\ bridged
  /\ cancelled' = TRUE
  /\ settled' = (settled \/ lookupRaced \/ sdkRaced)
  /\ UNCHANGED <<bridged, lookupDone, sdkSleeping, lookupRaced, sdkRaced>>

Next == Bridge \/ Lookup \/ SdkRetryWait \/ SdkWakes \/ Cancel

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ cancelled \in BOOLEAN /\ settled \in BOOLEAN /\ bridged \in BOOLEAN
  /\ lookupDone \in BOOLEAN /\ sdkSleeping \in BOOLEAN
  /\ lookupRaced \in BOOLEAN /\ sdkRaced \in BOOLEAN

\* F1: once the caller cancels, the request settles now, not when the SDK wakes.
CancelSettlesDuringRetryWait == cancelled => settled

====
