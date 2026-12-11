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
\* CR-2881-3 (PR 2881 round 2): scan completion and hash settlement are separate
\* events. The file metadata dispatch is an oracle (MetadataArrive) that may
\* interleave anywhere or never fire in a scan; settlement must not read it.
\* SettleOnMetadata pins the old code (settlement waits for the metadata, a
\* full last batch never dispatches it, the scan completes unrecorded via
\* SkipSettle); FALSE pins the fixed code (settlement at scan end reads the
\* scanned hashes, not the metadata). Invariant: SettledOnBatches.
\* CR-2881-4 (PR 2881 round 4, thread PRRT_kwDOSK-bwM7A0xkr): a purge whose
\* delete request fails must end the scan pass unrecorded, so the file stays a
\* cache miss and the next scan retries the purge. PurgeFailVisible FALSE pins
\* the old code (the store client swallowed delete failures, the pass continued
\* and recorded the hash); TRUE pins the fixed code (the failure propagates, the
\* pass aborts unrecorded). Invariant: NoSettleOnPurgeFail.
\* CR-2881-5 (PR 2881 round 4, thread PRRT_kwDOSK-bwM7A0xkf): SettledOnBatches
\* now compares the session with the hash the completed scan ran on
\* (lastScanned), not with the current content, so a later file change cannot
\* hide an unrecorded scan.
\* Issue 2401: restart of an indexed workspace re-indexes and fills local disk.
\* Result (PR 2881 round 4): base passes (188 states). NoFlush fails
\* NoUnchangedReembed (160 states); StaleKeep fails StalePointsPurged (785
\* states); PurgeLate fails BlocksCoveredIdle (173 states); MetaLate fails
\* SettledOnBatches (90 states); PurgeSwallow fails NoSettleOnPurgeFail (113
\* states). Each sabotage fails its named invariant only.
\* Result (PR 2881 round 3): base passed (140 states). NoFlush failed
\* NoUnchangedReembed (127 states); StaleKeep failed StalePointsPurged (473
\* states); PurgeLate failed BlocksCoveredIdle (122 states); MetaLate failed
\* SettledOnBatches (71 states).
\* Ratchet counts: covered 0, added 7 (CR-2881-1 outcome invariant, CR-2881-2
\* batch split + purge placement, BlocksCoveredIdle, CR-2881-3 metadata oracle
\* + SettledOnBatches, CR-2881-4 purge-failure propagation NoSettleOnPurgeFail
\* + PurgeSwallow cfg [thread PRRT_kwDOSK-bwM7A0xkr], CR-2881-5 SettledOnBatches
\* strengthened to the completed scan hash [thread PRRT_kwDOSK-bwM7A0xkf]),
\* gap 1 (CR thread PRRT_kwDOSK-bwM7A0xkk asks a stronger test assertion; the
\* spec cannot express test-side assertions, the spec tests pin the behavior).
EXTENDS Naturals
CONSTANTS FlushOnComplete, PurgeAll, AllowCacheLoss, SettleOnMetadata,
          PurgeFailVisible
VARIABLES content, persisted, session, store, lastScanned, active, reembedded,
          scanReady, purged, batchDone, scanHash, metadataReady, purgeFailed
vars == <<content, persisted, session, store, lastScanned, active, reembedded,
          scanReady, purged, batchDone, scanHash, metadataReady, purgeFailed>>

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
          /\ metadataReady \in [F -> BOOLEAN]
          /\ purgeFailed \in [F -> BOOLEAN]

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
        /\ metadataReady = [f \in F |-> FALSE]
        /\ purgeFailed = [f \in F |-> FALSE]

StartSession == /\ active = FALSE
                /\ active' = TRUE
                /\ session' = persisted
                /\ scanReady' = FALSE
                /\ purged' = [f \in F |-> FALSE]
                /\ batchDone' = [b \in B |-> FALSE]
                /\ metadataReady' = [f \in F |-> FALSE]
                /\ purgeFailed' = [f \in F |-> FALSE]
                /\ UNCHANGED <<content, persisted, store, lastScanned, reembedded, scanHash>>

