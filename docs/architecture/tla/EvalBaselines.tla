---- MODULE EvalBaselines ----
\* Source: approved evaluation artifacts, release identity, upload status, and bot handoff metadata.
\* Sink: prepareBaselinePromotion, proposal upload, notification, and applyBaselineProposal.
\* Failures: corrupt records, unauthorized promotion, premature notification, changed artifacts, or stale pointer writes.
\* Invariants: ReportsVerified, PromotionsAuthorized, RecordsImmutable, NotificationAfterUpload, ProposalBound, HandoffAuthorized.
\* Expect: guards hold; removing integrity, compatibility, authority, or append guards fails.
\* Scope: hashes, GitHub provenance, release resolution, and PR merge are oracles.
\* Git commits publish records and pointers together. Protected main review is external.
\* Historical checks before the split:
\* Initial result: base passed in 192 states; all four sabotage configs failed.
\* Replay: code tests detected removed integrity, compatibility, authority, and append guards.
\* Self-review: added GoodRecordsReadable after removing current-renderer reconstruction from reads.
\* The new property accepts approved historical Markdown without rerendering it.
\* Review ratchet: 1 covered, 1 added, 0 gap. ReportsVerified covers a missing whole fixture.
\* No external review has run.
\* Cost: one bounded model, six configs, and five code sabotage replays. Time was not measured.
\* Findings: no unexpected TLC defect. Base passes in 384 states; all five sabotage configs fail.
\* The original EvalWorkflow base passed in 6322 states. Its header records the later protected-tag extension.
\* Code replays detect all five baseline guard removals. Focused properties pass.
\* Gate before the tag extension: 474 evaluation tests and 40 workflow tests passed.
\* The tag extension adds pinned main-registry reads. ReportsVerified covers corrupt selected records.
\* External limits: environment settings, maintainer acknowledgement, and live promotion need repository validation.
\* Zoomote handoff: expect upload ordering, digest checks, and stale-index rejection to hold.
\* New failures: premature notification, changed artifact bytes, or a stale index overwrites approval.
\* New sinks: upload proposal.json, notify Zoomote, and apply-baseline-proposal.mts.
\* Notification delivery and bot invocation are oracles. A webhook never proves authorization.
\* Self-review extension: the consumer also verifies the completed promotion run and its own artifact.
\* Expect: a failed or foreign promotion run cannot open a PR, even after Discord delivery.
\* Handoff result: base passes in 6400 states. All nine guard-removal configs fail as expected.
\* Code replay detects removed upload, digest, pointer, and promotion-source guards.
\* Gate: 550 evaluation tests and 57 workflow tests pass. No live webhook was sent.
\* Cost: four new guard replays and one bounded model extension. Elapsed time was not measured.
\* Null result: no unexpected TLC defect. Real Discord routing and bot PR creation remain external validation.
\* Simplification: report validation and compatibility live in EvalBaselineReport.
\* Expect: independent reporting inputs do not change promotion authority, upload order, or consumer checks.
\* The consumer downloads once and still verifies the source, exact bytes, current index, and immutable record.
\* Source: RFC 9110 section 13.1.1 motivates an index-specific precondition, not a whole-main freshness gate.
\* Simplified result: base passes in 1344 states. All seven removed-guard configurations fail.
\* EvalBaselineReport adds 20 states, versus 6400 states in the former combined model.
\* Replays detect removed digest, pointer, and route guards, and a restored whole-main freshness requirement.
\* No unexpected TLC defect was found. The consumer still needs a private checkout and protected PR review.
\* Cost: one split model, eight configurations, and four code replays. Time was not measured.
\* Review ratchet, PR 2809 CodeRabbit Regression Evidence: added ProductMeasured. The model had no baseline kind.
\* Failure: a product pointer is written with no measurement baseline, or with incompatible measurement pins.
\* Source: requireCompatibleMeasurement in promote-baseline.mts and applyBaselineProposal. Sink: the product pointer.
\* Expect: the guard holds. NoMeasurement, the removed guard, violates ProductMeasured.
\* Result: base passes in 5312 states. NoMeasurement fails. Null result: no new defect, only a missing test.
\* Simplify: both callers now share one guard. The kind domain is product or other, because both and measurement agree.
\* Code replay: removing the guard from applyBaselineProposal fails two kind tests.
\* Review ratchet, PR 2809 second CodeRabbit round: added FailedApplyClean. An index failure left the record.
\* Expect: NoCleanup violates it. Result: it does, and the retry test failed with EEXIST before the fix.
\* Gap: webhook delivery is an oracle. The handoff now sends wait=true, so an unsaved message fails.
\* Gap: TLA+ values cannot alias. A unit test shows that compactEvidence now copies the caller data.
\* Gap: release-report.json contents are outside the model. A workflow test checks the registry commit.
\* Result: base passes in 10624 states. All ten removed-guard configurations fail.
\* Simplify: Verified, Prepared and Notified replace four copied stage lists.
\* The derived sets now include applyFailed. The copied lists had missed it. Verdicts are unchanged.
\* Review ratchet, PR 2809 third round, a finding about this spec: FailedApplyClean read CheckCleanup, not state.
\* The record variable and the Cleanup action now hold the effect. NoCleanup fails with record = "created".
\* Result: base passes in 10627 states. Verdicts are unchanged.
\* Review ratchet totals: 1 covered, 3 added, 4 gap, 1 spec finding.
\* Review ratchet, PR 2809 CodeRabbit Persistence Integrity: gap. Git publishes records and pointers together.
\* A partial index.json write in the apply workspace is outside this model. The code now writes it atomically.
\* Review ratchet: PR 2809 discussion_r4922372290, added full ProductMeasured compatibility.
\* Failure: product promotion accepts changed repetitions or price identity without measurement approval.
\* Expect: NoMeasurementInputs fails ProductMeasured. Pins alone cannot enforce full compatibility.
\* Source: requireCompatibleMeasurement in promotion preparation and application. Sink: product pointer.
\* Input oracle measurementInputsMatch covers repetitions and priced-table identity, as in reporting.
\* Result: base passes in 21125 states. All ten removed-guard variants fail their invariants.
\* Replay: changed repetitions, price-table ID, and price-table date passed both code entry points before the fix.
\* The six rejection properties failed before the fix. Matching evidence remains accepted at both entry points.
\* Null result: TLC found no extra defect beyond the review finding. It checks the model, not implementation correctness.
\* Round counts: 0 covered, 1 added, 0 gap. Cost: one oracle, one guard, eleven TLC runs, and eight code cases.
\* Gate: 553 evaluation tests and 65 workflow tests pass. Type, lint, formatting, and both Knip checks pass.
\* Simplify: one oracle groups repetitions and price identity. Both readers use the same comparison function.
\* Review ratchet: PR 2809 discussion_r4938951319 corrects the count to ten variants plus one base.
\* This is one finding about the spec header. Expect no model verdict or state-count change.
\* PR 2809 review 6362681973: gap for handoff metadata and webhook URL rejection tests.
\* Notification delivery is an oracle. The model has no URL or metadata fields.
\* Code properties require invalid input to throw before the sender runs. Valid metadata and URLs remain accepted.
\* Round counts: 0 covered, 0 added, 2 gap groups, 1 spec finding. No runtime guard changes.
\* Result: base passes in 21125 states. All ten variants fail. Header correction changes no verdicts.
\* Properties: 48 proposal tests and 67 workflow tests pass. Removed metadata and URL guards fail the new assertions.
\* Null result: no new runtime defect. Cost: eleven baseline TLC runs, one count correction, and focused rejection cases.
EXTENDS Naturals, EvalBaselineRecord
CONSTANTS Inputs, CheckIntegrity, CheckAuthority, CheckAppend, CheckUpload, CheckDigest, CheckPointer, CheckHandoff, CheckMeasurement, CheckMeasurementInputs, CheckCleanup
VARIABLES input, stage, record
vars == <<input, stage, record>>
\* measurementCompatible: a measurement pointer exists and its pins match the candidate.
MeasurementAccepted == ~CheckMeasurement \/ input.kind # "product" \/ (input.measurementCompatible /\ (~CheckMeasurementInputs \/ input.measurementInputsMatch))
Init == /\ input \in Inputs
        /\ stage = "read"
        /\ record = "none"
