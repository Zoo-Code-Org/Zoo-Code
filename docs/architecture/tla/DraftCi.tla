------------------------------- MODULE DraftCi -------------------------------
\* Source: GitHub Actions event and draft state. Sink: heavy job admission.
\* Failure: Drafts use runners, or a ready PR or other event loses checks.
\* Invariants: Skip draft PRs. Run eligible jobs for all other events.
\* Expect the old policy to admit draft PRs. The ready event must admit jobs.
\* Model scope: Existing job eligibility is an input. YAML tests check event triggers.
\* Findings: Six states pass. Both faults violate their expected invariants.
\* Cost: Three TLC runs took about two seconds. No new failure was found.
\* PR #3171 review finding 3: Trigger delivery is a model gap (1 gap).
\* A YAML test checks all four PR triggers. Removing each CodeQL trigger failed it.
\* Hosted queue times and runner usage are outside the model.
CONSTANT Policy
VARIABLES event, draft

Init ==
    /\ event \in {"pull_request", "merge_group", "push", "schedule", "workflow_dispatch"}
    /\ draft \in IF event = "pull_request" THEN BOOLEAN ELSE {FALSE}

Next ==
    /\ event = "pull_request"
    /\ draft
    /\ draft' = FALSE
    /\ UNCHANGED event

Admitted ==
    CASE Policy = "old" -> TRUE
      [] Policy = "prOnly" -> event = "pull_request" /\ ~draft
      [] OTHER -> event # "pull_request" \/ ~draft

SkipDrafts == (event = "pull_request" /\ draft) => ~Admitted
KeepOtherRuns == (event # "pull_request" \/ ~draft) => Admitted
=============================================================================
