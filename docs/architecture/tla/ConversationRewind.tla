\* MessageManager.performRewind and checkpointRestore. One owner, one rival and one late reply.
\* PR #2738: expect a rival restore before locking or dropped concurrent reply to break recovery.
\* Check storage failures returned by Task; workspace file changes are not undone by a failed save.
\* Gap: the model does not establish atomicity across process crashes or replacement writers.
\* TLC: 15 states passed. Dropping a reply failed at 10 states; overlap failed at 3.
\* PR #2738: covered pending writes and answer retention. Gap: the restart notification
\* and the no-reload option use separate handler and checkpoint tests (2 covered, 2 gaps).
---- MODULE ConversationRewind ----
CONSTANT AllowOverlap, DropAnswer
VARIABLES phase, rival, appended, retained
vars == <<phase, rival, appended, retained>>
Init == /\ phase = "idle" /\ rival = FALSE /\ appended = FALSE /\ retained = FALSE
Begin == /\ phase = "idle" /\ phase' = "restore"
         /\ UNCHANGED <<rival, appended, retained>>
Compete == /\ phase \in {"restore","api","ui","recover"} /\ ~rival
           /\ rival' = AllowOverlap
           /\ UNCHANGED <<phase, appended, retained>>
Restore == /\ phase = "restore" /\ phase' \in {"api", "failure"}
           /\ UNCHANGED <<rival, appended, retained>>
SaveApi == /\ phase = "api" /\ phase' \in {"ui","failure"}
           /\ UNCHANGED <<rival, appended, retained>>
Answer == /\ phase = "ui" /\ ~appended /\ appended' = TRUE /\ retained' = TRUE
          /\ UNCHANGED <<phase,rival>>
SaveChat == /\ phase = "ui" /\ phase' \in {"success","recover"}
            /\ retained' = (retained /\ ~(DropAnswer /\ phase' = "recover"))
            /\ UNCHANGED <<rival,appended>>
Recover == /\ phase = "recover" /\ phase' \in {"failure","recoveryFailed"}
           /\ UNCHANGED <<rival,appended,retained>>
Exit == /\ phase \in {"failure","success","recoveryFailed"} /\ phase' = "released"
        /\ UNCHANGED <<rival,appended,retained>>
Next == Begin \/ Compete \/ Restore \/ SaveApi \/ Answer \/ SaveChat \/ Recover \/ Exit
Spec == Init /\ [][Next]_vars
ExclusiveRestore == ~rival
KeepAnswer == appended => retained
ReleaseOnExit == phase \in {"failure","success","recoveryFailed"} => ENABLED Exit
====
