----------------------- MODULE RooHistoryImportRoot -----------------------
\* Source: the Zoo storage setting and its availability check.
\* Sink: resolveRooHistoryImportPaths selects the root used by importRooTaskHistory.
\* Expect: fallback writes to the default root when the store rejects the setting.
\* Review #2742, pullrequestreview-6290786197: import and store must agree.
\* Review ratchet: covered 0, added 1, gap 0.
\* Cost: one small model and a real-filesystem regression.
\* TLC: fixed 8 states. Fallback violates destination agreement after 7 states.

CONSTANT UseFallback
VARIABLES setting, importRoot

Init ==
    /\ setting \in {"default", "custom", "unusable", "unreadable"}
    /\ importRoot = "pending"

StoreRoot ==
    IF setting \in {"default", "custom"} THEN setting ELSE "blocked"

ResolveImport ==
    /\ importRoot = "pending"
    /\ importRoot' = IF UseFallback /\ StoreRoot = "blocked"
                     THEN "default" ELSE StoreRoot
    /\ UNCHANGED setting

Spec == Init /\ [][ResolveImport]_<<setting, importRoot>>

SameDestination == importRoot \in {"pending", StoreRoot}

============================================================================
