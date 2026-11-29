-- ============================================================================
-- STAFF GROUP SEED: seed_staff_group(profile id)
-- ============================================================================
-- Adds one function, nothing else changes: run this file once on the database
-- (by hand, SQL editor or service role). Additive and safe to re-run. The same
-- function is in db/functions.sql; running either one is enough.
-- Then, for each user who should get it:
--   select seed_staff_group('<profiles.id>');
-- See docs/MULTI_TENANT_PLAN.md, section 6.

-- ---------------------------------------------------------------------------
-- seed_staff_group(profile id): seed data for one user. Makes sure the user's
-- organization has a group named "Staff" (the same group as the default Staff
-- group: names match ignoring case, one per organization), puts the user in it,
-- and gives the group users.manage. Returns the group id.
-- p_profile_id is profiles.id; the membership row uses that profile's user_id
-- (what has_permission() matches) and the profile's own org_id, so the group
-- is always in the user's organization.
-- Safe to repeat: an existing group, membership or grant is left alone and
-- nothing is duplicated; no other permission or member of the group is touched.
-- Provisioning only (service role / SQL editor), like seed_default_groups.
-- Never callable by app users: it hands out users.manage.
-- ---------------------------------------------------------------------------
create or replace function seed_staff_group(p_profile_id uuid)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user uuid;
  v_org  uuid;
  v_gid  uuid;
begin
  select p.user_id, p.org_id into v_user, v_org from profiles p where p.id = p_profile_id;
  if not found then
    raise exception 'Profile % not found', p_profile_id;
  end if;
  if v_user is null or v_org is null then
    raise exception 'Profile % has no login or organization', p_profile_id;
  end if;
  if not exists (select 1 from permissions where code = 'users.manage') then
    raise exception 'Permission users.manage is missing; run db/schema.sql first';
  end if;

  insert into user_groups (org_id, name, description)
  values (v_org, 'Staff', 'Default group for the staff role')
  on conflict (org_id, lower(btrim(name))) do nothing;
  select id into v_gid from user_groups where org_id = v_org and lower(btrim(name)) = 'staff';

  insert into user_group_members (group_id, user_id)
  values (v_gid, v_user)
  on conflict do nothing;

  insert into group_permissions (group_id, permission_code)
  values (v_gid, 'users.manage')
  on conflict do nothing;

  return v_gid;
end;
$$;
revoke all on function seed_staff_group(uuid) from public, anon, authenticated;
