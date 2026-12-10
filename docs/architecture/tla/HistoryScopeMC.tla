---- MODULE HistoryScopeMC ----
\* Model-checking settings for HistoryScope. Each operator pair is one variant.
EXTENDS HistoryScope

\* Fixed: current scope is membership in the window's roots.
WindowScope(t) == RootOf[t] \in WindowRoots

\* The old code: current scope is the active editor's root only.
ActiveRootScope(t) == RootOf[t] = activeRoot

\* Overreach: current scope is every task of every window.
AnythingGoes(t) == TRUE

\* Fixed: a reload restores the persisted choice. The old code resets it.
KeepAll(v) == v
ForgetOnReload(v) == FALSE

\* Fixed: a toggle moves every mounted instance, the preview included.
FollowToggle(v) == v
\* The old code: the hidden preview keeps its own stale scope until remount.
LagToggle(v) == FALSE

====
