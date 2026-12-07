-- T-1205 revoke PUBLIC EXECUTE on functions by default, constitution art. 3 and 9 (REQ-LED-002)
-- PostgreSQL gives PUBLIC EXECUTE on every new function, and db/roles.sql revoked PUBLIC's defaults on tables only, so every function a
-- migration created was callable by any role. This migration closes that in two ways:
--   1. Default privileges, global form (a schema-level default cannot remove the global PUBLIC default), for both owners a migration
--      can run as: club_migrator (production, db/prepare.mjs; db/roles.sql says the same for fresh databases) and the migrating role
--      itself (CI's postgres job migrates as the superuser). Ledger is first in SCHEMA_ORDER, so this runs before any later schema's
--      functions are created.
--   2. The existing functions of this directory lose PUBLIC EXECUTE. org's own are revoked in org/0015 (org migrates after ledger).
-- Explicit grant list (the whole list, restated in org/0015): org.balance_band(bigint) to club_app. Nothing else: trigger functions fire
-- without the caller's EXECUTE (it is checked at create trigger, for the owner), and club_jit and club_readonly get no function.
-- No table touched.
alter default privileges for role club_migrator revoke execute on functions from public;
alter default privileges revoke execute on functions from public;
revoke execute on function ledger.assert_balanced(), ops.workflow_marker_delete_guard(), ops.request_link_guard() from public;
