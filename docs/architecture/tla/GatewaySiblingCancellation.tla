---- MODULE GatewaySiblingCancellation ----
\* Purpose: model the gateway abort ordering: the entry fast-fail vs provider auth, and the resolveModelWithAbort lookup race.
\* Source: UnboundHandler/VercelAiGatewayHandler/ZooGatewayHandler createMessage bridges + resolveModelWithAbort + completePrompt pass-through.

\* Branch-only: the three createMessage bridges (branch feat/abort-r1-u3-gateway-siblings + head of #1653, closes #2512); resolveModelWithAbort is ON MAIN (#1651, src/api/providers/utils/abort-signal.ts).
\* Sink: the catalog lookup, the SDK request, and the normalized verdict; the catalog fetch and the SDK are oracles.

\* F1 A pre-aborted task runs the provider auth step before the entry fast-fail (auth failure instead of AbortError).
\* F2 A mid-resolution abort does not settle the request; the lookup is released after the cancel and reports an answer.

\* F3 A pre-aborted request enters the lookup and reports an answer.

\* Invariants: PreAbortedFastFailsBeforeAuth (F1), LookupRacesCancel (F2), PreAbortedNeverAnswers (F3).
\* EXPECTED: base clean; AuthBeforeFastFail reaches ensureAuthenticated for a pre-aborted task; LookupNotRaced releases the lookup

\* after the cancel and reports an answer; no new failure expected.
\* Configs: GatewaySiblingCancellation.cfg (Variant = Fixed) must pass; AuthBeforeFastFail.cfg and LookupNotRaced.cfg must fail their

\* named invariant; each variant cfg lists TypeOK and its target only.
\* Ratchet: round 2026-12-13 (#2972): added 2 (pre-aborted entry guard with PreAbortedNeverAnswers;

\* cancel settles the waiter before catalog release). Totals: covered 0, added 2, gap 0.

\* Result: base passes (25 states, depth 4); AuthBeforeFastFail violates F1 at 17 states (depth 2); LookupNotRaced violates F2 at 17 states
\* (depth 3); found vs expected: all held.

\* Adjacency: AbortBridge (#2626) owns bridge ordering; ProviderAbortErrors (Stage 1A) owns the phase/cause report; StreamReadCancellation (main) is the Task-side read; cite, do not merge.
\* Cost: about 12 agent minutes for both Stage 1B modules.

EXTENDS Naturals

Variant == "Fixed"

VARIABLES provider, preAborted, authRan, lookupReleased, cancelled, verdict

vars == <<provider, preAborted, authRan, lookupReleased, cancelled, verdict>>

Init ==
  /\ provider \in {"unbound", "vercel", "zoogateway"}
  /\ preAborted \in {TRUE, FALSE}
  /\ authRan = FALSE
  /\ lookupReleased = FALSE
  /\ cancelled = FALSE
  /\ verdict = "none"

\* The caller aborts before any work settles (a mid-resolution cancel). The race settles the
\* waiter at once (rejectOnAbort); LookupNotRaced leaves the waiter pending.

Cancel ==
  /\ ~cancelled
  /\ ~lookupReleased
  /\ verdict = "none"
  /\ cancelled' = TRUE
  /\ verdict' = IF Variant # "LookupNotRaced" THEN "AbortError" ELSE verdict
  /\ UNCHANGED <<provider, preAborted, authRan, lookupReleased>>

\* Zoo Gateway runs ensureAuthenticated(). Fixed keeps the entry fast-fail before this
\* step; AuthBeforeFastFail drops the entry check, so auth runs for a pre-aborted task.

Auth ==
  /\ provider = "zoogateway"
  /\ ~authRan
  /\ verdict = "none"
  /\ (Variant = "AuthBeforeFastFail" \/ ~preAborted)
  /\ authRan' = TRUE
  /\ UNCHANGED <<provider, preAborted, lookupReleased, cancelled, verdict>>

\* The entry fast-fail: a pre-aborted task settles as the provider AbortError before any
\* catalog or SDK work. AuthBeforeFastFail removes this check.

EntryFastFail ==
  /\ Variant = "Fixed"
  /\ preAborted
  /\ verdict = "none"
  /\ verdict' = "AbortError"
  /\ UNCHANGED <<provider, preAborted, authRan, lookupReleased, cancelled>>

\* resolveModelWithAbort releases the catalog lookup. A pre-aborted task is rejected at the
\* entry before the lookup starts (abort-signal.ts entry check), so it never enters here.

LookupRace ==
  /\ ~lookupReleased
  /\ ~preAborted
  /\ verdict = "none"
  /\ lookupReleased' = TRUE
  /\ UNCHANGED <<provider, preAborted, authRan, cancelled, verdict>>

\* The SDK request runs after the lookup; a request that lost no race reports the answer.
Request ==
  /\ lookupReleased
  /\ verdict = "none"
  /\ verdict' = "answer"
  /\ UNCHANGED <<provider, preAborted, authRan, lookupReleased, cancelled>>

Next == Cancel \/ Auth \/ EntryFastFail \/ LookupRace \/ Request

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ provider \in {"unbound", "vercel", "zoogateway"}
  /\ preAborted \in BOOLEAN
  /\ authRan \in BOOLEAN /\ lookupReleased \in BOOLEAN /\ cancelled \in BOOLEAN
  /\ verdict \in {"none", "AbortError", "answer"}

\* F1: a pre-aborted task never reaches the auth step; the entry fast-fail settles it
\* first; unbound and vercel-ai-gateway have no entry auth step, so it holds for all three.

PreAbortedFastFailsBeforeAuth == preAborted => ~authRan

\* F2: once the caller cancels, the lookup is not released without the AbortError
\* verdict; the race settles the abort before the lookup is released.

LookupRacesCancel == cancelled => lookupReleased = FALSE \/ verdict = "AbortError"

\* F3: a pre-aborted request never reports an answer; the entry check rejects it first
\* (abort-signal.ts entry check).

PreAbortedNeverAnswers == preAborted => verdict # "answer"
====
