---- MODULE ProfileSelectionOrder ----
\* Source: webview messages loadApiConfiguration, renameApiConfiguration and
\* deleteApiConfiguration (src/core/webview/webviewMessageHandler.ts). They reach the
\* shared store through ProviderSettingsManager.activateProfile and deleteConfig
\* (src/core/config/ProviderSettingsManager.ts). Sink: store() commits currentApiConfigName.
\* Two ClineProvider instances (two webviews in one window, or two windows) share the
\* secret store. Each manager instance carries its own lock, and activateProfile reads
\* the profile in one lock turn and commits the selection in a second turn.
\* Failure 1: a removal between the activation read turn and the commit turn leaves the
\* committed selection naming a removed profile. Invariant NoDangling.
\* Failure 2: a removal of the selected profile stores a selection that names a removed
\* profile. Invariant NoDangling.
\* Fix shape (issue 2778 shape a): one shared lock and one composite lock turn per
\* operation. activateProfile re-reads inside its turn and commits only a live profile;
\* deleteConfig re-points a selection left outside the store, in the same turn.
\* Constants: FuseActivate TRUE commits read, existence check and selection write as one
\* turn; FALSE keeps the two-turn gap. DeleteRepoints TRUE re-points a dead selection on
\* delete; FALSE leaves the stored selection unchanged. SyncRepoints TRUE repairs the
\* selection inside the cloud-sync turn; FALSE leaves it unchanged.
\* Expect SplitActivate to fail NoDangling on Start(i, p), Remove(j, p), Commit(i).
\* Expect LeaveDangling to fail NoDangling on Remove(i, sel).
\* Expect SyncDangling to fail NoDangling on CloudSync({"q"}) from cfgs={"p","q"},
\* sel="p": the cloud replaces the whole set and the repair is dropped.
\* Result: base holds (4 states). SplitActivate fails NoDangling (27 states).
\* LeaveDangling fails NoDangling (3 states). SyncDangling fails NoDangling.
\* Each run takes under 5 seconds.
\* Replay: the SplitActivate counterexample is the issue trace. The tests in
\* ProviderSettingsSelectionOrder.spec.ts fail on the unfixed manager (the
\* first suite version lost 6 of 7 tests there; one walk seed never removes
\* the selected profile) and all pass after the fix.
\* Ratchet: round 1, PR #2895 review 2026-12-07, thread ProfileSelectionOrder.tla
\* L76: 1 added - the CloudSync action replaces the whole set (cfgs {"p"} to
\* {"q"}, sel to "q"); the Cardinality guard models only deleteConfig now, which
\* really refuses the last profile. 2 covered - the pending-activation stale
\* commit and the empty-name fallback dangling selection are NoDangling
\* counterexamples the first version already explores. 2 gap - preserving the
\* exact name on removal of a different profile and id-lookup acceptance are
\* test-strength findings: NoDangling holds under an always-reset mutant, and
\* the model takes profile lookup as an oracle input.
\* The model explores every interleaving. Per-instance locks only prune schedules, so an
\* invariant that holds under all interleavings holds under both lock disciplines.
\* Not modeled: saveConfig content writes, the mode map and the context proxy state.
\* They do not read or write the selection. Legacy stores with a dead selection heal on
\* the next delete; Init starts from a consistent store.
\* Remove's Cardinality guard is faithful for deleteConfig: it refuses the last
\* profile. The cloud path is not a shrink: syncCloudProfiles can replace every
\* profile with the cloud's report, so CloudSync models the whole-set swap and
\* repairs the selection in the same turn, like the code's ensureLiveSelection.
\* Separate windows are separate processes: each turn re-reads the store and every
\* commit writes the whole document, so the stored selection stays live at rest. A
\* concurrent cross-process write can still lose a whole update; that race predates
\* this fix and stays out of scope.
EXTENDS Naturals, FiniteSets

CONSTANTS Names, Agents

VARIABLES cfgs, sel, act, actT
vars == <<cfgs, sel, act, actT>>

FuseActivate == TRUE
DeleteRepoints == TRUE
SyncRepoints == TRUE

Init == /\ cfgs = Names /\ sel = "p" /\ act = [a \in Agents |-> "idle"] /\ actT = [a \in Agents |-> "p"]

\* One turn: read, check the profile is live, commit the selection.
Start(i, n) ==
	/\ act[i] = "idle"
	/\ IF FuseActivate
		THEN /\ n \in cfgs
			/\ sel' = n
			/\ UNCHANGED <<cfgs, act, actT>>
		ELSE /\ n \in cfgs
			/\ act' = [act EXCEPT ![i] = "read"]
			/\ actT' = [actT EXCEPT ![i] = n]
			/\ UNCHANGED <<cfgs, sel>>

\* The split commit writes the selection without a fresh existence check.
Commit(i) ==
	/\ ~FuseActivate
	/\ act[i] = "read"
	/\ sel' = actT[i]
	/\ act' = [act EXCEPT ![i] = "idle"]
	/\ UNCHANGED <<cfgs, actT>>

\* A removal refuses the last profile and stores the smaller set.
\* The fixed code re-points any selection left outside the new set, in the same turn.
Remove(i, n) ==
	/\ n \in cfgs
	/\ Cardinality(cfgs) > 1
	/\ cfgs' = cfgs \ {n}
	/\ sel' = (IF sel \notin cfgs' /\ DeleteRepoints
		THEN CHOOSE x \in cfgs' : TRUE
		ELSE sel)
	/\ UNCHANGED <<act, actT>>

\* The cloud sync replaces the whole set with the cloud's report and repairs the
\* selection in the same turn. The report is an input: any nonempty subset of
\* Names (the code backstops an emptied set with a default profile).
CloudSync(newSet) ==
	/\ newSet /= cfgs
	/\ cfgs' = newSet
	/\ sel' = (IF sel \notin newSet /\ SyncRepoints
		THEN CHOOSE x \in newSet : TRUE
		ELSE sel)
	/\ UNCHANGED <<act, actT>>

Next == (\E i \in Agents, n \in Names : Start(i, n))
	\/ (\E i \in Agents : Commit(i))
	\/ (\E i \in Agents, n \in Names : Remove(i, n))
	\/ (\E newSet \in {s \in SUBSET Names : s /= {}} : CloudSync(newSet))

Spec == Init /\ [][Next]_vars

TypeOK == /\ cfgs \subseteq Names /\ cfgs /= {}
	/\ sel \in Names
	/\ act \in [Agents -> {"idle", "read"}]
	/\ actT \in [Agents -> Names]

NoDangling == sel \in cfgs

====
