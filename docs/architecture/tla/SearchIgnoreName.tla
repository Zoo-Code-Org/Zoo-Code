---- MODULE SearchIgnoreName ----
\* Source: SearchFilesTool.execute sends a requested root to regexSearchFiles.
\* Sink: RooIgnoreController.validateAccess filters each result before model output.
\* Failure: using only a real path loses a rule on the requested link name.
\* Invariant: IgnoredResultNotReturned rejects either ignored name.
\* Expect: the canonical-only fault fails for a link-name rule.
\* Model: the ignore matches are oracles, not a parser or filesystem model.
\* Review: 0 covered, 1 added, 0 gap from PR 3014 Claude review.
\* Result: safe 3 distinct states pass; canonical-only fault fails at initial state.
\* Replay: public tool to real filter test failed before fix and passes for both names.
\* Gate: 39 focused tests, source types, targeted lint, and format pass.
\* Cost: about 7 agent minutes including test replay and model run.
\* Limit: this model does not prove Windows junction or ripgrep behavior.
EXTENDS Naturals
CONSTANTS Cases, KeepRequestedName
VARIABLE input
vars == <<input>>

Init == input \in Cases
Spec == Init /\ [][UNCHANGED vars]_vars

Denied == input.realIgnored \/ (KeepRequestedName /\ input.requestedIgnored)
IgnoredResultNotReturned == Denied = input.expectedDenied
====
