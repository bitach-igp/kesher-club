-- T-1125 ops.workflow_marker purge of expired SSO markers (REQ-AUTH-008)
-- The owner decided option (1): a narrow delete like T-0787 (0034).
-- The SSO start, callback and exchange write one row per step (sso_state, sso_state_used, sso_code, sso_code_attempt, sso_code_used, sso_code_released,
-- sso_link_start) and nothing removed them, so the public start grew the table without bound. The guard now also lets these seven kinds go, and only
-- once the row is older than 70 minutes: the longest life of any SSO row is the 10-minute sign-in state (a code lives 60 s, a link-start window 10
-- minutes), a used, attempt or released marker is written after the state or code it belongs to, so its created_at is never earlier than theirs, and the
-- 60 minutes on top are the safety margin. A used marker therefore outlives its code or state by at least an hour, so a purged marker can never let a
-- still-valid code be redeemed again, and a purged state or code is simply unknown. The age test is the database clock (now()), not the caller's.
-- Every other kind stays write-once: the credit, lost-key, payee and purpose markers are still refused with the T-0787 message, and a failed-owner
-- marker (`subaccount_owner:%`) is still deletable at any age. No new grant: club_app already has delete (0034); no update, no truncate.
-- Superuser clean-up in tests and desktop steps still uses `set local session_replication_role = replica`. The messages name no kind, subject or value.
create or replace function ops.workflow_marker_delete_guard() returns trigger language plpgsql security invoker set search_path = pg_catalog as $$
begin
  if left(old.kind, 17) = 'subaccount_owner:' then
    return old;
  end if;
  if old.kind in ('sso_state', 'sso_state_used', 'sso_code', 'sso_code_attempt', 'sso_code_used', 'sso_code_released', 'sso_link_start') then
    if old.created_at < now() - interval '70 minutes' then
      return old;
    end if;
    raise exception 'ops.workflow_marker: an SSO marker may be deleted only after it expired';
  end if;
  raise exception 'ops.workflow_marker: only a failed-owner marker may be deleted';
end $$;