Verify == /\ stage = "read"
          /\ stage' = IF AcceptRecord(input.integrity, CheckIntegrity) THEN "verified" ELSE "rejected"
          /\ UNCHANGED <<input, record>>
Promote == /\ stage = "verified"
           /\ stage' = IF (~CheckAuthority \/ (input.approved /\ input.provenance /\ input.releaseMatches))
                         /\ MeasurementAccepted THEN "prepared" ELSE "promotionRejected"
           /\ UNCHANGED <<input, record>>
\* Upload completion is external. Failed uploads must never notify the bot.
Upload == /\ stage = "prepared"
          /\ stage' = IF input.uploadOK THEN "uploaded" ELSE "uploadFailed"
          /\ UNCHANGED <<input, record>>
Notify == /\ stage \in {"uploaded", "uploadFailed"}
          /\ (~CheckUpload \/ stage = "uploaded")
          /\ stage' = "notified"
          /\ UNCHANGED <<input, record>>
\* Zoomote checks the artifact digest and current index before opening a PR.
Propose == /\ stage = "notified"
           /\ stage' = IF (~CheckDigest \/ input.digestMatches) /\ (~CheckPointer \/ input.pointerMatches)
                         /\ (~CheckAppend \/ input.freshIdentity) /\ (~CheckHandoff \/ input.handoffAuthorized)
                         /\ MeasurementAccepted
                         THEN IF input.indexWriteOK THEN "proposed" ELSE "indexFailed"
                         ELSE "handoffRejected"
           \* writeBaselineProposal creates the record with "wx" before it writes the index.
           /\ record' = IF stage' \in {"proposed", "indexFailed"} THEN "created" ELSE record
           /\ UNCHANGED input
\* The catch block removes only the record that this attempt created.
Cleanup == /\ stage = "indexFailed"
           /\ stage' = "applyFailed"
           /\ record' = IF CheckCleanup THEN "none" ELSE record
           /\ UNCHANGED input
Next == Verify \/ Promote \/ Upload \/ Notify \/ Propose \/ Cleanup
Spec == Init /\ [][Next]_vars
Verified == stage \notin {"read", "rejected"}
Prepared == Verified /\ stage \notin {"verified", "promotionRejected"}
Notified == Prepared /\ stage \notin {"prepared", "uploaded", "uploadFailed"}
ReportsVerified == Verified => input.integrity
PromotionsAuthorized == Prepared => (input.approved /\ input.provenance /\ input.releaseMatches)
RecordsImmutable == stage = "proposed" => input.freshIdentity
NotificationAfterUpload == Notified => input.uploadOK
ProposalBound == stage = "proposed" => (input.digestMatches /\ input.pointerMatches)
HandoffAuthorized == stage = "proposed" => input.handoffAuthorized
\* A record left by a failed application makes the retry fail with EEXIST.
FailedApplyClean == stage = "applyFailed" => record = "none"
ProductMeasured == (input.kind = "product" /\ Prepared) => (input.measurementCompatible /\ input.measurementInputsMatch)
====
