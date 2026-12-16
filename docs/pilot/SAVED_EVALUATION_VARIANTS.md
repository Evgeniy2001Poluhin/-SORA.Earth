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

History shows project names, regions and the variant marker. A variant's saved
card links to a still-existing original. PDF uses the stored result/provenance,
including the historical original id; it does not recalculate either record.
The ordinary unlinked reuse-inputs action remains available.

From History, open the saved variant and choose **Compare with original**.
The comparison reads the saved variant, then follows its current original link
through the same authorized detail API. The page shows changed recorded inputs,
the stored component scores, and the origins of the stored probabilities.
Score changes are shown when both records carry the same methodology and weights.
The page issues no evaluation or save requests. A missing original link or a
failed read leaves the pair unavailable.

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
