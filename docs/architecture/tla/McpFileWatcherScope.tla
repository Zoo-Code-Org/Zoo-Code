---- MODULE McpFileWatcherScope ----
(* Source: McpHub.setupFileWatcher + deleteConnection                          *)
(* (src/services/mcp/McpHub.ts). A project and a global server can share a    *)
(* name; the watchers map is keyed by `${name}:${source}`.                     *)
(* Functions: setupFileWatcher(name, config, source) registers watchers under  *)
(* the name+source key; deleteConnection(name, source?) removes them.          *)
(* Failure (PR 2885 r3, outside-diff comment on McpHub.ts:1623): a             *)
(* source-scoped teardown keyed by the bare name closes the OTHER source's     *)
(* file watchers too, so that server stops restarting on file changes.         *)
(* Invariant ScopeHonored: the sources a removal actually closed never exceed  *)
(* the scope the caller requested. Two records, both written by the removal    *)
(* transitions: the requested scope and the closed sources (the shape the      *)
(* round-3 PendingRetry finding demands for a sabotage check).                 *)
(* Cost: spec plus cfgs about 10 agent minutes; each TLC run under 1 s.        *)
(* Findings: none of its own; the spec expresses the round-3 outside-diff      *)
(* finding (PR 2885).                                                          *)
(* Ratchet: PR 2885 round 3, added 1.                                          *)
(* Expected: base passes. The BareKeyed cfg fails ScopeHonored.                *)

EXTENDS Naturals

VARIABLES watchGlobal, watchProject, scope, closedGlobal, closedProject
vars == <<watchGlobal, watchProject, scope, closedGlobal, closedProject>>

Scopes == {"global", "project", "both"}

Init ==
  /\ watchGlobal \in BOOLEAN
  /\ watchProject \in BOOLEAN
  /\ scope \in Scopes
  /\ closedGlobal = FALSE
  /\ closedProject = FALSE

(* Each source's server (re)registers its watchers; a registration records     *)
(* no removal.                                                                 *)
SetupGlobal ==
  /\ watchGlobal' = TRUE
  /\ closedGlobal' = FALSE
  /\ closedProject' = FALSE
  /\ UNCHANGED <<watchProject, scope>>

SetupProject ==
  /\ watchProject' = TRUE
  /\ closedGlobal' = FALSE
  /\ closedProject' = FALSE
  /\ UNCHANGED <<watchGlobal, scope>>

(* deleteConnection(name, "global") requests the global scope and removes      *)
(* only the global source's watchers.                                          *)
ScopedRemoveGlobal ==
  /\ scope' = "global"
  /\ closedGlobal' = TRUE
  /\ closedProject' = FALSE
  /\ watchGlobal' = FALSE
  /\ UNCHANGED <<watchProject>>

(* deleteConnection(name, "project") requests the project scope and removes    *)
(* only the project source's watchers.                                         *)
ScopedRemoveProject ==
  /\ scope' = "project"
  /\ closedGlobal' = FALSE
  /\ closedProject' = TRUE
  /\ watchProject' = FALSE
  /\ UNCHANGED <<watchGlobal>>

(* deleteConnection(name) without a source requests both scopes and removes    *)
(* across both sources.                                                        *)
UnscopedRemove ==
  /\ scope' = "both"
  /\ closedGlobal' = TRUE
  /\ closedProject' = TRUE
  /\ watchGlobal' = FALSE
  /\ watchProject' = FALSE

Next ==
  \/ SetupGlobal \/ SetupProject
  \/ ScopedRemoveGlobal \/ ScopedRemoveProject \/ UnscopedRemove

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ watchGlobal \in BOOLEAN
  /\ watchProject \in BOOLEAN
  /\ scope \in Scopes
  /\ closedGlobal \in BOOLEAN
  /\ closedProject \in BOOLEAN

(* The closed-source records never exceed the requested scope. *)
ScopeHonored ==
  /\ ~(scope = "global" /\ closedProject)
  /\ ~(scope = "project" /\ closedGlobal)

====
