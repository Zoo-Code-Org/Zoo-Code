---- MODULE SkillPublish ----
\* Source: SkillsManager.createSkill and updateSkillModes resolve a SKILL.md path.
\* Sink: publication of the staged file. Descriptor route: /proc/self/fd publish.
\* Failure 1: a symlink swap between validation and publication sends the
\*   write outside the selected skills root.
\* Failure 2: a failure after staging leaves a staged sidecar file behind.
\* Invariant: PublishedInsideOnly and NoStagedLeftOnRefuse. See the .cfg files.
\* Expect: path publication fails after a late swap; descriptor holds. A broken
\*   cleanup fails NoStagedLeftOnRefuse. The refuse path runs in every config.
\* Result: gate green after review round 2.

\* Gate counts at round 2: base passes in 22 states.

\* Path sabotage fails in 14 states.

\* NoCleanup sabotage fails in 21 states.

\* Cost: one variable tuple.

\* This model does not prove the code.

\* The unit oracle decides code behavior.

\* Review ratchet PR #2955 round 1: added 2 invariants.

\* Round 1 added the boundary split and the post-stage failure.

\* Round 2 added 2 invariants.

\* Round 2 added the validated swap and stage preservation.

\* Rounds 1 and 2 covered 1 finding: the late swap.

\* Round 6 adds 1 behavior: a refused open stages nothing.

\* Round 6 covers 3 findings: root pin, containment, header form.

\* Gap 2: the model assumes the Linux descriptor route.

\* Gap 2 also covers file mode: the model holds no mode value.

\* Gate counts at round 6 stand in the PR round summary.
\* Unit oracle: SkillsManager.publishSwap.spec.ts (real filesystem race).
\* Abstraction: the descriptor route never resolves outside the pinned parent.
\*   The code also refuses when the path identity changed. Both keep containment.

EXTENDS Naturals

CONSTANTS PublishMode, Fault

VARIABLES phase, swapped, inside, outside, refused, stage, parentsMatch

TypeOK ==
    /\ phase \in {"init", "validated", "opened", "published", "cleaned", "done"}
    /\ swapped \in BOOLEAN
    /\ inside \in BOOLEAN
    /\ outside \in BOOLEAN
    /\ refused \in BOOLEAN
    /\ stage \in {"none", "staged", "cleaned"}
    /\ parentsMatch \in BOOLEAN

PublishedInsideOnly == ~outside

\* Refined PR #2955 round 2: an early refusal stages nothing. The invariant
\* requires cleaned only when a file was staged.
NoStagedLeftOnRefuse == (phase = "done" /\ refused /\ stage /= "none") => stage = "cleaned"

Init ==
    /\ phase = "init"
    /\ swapped = FALSE
    /\ inside = FALSE
    /\ outside = FALSE
    /\ refused = FALSE
    /\ stage = "none"
    /\ parentsMatch = FALSE

PinnedPublish == PublishMode = "descriptor" /\ Fault /= "path"

\* Early swap: the attacker swaps the parent before validation pins it.
SwapEarly ==
    /\ phase = "init"
    /\ ~swapped
    /\ swapped' = TRUE
    /\ UNCHANGED <<phase, inside, outside, refused, stage, parentsMatch>>

\* Containment validation only. Staging is separate (added PR #2955 round 1).
Validate ==
    /\ phase = "init"
    /\ IF swapped
        THEN refused' = TRUE
        ELSE refused' = FALSE
    /\ phase' = "validated"
    /\ UNCHANGED <<swapped, inside, outside, stage, parentsMatch>>

\* Boundary swap: the attacker swaps between validation and the open.
\* Added PR #2955 round 2. The open then records a mismatch.
SwapValidated ==
    /\ phase = "validated"
    /\ ~refused
    /\ ~swapped
    /\ swapped' = TRUE
    /\ UNCHANGED <<phase, inside, outside, refused, stage, parentsMatch>>

\* Parent open records the match with the validated directory.

\* A swap before the open refuses the open. (PR #2955 round 6)
OpenParent ==
    /\ phase = "validated"
    /\ ~refused
    /\ IF swapped
        THEN /\ refused' = TRUE
             /\ parentsMatch' = FALSE
             /\ stage' = stage
             /\ phase' = "validated"
        ELSE /\ refused' = refused
             /\ parentsMatch' = TRUE
             /\ stage' = "staged"
             /\ phase' = "opened"
    /\ UNCHANGED <<swapped, inside, outside>>

\* Mid swap: the attacker swaps the parent after the open.
SwapMid ==
    /\ phase = "opened"
    /\ ~refused
    /\ ~swapped
    /\ swapped' = TRUE
    /\ UNCHANGED <<phase, inside, outside, refused, stage, parentsMatch>>

\* Publication goes outside only on the path route after a swap.

\* A parent mismatch on the descriptor route refuses here.
Publish ==
    /\ phase = "opened"
    /\ ~refused
    /\ IF PinnedPublish /\ ~parentsMatch
        THEN /\ refused' = TRUE
             /\ inside' = inside
             /\ outside' = outside
             /\ phase' = "validated"
        ELSE IF ~swapped \/ (PinnedPublish /\ parentsMatch)
            THEN /\ inside' = TRUE
                 /\ outside' = FALSE
                 /\ refused' = refused
                 /\ phase' = "published"
            ELSE /\ outside' = TRUE
                 /\ inside' = FALSE
                 /\ refused' = refused
                 /\ phase' = "published"
    /\ UNCHANGED <<swapped, stage, parentsMatch>>

\* Post-staging failure: write, sync, recheck, or rename fails after staging.
\* Added PR #2955 round 1. Routes through Cleanup like an early refusal.
FailAfterStage ==
    /\ phase = "opened"
    /\ ~refused
    /\ refused' = TRUE
    /\ phase' = "validated"
    /\ UNCHANGED <<swapped, inside, outside, stage, parentsMatch>>

\* Cleanup removes the staged file. The sabotage fault breaks the removal.
Cleanup ==
    /\ phase \in {"validated", "opened"}
    /\ refused
    /\ IF Fault = "noCleanup"
        THEN stage' = stage
        ELSE stage' = "cleaned"
    /\ phase' = "cleaned"
    /\ UNCHANGED <<swapped, inside, outside, refused, parentsMatch>>

Finish ==
    /\ phase \in {"published", "cleaned"} \/ (phase = "validated" /\ refused /\ stage = "none")
    /\ phase' = "done"
    /\ UNCHANGED <<swapped, inside, outside, refused, stage, parentsMatch>>

Next ==
    \/ SwapEarly
    \/ Validate
    \/ SwapValidated
    \/ OpenParent
    \/ SwapMid
    \/ Publish
    \/ FailAfterStage
    \/ Cleanup
    \/ Finish

Spec == Init /\ [][Next]_<<phase, swapped, inside, outside, refused, stage, parentsMatch>>

====
