---- MODULE OpencodeGoCancellation ----
\* Purpose: model the OpencodeGoHandler createMessage bridge and completePrompt pass-through across the three wire formats.
\* Source: OpencodeGoHandler.createMessage bridge + catch blocks + resolveModelWithAbort + completePrompt across the three wire formats

\* (Anthropic /v1/messages, OpenAI chat.completions, Responses /v1/responses).
\* Branch-only: the bridge and the catch blocks (branch feat/abort-r1-u2-opencode-go + head of #1652, closes #2511; #1653 carries both files byte-identically).

\* resolveModelWithAbort is ON MAIN (#1651, src/api/providers/utils/abort-signal.ts).
\* Sink: the three wire requests and their catch blocks (abort normalization vs wrap identity vs timeout verdict); the SDK and wire formats are oracles.

\* C4: the #1652 body pins AbortError for aborted completions and SDK connection/timeout errors (old direction); the series direction (PR #2627,
\* the opencode-go review threads) is TimeoutError via createTimeoutError; this spec models the series direction.

\* F1 An SDK deadline reports AbortError instead of the phase-aware TimeoutError the series pins.
\* F2 A pre-aborted task still runs request work instead of fast-failing.

\* F3 A stream-open non-abort error loses its 'Opencode Go completion error:' wrap identity on the Anthropic and Responses paths.
\* F4 A stream error exit skips the bridge detach, so the caller signal keeps the listener.

\* Invariants: TimeoutVerdictDistinct (F1), PreAbortedFastFails (F2), NonAbortErrorKeepsWrap (F3), MidStreamErrorNoWrap (F3), BridgeDetachedOnEveryExit (F4).
\* Caller-abort exit: the CallerAbort action; verdict classification stays with ProviderAbortErrors.
\* EXPECTED: base clean; TimeoutAsAbortError reports AbortError at a deadline; PreAbortedRuns runs request work for a pre-aborted task;

\* WrapLost reports AbortError at stream open; DetachSkipped keeps the listener attached; CatchRemoved and ChatWrapClaimed each break one half of NonAbortErrorKeepsWrap; no new failure expected in the base.
\* Configs: OpencodeGoCancellation.cfg (Variant = Fixed) must pass; TimeoutAsAbortError.cfg, PreAbortedRuns.cfg, WrapLost.cfg,

\* DetachSkipped.cfg, CatchRemoved.cfg, ChatWrapClaimed.cfg must fail their named invariant; each variant cfg lists TypeOK and its target only.
\* Ratchet: rounds 2026-12-13, 2026-12-21 (#2972): added 4 (fast-fail kept in every mode except
\* PreAbortedRuns; caller-abort exit at any point with bridge detach; stream-open wrap kept; mid-stream no-wrap pinned as MidStreamErrorNoWrap). Totals: covered 0, added 4, gap 0. Fourth finding: NonAbortErrorKeepsWrap narrowed format-aware in place, no new invariant.

\* Result: base passes (39 states, depth 4); TimeoutAsAbortError violates F1 at 25 states (depth 4); PreAbortedRuns violates F2 at 20 states (depth 3);
\* WrapLost violates F3 at 27 states (depth 4); DetachSkipped violates F4 at 25 states (depth 4); CatchRemoved violates the F3 wrap half at 27 states (depth 4);
\* ChatWrapClaimed violates the F3 chat-completions half at 32 states (depth 4); found vs expected: all held.

\* Adjacency: AbortBridge (#2626) owns bridge ordering and the detach contract; ProviderAbortErrors (Stage 1A) owns the phase/cause report; cite, do not merge.
\* Cost: about 12 agent minutes for both Stage 1B modules.

EXTENDS Naturals

Variant == "Fixed"

VARIABLES format, preAborted, requestStarted, deadlineHit, streamError, streamOpenError, exitKind, listener, verdict, phase

vars == <<format, preAborted, requestStarted, deadlineHit, streamError, streamOpenError, exitKind, listener, verdict, phase>>

Init ==
  /\ format \in {"anthropic", "chatcompletions", "responses"}
  /\ preAborted \in {TRUE, FALSE}
  /\ requestStarted = FALSE
  /\ deadlineHit = FALSE
  /\ streamError = FALSE
  /\ streamOpenError = FALSE
  /\ exitKind = "none"
  /\ listener = "none"
  /\ verdict = "none"
  /\ phase = "none"

\* The createMessage bridge attaches the caller abort listener (Bedrock pattern).
Bridge ==
  /\ listener = "none"
  /\ listener' = "attached"
  /\ UNCHANGED <<format, preAborted, requestStarted, deadlineHit, streamError, streamOpenError, exitKind, verdict, phase>>

\* The entry fast-fail: a pre-aborted task settles as the provider AbortError before any
\* request work. PreAbortedRuns removes this check, so the task runs.

EntryFastFail ==
  /\ Variant # "PreAbortedRuns"
  /\ preAborted
  /\ listener = "attached"
  /\ verdict = "none"
  /\ verdict' = "AbortError"
  /\ exitKind' = "error"
  /\ listener' = "detached"
  /\ UNCHANGED <<format, preAborted, requestStarted, deadlineHit, streamError, streamOpenError, phase>>

\* Request work: the wire request or catalog lookup starts. Fixed keeps a pre-aborted
\* task out of this step; PreAbortedRuns drops that guard.

RequestWork ==
  /\ listener = "attached"
  /\ ~requestStarted
  /\ verdict = "none"
  /\ (Variant = "PreAbortedRuns" \/ ~preAborted)
  /\ requestStarted' = TRUE
  /\ UNCHANGED <<format, preAborted, deadlineHit, streamError, streamOpenError, exitKind, listener, verdict, phase>>

\* The SDK deadline reaches the catch: Fixed reports the phase-aware TimeoutError from
\* createTimeoutError; TimeoutAsAbortError reports the old AbortError; same finally detach.

DeadlineHit ==
  /\ requestStarted
  /\ verdict = "none"
  /\ exitKind = "none"
  /\ deadlineHit' = TRUE
  /\ verdict' = IF Variant = "TimeoutAsAbortError" THEN "AbortError" ELSE "TimeoutError"
  /\ phase' = IF Variant = "TimeoutAsAbortError" THEN "none" ELSE "completion-request"
  /\ exitKind' = "error"
  /\ listener' = IF Variant = "DetachSkipped" THEN listener ELSE "detached"
  /\ UNCHANGED <<format, preAborted, requestStarted, streamError, streamOpenError>>

\* A mid-stream non-abort error propagates unchanged (opencode-go.ts:559-560); the bridge
\* still detaches on this exit. WrapLost does not apply here: there is no wrap to lose.

StreamError ==
  /\ requestStarted
  /\ verdict = "none"
  /\ exitKind = "none"
  /\ streamError' = TRUE
  /\ exitKind' = "error"
  /\ listener' = IF Variant = "DetachSkipped" THEN listener ELSE "detached"
  /\ UNCHANGED <<format, preAborted, requestStarted, deadlineHit, streamOpenError, phase, verdict>>

\* A stream-open error (before iteration) carries the 'Opencode Go completion error:' wrap on
\* the Anthropic and Responses paths (opencode-go.ts:566-568, :437-439); the chat-completions
\* path has no catch (opencode-go.ts:280), so its stream-open error propagates unchanged.
\* WrapLost misclassifies the wrap formats as an abort; CatchRemoved drops the wrap;
\* ChatWrapClaimed claims a wrap on the chat-completions path the code never produces.

StreamOpenError ==
  /\ requestStarted
  /\ verdict = "none"
  /\ exitKind = "none"
  /\ streamOpenError' = TRUE
  /\ verdict' = IF format = "chatcompletions" THEN (IF Variant = "ChatWrapClaimed" THEN "wrapped" ELSE "none") ELSE (IF Variant = "WrapLost" THEN "AbortError" ELSE (IF Variant = "CatchRemoved" THEN "none" ELSE "wrapped"))
  /\ exitKind' = "error"
  /\ listener' = IF Variant = "DetachSkipped" THEN listener ELSE "detached"
  /\ UNCHANGED <<format, preAborted, requestStarted, deadlineHit, streamError, phase>>

\* The stream ends normally; the answer is reported and the bridge detaches.
FinishStream ==
  /\ requestStarted
  /\ verdict = "none"
  /\ exitKind = "none"
  /\ exitKind' = "normal"
  /\ verdict' = "answer"
  /\ listener' = "detached"
  /\ UNCHANGED <<format, preAborted, requestStarted, deadlineHit, streamError, streamOpenError, phase>>

\* The caller aborts at any point; the bridge detaches on this exit. The
\* verdict classification is delegated to ProviderAbortErrors (the abort-signal spec).
CallerAbort ==
  /\ verdict = "none"
  /\ exitKind = "none"
  /\ exitKind' = "error"
  /\ listener' = "detached"
  /\ UNCHANGED <<format, preAborted, requestStarted, deadlineHit, streamError, streamOpenError, verdict, phase>>

Next == Bridge \/ EntryFastFail \/ RequestWork \/ DeadlineHit \/ StreamError \/ StreamOpenError \/ FinishStream \/ CallerAbort

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ format \in {"anthropic", "chatcompletions", "responses"}
  /\ preAborted \in BOOLEAN
  /\ requestStarted \in BOOLEAN /\ deadlineHit \in BOOLEAN /\ streamError \in BOOLEAN /\ streamOpenError \in BOOLEAN
  /\ exitKind \in {"none", "normal", "error"}
  /\ listener \in {"none", "attached", "detached"}
  /\ verdict \in {"none", "AbortError", "TimeoutError", "wrapped", "answer"}
  /\ phase \in {"none", "completion-request"}

\* F1: a deadline reports the phase-aware TimeoutError, named by its phase, never
\* AbortError. The 'model discovery' phase shares the same builder shape (oracle).

TimeoutVerdictDistinct == deadlineHit => verdict = "TimeoutError" /\ phase # "none"

\* F2: a pre-aborted task never starts request work; the fast-fail settles it first.
PreAbortedFastFails == preAborted => ~requestStarted

\* F3: a stream-open non-abort error keeps the wrapped identity on the Anthropic and
\* Responses paths; the chat-completions path has no wrap, so it carries no verdict.
NonAbortErrorKeepsWrap == streamOpenError => (IF format = "chatcompletions" THEN verdict = "none" ELSE verdict = "wrapped")

\* F3 mid-stream half: a mid-stream error propagates unchanged, so it carries no verdict.
MidStreamErrorNoWrap == streamError => verdict = "none"

\* F4: every exit path detaches the bridge (normal end, deadline, stream error, and the
\* pre-aborted fast-fail alike).

BridgeDetachedOnEveryExit == exitKind # "none" => listener = "detached"
====
