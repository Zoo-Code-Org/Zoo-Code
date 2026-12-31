---------------------------- MODULE ConversationRewind ----------------------------
\* MessageManager.performRewind saves chat before truncateApiHistoryWithCleanup saves API turns.
\* A failed API write must not remove artifacts. A late rollback must not replace a newer chat.
\* PR #2738, persistence review: added 1. Gap 1: workspace restore has its own effects.
\* Scope: one delete, retirement, one successor. No crash between writes. Cost: one local TLC run per config.TLC passed (8 distinct states). EarlyCleanup failed KeepFiles (6); StaleOwner failed KeepOwner (8).
\* Scope: one delete, retirement, one successor. No crash between writes. Cost: one local TLC run per config.Retired failed RecoverChat (7). Review added retirement while chat persists; the UI write is conditional.
\* Retired broke RecoverChat (7). Review added retirement during WriteChat; row equality guards repair.
\* Review totals: 0 covered, 2 added, 2 gaps. Prompt pairing and the header use tests and review.
CONSTANTS CheckOwner, DeferCleanup, RepairRetired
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

Retire == /\ phase = "api" /\ owner = "original"
          /\ owner' = "retired"
          /\ UNCHANGED <<phase, rows, artifacts>>

Replace == /\ phase = "api" /\ owner # "new"
           /\ owner' = "new"
           /\ rows' = "later"
           /\ UNCHANGED <<phase, artifacts>>

WriteApi == /\ phase = "api" /\ owner = "original"
            /\ phase' = "done"
            /\ artifacts' = FALSE
            /\ UNCHANGED <<owner, rows>>

FailApi == /\ phase = "api"
           /\ phase' = "failed"
           /\ rows' = IF CheckOwner /\ owner = "new" THEN rows
                      ELSE IF ~RepairRetired /\ owner = "retired" THEN rows ELSE "whole"
           /\ UNCHANGED <<owner, artifacts>>

Next == WriteChat \/ Retire \/ Replace \/ WriteApi \/ FailApi
Spec == Init /\ [][Next]_vars
KeepFiles == phase = "failed" => artifacts
KeepOwner == owner = "new" => rows = "later"
RecoverChat == phase = "failed" /\ owner # "new" => rows = "whole"
====================================================================================
