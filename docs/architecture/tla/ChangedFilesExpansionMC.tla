---- MODULE ChangedFilesExpansionMC ----
EXTENDS ChangedFilesExpansion
KeepRow == TRUE
OnlyOnOpen == FALSE
MatchVisit(current, reply) == current = reply
Evict == TRUE
CollapseRow == FALSE
ReadAgain == TRUE
IgnoreVisit(current, reply) == TRUE
RejectEveryReply(current, reply) == FALSE
KeepInvalid == FALSE
ReadOlderEdit(older) == older
ReadCurrentEdit(older) == TRUE
====
