---- MODULE WorktreeIncludeStatusMC ----
(* Two callers can overlap or request a fresh status after completion. *)
EXTENDS WorktreeIncludeStatus
BoundedRequests == 2
====
