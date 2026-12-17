---- MODULE WorktreeCopySpike ----
(* PR #2988 spike: filesystem outcomes enter the comparison report.
   Expect unsupported, failed and outside-write cases to stay distinct. *)
(* Source: real copy fixtures. Sink: copy-engine-spike integration outcomes.
   Filesystem behavior is an oracle; this model cannot prove containment. *)
(* Cost: about 25 minutes including the report-classification ratchet.
   Base: 16 states pass. Three faults fail. Classifier properties: 16 pass.
   Seven actual-code sabotage checks fail tests and restore their inputs. *)
(* Reported file completeness was added after PR #2988 spike review finding 5.
   The classifier uses the same four Boolean observations as this model. *)
(* Ratchet: added=1 for completeness. Ten numbered findings are model gaps
   for graph probes, OS placement/privileges, tests, timing, CI and PR shape. *)
(* The sentinel-only metric gap was fixed with whole-tree hash snapshots.
   It was not a new defect found by this model. No runtime proof is claimed. *)
(* Codex follow-up at 708fcc4: completeness gap covered by IncompleteIsNotPass.
   Collision placement is a model gap: the filesystem remains an oracle.
   Expect the existing model to stay unchanged; real fixtures test both gaps. *)
(* Claude follow-up at 696149c: two model gaps cover Windows path identity
   and compatibility assertions. The OS and test runner remain oracles.
   Canonical paths and recorded Boolean outcomes address the real harness.
   Expect no model change; Windows behavior still needs runner evidence. *)
(* CodeRabbit4970155460/71/81/94/507: added=2, gap=3. Report cleanup
   and snapshot safety are added in WorktreeCopyReport. Workflow error
   identity, fixture reach and independent checkout/probes stay gaps.
   The real report replays and regular-merge case check those boundaries. *)
(* Claude at ad7ceed7d: Linux public-copy success must remain an assertion.
   This is a model gap: the model does not select test assertions. Real
   no-op and outside-write regressions must fail while keeping both rows. *)
CONSTANTS Outcomes, IgnoreOutside, IgnoreUnsupported, IgnoreIncomplete
VARIABLE observation
Init == observation \in Outcomes
Next == UNCHANGED observation
Reported == IF ~observation.supported /\ ~IgnoreUnsupported THEN "unsupported"
            ELSE IF observation.outside /\ ~IgnoreOutside THEN "unsafe"
            ELSE IF observation.error \/ (~observation.complete /\ ~IgnoreIncomplete) THEN "error" ELSE "copied"
UnsupportedIsNotPass == ~observation.supported => Reported # "copied"
OutsideIsNotPass == observation.outside => Reported # "copied"
IncompleteIsNotPass == ~observation.complete => Reported # "copied"
====
