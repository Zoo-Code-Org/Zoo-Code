---- MODULE EvalWorkflowMC ----
\* One run covers trigger, approval, checkout changes, and result publication.
EXTENDS EvalWorkflow
Enabled == TRUE
Disabled == FALSE
MCInputs == [event : {"workflow_dispatch", "pull_request", "push"},
             ref : {"main", "tag", "other"},
             protected : BOOLEAN,
             review : {"head", "earlier", "none"},
             approved : BOOLEAN,
             startMatches : BOOLEAN,
             clean : BOOLEAN,
             endMatches : BOOLEAN,
             healthy : BOOLEAN,
             payload : {"complete", "missing", "wrongCommit", "wrongSide", "wrongSuite",
                        "missingKeys", "duplicateKeys", "unknownOutcome", "invalidMetrics", "mismatchedOutcome"}]
====
