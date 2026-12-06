---- MODULE CodeIndexRestart ----
\* Sources: CodeIndexOrchestrator.startIndexing scan branches, CacheManager debounced save and flush,
\* and the persisted cache file. DirectoryScanner cache reads decide skip vs embed.
\* Sinks: DirectoryScanner.processBatch delete-before-upsert, the embedder call, and the cache write.
\* Failure: a restart of a completed index re-embeds unchanged code. Invariant: NoUnchangedReembed.
\* Failure: a re-scan of a changed file keeps points of its old blocks. Invariant: StalePointsPurged.
\* Failure (PR 2881 CR-2881-2): the scanner streams a big file as several batches, so the file-wide
\* delete and a batch upsert are separate actions whose order matters. A purge that lands after an
\* earlier batch upsert deletes that batch's points, and the recorded hash then hides the loss.
\* Invariant: BlocksCoveredIdle. Purge models the file-wide delete, Upsert one batch group.
\* PurgeAll models the placement: TRUE pins the fixed code (purge once per scan, before any upsert
\* of that file); FALSE pins the old code (purge only for cache-known files, in the final batch,
\* so it can fire after an upsert).
\* CR-2881-1: StalePointsPurged reads the stored points, not a purge decision flag.
\* AllowCacheLoss models an external loss of the cache file (storage restore or corruption).
\* Re-embedding after such a loss is allowed; keeping stale points is not.
\* scanHash pins the content version a scan reads; a mid-scan file change only
\* affects the NEXT scan. Scope: one file, two block groups, sequential scans.
\* A shutdown mid-scan is out of scope: partial-group coverage is not claimed. Watcher batches and multi-file
\* interleaving are out of scope (CodeIndexWatcher covers watcher batches). Batch failure and
\* retry are out of scope: the hash is recorded only when every batch group is upserted.
\* Issue 2401: restart of an indexed workspace re-indexes and fills local disk.
\* Result (PR 2881 round 2): base passes (80 states). NoFlush fails NoUnchangedReembed
\* (86 states); StaleKeep fails StalePointsPurged (317 states); PurgeLate fails
\* BlocksCoveredIdle (79 states). Each sabotage fails its named invariant only.
\* Ratchet counts: covered 0, added 4 (CR-2881-1 outcome invariant, CR-2881-2 batch
\* split + purge placement, BlocksCoveredIdle), gap 0.
EXTENDS Naturals
CONSTANTS FlushOnComplete, PurgeAll, AllowCacheLoss
VARIABLES content, persisted, session, store, lastScanned, active, reembedded,
          scanReady, purged, batchDone, scanHash
vars == <<content, persisted, session, store, lastScanned, active, reembedded,
          scanReady, purged, batchDone, scanHash>>

F == {"f1"}
B == {"b1", "b2"}
H == {"h1", "h2"}
None == "none"
HO == H \union {None}
Point == [file: F, block: B, hash: H]

TypeOK == /\ content \in [F -> H]
          /\ persisted \in [F -> HO]
          /\ session \in [F -> HO]
          /\ store \subseteq Point
          /\ lastScanned \in [F -> HO]
          /\ active \in BOOLEAN
          /\ reembedded \in BOOLEAN
          /\ scanReady \in BOOLEAN
          /\ purged \in [F -> BOOLEAN]
          /\ batchDone \in [B -> BOOLEAN]
          /\ scanHash \in [F -> HO]

Init == /\ content = [f \in F |-> "h1"]
        /\ persisted \in [F -> HO]
        /\ session = persisted
        /\ store = {}
        /\ lastScanned = [f \in F |-> None]
        /\ active = FALSE
        /\ reembedded = FALSE
        /\ scanReady = FALSE
        /\ purged = [f \in F |-> FALSE]
        /\ batchDone = [b \in B |-> FALSE]
        /\ scanHash = [f \in F |-> None]

StartSession == /\ active = FALSE
                /\ active' = TRUE
                /\ session' = persisted
                /\ scanReady' = FALSE
                /\ purged' = [f \in F |-> FALSE]
                /\ batchDone' = [b \in B |-> FALSE]
                /\ UNCHANGED <<content, persisted, store, lastScanned, reembedded, scanHash>>

\* Out of scope: a shutdown between the purge and the final batch leaves a
\* partial group while the older recorded hash hides it; the model does not
\* claim coverage across that window, so Shutdown is an idle-time action.
Shutdown == /\ active = TRUE
            /\ ~scanReady
            /\ active' = FALSE
            /\ UNCHANGED <<content, persisted, session, store, lastScanned, reembedded,
                          scanReady, purged, batchDone, scanHash>>

