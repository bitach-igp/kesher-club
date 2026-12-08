-- T-1261 erase a closed member's contact data (REQ-WAL-005, REQ-AUTH-005)
-- Closing an account erases what identifies the member, in one call: the sealed phone and its blind index, the display name, the
-- funding details, the recipient profile, the passkeys (with member-chosen device names) and the devices (push tokens); the member's
-- sessions are revoked. club_app gets NO table-level DELETE: the only way to remove these rows is identity.erase_closed_party, which
-- refuses unless the account is `closed` and does nothing a second time. The function is SECURITY DEFINER and owned by the migrating
-- role (club_migrator, which owns the tables), with a pinned search_path; EXECUTE goes to club_app only.
-- Kept on purpose (owner and counsel questions, T-1261): every ledger.* row, ops.transfer and the audit chain; identity.kyc_session and
-- the qualification rows (T-1219); identity.recipient_profile_history (insert-only by design, T-1102); identity.otp_session and
-- identity.otp_start (no party id, expire within minutes); ops.recipient_invite; notify.preference and identity.member_preference.
-- The caller computes both replacement values with the PII cipher: `tombstone_index` is HMAC('erased:{party}') under the blind-index key
-- (it can match no phone, so the unique not-null column stays valid and the same phone can sign up again as a new party) and
-- `empty_phone` is the sealing of an empty value.
-- New nullable column with no default: no table rewrite, nothing to validate.
alter table identity.user_account add column erased_at timestamptz;

create function identity.erase_closed_party(party uuid, tombstone_index bytea, empty_phone bytea)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, identity
as $$
declare
  current_status identity.user_status;
  already_erased timestamptz;
begin
  select u.status, u.erased_at into current_status, already_erased
    from identity.user_account u where u.party_id = party for update;
  if not found then
    raise exception 'erase_closed_party: no such account' using errcode = 'P0001';
  end if;
  if current_status <> 'closed' then
    raise exception 'erase_closed_party: the account is not closed' using errcode = 'P0001';
  end if;
  if already_erased is not null then
    return false;
  end if;
  update identity.user_account set phone_index = tombstone_index, phone_sealed = empty_phone, erased_at = pg_catalog.clock_timestamp() where party_id = party;
  delete from identity.member_display_name where party_id = party;
  delete from identity.member_funding_details where party_id = party;
  delete from identity.recipient_profile where party_id = party;
  delete from identity.passkey where party_id = party;
  delete from identity.device where party_id = party;
  update identity.session set revoked_at = pg_catalog.clock_timestamp(), revoked_reason = 'account_erased' where party_id = party and revoked_at is null;
  return true;
end;
$$;

revoke all on function identity.erase_closed_party(uuid, bytea, bytea) from public;
grant execute on function identity.erase_closed_party(uuid, bytea, bytea) to club_app;
