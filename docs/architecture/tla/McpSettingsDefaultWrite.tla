---- MODULE McpSettingsDefaultWrite ----
\* Source: openProjectMcpSettings in src/core/webview/webviewMessageHandler.ts.
\* It probes .roo/mcp.json with fileExistsAtPath, then calls safeWriteJson.
\* Sink: safeWriteJson commits the file. Recovery restores an orphaned backup
\* before the locked merge read, so the merge sees restored content.
\* Failure 1: a default write replaces settings restored from an orphaned backup.
\* Failure 2: a default write replaces settings a peer committed after the probe.
\* Failure 3: a commit that must create the file leaves a missing file absent.
\* Failure 4: a commit proceeds after a failed recovery pass.
\* Invariants: RecoveredSurvive, PeerSurvive, MissingGetsDefaults, RecoveryFailAborts.
\* Constants: CommitRule(_, _) picks the written content; CommitAllowed(_) gates it.
\* Expect before the run: the base cfg holds. BlindDefaults fails RecoveredSurvive
\* and PeerSurvive. NeverDefaults fails MissingGetsDefaults. AlwaysAllowed fails
\* RecoveryFailAborts. Each variant cfg lists one invariant to keep the failure named.
\* Model only the probe, the peer commit, the recovery pass, and the commit.
\* Content kinds are an oracle: "settings" is valid JSON, "defaults" is the
\* empty mcpServers object, "none" is absent. Files our writers produce are
\* valid JSON, so a backup or a peer commit is always "settings".
\* One probe, one peer commit, one recovery pass, one commit per run.
\* Result: base passes in 18 states. All four negative controls fail the named
\* invariant and only that one. Both defect traces replay on the real handler:
\* the orphaned-backup trace and the peer-race trace each turn the recovered
\* or peer settings into the empty defaults file before the fix.
\* Property: webviewMessageHandler.mcpSettings.spec.ts drives the public
\* message handler over the real filesystem, the real writer, and real
\* recovery; it goes red on the unfixed code and green on the fix.
\* Review: 0 covered, 0 added, 0 gap (first version).
\* Cost: TLC runs under a second each. About 30 agent minutes including gates.
EXTENDS Naturals

CONSTANTS CommitRule(_, _), CommitAllowed(_)

VARIABLES canon, backup, probe, peer, restored, recover, wrote, committed
vars == <<canon, backup, probe, peer, restored, recover, wrote, committed>>

Init == /\ canon \in {"none", "settings"}
        /\ backup \in {"none", "settings"}
        /\ probe = "none"
        /\ peer = FALSE
        /\ restored = FALSE
        /\ recover = "pending"
        /\ wrote = "none"
        /\ committed = FALSE

TypeOK == /\ canon \in {"none", "settings", "defaults"}
          /\ backup \in {"none", "settings"}
          /\ probe \in {"none", "present", "absent"}
          /\ peer \in BOOLEAN
          /\ restored \in BOOLEAN
          /\ recover \in {"pending", "ok", "failed"}
          /\ wrote \in {"none", "settings", "defaults"}
          /\ committed \in BOOLEAN

\* The unlocked existence check the handler runs before it calls safeWriteJson.
Probe == /\ probe = "none"
         /\ probe' = IF canon = "none" THEN "absent" ELSE "present"
         /\ UNCHANGED <<canon, backup, peer, restored, recover, wrote, committed>>

\* A peer (McpHub or the user's editor) writes valid settings while the
\* handler runs. Only the race after an absent probe carries the failure.
PeerCommit == /\ canon = "none"
              /\ wrote = "none"
              /\ peer' = (probe = "absent")
              /\ canon' = "settings"
              /\ UNCHANGED <<backup, probe, restored, recover, wrote, committed>>

\* The locked recovery pass. It restores an orphaned backup when the
\* canonical path is absent, else it removes the leftover. It sets "ok".
Recover == /\ probe = "absent"
           /\ recover = "pending"
           /\ recover' = "ok"
           /\ restored' = (restored \/ (canon = "none" /\ backup = "settings"))
           /\ canon' = (IF canon = "none" /\ backup = "settings" THEN "settings" ELSE canon)
           /\ backup' = "none"
           /\ UNCHANGED <<probe, peer, wrote, committed>>

\* Recovery refuses an unreadable or ambiguous backup and throws. The write
\* aborts, so the backup stays and the caller shows the error.
RecoveryFail == /\ probe = "absent"
                /\ recover = "pending"
                /\ canon = "none"
                /\ backup = "settings"
                /\ recover' = "failed"
                /\ UNCHANGED <<canon, backup, probe, peer, restored, wrote, committed>>

\* The commit: the locked read decides the content, then one rename lands it.
Commit == /\ probe = "absent"
          /\ recover # "pending"
          /\ CommitAllowed(recover)
          /\ wrote' = CommitRule(canon, probe)
          /\ canon' = wrote'
          /\ committed' = TRUE
          /\ UNCHANGED <<backup, probe, peer, restored, recover>>

Next == Probe \/ PeerCommit \/ Recover \/ RecoveryFail \/ Commit

Spec == Init /\ [][Next]_vars

\* A commit on a missing file creates the default settings file.
MissingGetsDefaults == ~committed \/ canon # "none"

\* A run that restored a backup commits the restored settings.
RecoveredSurvive == ~restored \/ ~committed \/ wrote = "settings"

\* A peer that committed after the absent probe keeps its settings.
PeerSurvive == ~peer \/ ~committed \/ wrote = "settings"

\* A failed recovery pass commits nothing.
RecoveryFailAborts == recover # "failed" \/ ~committed

====
