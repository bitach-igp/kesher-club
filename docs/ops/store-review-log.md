# Store review log

One row for every message a store sends us about a build: App Review (Apple) and Play review (Google).
Rollout plan 4.3. Format checked by `tools/store-review-log.test.mjs`.

## Rules

1. One row per message from a store, added the same day it arrives. Approvals and questions get a row too.
2. A rejection becomes a card or a review-notes change, and its row names it in Fix: a card id `T-NNNN`,
   `notes` for a change to the review notes (`docs/setup/store-review-notes.md`, T-1265), or `none`
   (never `none` on a `rejected` row).
3. Nothing a store sends is pasted whole: a message can carry a reviewer's name or contact details. Write one
   line in our own words under "What they said", and never a reviewer's personal details.
4. Appeals and calls with Apple are H's. Answering a store is H's. Each still gets a row when it happens.
5. Columns: Date `YYYY-MM-DD`; Store `apple` or `google`; Build as version and build number, like `0.1.0 (3)`;
   Outcome `rejected`, `approved`, `question` or `appeal`; Guideline or policy cited, as the store wrote it;
   What they said (one line, our paraphrase); Fix; Resubmitted (a date, or blank); Owner.
6. Newest row last. Rows are added, not edited; a later message is a new row.

Example row (the format test ignores any row marked `(example)`):

| Date | Store | Build | Outcome | Guideline or policy cited | What they said | Fix | Resubmitted | Owner |
|---|---|---|---|---|---|---|---|---|
| 2026-01-01 | apple | 0.1.0 (1) | rejected | 2.1 App Completeness (example) | They could not sign in with the demo details (example) | notes | 2026-01-02 | H |

## Log

| Date | Store | Build | Outcome | Guideline or policy cited | What they said | Fix | Resubmitted | Owner |
|---|---|---|---|---|---|---|---|---|
