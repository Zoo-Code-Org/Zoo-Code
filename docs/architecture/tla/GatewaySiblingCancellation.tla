---- MODULE GatewaySiblingCancellation ----
\* Purpose: model gateway abort ordering: entry fast-fail vs provider auth, and resolveModelWithAbort lookup race.
\* Source: UnboundHandler/VercelAiGatewayHandler/ZooGatewayHandler createMessage bridges, resolveModelWithAbort, completePrompt.
\* Status: design target at d95f3dc04957 (Part of #2512). #1653 closed without merge; main does not yet carry the abort bridge in those three createMessage methods.
\* On main: resolveModelWithAbort is on main (#1651, src/api/providers/utils/abort-signal.ts).
\* Sink: catalog lookup, SDK request, and normalized verdict. Catalog fetch and SDK are oracles.
\* F1 A pre-aborted task runs provider auth before the entry fast-fail (auth failure instead of AbortError).
\* F2 A mid-resolution abort does not settle the request; lookup releases after cancel without an AbortError verdict.
\* F3 A pre-aborted request enters the lookup and reports an answer.
\* F4 A pre-aborted task never settles with AbortError because EntryFastFail is missing.
\* Checks: PreAbortedFastFailsBeforeAuth (F1), LookupRacesCancel (F2), PreAbortedNeverAnswers (F3), PreAbortedEndsWithAbort (F4).
\* EXPECTED: base passes; each sabotage config fails only its named check; Request yields AbortError after cancel.
\* Configs: GatewaySiblingCancellation.cfg passes. AuthBeforeFastFail, LookupNotRaced, PreAbortedEntersLookup, and NoEntryFastFail fail.
\* Ratchet: round 2026-12-13 (#2972): added 2 (pre-aborted lookup guard; cancel settles before lookup release).
\* Ratchet: round 2026-12-28 (#2972, edelauna): added 4 (design-target header; PreAbortedEntersLookup cfg; PreAbortedEndsWithAbort; late Request AbortError). Totals: covered 0, added 6, gap 0.
\* Result: base passes (22 distinct, depth 4, exit 0); AuthBeforeFastFail violates F1 (16 distinct, depth 2, exit 12); LookupNotRaced violates F2 (17 distinct, depth 3, exit 12).
\* Result (cont): PreAbortedEntersLookup violates F3 (22 distinct, depth 3, exit 12); NoEntryFastFail violates F4 (19 distinct, depth 4, exit 13). Found vs expected: all held.
\* Command: java -cp <tla2tools.jar> tlc2.TLC -deadlock -metadir <meta> -config <cfg> GatewaySiblingCancellationMC.tla (or check.sh GatewaySiblingCancellation).
\* Adjacency: AbortBridge (#2626) owns bridge ordering; ProviderAbortErrors (Stage 1A) owns phase/cause; StreamReadCancellation (main) owns Task read.
\* Cost: about 12 agent minutes for Stage 1B modules, plus review follow-up.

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

\* A mid-resolution abort on a live request. The race settles the waiter at once;
\* LookupNotRaced leaves the waiter pending.
Cancel ==
  /\ ~preAborted
  /\ ~cancelled
  /\ ~lookupReleased
  /\ verdict = "none"
  /\ cancelled' = TRUE
  /\ verdict' = IF Variant # "LookupNotRaced" THEN "AbortError" ELSE verdict
  /\ UNCHANGED <<provider, preAborted, authRan, lookupReleased>>

\* Zoo Gateway runs ensureAuthenticated(). Fixed blocks pre-aborted tasks;
\* AuthBeforeFastFail drops that guard so auth runs for a pre-aborted task.
Auth ==
  /\ provider = "zoogateway"
  /\ ~authRan
  /\ verdict = "none"
  /\ (Variant = "AuthBeforeFastFail" \/ ~preAborted)
  /\ authRan' = TRUE
  /\ UNCHANGED <<provider, preAborted, lookupReleased, cancelled, verdict>>

\* Entry fast-fail settles a pre-aborted task as AbortError before any work.
\* NoEntryFastFail disables it so PreAbortedEndsWithAbort fails.
EntryFastFail ==
  /\ Variant # "NoEntryFastFail"
  /\ preAborted
  /\ verdict = "none"
  /\ verdict' = "AbortError"
  /\ UNCHANGED <<provider, preAborted, authRan, lookupReleased, cancelled>>

\* resolveModelWithAbort releases the catalog lookup. Fixed blocks pre-aborted entry;
\* PreAbortedEntersLookup drops that guard so a pre-aborted task enters lookup.
LookupRace ==
  /\ ~lookupReleased
  /\ (Variant = "PreAbortedEntersLookup" \/ ~preAborted)
  /\ verdict = "none"
  /\ lookupReleased' = TRUE
  /\ UNCHANGED <<provider, preAborted, authRan, cancelled, verdict>>

\* SDK request after lookup. A late lookup after cancel rejects with AbortError,
\* so LookupNotRaced models a late result instead of an answer.
Request ==
  /\ lookupReleased
  /\ verdict = "none"
  /\ verdict' = IF cancelled THEN "AbortError" ELSE "answer"
  /\ UNCHANGED <<provider, preAborted, authRan, lookupReleased, cancelled>>

Next == Cancel \/ Auth \/ EntryFastFail \/ LookupRace \/ Request

Spec == Init /\ [][Next]_vars

\* Weak fairness on EntryFastFail ensures an enabled fast-fail runs instead of stuttering.
FairSpec == Spec /\ WF_vars(EntryFastFail)

TypeOK ==
  /\ provider \in {"unbound", "vercel", "zoogateway"}
  /\ preAborted \in BOOLEAN
  /\ authRan \in BOOLEAN /\ lookupReleased \in BOOLEAN /\ cancelled \in BOOLEAN
  /\ verdict \in {"none", "AbortError", "answer"}

\* F1: a pre-aborted task never reaches the auth step.
PreAbortedFastFailsBeforeAuth == preAborted => ~authRan

\* F2: after a cancel, the lookup is not released without the AbortError verdict.
LookupRacesCancel == cancelled => lookupReleased = FALSE \/ verdict = "AbortError"

\* F3: a pre-aborted request never reports an answer.
PreAbortedNeverAnswers == preAborted => verdict # "answer"

\* F4: a pre-aborted task must eventually settle with AbortError (needs EntryFastFail).
PreAbortedEndsWithAbort == preAborted => <> (verdict = "AbortError")
====
