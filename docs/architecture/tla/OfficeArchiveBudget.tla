---- MODULE OfficeArchiveBudget ----
\* Source: checkOfficeArchive reads raw ZIP entries and their expanded chunks.
\* Sink: extractTextFromDOCX and extractTextFromXLSX call document parsers.
\* Failure: duplicate names hide entries, a second directory parser misses
\* records, valid entries are rejected, or shared data inflates twice.
\* Invariants: over-count archives reject; valid archives pass; parser agrees;
\* repeated compressed work stays within the source byte budget.
\* Prior expectation: unique-name counting and per-entry caps fail fault models.
\* Cost: safe config 34 states passes. Seven fault configs fail at 35,
\* 18, 31, 35, 35, 21, and 35 states. Real ZIP tests replay count faults.
\* Findings: #3012 Claude and CodeRabbit reviews, zero covered, eight added,
\* zero gaps.
\* Limit: names, sizes, and parser agreement are oracles. Parser memory,
\* input read size, and runtime timing are not modeled.
EXTENDS Naturals
CONSTANTS CountRawEntries, TotalBudgetOnly, SameParser, CountCompressedWork, CountOuterOnly, WalkLikeParser, SelectLikeParser
VARIABLES scenario, index, counted, expanded, compressed, decision, parserExtra
vars == <<scenario, index, counted, expanded, compressed, decision, parserExtra>>

EntryCount(s) == IF s \in {"duplicates", "pastEnd", "zip64Mismatch"} THEN 3 ELSE IF s \in {"overlap", "cumulative"} THEN 2 ELSE IF s = "empty" THEN 0 ELSE 1
EntrySize(s, i) == IF s \in {"large", "cumulative"} THEN 3 ELSE IF s = "bomb" THEN 5 ELSE 1
CompressedSize(s, i) == IF s = "overlap" THEN 3 ELSE 0
IsDuplicate(s, i) == s = "duplicates" /\ i = 1

Init == /\ scenario \in {"duplicates", "pastEnd", "zip64Mismatch", "large", "small", "empty", "nested", "cumulative", "bomb", "parserMismatch", "overlap"}
        /\ index = 0 /\ counted = 0 /\ expanded = 0 /\ compressed = 0
        /\ decision = "pending"
        /\ parserExtra = ((scenario = "parserMismatch" /\ ~SameParser) \/ (scenario = "pastEnd" /\ ~WalkLikeParser) \/ (scenario = "zip64Mismatch" /\ ~SelectLikeParser))
ReadEntry == /\ decision = "pending" /\ index < EntryCount(scenario)
             /\ index' = index + 1
             /\ counted' = counted + IF ((scenario = "pastEnd" /\ ~WalkLikeParser) \/ (scenario = "zip64Mismatch" /\ ~SelectLikeParser)) /\ index > 0 THEN 0
                                      ELSE IF scenario = "nested" /\ ~CountOuterOnly THEN 3
                                      ELSE IF CountRawEntries \/ ~IsDuplicate(scenario, index) THEN 1 ELSE 0
             /\ expanded' = expanded + EntrySize(scenario, index)
             /\ compressed' = compressed + IF CountCompressedWork THEN CompressedSize(scenario, index) ELSE 0
             /\ decision' = IF counted' > 2 \/ expanded' > 4 \/ compressed' > 4
                              \/ (~TotalBudgetOnly /\ EntrySize(scenario, index) > 2)
                            THEN "reject" ELSE "pending"
          /\ UNCHANGED <<scenario, parserExtra>>
Finish == /\ decision = "pending" /\ index = EntryCount(scenario)
          /\ decision' = "accept"
          /\ UNCHANGED <<scenario, index, counted, expanded, compressed, parserExtra>>
Next == ReadEntry \/ Finish
Spec == Init /\ [][Next]_vars
TypeOK == /\ scenario \in {"duplicates", "pastEnd", "zip64Mismatch", "large", "small", "empty", "nested", "cumulative", "bomb", "parserMismatch", "overlap"}
          /\ index \in 0..3 /\ counted \in 0..3 /\ expanded \in 0..6 /\ compressed \in 0..6
          /\ decision \in {"pending", "reject", "accept"}
          /\ parserExtra \in BOOLEAN
RawCountRespected == (decision = "accept") => scenario # "duplicates"
ValidAccepted == (decision # "pending" /\ scenario \in {"large", "small", "empty", "nested"}) => decision = "accept"
BombRejected == (decision # "pending" /\ scenario = "bomb") => decision = "reject"
CumulativeRejected == (decision # "pending" /\ scenario = "cumulative") => decision = "reject"
NoUncheckedParserEntry == decision = "accept" => ~parserExtra
NoRepeatedInflate == (decision = "accept") => scenario # "overlap"
====