\* Out of scope: a shutdown between the purge and the final batch leaves a
\* partial group while the older recorded hash hides it; the model does not
\* claim coverage across that window, so Shutdown is an idle-time action.
Shutdown == /\ active = TRUE
            /\ ~scanReady
            /\ active' = FALSE
            /\ UNCHANGED <<content, persisted, session, store, lastScanned, reembedded,
                          scanReady, purged, batchDone, scanHash, metadataReady, purgeFailed>>

DebounceSave == /\ active = TRUE
                /\ persisted' = session
                /\ UNCHANGED <<content, session, store, lastScanned, active, reembedded,
                              scanReady, purged, batchDone, scanHash, metadataReady, purgeFailed>>

CacheFileLost == /\ AllowCacheLoss
                 /\ persisted' = [f \in F |-> None]
                 /\ UNCHANGED <<content, session, store, lastScanned, active, reembedded,
                               scanReady, purged, batchDone, scanHash, metadataReady, purgeFailed>>

FileChange(h) == /\ content' = [content EXCEPT !["f1"] = h]
                 /\ UNCHANGED <<persisted, session, store, lastScanned, active, reembedded,
                               scanReady, purged, batchDone, scanHash, metadataReady, purgeFailed>>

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
    /\ metadataReady' = [metadataReady EXCEPT ![f] = FALSE]
    /\ purgeFailed' = [purgeFailed EXCEPT ![f] = FALSE]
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
                  scanReady, batchDone, scanHash, metadataReady, purgeFailed>>

\* The file-wide delete request fails. Fixed code (PurgeFailVisible): the
\* failure propagates and the pass aborts unrecorded, so the file stays a
\* cache miss and the next scan retries the purge.
AbortOnPurgeFail(f) ==
    /\ scanReady
    /\ ~purged[f]
    /\ purgeFailed' = [purgeFailed EXCEPT ![f] = TRUE]
    /\ scanReady' = FALSE
    /\ purged' = [purged EXCEPT ![f] = FALSE]
    /\ batchDone' = [b \in B |-> FALSE]
    /\ metadataReady' = [metadataReady EXCEPT ![f] = FALSE]
    /\ UNCHANGED <<content, persisted, session, store, lastScanned, active,
                  reembedded, scanHash>>

\* Old code: the store client swallowed the delete failure, the purge call
\* returned normally, and the pass continued over points that were never
\* purged. The store is unchanged: a failed delete removed nothing.
SwallowPurgeFail(f) ==
    /\ scanReady
    /\ ~purged[f]
    /\ purgeFailed' = [purgeFailed EXCEPT ![f] = TRUE]
    /\ purged' = [purged EXCEPT ![f] = TRUE]
    /\ UNCHANGED <<content, persisted, session, store, lastScanned, active,
                  reembedded, scanReady, batchDone, scanHash, metadataReady>>

PurgeFail(f) ==
    IF PurgeFailVisible THEN AbortOnPurgeFail(f) ELSE SwallowPurgeFail(f)

\* One batch group upserts its blocks of the file's current content. Fixed code
\* requires the file purge to have run first.
Upsert(f, g) ==
    /\ scanReady
    /\ ~batchDone[g]
    /\ (PurgeAll => purged[f])
    /\ store' = (store \union {[file |-> f, block |-> g, hash |-> scanHash[f]]})
    /\ batchDone' = [batchDone EXCEPT ![g] = TRUE]
    /\ UNCHANGED <<content, persisted, session, lastScanned, active, reembedded,
                  scanReady, purged, scanHash, metadataReady, purgeFailed>>

