---- MODULE LabelReviewState ----
\* Purpose: the label review state - the reconcile workflows' dispatch guard and the reconciled label set, including the stacked label.
\*

\* Source: the labeled/unlabeled events and workflow_run completions; jobs.resolve.if (branch-only, ci/label-review-state-loopguard @ e06aefb236, #2489);
\*   reconcileStackedLabel and the open-PR head map (branch-only, feat/label-stacked-prs @ 4d2365d52f, #1925), in .github/workflows/label-pr-review-state.yml and .github/workflows/label-pr-review-state-fork-review-followup.yml.

\*
\* Sink: the dispatch decision of the resolve job and the reconciled label set of one PR.

\*
\*  F1 (#2489) A run woken by its own label write recomputes what it wrote, so the two workflows wake each other.

\*  F2 (#2489) Exact-case branch matching drops a PR when two spellings of one branch share a group.
\*

\*  F3 (#1925) A stale stacked label survives on a PR whose parent is no longer another open PR head, or reconcileLabels removes it.
\*

\* Invariants: F1 NoSelfAmplify.  F2 GroupFoldsCase.  F3 StackedLabelTracksParent.
\*

\* EXPECTED: base cfg passes; NoGuard violates NoSelfAmplify; ExactCase violates GroupFoldsCase; StaleLabel violates StackedLabelTracksParent.
\* Configs: LabelReviewState.cfg (Mode=Fixed) plus sabotages .NoGuard, .ExactCase, .StaleLabel; each variant fails exactly its assigned invariant.

\* Ratchet: PR #2969 review round. 2 covered, 1 added, 0 gap. The MC-module and comment-format
\* findings are covered by head. The case-folding finding added the spelling input and the matching rule.

\* Adjacency: EvalWorkflow.tla is the guard-pipeline precedent; RunStateKernel.tla, CommandApprovalDisplay.tla and CliApprovalPolicy.tla are other subsystems.
\*

\* Result: base cfg passes with 1025 states (96 distinct); each variant fails exactly its assigned invariant.
\* Cost: the base run takes 1.1 s and generates 1025 states; each variant generates at most 428 states.

EXTENDS Integers, FiniteSets

\* Model-checking modes live in LabelReviewStateMC.
Mode == "Fixed"

Prs == {1, 2}
ManagedLabels == {"awaiting-author", "has-conflicts"}
MaxBot == 3
MaxHuman == 2

VARIABLES botDispatches, humanDispatches, groupDispatched, groupDone,
          hasStacked, parentOpen, lastSeenParent, reviewLabels
vars == <<botDispatches, humanDispatches, groupDispatched, groupDone,
          hasStacked, parentOpen, lastSeenParent, reviewLabels>>

Init ==
  /\ botDispatches = 0 /\ humanDispatches = 0
  /\ groupDispatched = {} /\ groupDone = FALSE
  /\ hasStacked = FALSE /\ parentOpen = FALSE /\ lastSeenParent = FALSE
  /\ reviewLabels = {}

\* F1: the guard skips a bot-authored managed-label event. NoGuard drops the guard, so the run's
\* own label write dispatches another reconcile and botDispatches grows up to MaxBot.

BotManagedLabelEvent ==
  /\ botDispatches < MaxBot
  /\ botDispatches' = IF Mode = "NoGuard" THEN botDispatches + 1 ELSE botDispatches
  /\ UNCHANGED <<humanDispatches, groupDispatched, groupDone,
                hasStacked, parentOpen, lastSeenParent, reviewLabels>>

\* A human edit to a managed label still reconciles: dispatches do happen, so the guard rule is
\* not vacuous.

HumanLabelEvent ==
  /\ humanDispatches < MaxHuman
  /\ humanDispatches' = humanDispatches + 1
  /\ UNCHANGED <<botDispatches, groupDispatched, groupDone,
                hasStacked, parentOpen, lastSeenParent, reviewLabels>>

\* F2: a workflow_run completion for a group holding feature/a and feature/A at one commit. Fixed
\* folds the branch case-insensitively; ExactCase matches the spelling exactly and drops a PR.

\* The two spellings of one branch name at one commit. PR 1 heads feature/a and PR 2 heads
\* feature/A. Case folding maps both spellings to one group key.
Spellings == {"feature/a", "feature/A"}
HeadSpelling == [p \in Prs |-> IF p = 1 THEN "feature/a" ELSE "feature/A"]
FoldKey == [s \in Spellings |-> 1]

GroupDispatchedOf(s) ==
  IF Mode = "ExactCase" THEN {p \in Prs : HeadSpelling[p] = s}
  ELSE {p \in Prs : FoldKey[HeadSpelling[p]] = FoldKey[s]}

GroupCompletion ==
  /\ ~groupDone
  /\ \E s \in Spellings : groupDispatched' = GroupDispatchedOf(s)
  /\ groupDone' = TRUE
  /\ UNCHANGED <<botDispatches, humanDispatches, hasStacked, parentOpen,
                lastSeenParent, reviewLabels>>

\* F3: the commit-graph fact for the tracked PR. The fact can flip before any reconcile reads
\* it; lastSeenParent records the fact the last map-available reconcile saw.

ParentFactChange ==
  /\ parentOpen' \in {TRUE, FALSE}
  /\ UNCHANGED <<botDispatches, humanDispatches, groupDispatched, groupDone,
                hasStacked, lastSeenParent, reviewLabels>>

\* reconcileStackedLabel with a readable map, read only while a PR is reconciled (zero-read
\* rule): Fixed follows the parent; StaleLabel drops the removal, so a stale label survives.

Reconcile ==
  /\ hasStacked' = IF Mode = "StaleLabel" THEN (hasStacked \/ parentOpen) ELSE parentOpen
  /\ lastSeenParent' = parentOpen
  /\ UNCHANGED <<botDispatches, humanDispatches, groupDispatched, groupDone,
                parentOpen, reviewLabels>>

\* An unassociated workflow run resolves to zero reads, and a failed commit lookup is advisory
\* (core.warning); both leave the label untouched, so one action merges the two shapes.

ReconcileSkipped ==
  /\ UNCHANGED <<botDispatches, humanDispatches, groupDispatched, groupDone,
                hasStacked, parentOpen, lastSeenParent, reviewLabels>>

\* reconcileLabels touches the review-state labels only; the stacked label is reconciled apart
\* from them and is never removed here.

ReviewStateLabels ==
  /\ reviewLabels' \in SUBSET ManagedLabels
  /\ UNCHANGED <<botDispatches, humanDispatches, groupDispatched, groupDone,
                hasStacked, parentOpen, lastSeenParent>>

Next ==
  BotManagedLabelEvent \/ HumanLabelEvent \/ GroupCompletion \/ ParentFactChange
  \/ Reconcile \/ ReconcileSkipped \/ ReviewStateLabels

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ botDispatches \in 0..MaxBot /\ humanDispatches \in 0..MaxHuman
  /\ groupDispatched \subseteq Prs /\ groupDone \in BOOLEAN
  /\ hasStacked \in BOOLEAN /\ parentOpen \in BOOLEAN /\ lastSeenParent \in BOOLEAN
  /\ reviewLabels \subseteq ManagedLabels

\* F1: a bot-authored managed-label event from the reconcile run yields no dispatch.
NoSelfAmplify == botDispatches = 0

\* F2: the case-folded grouping dispatches every PR whose head matches a group spelling.
GroupFoldsCase == groupDone => groupDispatched = Prs

\* F3: the stacked label is present exactly when the parent is another open PR head, as seen by
\* the last map-available reconcile; review-state reconciliation never changes it.

StackedLabelTracksParent == hasStacked = lastSeenParent
====
