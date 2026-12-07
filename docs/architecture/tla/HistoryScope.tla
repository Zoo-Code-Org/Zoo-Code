---- MODULE HistoryScope ----
\* Models the webview history filter useTaskSearch (webview-ui/src/components/history/useTaskSearch.ts)
\* and the cwd the host posts to it (getWorkspacePath in src/utils/path.ts via ClineProvider#cwd).
\* Source: the active editor's workspace root. Sink: the presentableTasks filter.
\* Failure (#2864): in a multi-root window a task of one root vanished from Home
\* and History when the active editor moved to another root of the same window,
\* and the History "All" choice was lost on every view mount or window reload.
\* Invariant: RootTasksNeverVanish. Tasks of window roots stay visible in
\* current scope. CurrentExcludesForeignRoots keeps other-window tasks hidden.
\* AllChoiceSurvivesReload keeps the user's All choice across a reload.
\* Variants (MC module): ActiveRoot scopes to the active root, the old code.
\* Forget drops the persisted All choice on reload. Anything shows every task.
\* Run: TLA_JAR=<jar> ./check.sh HistoryScope
\* Expect: base passes. ActiveRoot, Forget and Anything fail.
\* Result: base pass, 4 states. ActiveRoot fails RootTasksNeverVanish in the
\* initial state (the repro: the active root differs from a window root).
\* Forget fails AllChoiceSurvivesReload after SetAll(TRUE), Reload. Anything
\* fails CurrentExcludesForeignRoots in the initial state. 2 identical runs.
\* Replay: the ActiveRoot trace is the #2864 repro; replayed as a unit test.
\* Tests: useTaskSearch.spec.tsx multi-root scope and persistence tests.
\* Ratchet: 0 covered / 0 added / 0 gap.

EXTENDS Naturals

\* ScopeFilter: does the task belong to the current scope? The cfg injects the
\* policy. RestoreOnReload: the All choice after a view mount or window reload.
CONSTANT ScopeFilter(_)
CONSTANT RestoreOnReload(_)

\* WindowRoots are the roots open in this window. ForeignRoot is a root of
\* another window. Tasks never move between roots, so origins are constants.
WindowRoots == {"A", "B"}
ForeignRoot == "C"
Tasks == {"tA1", "tA2", "tB1", "tC1"}
RootOf == [tA1 |-> "A", tA2 |-> "A", tB1 |-> "B", tC1 |-> ForeignRoot]

VARIABLES allScope, persistedAll, activeRoot

TypeOK ==
	/\ allScope \in BOOLEAN
	/\ persistedAll \in BOOLEAN
	/\ activeRoot \in WindowRoots

Visible(t) == allScope \/ ScopeFilter(t)

Init == allScope = FALSE /\ persistedAll = FALSE /\ activeRoot \in WindowRoots

Next ==
	\/ \E r \in WindowRoots : activeRoot' = r /\ UNCHANGED <<allScope, persistedAll>>
	\/ \E b \in BOOLEAN : allScope' = b /\ persistedAll' = b /\ UNCHANGED activeRoot
	\/ allScope' = RestoreOnReload(persistedAll)
		/\ persistedAll' = persistedAll
		/\ UNCHANGED activeRoot

Spec == Init /\ [][Next]_<<allScope, persistedAll, activeRoot>>

\* A task of a root of this window is never hidden by a focus change.
RootTasksNeverVanish == \A t \in Tasks : RootOf[t] \in WindowRoots => Visible(t)

\* In current scope a task of another window stays hidden.
CurrentExcludesForeignRoots ==
	\A t \in Tasks : RootOf[t] \notin WindowRoots => (allScope \/ ~ScopeFilter(t))

\* The persisted All choice and the live choice never disagree.
AllChoiceSurvivesReload == allScope = persistedAll

====
