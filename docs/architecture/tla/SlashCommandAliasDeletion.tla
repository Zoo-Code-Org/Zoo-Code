---- MODULE SlashCommandAliasDeletion ----
\* Source: getCommand resolves a project command alias for approval and reading.
\* Sink: webviewMessageHandler deletes the selected command's filePath.
\* Failure: deletion unlinks the resolved target and leaves the alias.
\* Invariant TargetPreserved: deleting an alias keeps its target intact.
\* Prior expectation: TargetAsDeletePath fails, while AliasPath passes.
\* Review ratchet: PR 3028, Claude session 17b054cb, Blocking alias deletion.
\* Cost and result: four states per config. AliasPath passes; TargetAsDeletePath
\* violates TargetPreserved. A real file test replayed the failure and fix.
\* Ratchet: one added finding. This abstracts one valid linked command;
\* it does not check filesystem links, races, approval, or source precedence.

EXTENDS Naturals
CONSTANT Mode
VARIABLES aliasPresent, targetPresent, approved, readDone, deleted
vars == <<aliasPresent, targetPresent, approved, readDone, deleted>>

Init == /\ aliasPresent = TRUE /\ targetPresent = TRUE
        /\ approved = FALSE /\ readDone = FALSE /\ deleted = FALSE

Approve == /\ ~approved /\ approved' = TRUE
           /\ UNCHANGED <<aliasPresent, targetPresent, readDone, deleted>>
ReadTarget == /\ approved /\ ~readDone /\ targetPresent
              /\ readDone' = TRUE
              /\ UNCHANGED <<aliasPresent, targetPresent, approved, deleted>>
DeleteSelected == /\ readDone /\ ~deleted
                  /\ deleted' = TRUE
                  /\ aliasPresent' = IF Mode = "AliasPath" THEN FALSE ELSE aliasPresent
                  /\ targetPresent' = IF Mode = "AliasPath" THEN targetPresent ELSE FALSE
                  /\ UNCHANGED <<approved, readDone>>

Next == Approve \/ ReadTarget \/ DeleteSelected
Spec == Init /\ [][Next]_vars
TargetPreserved == deleted => ~aliasPresent /\ targetPresent
TypeOK == /\ aliasPresent \in BOOLEAN /\ targetPresent \in BOOLEAN
          /\ approved \in BOOLEAN /\ readDone \in BOOLEAN /\ deleted \in BOOLEAN
====
