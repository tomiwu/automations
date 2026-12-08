-- 0018_fee_payer_id: the agreement or payer ID of a fee (issue #298).
-- payments-watch puts it at the start of the ZBP QR title: <ID> <child first name> <MM/YYYY>.
-- The column is optional. Without it the QR title uses the fee title and the month.
-- The migration only adds a nullable column. It does not change or delete a row.
-- The watcher reads fees already (select on the table), so no new grant is needed.
-- The migration can run more than once.

alter table fees add column if not exists payer_id text check (payer_id is null or char_length(payer_id) between 1 and 32);
