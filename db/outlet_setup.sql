-- ============================================================================
-- OUTLET SETUP: setup_outlet(...) for the setup page, default tax GST 5%
-- ============================================================================
-- Run by hand once on the database (SQL editor). Additive and safe to re-run.
-- Run db/migrations/staff_group_seed.sql FIRST (setup_outlet uses seed_staff_group).
-- Adds seed_default_tax(outlet) and setup_outlet(...); drops the earlier
-- draft's trg_seed_default_tax trigger if it was ever run. No triggers are added.
-- The same code is in db/schema.sql (seed_default_tax) and db/functions.sql
-- (setup_outlet); order_sequences is in db/schema.sql. See docs/OUTLET_SETUP.md.

-- ORDER NUMBERS: order_sequences, one row per outlet, used by the database's
-- get_next_order_number(outlet). The table already exists in the live database
-- (definition copied from there on 2026-11-29); `create table if not exists`
-- is a no-op there and creates it on a new or scratch database. A new outlet's
-- row is seeded by setup_outlet() (current_number 0, starting_number 1).

-- ---------------------------------------------------------------------------
-- seed_default_tax(outlet): GST 5% as the outlet's default rate (category
-- null), in force from now. Called by setup_outlet() when an outlet is set up
-- (no trigger: outlets get it only through setup). Does nothing when the
-- outlet already has a default rate, so it is safe to repeat. Change the rate
-- later on the Tax screen as usual. Provisioning only: not callable by app users.
-- ---------------------------------------------------------------------------
create or replace function seed_default_tax(p_outlet uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if not exists (select 1 from tax_rates where outlet_id = p_outlet and category_id is null) then
    insert into tax_rates (outlet_id, category_id, name, rate_percent, effective_from)
    values (p_outlet, null, 'GST', 5, now())
    on conflict do nothing;
  end if;
end;
$$;
revoke all on function seed_default_tax(uuid) from public, anon, authenticated;
-- An earlier draft (2026-11-29) seeded it from a trigger on outlets; removed.
drop trigger if exists trg_seed_default_tax on outlets;
drop function if exists seed_default_tax_for_new_outlet();


-- ---------------------------------------------------------------------------
-- setup_outlet(...): set up a new outlet in one call, for the setup page
-- (setup/index.html) through the setup service (supabase/functions/platform-setup).
-- Platform admins only (platform_admins); the setup service creates the admin's
-- login first and passes its id. In one transaction:
--   1. the organization: reused when one with the same name exists (to add an
--      outlet to an existing business), else created with the defaults
--      (INR, en-IN, Asia/Kolkata, tax label GST);
--   2. the outlet (name, location in outlets.city); refused when the
--      organization already has an outlet of that name;
--   3. the outlet's KOT workflow and waiting-time levels (seed_kot_workflow),
--      discount presets 10, 20 and 25 %, default tax GST 5% (seed_default_tax)
--      its invoice counter and its order number counter (order_sequences);
--   4. the organization's default groups Staff, Manager, Owner (seed_default_groups);
--   5. the admin's profile: role admin, this outlet and organization, active;
--   6. the admin in the Staff group, which gets users.manage (seed_staff_group).
-- Every seed is safe to repeat. Returns the ids the setup page shows.
-- ---------------------------------------------------------------------------
create or replace function setup_outlet(p_org_name text, p_outlet_name text, p_location text,
                                        p_admin_user_id uuid, p_admin_name text, p_admin_email text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_org_name    text := btrim(coalesce(p_org_name, ''));
  v_outlet_name text := btrim(coalesce(p_outlet_name, ''));
  v_location    text := nullif(btrim(coalesce(p_location, '')), '');
  v_admin_name  text := btrim(coalesce(p_admin_name, ''));
  v_org uuid;
  v_org_created boolean := false;
  v_outlet uuid;
  v_profile uuid;
  v_profile_org uuid;
  v_group uuid;
begin
  if not is_platform_admin() then
    raise exception 'Only platform admins can set up outlets';
  end if;
  if char_length(v_org_name) not between 1 and 100 then
    raise exception 'Organization name must be 1 to 100 characters';
  end if;
  if char_length(v_outlet_name) not between 1 and 100 then
    raise exception 'Outlet name must be 1 to 100 characters';
  end if;
  if char_length(coalesce(v_location, '')) > 100 then
    raise exception 'Location must be at most 100 characters';
  end if;
  if p_admin_user_id is null then
    raise exception 'The admin login is required';
  end if;
  if char_length(v_admin_name) not between 1 and 100 then
    raise exception 'Admin name must be 1 to 100 characters';
  end if;

  -- 1. organization
  if (select count(*) from organizations where lower(btrim(name)) = lower(v_org_name)) > 1 then
    raise exception 'More than one organization is named "%"; set this outlet up with SQL', v_org_name;
  end if;
  select id into v_org from organizations where lower(btrim(name)) = lower(v_org_name);
  if v_org is null then
    insert into organizations (name) values (v_org_name) returning id into v_org;
    v_org_created := true;
  end if;

  -- 2. outlet
  if exists (select 1 from outlets where org_id = v_org and lower(btrim(name)) = lower(v_outlet_name)) then
    raise exception 'The organization already has an outlet named "%"', v_outlet_name;
  end if;
  insert into outlets (name, city, org_id) values (v_outlet_name, v_location, v_org) returning id into v_outlet;

  -- 3. outlet data
  perform seed_kot_workflow(v_outlet);
  insert into discount_presets (outlet_id, percent)
  select v_outlet, p.percent from (values (10), (20), (25)) as p(percent)
  on conflict do nothing;
  perform seed_default_tax(v_outlet);
  insert into invoice_sequences (outlet_id, current_seq) values (v_outlet, 0) on conflict do nothing;
  insert into order_sequences (outlet_id, current_number, starting_number) values (v_outlet, 0, 1)
  on conflict (outlet_id) do nothing;

  -- 4. default groups
  perform seed_default_groups(v_org);

  -- 5. admin profile (the login's sign-up trigger normally made the row already)
  select p.id, p.org_id into v_profile, v_profile_org
    from profiles p where p.user_id = p_admin_user_id or p.id = p_admin_user_id
    order by (p.user_id = p_admin_user_id) desc nulls last limit 1;
  if v_profile_org is not null and v_profile_org <> v_org then
    raise exception 'That login already belongs to another organization';
  end if;
  if v_profile is null then
    insert into profiles (id, user_id, email, full_name, role, is_active, outlet_id, org_id)
    values (p_admin_user_id, p_admin_user_id, nullif(btrim(coalesce(p_admin_email, '')), ''), v_admin_name,
            'admin', true, v_outlet, v_org)
    returning id into v_profile;
  else
    update profiles
       set user_id = p_admin_user_id,
           email = coalesce(nullif(btrim(coalesce(p_admin_email, '')), ''), email),
           full_name = v_admin_name,
           role = 'admin', is_active = true, outlet_id = v_outlet, org_id = v_org
     where id = v_profile;
  end if;

  -- 6. admin in the Staff group with users.manage
  v_group := seed_staff_group(v_profile);

  return jsonb_build_object(
    'organizationId', v_org,
    'organizationCreated', v_org_created,
    'outletId', v_outlet,
    'adminUserId', p_admin_user_id,
    'staffGroupId', v_group);
end;
$$;
revoke all on function setup_outlet(text, text, text, uuid, text, text) from public, anon;
grant execute on function setup_outlet(text, text, text, uuid, text, text) to authenticated;