\* Oracle: the file metadata dispatch is a separate async event. It may fire
\* at any point of a scan, or never fire when a full last batch leaves no
\* leftover dispatch to carry it.
MetadataArrive(f) ==
    /\ scanReady
    /\ ~metadataReady[f]
    /\ metadataReady' = [metadataReady EXCEPT ![f] = TRUE]
    /\ UNCHANGED <<content, persisted, session, store, lastScanned, active,
                  reembedded, scanReady, purged, batchDone, scanHash, purgeFailed>>

\* Scan completion: every batch group is upserted, so the file hash is
\* recorded. The metadata dispatch is not part of the condition: fixed code
\* records the scanned hashes at scan end. FlushOnComplete pins the
\* completion flush that a shutdown cannot lose.
RecordHash(f) ==
    /\ scanReady
    /\ \A g \in B : batchDone[g]
    /\ (SettleOnMetadata => metadataReady[f])
    /\ session' = [session EXCEPT ![f] = scanHash[f]]
    /\ lastScanned' = [lastScanned EXCEPT ![f] = scanHash[f]]
    /\ persisted' = IF FlushOnComplete THEN [persisted EXCEPT ![f] = scanHash[f]] ELSE persisted
    /\ scanReady' = FALSE
    /\ purged' = [purged EXCEPT ![f] = FALSE]
    /\ batchDone' = [b \in B |-> FALSE]
    /\ metadataReady' = [metadataReady EXCEPT ![f] = FALSE]
    /\ UNCHANGED <<content, store, active, reembedded, scanHash, purgeFailed>>

\* Old code only: the scan returns successfully with every batch group
\* upserted while the metadata never dispatched, so no hash is recorded. The
\* store holds the file's points, so the next scan of the unchanged file
\* re-embeds them. Fixed code (SettleOnMetadata FALSE) cannot take this step.
SkipSettle(f) ==
    /\ SettleOnMetadata
    /\ scanReady
    /\ \A g \in B : batchDone[g]
    /\ ~metadataReady[f]
    /\ lastScanned' = [lastScanned EXCEPT ![f] = scanHash[f]]
    /\ scanReady' = FALSE
    /\ purged' = [purged EXCEPT ![f] = FALSE]
    /\ batchDone' = [b \in B |-> FALSE]
    /\ metadataReady' = [metadataReady EXCEPT ![f] = FALSE]
    /\ UNCHANGED <<content, persisted, session, store, active, reembedded, scanHash,
                  purgeFailed>>

Next == StartSession \/ Shutdown \/ DebounceSave \/ CacheFileLost
       \/ (\E h \in H : FileChange(h))
       \/ (\E f \in F : ScanStart(f)) \/ (\E f \in F : Purge(f))
       \/ (\E f \in F : \E g \in B : Upsert(f, g)) \/ (\E f \in F : RecordHash(f))
       \/ (\E f \in F : PurgeFail(f))
       \/ (\E f \in F : MetadataArrive(f)) \/ (\E f \in F : SkipSettle(f))

Spec == Init /\ [][Next]_vars

NoUnchangedReembed == ~reembedded
\* CR-2881-3: a completed scan settles the session hash; settlement never
\* waits for the metadata dispatch. CR-2881-5 (PR 2881 thread
\* PRRT_kwDOSK-bwM7A0xkf): the session is checked against the hash the
\* completed scan ran on (lastScanned), not against the current content, so a
\* later file change cannot hide an unrecorded scan. The None guard excludes
\* the initial state. The flush escape keeps the NoFlush loss (a restart
\* before the debounced save) out of scope; NoUnchangedReembed covers it.
SettledOnBatches ==
    \A f \in F : lastScanned[f] /= None =>
        (session[f] = lastScanned[f] \/ ~FlushOnComplete)
\* CR-2881-4 (PR 2881 thread PRRT_kwDOSK-bwM7A0xkr): a pass whose purge failed
\* never settles the scanned hash. The file stays a cache miss until a scan
\* repeats the purge.
NoSettleOnPurgeFail ==
    \A f \in F : purgeFailed[f] =>
        ~(session[f] = scanHash[f] /\ lastScanned[f] = scanHash[f])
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
