---- MODULE CodeIndexRestart ----
\* Sources: CodeIndexOrchestrator.startIndexing scan branches, CacheManager debounced save and flush,
\* and the persisted cache file. DirectoryScanner cache reads decide skip vs embed.
\* Sinks: DirectoryScanner.processBatch delete-before-upsert, the embedder call, and the cache write.
\* Failure: a restart of a completed index re-embeds unchanged code. Invariant: NoUnchangedReembed.
\* Failure: a re-scan of a changed file keeps points of its old blocks. Invariant: StalePointsPurged.
\* Expect: without a persist at scan completion a shutdown before the debounced save loses the
\* scan's cache update and the next session re-embeds the unchanged file. Without a purge on
\* cache-miss files a changed file keeps stale points forever.
\* AllowCacheLoss models an external loss of the cache file (storage restore or corruption).
\* Re-embedding after such a loss is allowed; keeping stale points is not.
\* Scope: one file, one block per content version, sequential scans. Watcher batches and
\* multi-file interleaving are out of scope (CodeIndexWatcher covers watcher batches).
\* Issue 2401: restart of an indexed workspace re-indexes and fills local disk.
\* Result: fixed passes (20 states). NoFlush fails NoUnchangedReembed (30 states);
\* StaleKeep fails StalePointsPurged (46 states). Each sabotage fails its named invariant only.
\* Replay: code-index-restart.spec.ts failed on the pre-fix tree: restart re-embed after a
\* shutdown killed the debounced save, and a stale point survived a cache-miss re-index.
\* All four tests pass with the completion flush and the purge-every-batch fix.
\* Ratchet counts: covered 0, added 2, gap 0. No review round yet.
EXTENDS Naturals
CONSTANTS FlushOnComplete, PurgeAll, AllowCacheLoss
VARIABLES content, persisted, session, store, lastScanned, active, reembedded, staleKept
vars == <<content, persisted, session, store, lastScanned, active, reembedded, staleKept>>

F == {"f1"}
H == {"h1", "h2"}
None == "none"
HO == H \union {None}
Point == [file: F, hash: H]
StorePoints == {p \in Point : TRUE}
StaleOf(f, h) == \E p \in store : p.file = f /\ p.hash /= h
PurgeIf(f) == PurgeAll \/ session[f] /= None

TypeOK == /\ content \in [F -> H]
          /\ persisted \in [F -> HO]
          /\ session \in [F -> HO]
          /\ store \subseteq StorePoints
          /\ lastScanned \in [F -> HO]
          /\ active \in BOOLEAN
          /\ reembedded \in BOOLEAN
          /\ staleKept \in BOOLEAN

Init == /\ content = [f \in F |-> "h1"]
        /\ persisted \in [F -> HO]
        /\ session = persisted
        /\ store = {}
        /\ lastScanned = [f \in F |-> None]
        /\ active = FALSE
        /\ reembedded = FALSE
        /\ staleKept = FALSE

StartSession == /\ active' = TRUE
                /\ session' = persisted
                /\ UNCHANGED <<content, persisted, store, lastScanned, reembedded, staleKept>>

Shutdown == /\ active' = FALSE
            /\ UNCHANGED <<content, persisted, session, store, lastScanned, reembedded, staleKept>>

DebounceSave == /\ active = TRUE
                /\ persisted' = session
                /\ UNCHANGED <<content, session, store, lastScanned, active, reembedded, staleKept>>

CacheFileLost == /\ AllowCacheLoss
                 /\ persisted' = [f \in F |-> None]
                 /\ UNCHANGED <<content, session, store, lastScanned, active, reembedded, staleKept>>

FileChange(h) == /\ content' = [content EXCEPT !["f1"] = h]
                 /\ UNCHANGED <<persisted, session, store, lastScanned, active, reembedded, staleKept>>

Scan(f) ==
    /\ active = TRUE
    /\ IF session[f] = content[f]
       THEN UNCHANGED vars
       ELSE /\ staleKept' = (staleKept \/ (~PurgeIf(f) /\ StaleOf(f, content[f])))
            /\ store' = (IF PurgeIf(f) THEN {p \in store : p.file /= f} ELSE store)
                        \union {[file |-> f, hash |-> content[f]]}
            /\ session' = [session EXCEPT ![f] = content[f]]
            /\ lastScanned' = [lastScanned EXCEPT ![f] = content[f]]
            /\ persisted' = IF FlushOnComplete THEN [persisted EXCEPT ![f] = content[f]] ELSE persisted
            /\ reembedded' = (reembedded \/ (lastScanned[f] = content[f]))
            /\ UNCHANGED <<content, active>>

Next == StartSession \/ Shutdown \/ DebounceSave \/ CacheFileLost
       \/ (\E h \in H : FileChange(h)) \/ (\E f \in F : Scan(f))

Spec == Init /\ [][Next]_vars

NoUnchangedReembed == ~reembedded
StalePointsPurged == ~staleKept
====
