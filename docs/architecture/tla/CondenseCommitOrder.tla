---- MODULE CondenseCommitOrder ----
\* Models the order between the summarization request and the history commit in
\* src/core/task/Task.ts. Source: condenseContextWithActiveApi reads the history,
\* snapshots apiHistoryRevision, and runs the seconds-long summarizeConversation call.
\* Sink: the commit replaces the history with overwriteApiConversationHistoryDurable.
\* Every history mutation (addToApiConversationHistory, overwriteApiConversationHistory,
\* startTask reset) bumps apiHistoryRevision.
\* Failure (PR 2340 review, thread 4756204775): the user rewinds a turn while the
\* summarization request runs. The commit writes the pre-rewind snapshot and
\* resurrects the deleted turns.
\* Invariant DeletedStaysDeleted: an id the user deleted with a rewind never
\* re-enters the history.
\* Modes: Fixed is the code with the revision guard (discard the stale summary).
\* Unfixed is the code before the guard (commit always writes). Unfixed is also the
\* sabotage check for the invariant.
\* Model notes: a history is a sequence of unique ids, oldest first. Id 0 is the
\* summary token; summarizeConversation appends it. The summarize oracle returns the
\* snapshot captured at BeginSummarize. apiHistoryRevision is rev. The guard makes
\* the commit safe because rev changes exactly when the history changes.
\* Not modeled: token counts, the summary text, the durable write failure path, and
\* the in-progress cue. They do not change the commit order.
\* Expected before the run: Fixed holds the invariant. Unfixed violates
\* DeletedStaysDeleted with the trace Prompt, BeginSummarize, Rewind, Commit.
\* Cost: each run takes under 5 seconds.
\* Result: CondenseCommitOrder.cfg (Fixed) holds with 336 distinct states.
\* CondenseCommitOrder.Unfixed.cfg fails with 17 distinct states. The first run
\* used MaxMsgs 4, MaxIds 3 and no rev bound: the revision grew with every
\* action and blew the state space past 40 million states. MaxRev bounds it.
\* Replay: the counterexample is Prompt, BeginSummarize, Rewind, Commit: the
\* commit writes the captured snapshot and the deleted turn 2 returns. The real
\* code replays this order in the Task.spec.ts stale-summary regression test.
\* Findings: added 1 (PR 2340 thread 4756204775: the stale commit resurrects a
\* rewound turn; the guard and this spec came from that finding).

EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS Mode, MaxMsgs, MaxIds, MaxRev

\* Ids 1..MaxIds are user turns. Id 0 is the summary token the oracle appends.
MsgId == 0..MaxIds

VARIABLES msgs, rev, busy, capMsgs, capRev, nextId, gone

vars == <<msgs, rev, busy, capMsgs, capRev, nextId, gone>>

\* The user turns in a history. Id 0 is the summary marker: a rewind that drops a
\* summary, then a later condense that adds a new one, must not look like a resurrection.
IdSet(s) == {s[x] : x \in {i \in DOMAIN s : s[i] # 0}}

\* A talk turn appends one message and bumps the revision.
Prompt ==
    /\ nextId <= MaxIds
    /\ Len(msgs) < MaxMsgs
    /\ rev < MaxRev
    /\ msgs' = Append(msgs, nextId)
    /\ nextId' = nextId + 1
    /\ rev' = rev + 1
    /\ UNCHANGED <<busy, capMsgs, capRev, gone>>

\* The user deletes the newest turns. The deleted ids join gone, and the
\* revision bumps. The summary token at the tail is removed with them.
Rewind ==
    /\ Len(msgs) > 1
    /\ rev < MaxRev
    /\ \E k \in 1..(Len(msgs) - 1) :
        /\ msgs' = SubSeq(msgs, 1, k)
        /\ gone' = gone \cup IdSet(SubSeq(msgs, k + 1, Len(msgs)))
    /\ rev' = rev + 1
    /\ UNCHANGED <<busy, capMsgs, capRev, nextId>>

\* The summarize call begins: capture the history and the revision. The oracle
\* result is the captured snapshot plus the summary token.
BeginSummarize ==
    /\ ~busy
    /\ capMsgs' = msgs
    /\ capRev' = rev
    /\ busy' = TRUE
    /\ UNCHANGED <<msgs, rev, nextId, gone>>

\* The commit. Fixed discards the result when the revision moved during the
\* request. Unfixed always writes the captured snapshot.
Commit ==
    /\ busy
    /\ busy' = FALSE
    /\ IF Mode = "Fixed" /\ capRev # rev
         THEN UNCHANGED <<msgs, rev, capMsgs, capRev, nextId, gone>>
         ELSE /\ msgs' = Append(capMsgs, 0)
              /\ UNCHANGED <<rev, capMsgs, capRev, nextId, gone>>

Init ==
    /\ msgs = <<1>>
    /\ rev = 1
    /\ busy = FALSE
    /\ capMsgs = <<>>
    /\ capRev = 0
    /\ nextId = 2
    /\ gone = {}

Next == \/ Prompt \/ Rewind \/ BeginSummarize \/ Commit

Spec == Init /\ [][Next]_vars

\* Keep the state space finite: bound the history length and the revision count.
Bounded == /\ Len(msgs) <= MaxMsgs
           /\ rev <= MaxRev

TypeOK ==
    /\ msgs \in Seq(MsgId)
    /\ rev \in Nat
    /\ busy \in BOOLEAN
    /\ capMsgs \in Seq(MsgId)
    /\ capRev \in Nat
    /\ nextId \in 2..(MaxIds + 1)
    /\ gone \subseteq MsgId

\* The opposite of the failure: a turn deleted by a rewind never returns.
DeletedStaysDeleted == IdSet(msgs) \cap gone = {}

====
