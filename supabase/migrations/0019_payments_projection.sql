-- 0019_payments_projection: the `payments` table is a read-only projection for the watcher.
-- The watcher keeps the Journal. Old rows are never deleted.

revoke insert, update on payments from automations_watcher;

drop policy if exists watcher_insert on payments;
drop policy if exists watcher_update on payments;