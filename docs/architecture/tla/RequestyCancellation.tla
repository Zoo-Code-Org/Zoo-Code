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
\* Round 2026-12-22 (#3165, CodeRabbit thread 5008359793, Minor): the first wake settled, so a
\* cancel in a later retry wait preserved that settled and the model missed the defect there.
\* Added 1: sdkWoke (wake) and sdkDone (completion) split the two events; SdkWakes settles
\* nothing; SdkWakeDoesNotSettle carries the claim. That claim is the probe the finding asked
\* for. At head 8adef8c45e, before the fix, it fails under CancelWaitsForSdkMode at depth 4
\* (10 distinct) and holds under Fixed and LookupNotRacedMode; after the fix it holds in all
\* three. A sabotage that lets SdkWakes settle again fails it at depth 4, so it is not vacuous.
\* Breadth first reports the shallowest violation only: at head this invariant at depth 4 hid
\* the depth 5 CancelSettlesDuringRetryWait in one run; after the fix the same run reports the
\* documented invariant, so only CancelWaitsForSdkMode discriminates. After the fix: Fixed
\* passes at 26 distinct over depth 7; CancelWaitsForSdkMode still fails, 12 distinct,
\* depth 5.
\* LookupNotRacedMode still fails at 5 distinct and depth 3. Cumulative: covered 4, added
\* 3, gap 0. Cost this round: about 35 agent minutes.
EXTENDS Naturals

Variant == "Fixed"

VARIABLES cancelled, settled, sdkWoke, sdkDone, bridged, lookupDone,
  sdkSleeping, lookupRaced, sdkRaced

vars == <<cancelled, settled, sdkWoke, sdkDone, bridged, lookupDone,
  sdkSleeping, lookupRaced, sdkRaced>>

Init ==
  /\ cancelled = FALSE
  /\ settled = FALSE
  /\ sdkWoke = FALSE
  /\ sdkDone = FALSE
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
  /\ UNCHANGED <<cancelled, settled, sdkWoke, sdkDone, lookupDone, sdkSleeping, sdkRaced>>

\* The model lookup runs.
Lookup ==
  /\ ~lookupDone
  /\ lookupDone' = TRUE
  /\ UNCHANGED <<cancelled, settled, sdkWoke, sdkDone, bridged, sdkSleeping,
    lookupRaced, sdkRaced>>

\* The retry wait starts: the pre-SDK scope ends and the SDK race arms here unless the
\* variant disables it. A free input (oracle) for the sleep itself. The ~sdkDone guard is
\* load-bearing, a request the SDK already completed otherwise starts a wait again, seen at
\* depth 6 in CancelWaitsForSdkMode, and dropping it grows Fixed alone from 41 states over
\* depth 7 to 54 states over depth 8.
SdkRetryWait ==
  /\ ~sdkSleeping
  /\ lookupDone
  /\ ~sdkDone
  /\ sdkSleeping' = TRUE
  /\ sdkRaced' = (Variant # "CancelWaitsForSdk")
  /\ lookupRaced' = FALSE
  /\ UNCHANGED <<cancelled, settled, sdkWoke, sdkDone, bridged, lookupDone>>

\* The SDK wakes from one retry sleep. Waking is not completion: the SDK may
\* sleep again, so the wake arms nothing and settles nothing.
SdkWakes ==
  /\ sdkSleeping
  /\ sdkSleeping' = FALSE
  /\ sdkWoke' = TRUE
  /\ UNCHANGED <<cancelled, settled, sdkDone, bridged, lookupDone, lookupRaced, sdkRaced>>

\* Final completion: the SDK call ends and the request is finished. A request that
\* is not settled yet settles now. Wake-up and completion are separate events.
SdkCompletes ==
  /\ sdkWoke
  /\ ~sdkSleeping
  /\ ~settled
  /\ sdkDone' = TRUE
  /\ settled' = TRUE
  /\ UNCHANGED <<cancelled, sdkWoke, bridged, lookupDone, sdkSleeping, lookupRaced, sdkRaced>>

\* The caller cancels after the bridge. An armed race settles now; an unarmed phase waits
\* (LookupNotRaced during the lookup; CancelWaitsForSdk during the SDK retry sleep).

Cancel ==
  /\ ~cancelled
  /\ bridged
  /\ cancelled' = TRUE
  /\ settled' = (settled \/ lookupRaced \/ sdkRaced)
  /\ UNCHANGED <<bridged, lookupDone, sdkSleeping, sdkWoke, sdkDone, lookupRaced, sdkRaced>>

Next == Bridge \/ Lookup \/ SdkRetryWait \/ SdkWakes \/ SdkCompletes \/ Cancel

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ cancelled \in BOOLEAN /\ settled \in BOOLEAN /\ bridged \in BOOLEAN
  /\ lookupDone \in BOOLEAN /\ sdkSleeping \in BOOLEAN
  /\ sdkWoke \in BOOLEAN /\ sdkDone \in BOOLEAN
  /\ lookupRaced \in BOOLEAN /\ sdkRaced \in BOOLEAN

\* F1: once the caller cancels, the request settles now, not when the SDK wakes.
CancelSettlesDuringRetryWait == cancelled => settled

\* F2 (#3165, thread 5008359793): an SDK wake-up is not a completion. A state that shows
\* the request settled, no cancel yet, a further SdkRetryWait still enabled (ENABLED is
\* that action's own guard), and neither race armed settled the request at a wake.
SdkWakeDoesNotSettle == ~(settled /\ ~cancelled /\ ENABLED(SdkRetryWait)
  /\ ~lookupRaced /\ ~sdkRaced)

====
