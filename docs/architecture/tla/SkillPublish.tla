---- MODULE SkillPublish ----
\* Source: SkillsManager.createSkill and updateSkillModes resolve a SKILL.md path.
\* Sink: publication of the staged file. Descriptor route: /proc/self/fd publish.
\* Failure 1: a symlink swap between validation and publication sends the
\*   write outside the selected skills root.
\* Failure 2: a failure after staging leaves a staged sidecar file behind.
\* Invariant: PublishedInsideOnly and NoStagedLeftOnRefuse. See the .cfg files.
\* Expect: path publication fails after a late swap; descriptor holds. A broken
\*   cleanup fails NoStagedLeftOnRefuse. The refuse path runs in every config.
\* Result: gate green after review round 1. Base passes in 20 states. Path
\*   fails in 12. NoCleanup fails in 11. The spec splits containment
\*   validation from the parent open. It adds post-staging failure
\*   transitions. Cost: one variable tuple. This model does not prove
\*   the code. The unit oracle decides code behavior.
\* Review ratchet PR #2955 round 1: added 2 (boundary split, post-stage
\*   failure). Covered 1 (late swap). Gap 0.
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

NoStagedLeftOnRefuse == (phase = "done" /\ refused) => stage = "cleaned"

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

\* Parent open. It records whether the opened parent matches the validated
\* directory. A swap between validation and open records a mismatch.
OpenParent ==
    /\ phase = "validated"
    /\ parentsMatch' = ~swapped
    /\ stage' = "staged"
    /\ phase' = "opened"
    /\ UNCHANGED <<swapped, inside, outside, refused>>

\* Mid swap: the attacker swaps the parent after the open.
SwapMid ==
    /\ phase = "opened"
    /\ ~refused
    /\ ~swapped
    /\ swapped' = TRUE
    /\ UNCHANGED <<phase, inside, outside, refused, stage, parentsMatch>>

\* Publication goes outside only when the opened parent does not match the
\* validated directory, or on the path route after a swap.
Publish ==
    /\ phase = "opened"
    /\ ~refused
    /\ IF (PinnedPublish /\ parentsMatch) \/ ~swapped
        THEN /\ inside' = TRUE
             /\ outside' = FALSE
        ELSE /\ outside' = TRUE
             /\ inside' = FALSE
    /\ phase' = "published"
    /\ UNCHANGED <<swapped, refused, stage, parentsMatch>>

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
        THEN stage' = "staged"
        ELSE stage' = "cleaned"
    /\ phase' = "cleaned"
    /\ UNCHANGED <<swapped, inside, outside, refused, parentsMatch>>

Finish ==
    /\ phase \in {"published", "cleaned"}
    /\ phase' = "done"
    /\ UNCHANGED <<swapped, inside, outside, refused, stage, parentsMatch>>

Next ==
    \/ SwapEarly
    \/ Validate
    \/ OpenParent
    \/ SwapMid
    \/ Publish
    \/ FailAfterStage
    \/ Cleanup
    \/ Finish

Spec == Init /\ [][Next]_<<phase, swapped, inside, outside, refused, stage, parentsMatch>>

====
