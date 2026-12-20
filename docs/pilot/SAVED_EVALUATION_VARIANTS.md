# Linked saved evaluation variants

A variant is a new private evaluation. It records the id of another evaluation
owned by the same saving account; it never edits that original. This feature
builds on the saved calculation provenance introduced in PR529.

## API

`POST /api/v1/evaluate?save=true&variant_of=ID` accepts ordinary evaluation
inputs. The relation is established by the server, not a JSON body field.
Specialist and admin can save; even admins may link only their own private
original. Foreign and nonexistent originals return the same404. Anonymous401,
read-only roles403, invalid id or relation without explicit save422. Owner,
scope and relation fields in the request body are refused.

The source id is checked in the same transaction that writes the evaluation and
prediction log. PostgreSQL holds a key-share lock until commit, so a concurrent
delete cannot invalidate the checked source before the new row is inserted.
A failed transaction leaves neither a child nor its prediction log.

A successful201 includes `saved:true`, `evaluation_id`, and
`variant_of_evaluation_id`. The client does not announce a linked save unless
the server confirms the selected original. An ambiguous response is not retried
automatically: the user is told to inspect History because a commit may already
have happened. No server idempotency key is introduced by this feature.

## Interface and reports

Open an owned saved evaluation and choose **Create linked variant**. The form
copies its recorded base project inputs, country and category when known. A
missing country requires a choice; a missing category is labelled honestly.
Changing a preset, choosing **Save independently**, or changing session clears
the selected source. Calculating or saving uses current calculation settings;
this is not an exact replay of the original model or benchmarks. Other optional
macro parameters are not reconstructed from a legacy saved row.

When a saved v1 assessment used the macro formula, the card explains that
the project form copies only the base project fields. The form reminds the
specialist that the two scores are not directly comparable. Choosing **Save
independently** removes the link but retains this reminder because the form
still contains the copied fields. Choosing a preset clears both.

History shows project names, regions and the variant marker. A variant's saved
card links to a still-existing original. PDF uses the stored result/provenance,
including the historical original id; it does not recalculate either record.
The ordinary unlinked reuse-inputs action remains available.

From History, open the saved variant and choose **Compare with original**.
The page requests `GET /api/v1/history/{id}/comparison`. The server follows
the variant's current original link and checks access to each record before
returning either. The PDF endpoint adds `.pdf` to that path and checks both
records again. A missing original link or a failed read leaves the pair unavailable.
Opening the comparison never recalculates or saves an evaluation. **Save conclusion**
writes a separate note on the variant.

After **Save conclusion**, the editor waits for HTTP 200 and the submitted
text, or an explicit null for removal. If the reply is lost, incomplete or
different, the draft stays in the editor. Choose **Review saved conclusion**
to read what reached the server before making another change. The review
does not write anything.

The comparison and its PDF flag a change between a formula and a model,
different recorded models, or uncertainty about whether both estimates
used the same model. Even matching identities do not establish accuracy.
If the first complete reference change cannot fit on the page, the brief
shows a count and directs the reader to the full comparison.

The browser requests the PDF for the original ID, variant ID and saved
conclusion currently on screen. It sends a SHA-256 digest of those values
in `X-Sora-Comparison-Revision` over HTTPS or loopback. The server verifies
access to both records before checking the digest against the exact data used
for the PDF. A mismatch returns HTTP 409. Choose **Reload comparison** to
review the latest conclusion before downloading. The browser also refuses
an unconfirmed response. Direct authorized GET requests without the header
still return the current saved version.

In the downloaded brief, match each project name to the saved ID beside it.
Check the save time below each ID. Confirmed times are displayed in UTC to
the second. An older clock with no confirmed timezone is labelled **timezone
unknown**. An absent time is never replaced with the export date.
Long names wrap to two lines. An ellipsis indicates omitted text. Open the
corresponding saved record to check the full name.

The page shows changed project inputs, stored component scores and the origins
of both probabilities. Score changes require matching methodology and weights.
If two complete snapshots have different component weights, **Checks before
deciding** lists the original and variant weights even when the methodology
identifiers match. The two saved scores remain visible. Missing weights prevent
a comparison and are never filled from today's formula.

### Recorded calculation factors

For two matching project v1 assessments, **Checks before deciding** shows
changes to the duration multiplier and the three regional multipliers.
For example, a change from 1 to 0.9 concerns the multiplier applied to the
weighted score. It does not by itself establish the cause of the final score
difference. The duration in months stays in the input table. The comparison
reads known numeric factors from both snapshots and skips missing or
duplicated entries. The one-page brief directs readers to the saved comparison
when more checks remain.

### Reference changes

Choose **Review reference changes** in the decision summary to compare recorded
benchmarks separately from project inputs. For an indicator captured on both
sides, `evidence.reference_changes` lists the fields that differ between the
two saved snapshots. These can include series identifier, period, source,
value, unit and retrieval date. A series or period can change even when both
numbers and scores are equal. A difference alone cannot explain a score change.

**Benchmark country** compares the geography actually used for scoring whenever
both snapshots identify different benchmarks. The project country can stay the
same. The summary flags **Global Average** even when it applies to both records.
Each changed value carries its own recorded unit. The comparison never converts
units or infers the benchmark from the project's address.

A missing field is marked **Not recorded**. A missing snapshot does not support a
comparison against today's catalogue. If there are no recorded differences, the
table is hidden. The one-page PDF shows whole rows and directs readers to the
saved comparison if more rows remain. It reserves space for the saved conclusion.

## Schema and deletion

Migration `d7f2c8a9e431`, after `c6e4a91d2b70`, adds nullable indexed
`evaluations.source_evaluation_id` and a self-reference with `ON DELETE SET NULL`.
Existing records remain unlinked. Current navigation uses that nullable field;
the immutable provenance marker `variant_of.evaluation_id` retains the historical
id, exposed as `variant_of_evaluation_id` in API responses.

If an administrator deletes the original through the existing authorized path,
the child remains, the navigation pointer becomes null, and the card/report say
the original link is unavailable. A missing pointer alone is not proof that the
original record was deleted. This does not grant specialists permission
to delete records or administrators permission to derive someone else's project.

A downgrade removes the new pointer; it does not erase the existing provenance
JSON. After a downgrade/upgrade round trip the historical id survives, but the
nullable navigation pointer stays null even if the original still exists. The
application does not reconstruct that pointer from historical JSON; the
original remains independently accessible to its owner in History.
Application/schema compatibility still requires the matching migration.
Neither nullable relation nor a source id conveys scientific validation.

## Local verification

Use a disposable migrated PostgreSQL instance and `TEST_DATABASE_URL`.
`tests/test_saved_evaluation_variants.py` covers ownership, role/body controls,
atomicity, legacy rows, migration, deletion and a concurrent delete/commit.
The UI tests cover source selection, account clearing, keyboard saving, a fast
double click and ambiguous relation confirmations. Real browser scenario
`e2e/ownership/tests/07-variants.spec.ts` uses a real SPA/API and synthetic users,
then checks history, original immutability, PDF and foreign/anonymous refusals.
Final measured results belong to the validation artifact, not an assumption
that every developer machine has a PostgreSQL server or all model artifacts.
No production deployment, real-user pilot, model training or scientific claim
is part of these local checks.

`tests/test_saved_reference_differences.py` changes the reference catalogue between
saves and before reading, and checks PDF layout with long codes. Browser scenario
`e2e/ownership/tests/08-reference-changes.spec.ts` compares the original and variant
values with both viewport sizes and the actual downloaded brief.
