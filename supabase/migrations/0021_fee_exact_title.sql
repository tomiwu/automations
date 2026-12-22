-- 0021_fee_exact_title: a fee can require the exact transfer title (issue #313).
-- Some organizers match the payment by the exact title. With exact_title = true,
-- payments-watch keeps the title complete in the ZBP QR and adds MM/YYYY only if it fits in 32 characters.
-- Default false: the QR title keeps the old behavior (the month always stays, the head is cut).
-- The migration only adds a column with a default. It does not change or delete a row.
-- The watcher reads fees already (select on the table), so no new grant is needed.
-- The migration can run more than once.

alter table fees add column if not exists exact_title boolean not null default false;