DebounceSave == /\ active = TRUE
                /\ persisted' = session
                /\ UNCHANGED <<content, session, store, lastScanned, active, reembedded,
                              scanReady, purged, batchDone, scanHash>>

CacheFileLost == /\ AllowCacheLoss
                 /\ persisted' = [f \in F |-> None]
                 /\ UNCHANGED <<content, session, store, lastScanned, active, reembedded,
                               scanReady, purged, batchDone, scanHash>>

FileChange(h) == /\ content' = [content EXCEPT !["f1"] = h]
                 /\ UNCHANGED <<persisted, session, store, lastScanned, active, reembedded,
                               scanReady, purged, batchDone, scanHash>>

\* A scan of a file the session cache does not know re-embeds it. A scan of a
\* file whose cached hash equals the content is a skip, not an action here.
ScanStart(f) ==
    /\ active = TRUE
    /\ ~scanReady
    /\ session[f] /= content[f]
    /\ scanReady' = TRUE
    /\ purged' = [purged EXCEPT ![f] = FALSE]
    /\ batchDone' = [b \in B |-> FALSE]
    /\ scanHash' = [scanHash EXCEPT ![f] = content[f]]
    /\ reembedded' = (reembedded \/ (lastScanned[f] = content[f]))
    /\ UNCHANGED <<content, persisted, session, store, lastScanned, active>>

\* File-wide delete. Fixed code (PurgeAll): once per scan, before any batch of
\* that file upserts. Old code: only for cache-known files, in the final batch,
\* so it can also fire after an upsert.
Purge(f) ==
    /\ scanReady
    /\ ~purged[f]
    /\ IF PurgeAll THEN (~batchDone["b1"] /\ ~batchDone["b2"])
       ELSE session[f] /= None
    /\ store' = {p \in store : p.file /= f}
    /\ purged' = [purged EXCEPT ![f] = TRUE]
    /\ UNCHANGED <<content, persisted, session, lastScanned, active, reembedded,
                  scanReady, batchDone, scanHash>>

\* One batch group upserts its blocks of the file's current content. Fixed code
\* requires the file purge to have run first.
Upsert(f, g) ==
    /\ scanReady
    /\ ~batchDone[g]
    /\ (PurgeAll => purged[f])
    /\ store' = (store \union {[file |-> f, block |-> g, hash |-> scanHash[f]]})
    /\ batchDone' = [batchDone EXCEPT ![g] = TRUE]
    /\ UNCHANGED <<content, persisted, session, lastScanned, active, reembedded,
                  scanReady, purged, scanHash>>

\* Scan completion: every batch group is upserted, so the file hash is recorded.
\* FlushOnComplete pins the completion flush that a shutdown cannot lose.
RecordHash(f) ==
    /\ scanReady
    /\ \A g \in B : batchDone[g]
    /\ session' = [session EXCEPT ![f] = scanHash[f]]
    /\ lastScanned' = [lastScanned EXCEPT ![f] = scanHash[f]]
    /\ persisted' = IF FlushOnComplete THEN [persisted EXCEPT ![f] = scanHash[f]] ELSE persisted
    /\ scanReady' = FALSE
    /\ purged' = [purged EXCEPT ![f] = FALSE]
    /\ batchDone' = [b \in B |-> FALSE]
    /\ UNCHANGED <<content, store, active, reembedded, scanHash>>

Next == StartSession \/ Shutdown \/ DebounceSave \/ CacheFileLost
       \/ (\E h \in H : FileChange(h))
       \/ (\E f \in F : ScanStart(f)) \/ (\E f \in F : Purge(f))
       \/ (\E f \in F : \E g \in B : Upsert(f, g)) \/ (\E f \in F : RecordHash(f))

Spec == Init /\ [][Next]_vars

NoUnchangedReembed == ~reembedded
\* Outcome, not decision: once the last completed scan was of the current
\* content, the store keeps no point of another hash.
StalePointsPurged ==
    ~scanReady =>
    (\A p \in store : (lastScanned[p.file] = content[p.file]) => p.hash = content[p.file])
\* Once the last completed scan was of the current content, its batch groups are
\* all present. A purge that landed after an earlier upsert breaks this.
BlocksCoveredIdle ==
    ~scanReady =>
    (\A f \in F : (lastScanned[f] = content[f]) =>
        (\A g \in B : [file |-> f, block |-> g, hash |-> content[f]] \in store))
====
