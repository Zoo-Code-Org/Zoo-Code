---- MODULE PreviewObservationRestore ----
\* Functions: the observation a tool call records for a path, the preview that snapshots it,
\* the save that restores it before the guarded write, and the withdrawal when it published nothing.

\* Source: the entry object the registry holds for a path (ObservationRegistry.observe and get; the
\* forget it needs is proposed). Sink: a later targeted edit that publishes content no model read justified.

\* Named code: DiffViewProvider.open snapshots the entry; DiffViewProvider.saveChanges restores
\* it for an edit save; guardedWrite publishes against it.

\* ApplyPatchTool, ApplyDiffTool and DiffViewProvider.reset would withdraw exactly their own entry;
\* that withdrawal is proposed. Lock, write and token meaning are oracles.

\* Scope and input rules. The two reads run only before the save restores; a read between the
\* restore and the guard's lookup is another race.

\* A read names the version the file had when it read, and a version the file once had never
\* comes back. A full-file replacement is not modeled, so completeness plays no part here.

\* Failures this change must prevent, one sentence each:

\* F1 A save that re-states current values replaces the object a read stored, so the withdrawal
\* keyed to that object matches nothing and a partial observation authorizes a later edit.

\* F2 A withdrawal keyed on values rather than on the stored object discards an entry a model
\* read earned.

\* F3 A save that never restores lets the write's compare run against a version the snapshot did
\* not name, not the version its own content came from.

\* F4 The withdrawal is dropped, so the entry the call's own read left behind stays as authority
\* for a later edit.

\* Invariants: NoOrphanAuthority (F1, F4), WithdrawKeepsEarnedEntry (F2), CasRunsOnSnapshotValues (F3),
\* NoPreviewAfterSave (unobserved edit save). TypeOK bounds the state.
\* Modes name proposed design, not shipped code. Fixed restores only when the entry differs from the
\* snapshot. Parent replaces every time; NoRestore skips restore; NoWithdraw skips withdrawal;
\* WithdrawByValue keys withdrawal by value; NoForget skips SaveForgets.

\* Result: primary passes (1093 distinct, 2206 generated, depth 10). Parent violates NoOrphanAuthority
\* (388, 552, 7); NoWithdraw the same (403, 574, 7); NoRestore CasRunsOnSnapshotValues (390, 547, 7);
\* WithdrawByValue WithdrawKeepsEarnedEntry (93, 114, 5); NoForget NoPreviewAfterSave (21, 22, 3).

\* Every counterexample replays onto a real code shape: the rule this change replaces, a finally that
\* forgets nothing, a save that never restores, a withdrawal keyed by value dropping a read's entry.

\* The expected null result held: drop the completeness term from differs and the same config still
\* passes (815 states), so this model cannot tell the differs test from a version-only test.

\* Findings, PR #1918, thread 4477041831: covered 0, added 3 invariants and 4 sabotage modes,
\* 1 gap. ReadIdentityBinding models where a read's version comes from, not who may act on it.

