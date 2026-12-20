---- MODULE ChangedFilesExpansionMC ----
EXTENDS ChangedFilesExpansion
CollapseRow == FALSE
ReadAgain == TRUE
IgnoreVisit(current, reply) == TRUE
RejectEveryReply(current, reply) == FALSE
====
