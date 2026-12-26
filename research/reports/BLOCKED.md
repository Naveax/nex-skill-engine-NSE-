# Blockers and not-run tests

| Item | Status | Evidence / action |
|---|---|---|
| Direct Git HTTPS clone | BLOCKED | certificate validation failure; GitHub connector used; no verification bypass |
| Codeberg API | BLOCKED | HTTP 429, stop rather than bypass |
| SourceHut search | BLOCKED | web search robots restriction; public API/index alternative needs authorized access |
| Bitbucket global repository search | BLOCKED | attempted endpoint HTTP 404; no claim of nonexistence |
| Gitee English query | INCONCLUSIVE | successful API returned zero; Chinese web search discovered candidate sources; further search needed |
| Global saturation | NOT_RUN | bounded query pages and incomplete reference traversal; candidate relevance not fully judged |
| Full corpora | NOT_RUN | no mass archive download; license, disk, internet bandwidth and user approval gates |
| Corpus union/executable fraction | NOT_RUN | content sample only, semantic dedup and sandbox tests pending |
| Source reviews | PARTIAL | L2/L3 evidence defined conservatively; broad L1 metadata not complete POC |
| Real costs/API tokens | NOT_RUN | no approved metered experiments or invoices; 0.30 USD/day is target only |
| Live Tokonom/physical 2-PC | NOT_RUN | historical delivery docs report not run; snapshot incomplete for suite rerun |
| Independent production QA | NOT_RUN | no production system built |
| Security scanner runtime efficacy | NOT_RUN | source/design and research analysis only; no untrusted skills run |
| Production integration/license clearance | BLOCKED | individual donor obligations and rights differ; no blind import |

Detailed source/platform blockers in discovery/ and benchmark matrices. Do not interpret a blocked query as evidence no project exists.