\* Ratchet (PR #2958): 2 fixed - GuardedCommit earns the version it publishes, and ResetWithdraws
\* finishes teardown without a preview-minted entry.

\* Ratchet (PR #2958, round 2): thread 5016111669 fixed - the header names Fixed as a proposed
\* baseline and Parent as the rule it would replace; 1 fixed, 0 added, 0 gap.

\* Gap 1: the completeness a restore carries cannot be expressed in this model at all; a unit
\* spec row is what holds it.

EXTENDS TLC

Ids == {"tool", "preview", "look", "back", "pub"}
Vals == {"disk", "other"}
NoEntry == "none"
NoVer == "none"
AllIds == Ids \cup {NoEntry}
AllVals == Vals \cup {NoVer}

Mode == "Fixed"

VARIABLES regId, regVer, regComplete, minted, earned, toolId, toolVer, toolComplete,
          snapSet, snapVer, snapComplete, diskVer, moved, saveRan, casRan, casVer,
          published, withdrew, toreDown, droppedId, harm

vars == <<regId, regVer, regComplete, minted, earned, toolId, toolVer, toolComplete,
          snapSet, snapVer, snapComplete, diskVer, moved, saveRan, casRan, casVer,
          published, withdrew, toreDown, droppedId, harm>>

\* Groups the state so each action names what it leaves alone in one or two lines.
entryParts == <<regId, regVer, regComplete, minted>>
lookParts == <<toolId, toolVer, toolComplete, snapSet, snapVer, snapComplete, diskVer, earned>>
callParts == <<saveRan, casRan, casVer, published, withdrew, toreDown, droppedId, harm, moved>>

Init ==
  /\ regId = NoEntry /\ regVer = "disk" /\ regComplete = FALSE
  /\ minted = {} /\ earned = {}
  /\ toolId = NoEntry /\ toolVer = "disk" /\ toolComplete = FALSE
  /\ snapSet = FALSE /\ snapVer = "disk" /\ snapComplete = FALSE
  /\ diskVer = "disk" /\ moved = FALSE
  /\ saveRan = FALSE /\ casRan = FALSE /\ casVer = NoVer
  /\ published = FALSE /\ withdrew = FALSE /\ toreDown = FALSE
  /\ droppedId = NoEntry /\ harm = FALSE

Withdraws(entry) == IF entry # NoEntry THEN /\ droppedId' = entry
                                                /\ regId' = NoEntry
                                         ELSE UNCHANGED <<regId, droppedId>>

\* The tool's hunk read records the version it read. It is the tool's own reading, not a
\* read the model made, so it earns nothing here, and it is always partial.
ToolRead ==
  /\ ~saveRan
  /\ "tool" \notin minted
  /\ regId' = "tool" /\ regVer' = diskVer /\ regComplete' = FALSE
  /\ toolId' = "tool" /\ toolVer' = diskVer /\ toolComplete' = FALSE
  /\ minted' = minted \cup {"tool"}
  /\ UNCHANGED <<snapSet, snapVer, snapComplete, diskVer, earned>>
  /\ UNCHANGED callParts

\* A read the model made earns the version it read: that is what a later targeted edit may
\* draw authority from. It read the whole file, or a view of it.
ModelRead ==
  /\ ~saveRan
  /\ "look" \notin minted
  /\ regId' = "look" /\ regVer' = diskVer /\ regComplete' \in BOOLEAN
  /\ earned' = earned \cup {diskVer}
  /\ minted' = minted \cup {"look"}
  /\ UNCHANGED <<toolId, toolVer, toolComplete, snapSet, snapVer, snapComplete, diskVer>>
  /\ UNCHANGED callParts

\* open(): the preview looks the current version up. With an entry already there it records
\* nothing of its own and snapshots that entry's values. With none, the snapshot stays unset.
PreviewOpen ==
  /\ ~snapSet
  /\ IF regId = NoEntry
       THEN /\ "preview" \notin minted
             /\ regId' = "preview" /\ regVer' = diskVer /\ regComplete' = FALSE
             /\ minted' = minted \cup {"preview"}
             /\ UNCHANGED <<snapSet, snapVer, snapComplete>>
       ELSE /\ snapSet' = TRUE /\ snapVer' = regVer /\ snapComplete' = regComplete
             /\ UNCHANGED entryParts
  /\ UNCHANGED <<toolId, toolVer, toolComplete, diskVer, earned>>
  /\ UNCHANGED callParts

\* Someone else wrote the file: the version on disk moves once and never back.
DiskMoves ==
  /\ ~moved
  /\ diskVer' \in (Vals \ {diskVer})
  /\ moved' = TRUE
  /\ UNCHANGED <<regId, regVer, regComplete, minted, earned, toolId, toolVer, toolComplete,
                 snapSet, snapVer, snapComplete>>
  /\ UNCHANGED <<saveRan, casRan, casVer, published, withdrew, toreDown, droppedId, harm>>

\* The edit save's restore. differs is the Fixed mode's test: the entry that is current right
\* now is not already the snapshot, counting both the version and the completeness.
SaveRestore ==
  /\ ~saveRan
  /\ snapSet
  /\ LET differs == regId = NoEntry \/ regVer # snapVer \/ regComplete # snapComplete
          mintsBack == CASE Mode = "Parent" -> TRUE
                        [] Mode = "NoRestore" -> FALSE
                        [] OTHER -> differs
     IN IF mintsBack
          THEN /\ "back" \notin minted
                /\ regId' = "back" /\ regVer' = snapVer /\ regComplete' = snapComplete
                /\ minted' = minted \cup {"back"}
          ELSE UNCHANGED entryParts
  /\ saveRan' = TRUE
  /\ UNCHANGED <<snapSet, snapVer, snapComplete, toolId, toolVer, toolComplete, diskVer, earned>>
  /\ UNCHANGED <<casRan, casVer, published, withdrew, toreDown, droppedId, harm, moved>>

\* An edit save with no prior observation drops the preview's own entry, so the
\* unobserved-edit guard refuses the write instead of authorizing it.
SaveForgets ==
  /\ ~saveRan
  /\ ~snapSet
  /\ "preview" \in minted
  /\ IF Mode = "NoForget"
       THEN UNCHANGED <<regId, droppedId>>
       ELSE Withdraws(IF regId = "preview" THEN regId ELSE NoEntry)
  /\ saveRan' = TRUE
  /\ UNCHANGED <<regVer, regComplete, minted, toolId, toolVer, toolComplete, snapSet,
                 snapVer, snapComplete, diskVer, earned>>
  /\ UNCHANGED <<casRan, casVer, published, withdrew, toreDown, harm, moved>>

\* The guarded write's compare passes on the entry the restore left, the publish lands,
\* and the publish earns the version it wrote.
GuardedCommit ==
  /\ saveRan
  /\ ~published
  /\ ~casRan
  /\ regId # NoEntry /\ regVer = diskVer
  /\ "pub" \notin minted
  /\ regId' = "pub" /\ regVer' = diskVer /\ regComplete' = TRUE
  /\ minted' = minted \cup {"pub"} /\ earned' = earned \cup {diskVer}
  /\ casRan' = TRUE /\ casVer' = regVer /\ published' = TRUE
  /\ UNCHANGED <<toolId, toolVer, toolComplete, snapSet, snapVer, snapComplete, diskVer,
                 saveRan, withdrew, toreDown, droppedId, harm, moved>>

\* The compare passes and the write itself fails, so nothing is published and the entry
\* stays exactly where the restore left it.
WriteFails ==
  /\ saveRan
  /\ ~casRan
  /\ regId # NoEntry /\ regVer = diskVer
  /\ casRan' = TRUE /\ casVer' = regVer
  /\ UNCHANGED entryParts
  /\ UNCHANGED <<toolId, toolVer, toolComplete, snapSet, snapVer, snapComplete, diskVer,
                 earned, saveRan, published, withdrew, toreDown, droppedId, harm, moved>>

\* The call's finally forgets the exact object its own read stored, and only while that
\* object is still the entry the registry holds.
WithdrawByKey ==
  /\ ~withdrew
  /\ saveRan
  /\ Mode \notin {"NoWithdraw", "WithdrawByValue"}
  /\ withdrew' = TRUE
  /\ Withdraws(IF regId = toolId THEN regId ELSE NoEntry)
  /\ UNCHANGED <<regVer, regComplete, minted, toolId, toolVer, toolComplete, snapSet,
                 snapVer, snapComplete, diskVer, earned, saveRan, casRan, casVer,
                 published, toreDown, harm, moved>>

\* Sabotage: key the withdrawal to the values the read stored instead of to the object.
WithdrawByValues ==
  /\ ~withdrew
  /\ saveRan
  /\ Mode = "WithdrawByValue"
  /\ withdrew' = TRUE
  /\ Withdraws(IF regId # NoEntry /\ regVer = toolVer /\ regComplete = toolComplete
               THEN regId ELSE NoEntry)
  /\ UNCHANGED <<regVer, regComplete, minted, toolId, toolVer, toolComplete, snapSet,
                 snapVer, snapComplete, diskVer, earned, saveRan, casRan, casVer,
                 published, toreDown, harm, moved>>

\* Sabotage: the call forgets nothing when it published nothing.
WithdrawSkipped ==
  /\ ~withdrew
  /\ saveRan
  /\ Mode = "NoWithdraw"
  /\ withdrew' = TRUE
  /\ UNCHANGED <<regId, regVer, regComplete, minted, droppedId, toolId, toolVer,
                 toolComplete, snapSet, snapVer, snapComplete, diskVer, earned, casRan,
                 casVer, published, saveRan, toreDown, harm, moved>>

\* reset(): the session's own teardown withdraws the entry its preview recorded, while that
\* very entry is still the one the registry holds.
ResetWithdraws ==
  /\ ~toreDown
  /\ saveRan
  /\ toreDown' = TRUE
  /\ Withdraws(IF regId = "preview" THEN regId ELSE NoEntry)
  /\ UNCHANGED <<regVer, regComplete, minted, toolId, toolVer, toolComplete, snapSet,
                 snapVer, snapComplete, diskVer, earned, saveRan, casRan, casVer,
                 published, withdrew, harm, moved>>

\* The sink: once the call has torn down, a later targeted edit draws authority from whatever
\* entry the registry holds, so it publishes only when that entry names the version on disk.
LaterEdit ==
  /\ withdrew /\ toreDown
  /\ regId # NoEntry /\ regVer = diskVer
  /\ harm' = (harm \/ (regVer \notin earned))
  /\ UNCHANGED <<regId, regVer, regComplete, minted, earned, toolId, toolVer, toolComplete,
                 snapSet, snapVer, snapComplete, diskVer, saveRan, casRan, casVer,
                 published, withdrew, toreDown, droppedId, moved>>

Next ==
  \/ ToolRead
  \/ ModelRead
  \/ PreviewOpen
  \/ DiskMoves
  \/ SaveRestore
  \/ SaveForgets
  \/ GuardedCommit
  \/ WriteFails
  \/ WithdrawByKey
  \/ WithdrawByValues
  \/ WithdrawSkipped
  \/ ResetWithdraws
  \/ LaterEdit

Spec == Init /\ [][Next]_vars

\* Bounds every variable to the small domain the configs fix.
TypeOK ==
  /\ regId \in AllIds /\ regVer \in Vals /\ regComplete \in BOOLEAN
  /\ minted \subseteq Ids /\ earned \subseteq Vals
  /\ toolId \in AllIds /\ toolVer \in Vals /\ toolComplete \in BOOLEAN
  /\ snapSet \in BOOLEAN /\ snapVer \in Vals /\ snapComplete \in BOOLEAN
  /\ diskVer \in Vals /\ moved \in BOOLEAN /\ saveRan \in BOOLEAN
  /\ casRan \in BOOLEAN /\ casVer \in AllVals /\ published \in BOOLEAN
  /\ withdrew \in BOOLEAN /\ toreDown \in BOOLEAN /\ droppedId \in AllIds
  /\ harm \in BOOLEAN

\* F1, F4: no later targeted edit draws authority from a version that neither a model read
\* nor a publish earned.
NoOrphanAuthority == ~harm

\* F2: the withdrawal never discards an entry a model read or a publish earned.
WithdrawKeepsEarnedEntry == droppedId \notin {"look", "pub"}

\* F3: the compare the save ran named the version the snapshot carried.
CasRunsOnSnapshotValues == casRan /\ snapSet => casVer = snapVer

\* An unobserved edit save leaves no preview entry behind to authorize a write.
NoPreviewAfterSave == (saveRan /\ ~snapSet) => regId # "preview"

====
