-- T-1205 revoke PUBLIC EXECUTE on org's functions, constitution art. 3 and 9 (REQ-LED-002)
-- PostgreSQL gave PUBLIC EXECUTE on these when they were created; the ledger revoke migration altered the default privileges, so functions created from
-- now on start without it, and this revokes it from the two org created before.
-- Explicit grant list (the whole list, also in the ledger revoke migration): org.balance_band(bigint) to club_app, restated here (first granted in
-- 0001_init.sql) so the list is complete in one place. org.staff_idp_link_unlink_once() is a trigger function and needs no grant; club_jit
-- and club_readonly get no function. No table touched.
revoke execute on function org.balance_band(bigint), org.staff_idp_link_unlink_once() from public;
grant execute on function org.balance_band(bigint) to club_app;
