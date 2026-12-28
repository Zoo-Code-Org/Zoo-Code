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
\* Round 2026-12-22 (#3165, CodeRabbit thread 5008860723, Minor): the F2 guard read
\* lookupRaced and sdkRaced, but no action ever clears them, so from the first retry wait on
\* sdkRaced stays TRUE and F2 could only ever fire in CancelWaitsForSdkMode. Dropping the two
\* race conjuncts costs nothing, SdkCompletes sets sdkDone and that disables SdkRetryWait, so
\* normal completion is still excluded, and a caller cancel settles by design, ~cancelled.
\* Re-measured on the tightened guard, the model checks clean in all three configurations,
\* Fixed 41 states over printed depth 7, CancelWaitsForSdkMode 45 over 7, LookupNotRacedMode
\* 34 over 7. The pre-fix model and a sabotage that lets SdkWakes settle again both violate it
\* in all three, 12 and 10, 12 and 10, 12 and 9, each at printed depth 4, where the guard with
\* the race conjuncts fired only under CancelWaitsForSdkMode. The documented F1 failures are
\* unchanged, 14 and 12 at depth 5 and 5 and 5 at depth 3. No variable, action or invariant was
\* added this round, the guard was tightened, so totals stand, covered 4, added 3, gap 0.
\* Cost this round: about 25 agent minutes.
\* Round 2026-12-22 (#3165, CodeRabbit thread 5009095934, Minor): Lookup and SdkRetryWait did
\* not require bridged, so the model admitted a lookup or a retry wait before the bridge was
\* attached, an order no caller of completePrompt can produce. Both guards now require it.
\* The conjunct on SdkRetryWait is implied, Bridge is the only action that sets bridged and
\* nothing clears it, and the guard already needs lookupDone, measured, dropping that one
\* conjunct gives 19 states 13 distinct over printed depth 7, 9 and 8 over depth 5 and 4 and 4
\* over depth 3, identical to the shipped guards. The one on Lookup is load-bearing. After the
\* pruning Fixed passes at 19 states generated and 13 distinct at printed depth 7,
\* CancelWaitsForSdkMode still violates F1 at 9 and 8 at printed depth 5 and LookupNotRacedMode
\* still violates it at 4 and 4 at printed depth 3, so both documented failures survive at the
\* same depths on a smaller space. The F2 probe holds everywhere, 19 and 13, 23 and 16, 23 and
\* 16, each over depth 7, and fires in all three configurations both on the pre-fix model
\* carrying these guards and under the wake settling sabotage, 8 and 7 over printed depth 5, so
\* the claim stays non-vacuous after pruning, at a depth one deeper than the 4 recorded above
\* because the pruned orders were the shallow ones. The round four counts above were measured
\* before this pruning and no longer describe this file. Cost this round: about 20 agent
\* minutes.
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
  /\ bridged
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
  /\ bridged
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

\* F2 (#3165, threads 5008359793 and 5008860723): an SDK wake-up is not a completion, so a
\* state where the request has settled, the caller has not cancelled, and a further
\* SdkRetryWait is still enabled (ENABLED is that action's own guard) settled it at a wake.
\* The two race flags stay out of the guard on purpose, no action ever clears them, so a
\* guard that read them could fire only in CancelWaitsForSdkMode and would miss a settling
\* wake behind an already armed wait. Normal completion is excluded because SdkCompletes
\* sets sdkDone, which disables SdkRetryWait, and a caller cancel settles by design, which
\* is why ~cancelled stays. The tightened form was priced on all three configurations, in
\* both directions and under a sabotage, and the numbers are in the header above.
SdkWakeDoesNotSettle == ~(settled /\ ~cancelled /\ ENABLED(SdkRetryWait))

====
