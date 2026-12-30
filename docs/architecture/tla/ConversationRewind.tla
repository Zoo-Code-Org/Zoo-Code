---------------------------- MODULE ConversationRewind ----------------------------
\* MessageManager.performRewind saves chat before truncateApiHistoryWithCleanup saves API turns.
\* A failed API write must not remove artifacts. A late rollback must not replace a newer chat.
\* PR #2738, persistence review: added 1. Gap 1: workspace restore has its own effects.
\* Scope: one attempt, one newer writer, no host crash. Cost: one local TLC run per config.
\* TLC: baseline passed (7 states). EarlyCleanup broke KeepFiles (5). StaleOwner broke KeepOwner (7).
\* Review totals: 0 covered, 1 added, 2 gaps. Prompt pairing and the header use tests and review.
CONSTANTS CheckOwner, DeferCleanup
VARIABLES phase, owner, rows, artifacts
vars == <<phase, owner, rows, artifacts>>

Init == /\ phase = "chat"
        /\ owner = "original"
        /\ rows = "whole"
        /\ artifacts = TRUE

WriteChat == /\ phase = "chat"
             /\ phase' = "api"
             /\ rows' = "cut"
             /\ artifacts' = DeferCleanup
             /\ UNCHANGED owner

Replace == /\ phase = "api" /\ owner = "original"
           /\ owner' = "new"
           /\ rows' = "later"
           /\ UNCHANGED <<phase, artifacts>>

WriteApi == /\ phase = "api"
            /\ phase' = "done"
            /\ artifacts' = FALSE
            /\ UNCHANGED <<owner, rows>>

FailApi == /\ phase = "api"
           /\ phase' = "failed"
           /\ rows' = IF CheckOwner /\ owner = "new" THEN rows ELSE "whole"
           /\ UNCHANGED <<owner, artifacts>>

Next == WriteChat \/ Replace \/ WriteApi \/ FailApi
Spec == Init /\ [][Next]_vars
KeepFiles == phase = "failed" => artifacts
KeepOwner == owner = "new" => rows = "later"
RecoverChat == phase = "failed" /\ owner = "original" => rows = "whole"
====================================================================================
