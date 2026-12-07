---- MODULE HistoryScope ----
\* Models the webview history filter useTaskSearch (webview-ui/src/components/history/useTaskSearch.ts)
\* and the cwd the host posts to it (getWorkspacePath in src/utils/path.ts via ClineProvider#cwd).
\* Source: the active editor's workspace root. Sink: the presentableTasks filter.
\* Failure (#2864): in a multi-root window a task of one root vanished from Home
\* and History when the active editor moved to another root of the same window,
\* and the History "All" choice was lost on every view mount or window reload.
\* Failure (PR #2890 round 1, thread 4829526037): the Home preview mounts its
\* own copy of the hook and stays mounted while the History tab is open, so
\* after an All toggle its list kept the old narrower scope until a remount.
\* Invariants: RootTasksNeverVanish keeps window-root tasks visible in current
\* scope. CurrentExcludesForeignRoots keeps other-window tasks hidden.
\* AllChoiceSurvivesReload keeps the History view's choice across a reload.
\* MountedPreviewTracksPersisted: the mounted preview's scope always equals
\* the persisted choice.
\* Variants (MC module): ActiveRoot scopes to the active root, the old code.
\* Forget drops the persisted All choice on reload. Anything shows every task.
\* StalePreview leaves the preview instance behind on a toggle, the old code.
\* Run: TLA_JAR=<jar> ./check.sh HistoryScope
\* Expect: base passes. ActiveRoot, Forget, Anything and StalePreview fail.
\* Result: base pass, 4 states. ActiveRoot fails RootTasksNeverVanish in the
\* initial state (the repro: the active root differs from a window root).
\* Forget fails AllChoiceSurvivesReload after SetAll(TRUE), Reload. It also
\* violates MountedPreviewTracksPersisted on the same trace; TLC reports
\* AllChoiceSurvivesReload first by cfg order. Anything fails
\* CurrentExcludesForeignRoots in the initial state. StalePreview fails
\* MountedPreviewTracksPersisted after SetAll(TRUE): previewScope FALSE while
\* persistedAll TRUE. LagToggle forces the preview FALSE on a toggle, a
\* superset of the old behavior that contains its observed trace. 2026-12-07
\* run: base pass 4 states, all four variants fail their named invariant.
\* 2 identical runs.
\* Replay: the ActiveRoot trace is the #2864 repro; replayed as a unit test.
\* The StalePreview trace is PR #2890 thread 4829526037; replayed as the
\* "propagates a scope change to every mounted instance" hook test and the
\* live-toggle phase of the HistoryPreview regression test.
\* Tests: useTaskSearch.spec.tsx multi-root scope and persistence tests.
\* Ratchet: 3 covered / 1 added / 0 gap. PR #2890 CodeRabbit round 1:
\* threads 4829525930 + 4829525990 (test double scoped and truncated for the
\* component) and 4829526014 (length-only assertions) are covered by the
\* scope invariants the tests pin; 4829526037 added
\* MountedPreviewTracksPersisted and the StalePreview cfg.

EXTENDS Naturals

\* ScopeFilter: does the task belong to the current scope? The cfg injects the
\* policy. RestoreOnReload: the All choice after a view mount or window reload.
\* PreviewUpdate: the preview instance's scope after a toggle.
CONSTANT ScopeFilter(_)
CONSTANT RestoreOnReload(_)
CONSTANT PreviewUpdate(_)

\* WindowRoots are the roots open in this window. ForeignRoot is a root of
\* another window. Tasks never move between roots, so origins are constants.
WindowRoots == {"A", "B"}
ForeignRoot == "C"
Tasks == {"tA1", "tA2", "tB1", "tC1"}
RootOf == [tA1 |-> "A", tA2 |-> "A", tB1 |-> "B", tC1 |-> ForeignRoot]

VARIABLES allScope, persistedAll, activeRoot, previewScope

TypeOK ==
	/\ allScope \in BOOLEAN
	/\ persistedAll \in BOOLEAN
	/\ activeRoot \in WindowRoots
	/\ previewScope \in BOOLEAN

Visible(t) == allScope \/ ScopeFilter(t)

Init == allScope = FALSE /\ persistedAll = FALSE /\ activeRoot \in WindowRoots /\ previewScope = FALSE

Next ==
	\/ \E r \in WindowRoots : activeRoot' = r /\ UNCHANGED <<allScope, persistedAll, previewScope>>
	\/ \E b \in BOOLEAN : allScope' = b /\ persistedAll' = b /\ previewScope' = PreviewUpdate(b) /\ UNCHANGED activeRoot
	\/ allScope' = RestoreOnReload(persistedAll)
		/\ previewScope' = RestoreOnReload(persistedAll)
		/\ persistedAll' = persistedAll
		/\ UNCHANGED activeRoot

Spec == Init /\ [][Next]_<<allScope, persistedAll, activeRoot, previewScope>>

\* A task of a root of this window is never hidden by a focus change.
RootTasksNeverVanish == \A t \in Tasks : RootOf[t] \in WindowRoots => Visible(t)

\* In current scope a task of another window stays hidden.
CurrentExcludesForeignRoots ==
	\A t \in Tasks : RootOf[t] \notin WindowRoots => (allScope \/ ~ScopeFilter(t))

\* The persisted All choice and the live choice never disagree.
AllChoiceSurvivesReload == allScope = persistedAll

\* The mounted preview never keeps a scope narrower than the persisted choice.
MountedPreviewTracksPersisted == previewScope = persistedAll

====
