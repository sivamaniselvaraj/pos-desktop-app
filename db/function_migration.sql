-- 1. Create a function that inserts a new row into public.profiles
create function public.handle_new_user()
returns trigger
language plpgsql
security definer set search_path = ''
as $$
begin
  insert into public.profiles (user_id, first_name, last_name, email, user_role, is_active)
  values (new.id, '', '', new.email, 'staff', TRUE)
  ON CONFLICT (user_id) DO NOTHING;
  return new;
end;
$$;

-- 2. Create the trigger that runs after a user is inserted into auth.users
create trigger on_auth_user_created
after insert on auth.users
for each row execute procedure public.handle_new_user();

-- 1. Create a reusable function that sets updated_at to now()
create or replace function update_updated_at_column()
returns trigger as $$
begin
    new.updated_at = now();
    return new;
end;
$$ language plpgsql;

-- ---------------------------------------------------------------------------
-- assign_invoice_number(): BEFORE INSERT trigger on orders. Runs for every
-- order insert regardless of caller (this is how the Android/anon-key path
-- gets a number too, with no RPC involved on that side at all).
--
-- pg_advisory_xact_lock(hashtext(table_id)) serializes concurrent inserts
-- for the SAME table for the lifetime of the current transaction: without
-- it, two rounds placed on the same table at nearly the same instant could
-- both see "no invoice number yet" and each allocate a separate one for
-- what should be a single batch. Takeaway/pickup orders (no table_id) don't
-- need this — each always gets its own fresh number, and the sequence
-- allocation itself (the INSERT .. ON CONFLICT below) is already safe under
-- concurrency via ordinary row locking.
-- ---------------------------------------------------------------------------
create or replace function assign_invoice_number()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_existing text;
  v_seq integer;
begin
  if new.invoice_number is not null then
    return new; -- already set explicitly (e.g. a manual backfill) — don't override
  end if;

  if new.order_type = 'dine_in' and new.table_id is not null then
    perform pg_advisory_xact_lock(hashtext(new.table_id::text));

    select o.invoice_number into v_existing
    from orders o
    where o.table_id = new.table_id
      and o.status not in ('cancelled', 'completed')
      and o.invoice_number is not null
    order by o.created_at asc
    limit 1;

    if v_existing is not null then
      new.invoice_number := v_existing;
      return new;
    end if;
  end if;

  insert into invoice_sequences (outlet_id, current_seq)
  values (new.outlet_id, 1)
  on conflict (outlet_id) do update
    set current_seq = invoice_sequences.current_seq + 1
  returning current_seq into v_seq;

  new.invoice_number := to_char(now(), 'YYYY-MM-DD') || '-' || lpad(v_seq::text, 5, '0');
  return new;
end;
$$;

-- ============================================================================
-- RPC: find_orders_with_pending_kot()
-- ============================================================================
-- Open orders of the CALLER's outlet that still have at least one live line
-- item not yet sent to the kitchen. Used by the KOT reconciliation sweep to
-- find orders whose ticket never printed. One round trip instead of two
-- queries and an id list. Same rule the row-level security applied:
-- orders.view permission, caller's own outlet only. No session, no rows.
--
-- Consumed by findOrdersWithPendingKot() in src/main/data/supabase/orders.ts:
--   supabase.rpc('find_orders_with_pending_kot')
create or replace function find_orders_with_pending_kot()
returns table (order_id uuid, order_type text)
language sql
stable
security definer
set search_path = public
as $$
  select o.id, o.order_type
  from orders o
  join profiles p on p.user_id = auth.uid()
                 and coalesce(p.is_active, true)
                 and p.outlet_id = o.outlet_id
  where has_permission('orders.view')
    and o.status not in ('completed', 'cancelled')
    and exists (select 1 from order_items oi
                 where oi.order_id = o.id
                   and not oi.is_deleted
                   and not oi.kot_printed);
$$;

grant execute on function find_orders_with_pending_kot() to authenticated;

-- Supports the pending-items lookup.
create index if not exists idx_order_items_pending
  on order_items (order_id) where kot_printed = false;

-- has_permission(code): access comes ONLY from groups. True for an active
-- caller who is an admin (always, so an organization can never lock itself
-- out) or a member of a group of THEIR OWN organization that grants the code.
-- The role no longer grants anything by itself; role_permissions is kept only
-- as the template the default groups are seeded from (see below).
-- (Replaces the definition earlier in this file; everything that calls
-- has_permission, including every RLS policy, picks this up automatically.)
create or replace function has_permission(p_code text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from profiles p
    where p.user_id = auth.uid()
      and coalesce(p.is_active, true)
      and (
        --p.role = 'admin'
        --or 
        exists (select 1
                     from user_group_members m
                     join user_groups g       on g.id = m.group_id
                     join group_permissions gp on gp.group_id = g.id
                    where m.user_id = p.user_id
                      and g.org_id = p.org_id
                      and gp.permission_code = p_code)
      )
  );
$$;

grant execute on function has_permission(text) to authenticated;

-- ---------------------------------------------------------------------------
-- Helpers (stable + security definer so RLS and functions can use them)
-- ---------------------------------------------------------------------------
create or replace function current_org_id()
returns uuid
language sql
stable
security definer
set search_path = public
as $$
  select p.org_id from profiles p
   where p.user_id = auth.uid() and coalesce(p.is_active, true);
$$;

-- IANA timezone of an outlet: its own override, else its organization's.
create or replace function outlet_timezone(p_outlet_id uuid)
returns text
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(
    (select coalesce(o.timezone, g.timezone)
       from outlets o join organizations g on g.id = o.org_id
      where o.id = p_outlet_id),
    'Asia/Kolkata');
$$;

-- Timezone of the CALLER's outlet. Takes no arguments, so a report query can
-- write `at time zone (select my_timezone())` and Postgres evaluates it once
-- per query instead of once per row.
create or replace function my_timezone()
returns text
language sql
stable
security definer
set search_path = public
as $$
  select outlet_timezone((select p.outlet_id from profiles p where p.user_id = auth.uid()));
$$;

grant execute on function current_org_id(), is_platform_admin(), outlet_timezone(uuid), my_timezone() to authenticated;

-- ============================================================================
-- has_permission() / get_my_access(): database-driven roles and menus
-- ============================================================================
-- has_permission() is defined in db/schema.sql (RLS policies need it before this file runs).

-- get_my_access(): everything the UI needs in one call - the caller's role,
-- their permission codes and the menu entries they may see, in order.
create or replace function get_my_access()
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_role text;
  v_perms jsonb;
  v_menus jsonb;
  v_org jsonb;
  v_groups jsonb;
begin
  select p.user_role into v_role
  from profiles p
  where p.user_id = auth.uid() and coalesce(p.is_active, true);

  if v_role is null then
    return jsonb_build_object('role', null, 'permissions', '[]'::jsonb, 'menus', '[]'::jsonb, 'org', null);
  end if;

  select coalesce(jsonb_agg(pm.code order by pm.code), '[]'::jsonb)
    into v_perms
  from permissions pm
  where has_permission(pm.code);   -- admin, or granted by one of the user's groups

  select coalesce(jsonb_agg(jsonb_build_object('code', m.code, 'label', m.label, 'icon', m.icon)
                            order by m.sort_order, m.code), '[]'::jsonb)
    into v_menus
  from app_menus m
  where m.is_active
    and (m.required_permission is null or has_permission(m.required_permission));

  select jsonb_build_object(
           'id', g.id, 'name', g.name, 'currency_code', g.currency_code, 'locale', g.locale,
           'timezone', my_timezone(), 'tax_label', g.tax_label, 'brand_color', g.brand_color)
    into v_org
  from profiles p join organizations g on g.id = p.org_id
  where p.user_id = auth.uid();

  select coalesce(jsonb_agg(g.name order by g.name), '[]'::jsonb)
    into v_groups
  from user_group_members m
  join user_groups g on g.id = m.group_id
  join profiles p on p.user_id = m.user_id and p.org_id = g.org_id
  where m.user_id = auth.uid();

  return jsonb_build_object('role', v_role, 'permissions', v_perms, 'menus', v_menus, 'org', v_org, 'groups', v_groups);
end;
$$;

grant execute on function get_my_access() to authenticated;

-- ---------------------------------------------------------------------------
-- live_order_table_ids(): ids of this outlet's tables that currently carry a
-- live order (not cancelled, not yet paid). Lets the Tables page show
-- "occupied by an order" and lock the manual toggle for ANY signed-in role of
-- that outlet — including staff, who deliberately cannot read the orders table
-- itself. Returns table ids only, no order data.
-- ---------------------------------------------------------------------------
drop function if exists live_order_table_ids(uuid);

create or replace function live_order_table_ids(p_outlet_id uuid)
returns table (table_id uuid, live_orders integer)
language sql
stable
security definer
set search_path = public
as $$
  select o.table_id, count(*)::integer
  from orders o
  join profiles p
    on p.user_id = auth.uid()
   and p.outlet_id = p_outlet_id
   and has_permission('tables.view')
  where o.outlet_id = p_outlet_id
    and o.table_id is not null
    and o.status not in ('cancelled', 'completed')
    and o.payment_details is null
  group by o.table_id;
$$;

grant execute on function live_order_table_ids(uuid) to authenticated;


-- ============================================================================
-- ORDERS LIST RPCs
-- ============================================================================
create or replace function list_orders(
  p_outlet_id uuid,
  p_status text default null, -- 'active' | 'completed' | 'cancelled' | null (all)
  p_search text default null, -- substring match against the order id (case-insensitive)
  p_from date default null,
  p_to date default null,
  p_page integer default 1,
  p_page_size integer default 25
)
returns table (
  order_id uuid,
  order_type text,
  created_at timestamptz,
  item_count bigint,
  subtotal_amount numeric,
  tax_amount numeric,
  container_charge_amount numeric,
  discount_amount numeric,
  discount_value numeric,
  total_amount numeric,
  status text,
  table_id uuid,
  table_number text,
  invoice_number text,
  order_number text,
  order_source text,
  order_count integer,
  cancelled_count integer,
  total_rows bigint
)
language sql
stable
security definer
set search_path = public
-- jit = off is REQUIRED, not a micro-optimisation: with parameters the planner
-- estimates a huge cost for this query (it cannot see that LIMIT stops the
-- walk after ~a page), which trips JIT compilation — measured ~1.1s of pure
-- JIT startup on a call whose real execution is ~15ms.
set jit = off
as $$
  with caller as (
    select p.outlet_id
    from profiles p
    where p.user_id = auth.uid()
      --and p.role in ('manager', 'owner', 'admin')
      and has_permission('orders.view')
      and p.outlet_id = p_outlet_id
  ),
  cand as (
    select o.id as order_id, o.order_type, o.created_at, o.table_id, o.invoice_number, o.order_number,
           o.outlet_id, o.discount_value, g.order_count, g.cancelled_count, g.status, o.order_source
    from caller c
    join orders o on o.outlet_id = c.outlet_id
    cross join lateral (
      select count(*)::integer as order_count,
            (count(*) filter (where m.status = 'cancelled'))::integer as cancelled_count,
             case when bool_or(m.status not in ('cancelled', 'completed')) then 'open'
                  else (array_agg(m.status order by m.order_number desc))[1] end as status
      from orders m
      where m.id = o.id
         or (o.invoice_number is not null
             and m.outlet_id = o.outlet_id
             and m.invoice_number = o.invoice_number)
    ) g
    where
      -- default window when nothing else narrows the walk
      (p_from is not null or p_to is not null
         or (p_search is not null and p_search <> '')
         or o.created_at >= now() - interval '20 days')
      and (p_from is null or o.created_at >= p_from::timestamptz)
      and (p_to is null or o.created_at < (p_to + 1)::timestamptz)
      -- anchor only: no earlier round on the same invoice
      and (o.invoice_number is null
           or not exists (
             select 1 from orders e
             where e.outlet_id = o.outlet_id
               and e.invoice_number = o.invoice_number
               and e.order_number < o.order_number))
      and (p_search is null or p_search = ''
           or o.order_number in (
                select s.order_number from orders s
                where s.outlet_id = p_outlet_id
                  and s.order_number::text ilike '%' || p_search || '%')
           or o.invoice_number in (
                select s.invoice_number from orders s
                where s.outlet_id = p_outlet_id
                  and s.invoice_number::text ilike '%' || p_search || '%'))
      and (p_status is null
           or (p_status = 'active' and g.status not in ('cancelled', 'completed'))
           or (p_status = 'completed' and g.status = 'completed')
            or (p_status = 'cancelled' and g.cancelled_count > 0))
    order by o.created_at desc
    limit (greatest(p_page - 1, 0) * greatest(p_page_size, 1)) + greatest(p_page_size, 1) + 100
  ),
  numbered as (
    select c.*, row_number() over (order by c.created_at desc) as rn,
           count(*) over () as fetched
    from cand c
  ),
  paged as (
    select n.*
    from numbered n
    where n.rn > greatest(p_page - 1, 0) * greatest(p_page_size, 1)
      and n.rn <= greatest(p_page, 1) * greatest(p_page_size, 1)
  ),
  totals as (
    select
      p.order_id as anchor_id,
      coalesce(sum(m.total_amount) filter (where m.status <> 'cancelled'), 0) as total_amount,
      coalesce(sum(m.subtotal_amount) filter (where m.status <> 'cancelled'), 0) as subtotal_amount,
      coalesce(sum(m.tax_amount) filter (where m.status <> 'cancelled'), 0) as tax_amount,
      coalesce(sum(m.container_amount) filter (where m.status <> 'cancelled'), 0) as container_charge_amount,
      coalesce(sum(m.discount_amount) filter (where m.status <> 'cancelled'), 0) as discount_amount,
      coalesce(sum(items.qty) filter (where m.status <> 'cancelled'), 0) as item_count
    from paged p
    join orders m
      on m.id = p.order_id
      or (p.invoice_number is not null
          and m.outlet_id = p.outlet_id
          and m.invoice_number = p.invoice_number)
    left join lateral (
      select sum(oi.quantity) filter (where not oi.is_deleted) as qty
      from order_items oi
      where oi.order_id = m.id
    ) items on true
    group by p.order_id
  )
  select
    p.order_id,
    p.order_type,
    p.created_at,
    coalesce(t.item_count, 0)::bigint as item_count,
    coalesce(t.subtotal_amount, 0) as subtotal_amount,
    coalesce(t.tax_amount, 0) as tax_amount,
    coalesce(t.container_charge_amount, 0) as container_charge_amount,
    coalesce(t.discount_amount, 0) as discount_amount,
    coalesce(p.discount_value, 0) as discount_value,
    coalesce(t.total_amount, 0) as total_amount,
    p.status,
    p.table_id,
    tb.table_number,
    p.invoice_number,
    p.order_number,
    p.order_source,
    p.order_count,
    p.cancelled_count,
    p.fetched::bigint as total_rows
  from paged p
  left join totals t on t.anchor_id = p.order_id
  left join tables tb on tb.id = p.table_id
  order by p.created_at desc;
$$;

grant execute on function list_orders(uuid, text, text, date, date, integer, integer) to authenticated;

-- ============================================================================
-- TAX RATES: functions used by the app (see docs/TAX_PLAN.md)
-- ============================================================================

-- effective_tax_rates(): the rates in force NOW for the caller's outlet: one
-- row for the default (category_id null) and one per category that has ever
-- had its own rate. The New Order page uses it for the live cart; the
-- database recalculates authoritatively when the order is placed.
drop function if exists effective_tax_rates();
create or replace function effective_tax_rates()
returns table (category_id uuid, tax_name text, rate numeric, configured boolean)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_outlet uuid;
begin
  if not (has_permission('orders.place') or has_permission('tax.manage')) then
    return;
  end if;
  select p.outlet_id into v_outlet
    from profiles p where p.user_id = auth.uid() and coalesce(p.is_active, true);
  if v_outlet is null then
    return;
  end if;

  return query
    select null::uuid, d.tax_name, d.rate,
           exists (select 1 from tax_rates r
                    where r.outlet_id = v_outlet and r.category_id is null
                      and r.effective_from <= now())
      from tax_rate_for(v_outlet, null, now()) d
    union all
    select c.category_id, t.tax_name, t.rate, true
      from (select distinct r.category_id from tax_rates r
             where r.outlet_id = v_outlet and r.category_id is not null) c
     cross join lateral tax_rate_for(v_outlet, c.category_id, now()) t;
end;
$$;
grant execute on function effective_tax_rates() to authenticated;

-- list_tax_rates(): every row of the caller's outlet for the Tax screen, with
-- its state: 'scheduled' (not yet in force), 'current' (the one in force for
-- its scope now) or 'past'. tax.manage only.
create or replace function list_tax_rates()
returns table (
  id uuid, category_id uuid, tax_name text, rate_percent numeric,
  effective_from timestamptz, created_at timestamptz, created_by_name text, state text
)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_outlet uuid;
begin
  if not has_permission('tax.manage') then
    raise exception 'Only users with tax access can view tax rates';
  end if;
  select p.outlet_id into v_outlet
    from profiles p where p.user_id = auth.uid() and coalesce(p.is_active, true);
  if v_outlet is null then
    raise exception 'Your account has no outlet';
  end if;

  return query
    select r.id, r.category_id, r.name, r.rate_percent, r.effective_from, r.created_at,
           coalesce(nullif(btrim(pr.first_name), ''), pr.email),
           case
             when r.effective_from > now() then 'scheduled'
             when r.effective_from = (select max(x.effective_from) from tax_rates x
                                       where x.outlet_id = r.outlet_id
                                         and x.category_id is not distinct from r.category_id
                                         and x.effective_from <= now())
               then 'current'
             else 'past'
           end
      from tax_rates r
      left join profiles pr on pr.user_id = r.created_by
     where r.outlet_id = v_outlet
     order by r.category_id nulls first, r.effective_from desc;
end;
$$;
grant execute on function list_tax_rates() to authenticated;

-- tax_rate_for(outlet, category, at): the rate in force at `at`. A category
-- with no usable rate of its own gets the outlet default. With no default at
-- all the rate is 0 (the Tax screen warns). Always returns exactly one row.
-- Internal helper: not callable by app users.
create or replace function tax_rate_for(p_outlet uuid, p_category uuid, p_at timestamptz)
returns table (tax_name text, rate numeric)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_name text;
  v_rate numeric;
begin
  if p_category is not null then
    select r.name, r.rate_percent into v_name, v_rate
      from tax_rates r
     where r.outlet_id = p_outlet and r.category_id = p_category and r.effective_from <= p_at
     order by r.effective_from desc
     limit 1;
    if found and v_rate is not null then
      tax_name := v_name; rate := v_rate;
      return next;
      return;
    end if;
  end if;

  select r.name, r.rate_percent into v_name, v_rate
    from tax_rates r
   where r.outlet_id = p_outlet and r.category_id is null and r.effective_from <= p_at
   order by r.effective_from desc
   limit 1;
  tax_name := coalesce(v_name, 'GST');
  rate := coalesce(v_rate, 0);
  return next;
end;
$$;
revoke all on function tax_rate_for(uuid, uuid, timestamptz) from public, anon, authenticated;



-- generate the next order_number by sequence
create or replace function get_next_order_number(
p_outlet_id        uuid default null
) returns INTEGER
language plpgsql
security definer
set search_path = public
as $$
DECLARE
  next_number INTEGER;
BEGIN
  UPDATE public.order_sequences
  SET current_number = current_number + 1
  WHERE outlet_id = p_outlet_id
  RETURNING current_number INTO next_number;

  IF next_number IS NULL THEN
    RAISE EXCEPTION 'No order sequence found for outlet_id %', p_outlet_id;
  END IF;

  RETURN next_number;
END;
$$;

grant execute on function get_next_order_number(uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- place_order(): the one place that creates an order
-- ---------------------------------------------------------------------------
-- Used by place_order() (dine-in, needs a table) 
-- (pickup, no table). Checks: signed in, orders.place, the outlet is the
-- caller's own (p_outlet_id may be null = own outlet), the table belongs to
-- it (dine-in), every item is on its menu. Creates the order and its lines,
-- calculates tax per rate (recompute_order_totals) and, for dine-in, marks the
-- table occupied. Any client-supplied totals are never seen here.
-- Internal helper: not callable by app users.

create or replace function place_order(
  p_actor          uuid,
  p_order_type     text,          -- 'dine_in' or 'takeaway'
  p_table_id       uuid,          -- dine_in only
  p_outlet_id      uuid,          -- null = the caller's own outlet
  p_items          jsonb,
  p_customer_name  text default null,
  p_customer_phone text default null,
  p_notes          text default null,
  p_device_name    text default null,
  p_request_id     text default null,
  p_device_id      text default null
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_actor_id uuid;
  v_invoice_number text;
  v_no       integer;
  v_outlet      uuid;
  v_waiter_name text;
  v_order_id    uuid;
  v_dine_in     boolean := (p_order_type = 'dine_in');
begin
  if p_order_type not in ('dine_in', 'takeaway') then
    raise exception 'Unknown order type';
  end if;
  if p_actor is null then
    raise exception 'Not authenticated';
  end if;
  if not has_permission('orders.place') then
    raise exception 'Not allowed to place orders';
  end if;

  select p.user_id, p.outlet_id, p.first_name into v_actor_id, v_outlet, v_waiter_name
    from profiles p
   where p.user_id = p_actor
   and p.is_active = true;
  if v_actor_id is null then
    raise exception 'Not authenticated';
  end if;
  if v_outlet is null then
    raise exception 'Your account has no outlet';
  end if;
  if p_outlet_id is not null and p_outlet_id <> v_outlet then
    raise exception 'Not allowed to place orders for this outlet';
  end if;

  if v_dine_in and not exists (select 1 from tables t
                                where t.id = p_table_id and t.outlet_id = v_outlet) then
    raise exception 'Table not found in your outlet';
  end if;

  perform assert_order_items_valid(p_items, v_outlet);

  insert into orders (
    table_id, order_type, status, waiter_id, outlet_id, order_number,
    customer_name, customer_phone, notes,
    subtotal_amount, tax_amount, total_amount, confirmed_at,
    placed_via_device, client_request_id, placed_via_device_id, order_source
  ) values (
    case when v_dine_in then p_table_id end, p_order_type, 'preparing', v_actor_id,
    v_outlet, get_next_order_number(v_outlet),
    nullif(btrim(p_customer_name), ''), nullif(btrim(p_customer_phone), ''), nullif(btrim(p_notes), ''),
    0, 0, 0, now(),
    nullif(btrim(p_device_name), ''), nullif(btrim(p_request_id), ''),
    nullif(btrim(p_device_id), ''),
    case when nullif(btrim(p_device_id), '') is not null or nullif(btrim(p_device_name), '') is not null
         then 'mobile' else 'pos' end
  )
  returning id into v_order_id;

  perform insert_order_items(v_order_id, v_outlet, p_items);
  perform recompute_order_totals(v_order_id);

  if v_dine_in then
    update tables set status = 'occupied' where id = p_table_id;
  end if;

  insert into app_activity_log (order_id, activity, changed_by, changed_at) values (v_order_id, 'orders.created', v_actor_id, now());

    select o.order_number, o.invoice_number into v_no, v_invoice_number from orders o where o.id = v_order_id;
  return jsonb_build_object('order_id', v_order_id, 'order_number', v_no, 'invoice_number', v_invoice_number, 'duplicate', false);
exception when unique_violation then
  -- Two identical requests raced: hand back the winner.
  select o.id, o.order_number, o.invoice_number into v_order_id, v_no, v_invoice_number
    from orders o
   where o.outlet_id = v_outlet and o.client_request_id = btrim(p_request_id);
  if v_order_id is null then raise; end if;
  return jsonb_build_object('order_id', v_order_id, 'order_number', v_no, 'invoice_number', v_invoice_number, 'duplicate', true);
end;
$$;
revoke all on function place_order(uuid, text, uuid, uuid, jsonb, text, text, text, text, text, text) from public, anon, authenticated;

grant execute on function place_order(uuid, text, uuid, uuid, jsonb, text, text, text, text, text, text) to authenticated;

-- ---------------------------------------------------------------------------
-- Shared by place_order()
-- ---------------------------------------------------------------------------
-- Validates the item list: every menu item belongs to the outlet, quantities
-- are 1..99 and prices are not negative. Raises on the first problem.
create or replace function assert_order_items_valid(p_items jsonb, p_outlet_id uuid)
returns void
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if p_items is null or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then
    raise exception 'An order needs at least one item';
  end if;
  if exists (
    select 1
      from jsonb_array_elements(p_items) it
     where coalesce((it->>'quantity')::int, 0) not between 1 and 99
        or coalesce((it->>'unit_price')::numeric, -1) < 0
  ) then
    raise exception 'Invalid quantity or price in the item list';
  end if;
  if exists (
    select 1
      from jsonb_array_elements(p_items) it
     where not exists (select 1 from menu_items mi
                        where mi.id = nullif(it->>'menu_item_id', '')::uuid
                          and mi.outlet_id = p_outlet_id)
  ) then
    raise exception 'An item is not on this outlet''s menu';
  end if;
end;
$$;
revoke all on function assert_order_items_valid(jsonb, uuid) from public, anon, authenticated;

-- Inserts the lines of a new order, each stamped with the tax rate in force
-- now for its menu item's category. total_price is recomputed here from
-- quantity * unit_price; the client's figure is ignored.
create or replace function insert_order_items(p_order_id uuid, p_outlet_id uuid, p_items jsonb)
returns void
language sql
security definer
set search_path = public
as $$
    insert into order_items (order_id, menu_item_id, unit_price, total_price, quantity, tax_rate_percent, tax_name, price_includes_tax,
                           incentive_type, incentive_value, status, notes)
  select p_order_id,
         x.menu_item_id,
         x.unit_price,
         round(x.unit_price * x.quantity, 2),
         x.quantity,
         case when mi.tax_rate_percent is not null then mi.tax_rate_percent else tr.rate end,
         case when mi.tax_rate_percent is not null then mi.tax_name else tr.tax_name end,
         case when mi.tax_rate_percent is not null then mi.price_includes_tax else false end,
         case when coalesce(mi.incentive_applicable, false) then mi.incentive_type end,
         case when coalesce(mi.incentive_applicable, false) then mi.incentive_value end,
         coalesce((select ks.code from kot_statuses ks
                    where ks.outlet_id = p_outlet_id and ks.is_initial), 'new'),
         x.notes
    from (select nullif(it->>'menu_item_id', '')::uuid as menu_item_id,
                 (it->>'unit_price')::numeric as unit_price,
                 (it->>'quantity')::int as quantity,
                 nullif(left(btrim(coalesce(it->>'note', '')), 200), '') as notes
            from jsonb_array_elements(p_items) it) x
    left join menu_items mi on mi.id = x.menu_item_id
    cross join lateral tax_rate_for(p_outlet_id, mi.category_id, now()) tr;
$$;
revoke all on function insert_order_items(uuid, uuid, jsonb) from public, anon, authenticated;

-- ============================================================================
-- recompute_order_totals(): shared tax/container-charge/total formula
-- ============================================================================
-- Prices are tax-exclusive unless the line was priced with tax included
-- (order_items.price_includes_tax; see ITEM TAX in schema.sql). For every non-deleted line:
--   base      = quantity * unit_price
--   packaging = pickup orders only: base * menu_items.container_charge / 100
--               (read from the menu at recompute time, as before)
--   taxable   = base + packaging
-- Each line is taxed at the rate SNAPSHOTTED on the line when it was created
-- (order_items.tax_rate_percent / tax_name), never at today's rate, so a rate
-- change cannot touch an existing order. A line with no snapshot (created by
-- older code) is stamped now from the rate in force at the order's creation
-- time, for its menu item's category (see tax_rate_for in schema.sql).
-- Tax is summed PER RATE for the order and rounded once per rate:
--   tax(rate) = round(sum(taxable at that rate) * rate / 100, 2)
-- tax_amount = sum of those; tax_breakdown = [{name, rate, taxable, tax}] by
-- rate; total_amount = subtotal + container charge + tax_amount.
--
-- A discount or complimentary flag on the order (orders.discount_type / value,
-- is_complimentary; see ORDER DISCOUNT in schema.sql) is applied here:
-- total = subtotal + container charge - discount + tax, tax on the discounted value.
--
-- Internal helper only: EXECUTE is revoked from public below so it cannot be
-- called directly, bypassing the auth checks that edit_order_item /
-- delete_order_item perform before calling this.
create or replace function recompute_order_totals(p_order_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order_type text;
  v_outlet_id uuid;
  v_created timestamptz;
  v_subtotal numeric;
  v_container numeric := 0;
  v_tax numeric;
  v_breakdown jsonb;
  v_slabs jsonb;
  v_pre numeric;
  v_disc_type text;
  v_disc_value numeric;
  v_comp boolean;
  v_discount numeric := 0;
  v_f numeric := 0;
begin
  select o.order_type, o.outlet_id, coalesce(o.created_at, now()),
         o.discount_type, o.discount_value, coalesce(o.is_complimentary, false)
    into v_order_type, v_outlet_id, v_created, v_disc_type, v_disc_value, v_comp
  from orders o
  where o.id = p_order_id;

  -- Stamp lines that have no snapshot yet.
  update order_items oi
     set tax_rate_percent = case when mi.tax_rate_percent is not null then mi.tax_rate_percent else tr.rate end,
         tax_name = case when mi.tax_rate_percent is not null then mi.tax_name else tr.tax_name end,
         price_includes_tax = case when mi.tax_rate_percent is not null then mi.price_includes_tax else false end
    from order_items x
    left join menu_items mi on mi.id = x.menu_item_id
    cross join lateral tax_rate_for(v_outlet_id, mi.category_id, v_created) tr
   where oi.id = x.id and x.order_id = p_order_id and x.tax_rate_percent is null;

  if v_order_type = 'takeaway' then
    select round(coalesce(sum(oi.quantity * oi.unit_price * coalesce(mi.container_charge, 0) / 100), 0), 2)
      into v_container
    from order_items oi
    left join menu_items mi on mi.id = oi.menu_item_id
    where oi.order_id = p_order_id and not oi.is_deleted;
  end if;

  -- Per rate: lines priced before tax are taxed on top; lines priced with tax
  -- included have their tax taken OUT of the price (gross * rate / (100 + rate)).
  -- Packaging is always added on top and taxed at the line's rate. The
  -- subtotal is the value before tax, so total = subtotal + container + tax
  -- holds for every order.
  with lines as (
    select coalesce(oi.tax_name, 'GST') as name,
           coalesce(oi.tax_rate_percent, 0) as rate,
           coalesce(oi.price_includes_tax, false) as incl,
           oi.quantity * oi.unit_price as base,
           case when v_order_type = 'takeaway'
                then oi.quantity * oi.unit_price * coalesce(mi.container_charge, 0) / 100
                else 0 end as pack
      from order_items oi
      left join menu_items mi on mi.id = oi.menu_item_id
     where oi.order_id = p_order_id and not oi.is_deleted
  ),
  agg as (
    select name, rate,
           sum(case when incl then pack else base + pack end) as excl_taxable,
           sum(case when incl then base else 0 end) as incl_gross,
           sum(case when incl then 0 else base end) as excl_base
      from lines
     group by name, rate
  ),
  slabs as (
    select name, rate,
           round(incl_gross * rate / (100 + rate), 2) as incl_tax,
           incl_gross, excl_taxable, excl_base
      from agg
  ),
  final as (
    select name, rate,
           round(excl_taxable + incl_gross - incl_tax, 2) as taxable,
           round(excl_taxable * rate / 100, 2) + incl_tax as tax,
           excl_base + incl_gross - incl_tax as net_base
      from slabs
  )
  select coalesce(jsonb_agg(jsonb_build_object('name', name, 'rate', rate, 'taxable', taxable, 'tax', tax)
                            order by rate, name), '[]'::jsonb),
         coalesce(sum(taxable), 0),
         coalesce(sum(net_base), 0)
    into v_slabs, v_pre, v_subtotal
  from final;

  -- Discount: taken off the value before tax; tax is then worked out on what is
  -- left, rate by rate. Complimentary = the whole value, no tax.
  if v_comp then
    v_discount := v_subtotal + v_container;
  elsif v_disc_type = 'percent' and v_disc_value > 0 then
    v_discount := round((v_subtotal + v_container) * least(v_disc_value, 100) / 100, 2);
  elsif v_disc_type = 'amount' and v_disc_value > 0 then
    v_discount := least(v_disc_value, v_subtotal + v_container);
  end if;

  if v_discount > 0 and v_pre > 0 then
    v_f := least(v_discount / v_pre, 1);
    select coalesce(jsonb_agg(jsonb_build_object(
             'name', x.name, 'rate', x.rate,
             'taxable', case when v_comp then 0 else round(x.taxable * (1 - v_f), 2) end,
             'tax', case when v_comp then 0 else round(x.taxable * (1 - v_f) * x.rate / 100, 2) end)
             order by x.rate, x.name), '[]'::jsonb)
      into v_breakdown
      from jsonb_to_recordset(v_slabs) as x(name text, rate numeric, taxable numeric, tax numeric);
  else
    v_breakdown := v_slabs;
  end if;
  select coalesce(sum((b->>'tax')::numeric), 0) into v_tax from jsonb_array_elements(v_breakdown) b;

  update orders
     set subtotal_amount = v_subtotal,
         tax_amount = v_tax,
         container_amount = v_container,
         discount_amount = v_discount,
         total_amount = v_subtotal + v_container - v_discount + v_tax,
         tax_breakdown = v_breakdown
   where id = p_order_id;
end;
$$;

revoke execute on function recompute_order_totals(uuid) from public;

-- ============================================================================
-- get_order_activity_log(): "created" + every edit/delete for one order
-- ============================================================================
-- Read-only, same admin/outlet gate as the other Orders List RPCs, silently
-- empty for an unauthorized caller. Returns edit/delete events only — the
-- "Order created" entry isn't stored anywhere separately, the client
-- synthesizes it from orders.created_at (already in hand from list_orders),
-- so there's no need to fetch it here too.
--
-- old_quantity/new_quantity are typically EQUAL for a 'delete' event, since
-- delete_order_item() only flips is_deleted — it doesn't touch quantity or
-- price. The client should read a delete as "removed {new_quantity} of
-- {item_name}", not as a quantity change.
create or replace function get_order_activity_log(p_order_id uuid)
returns table (
  audit_id uuid,
  order_item_id uuid,
  item_name text,
  action text,
  changed_at timestamptz,
  changed_by_name text,
  old_quantity integer,
  new_quantity integer,
  reason text
)
language sql
stable
security definer
set search_path = public
as $$
  select
    a.id as audit_id,
    a.order_item_id,
    mi.name as item_name,
    a.activity,
    a.changed_at,
    coalesce(cb.first_name, cb.email, 'Unknown') as changed_by_name,
    old_quantity,
    new_quantity,
    reason
  from app_activity_log a
  join orders o on o.id = a.order_id
  join profiles p on p.user_id = auth.uid()
  left join profiles cb on cb.user_id = a.changed_by
  left join order_items oi on oi.id = a.order_item_id
  left join menu_items mi on mi.id = oi.menu_item_id
  
  where a.order_id = p_order_id
    and has_permission('orders.view')
    and p.outlet_id = o.outlet_id
  order by a.changed_at desc;
$$;

grant execute on function get_order_activity_log(uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- list_users(): every profile, regardless of is_active, across ALL outlets —
-- a global admin view, not outlet-scoped like the sales report RPCs.
-- ---------------------------------------------------------------------------
create or replace function list_users()
returns table (
  user_id uuid,
  email text,
  full_name text,
  phone text,
  role text,
  is_active boolean,
  outlet_id uuid,
  outlet_name text,
  created_at timestamptz
)
language sql
stable
security definer
set search_path = public
as $$
  -- Only users of the CALLER's organization, and only for a caller who may manage users.
  select
    pr.user_id,
    pr.email,
    pr.first_name,
    pr.phone,
    pr.user_role,
    pr.is_active,
    pr.outlet_id,
    o.name as outlet_name,
    pr.created_at
  from profiles pr
  left join outlets o on o.id = pr.outlet_id
  where has_permission('users.manage')
    and pr.org_id = current_org_id()
  order by pr.first_name nulls last, pr.email;
$$;

grant execute on function list_users() to authenticated;


-- ---------------------------------------------------------------------------
-- update_user_profile(): admin edits another user's profile fields.
-- Deliberately does NOT touch email or password — changing the login itself
-- goes through the Auth Admin API (application code), not this function.
-- ---------------------------------------------------------------------------
create or replace function update_user_profile(
  p_user_id uuid,
  p_full_name text,
  p_phone text,
  p_role text,
  p_outlet_id uuid
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_org uuid := current_org_id();
  v_current_role text;
begin
  if not has_permission('users.manage') or v_org is null then
    raise exception 'Only admins can update user profiles';
  end if;

  select pr.user_role into v_current_role
    from profiles pr
   where pr.user_id = p_user_id and pr.org_id = v_org;
  if not found then
    raise exception 'User not found in your organization';
  end if;
  if p_user_id = auth.uid() and p_role is distinct from v_current_role then
    raise exception 'You cannot change your own role';
  end if;
  if p_outlet_id is not null
     and not exists (select 1 from outlets o where o.id = p_outlet_id and o.org_id = v_org) then
    raise exception 'That outlet does not belong to your organization';
  end if;

  update profiles
     set first_name = p_full_name,
         phone = p_phone,
         user_role = p_role,
         outlet_id = p_outlet_id
   where user_id = p_user_id and org_id = v_org;
end;
$$;

grant execute on function update_user_profile(uuid, text, text, text, uuid) to authenticated;


-- ---------------------------------------------------------------------------
-- set_user_active(): soft delete (false) / reactivate (true). Never removes
-- the profile row or the underlying auth login.
-- ---------------------------------------------------------------------------
create or replace function set_user_active(p_user_id uuid, p_is_active boolean)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_org uuid := current_org_id();
begin
  if not has_permission('users.manage') or v_org is null then
    raise exception 'Only admins can change user status';
  end if;
  if p_user_id = auth.uid() and not p_is_active then
    raise exception 'You cannot deactivate your own account';
  end if;

  update profiles set is_active = p_is_active
   where user_id = p_user_id and org_id = v_org;
  if not found then
    raise exception 'User not found in your organization';
  end if;
end;
$$;

grant execute on function set_user_active(uuid, boolean) to authenticated;


-- ============================================================================
-- USER GROUPS: admin functions (users.manage, own organization only)
-- ============================================================================
-- A group bundles permissions. Access comes ONLY from groups (admins always pass).
-- See the USER GROUPS section of db/schema.sql.

create or replace function list_groups()
returns table (id uuid, name text, description text, member_count bigint, permissions text[])
language sql
stable
security definer
set search_path = public
as $$
  select g.id, g.name, g.description,
         (select count(*) from user_group_members m where m.group_id = g.id),
         coalesce((select array_agg(gp.permission_code order by gp.permission_code)
                     from group_permissions gp where gp.group_id = g.id), '{}')
  from user_groups g
  where has_permission('users.manage') and g.org_id = current_org_id()
  order by g.name;
$$;
grant execute on function list_groups() to authenticated;

-- Create (p_id null) or update a group and replace its permission list.
create or replace function save_group(p_id uuid, p_name text, p_description text, p_permissions text[])
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_org uuid := current_org_id();
  v_id uuid := p_id;
  v_name text := btrim(coalesce(p_name, ''));
  v_perms text[] := coalesce(p_permissions, '{}');
begin
  if not has_permission('users.manage') or v_org is null then
    raise exception 'Only admins can manage groups';
  end if;
  if char_length(v_name) < 1 or char_length(v_name) > 60 then
    raise exception 'Group name must be 1 to 60 characters';
  end if;
  if exists (select 1 from unnest(v_perms) c where not exists (select 1 from permissions pm where pm.code = c)) then
    raise exception 'Unknown permission in the list';
  end if;

  if v_id is null then
    insert into user_groups (org_id, name, description)
    values (v_org, v_name, coalesce(p_description, ''))
    returning id into v_id;
  else
    update user_groups set name = v_name, description = coalesce(p_description, '')
     where id = v_id and org_id = v_org;
    if not found then
      raise exception 'Group not found in your organization';
    end if;
  end if;

  delete from group_permissions where group_id = v_id;
  insert into group_permissions (group_id, permission_code)
  select v_id, c from (select distinct unnest(v_perms) as c) x;
  return v_id;
exception when unique_violation then
  raise exception 'A group named "%" already exists', v_name;
end;
$$;
grant execute on function save_group(uuid, text, text, text[]) to authenticated;

create or replace function delete_group(p_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if not has_permission('users.manage') then
    raise exception 'Only admins can manage groups';
  end if;
  delete from user_groups where id = p_id and org_id = current_org_id();
  if not found then
    raise exception 'Group not found in your organization';
  end if;
end;
$$;
grant execute on function delete_group(uuid) to authenticated;

-- Every (user, group) pair of the caller's organization, for the Users table.
create or replace function list_group_memberships()
returns table (user_id uuid, group_id uuid)
language sql
stable
security definer
set search_path = public
as $$
  select m.user_id, m.group_id
  from user_group_members m
  join user_groups g on g.id = m.group_id
  join profiles p on p.user_id = m.user_id and p.org_id = g.org_id
  where has_permission('users.manage') and g.org_id = current_org_id();
$$;
grant execute on function list_group_memberships() to authenticated;

-- Replace a group's members.
create or replace function set_group_members(p_group_id uuid, p_user_ids uuid[])
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_org uuid := current_org_id();
  v_ids uuid[] := coalesce(p_user_ids, '{}');
begin
  if not has_permission('users.manage') or v_org is null then
    raise exception 'Only admins can manage groups';
  end if;
  if not exists (select 1 from user_groups where id = p_group_id and org_id = v_org) then
    raise exception 'Group not found in your organization';
  end if;
  if exists (select 1 from unnest(v_ids) u
              where not exists (select 1 from profiles p where p.user_id = u and p.org_id = v_org)) then
    raise exception 'A selected user is not in your organization';
  end if;

  delete from user_group_members where group_id = p_group_id;
  insert into user_group_members (group_id, user_id, added_by)
  select p_group_id, u, auth.uid() from (select distinct unnest(v_ids) as u) x;
end;
$$;
grant execute on function set_group_members(uuid, uuid[]) to authenticated;

-- Replace the groups of one user.
create or replace function set_user_groups(p_user_id uuid, p_group_ids uuid[])
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_org uuid := current_org_id();
  v_ids uuid[] := coalesce(p_group_ids, '{}');
begin
  if not has_permission('users.manage') or v_org is null then
    raise exception 'Only admins can manage groups';
  end if;
  if not exists (select 1 from profiles p where p.user_id = p_user_id and p.org_id = v_org) then
    raise exception 'User not found in your organization';
  end if;
  if exists (select 1 from unnest(v_ids) g
              where not exists (select 1 from user_groups x where x.id = g and x.org_id = v_org)) then
    raise exception 'A selected group is not in your organization';
  end if;

  delete from user_group_members m
   using user_groups g
   where m.group_id = g.id and g.org_id = v_org and m.user_id = p_user_id;
  insert into user_group_members (group_id, user_id, added_by)
  select g, p_user_id, auth.uid() from (select distinct unnest(v_ids) as g) x;
end;
$$;
grant execute on function set_user_groups(uuid, uuid[]) to authenticated;

-- What a user can do and why: one row per permission with its source
-- ('role' or the group names). Admins get every permission via the role.
create or replace function user_effective_access(p_user_id uuid)
returns table (permission_code text, via text[])
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_org uuid := current_org_id();
  v_role text;
begin
  if not has_permission('users.manage') or v_org is null then
    raise exception 'Only admins can view user access';
  end if;
  select p.user_role into v_role from profiles p where p.user_id = p_user_id and p.org_id = v_org;
  if not found then
    raise exception 'User not found in your organization';
  end if;

  return query
  select pm.code, coalesce((select array_agg('group: ' || g.name order by g.name)
                        from user_group_members m
                        join user_groups g on g.id = m.group_id and g.org_id = v_org
                        join group_permissions gp on gp.group_id = g.id and gp.permission_code = pm.code
                       where m.user_id = p_user_id), '{}'::text[])
  from permissions pm
  order by pm.code;
end;
$$;
grant execute on function user_effective_access(uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- EDITOR APPROVAL (second factor for edit / delete / cancel)
-- ---------------------------------------------------------------------------
-- Since 2026-11-30 an editor approves with their approval PIN only
-- (verify_editor_pin below, docs/APPROVAL_PIN.md). The editor email +
-- password check is removed.
drop function if exists verify_editor_approval(uuid, text, text);
drop function if exists verify_editor_approval(uuid, text, text, text);

-- ---------------------------------------------------------------------------
-- APPROVAL PIN (2026-11-30, docs/APPROVAL_PIN.md)
-- ---------------------------------------------------------------------------
-- Edit / remove / cancel are approved with an editor's PIN (4 to 6 digits)
-- instead of the editor's email and password. An admin (users.manage) sets
-- each editor's PIN in User management; it is kept only as a bcrypt hash in
-- editor_approval_pins (RLS on, no policies: only these functions read it).
-- A PIN is unique among the editors of an outlet, so the PIN alone says who
-- approved. Throttle: 5 wrong PINs in 10 minutes from the same signed-in user
-- lock PIN approvals for that user for the rest of the window (keyed on the
-- user asking, so a wrong guess cannot lock an editor out of every counter).
-- Replaces the editor email + password check. The PIN is checked online for now; caching the hashes for offline approval
-- comes with offline edits (docs/OFFLINE_MODE.md).
drop function if exists verify_editor_pin(uuid, text);
create or replace function verify_editor_pin(p_outlet_id uuid, p_pin text)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_pin text := trim(coalesce(p_pin, ''));
  v_failures integer;
  v_id uuid;
  v_email text;
begin
  if v_pin !~ '^[0-9]{4,6}$' then
    return jsonb_build_object('error', 'Enter the editor''s approval PIN (4 to 6 digits)');
  end if;

  select count(*) into v_failures
  from editor_approval_attempts a
  where a.outlet_id = p_outlet_id
    and a.username = 'pin'
    and a.requested_by is not distinct from auth.uid()
    and not a.succeeded
    and a.attempted_at > now() - interval '10 minutes';
  if v_failures >= 5 then
    return jsonb_build_object('error', 'Too many wrong PINs. Try again in a few minutes.');
  end if;

  select pr.user_id, coalesce(u.email, pr.email)
    into v_id, v_email
  from editor_approval_pins ep
  join profiles pr on pr.user_id = ep.user_id
  left join auth.users u on u.id = pr.user_id
  where pr.role = 'editor'
    and pr.is_active
    and pr.outlet_id = p_outlet_id
    and crypt(v_pin, ep.pin_hash) = ep.pin_hash
  limit 1;

  if v_id is not null then
    delete from editor_approval_attempts
     where outlet_id = p_outlet_id and username = 'pin'
       and requested_by is not distinct from auth.uid() and not succeeded;
    insert into editor_approval_attempts (outlet_id, username, requested_by, succeeded)
    values (p_outlet_id, 'pin', auth.uid(), true);
    return jsonb_build_object('editor_id', v_id, 'editor_email', v_email);
  end if;

  insert into editor_approval_attempts (outlet_id, username, requested_by, succeeded)
  values (p_outlet_id, 'pin', auth.uid(), false);
  return jsonb_build_object('error', 'Wrong approval PIN');
end;
$$;
revoke execute on function verify_editor_pin(uuid, text) from public;
revoke execute on function verify_editor_pin(uuid, text) from authenticated;

-- set_editor_pin(): an admin (users.manage) sets or clears (p_pin null) the
-- approval PIN of an editor of their organization. Refuses a PIN another
-- active editor of the same outlet already uses (it would not say who approved).
create or replace function set_editor_pin(p_user_id uuid, p_pin text)
returns void
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_org uuid := current_org_id();
  v_outlet uuid;
  v_role text;
  v_pin text := trim(coalesce(p_pin, ''));
begin
  if not has_permission('users.manage') or v_org is null then
    raise exception 'Only admins can set approval PINs';
  end if;
  select pr.outlet_id, pr.role into v_outlet, v_role
    from profiles pr where pr.user_id = p_user_id and pr.org_id = v_org;
  if not found then
    raise exception 'User not found';
  end if;
  if v_pin = '' then
    delete from editor_approval_pins where user_id = p_user_id;
    return;
  end if;
  if v_role <> 'editor' then
    raise exception 'Only editors approve changes; give this user the editor role first';
  end if;
  if v_outlet is null then
    raise exception 'Set the editor''s outlet first';
  end if;
  if v_pin !~ '^[0-9]{4,6}$' then
    raise exception 'The PIN must be 4 to 6 digits';
  end if;
  if exists (
    select 1 from editor_approval_pins ep
    join profiles pr on pr.user_id = ep.user_id
    where ep.user_id <> p_user_id and pr.outlet_id = v_outlet and pr.role = 'editor' and pr.is_active
      and crypt(v_pin, ep.pin_hash) = ep.pin_hash
  ) then
    raise exception 'Another editor of this outlet uses this PIN. Choose a different one.';
  end if;
  insert into editor_approval_pins (user_id, outlet_id, pin_hash, set_by, set_at)
  values (p_user_id, v_outlet, crypt(v_pin, gen_salt('bf')), auth.uid(), now())
  on conflict (user_id) do update
    set outlet_id = excluded.outlet_id, pin_hash = excluded.pin_hash,
        set_by = excluded.set_by, set_at = excluded.set_at;
end;
$$;
grant execute on function set_editor_pin(uuid, text) to authenticated;

-- Which editors of the caller's organization have a PIN (never the PIN), for User management.
create or replace function list_editor_pins()
returns table (user_id uuid, set_at timestamptz)
language sql
stable
security definer
set search_path = public
as $$
  select ep.user_id, ep.set_at
  from editor_approval_pins ep
  join profiles pr on pr.user_id = ep.user_id
  where has_permission('users.manage') and pr.org_id = current_org_id();
$$;
grant execute on function list_editor_pins() to authenticated;

-- ---------------------------------------------------------------------------
-- NOTE: src/main/ordersListManager.ts now reads the item/order with plain
-- .from('order_items')/.from('orders') SELECTs first (easier to see/debug
-- than an opaque rpc() call — see assertItemEditable() there), gated by the
-- "staff read own outlet order items/orders" RLS policies in db/schema.sql.
-- The actual write — update + audit insert + totals recompute — still comes
-- through edit_order_item()/delete_order_item() below, unchanged: those
-- three writes need to succeed or fail together, which one security-definer
-- function call gives for free and several separate client requests don't.
-- ---------------------------------------------------------------------------

-- ---------------------------------------------------------------------------
-- edit_order_item(): change QUANTITY only on one line item — price is not
-- editable (see below). Every edit is
-- audited (before/after snapshot + who/when/optional reason), and
-- subtotal/tax/container-charge/total are all recomputed immediately via
-- recompute_order_totals().
--
-- Only allowed while the parent order is still 'open' — an order that's
-- completed or cancelled is locked. ("active and preparing" read as
-- describing that single not-yet-finalized state; there's no confirmed
-- distinct 'preparing' status in the real schema — if one exists, broaden
-- the check below.)
-- ---------------------------------------------------------------------------
-- The old 4-arg signature (uuid, integer, numeric, text) allowed changing
-- unit_price too. Price editing is intentionally removed — only quantity is
-- editable now. Since Postgres treats a different argument list as a
-- different function, `create or replace` on the new 3-arg signature would
-- NOT replace the old one; it would sit alongside it as a second, still-
-- callable overload that still lets price be changed. Drop it explicitly.
drop function if exists edit_order_item(uuid, integer, numeric, text);
drop function if exists edit_order_item(uuid, integer, text);
drop function if exists edit_order_item(uuid, uuid, integer, text);

-- p_outlet_id (passed from the desktop app's config.outletId, like
-- list_orders()) is now the first, required argument. The caller's profile
-- must still be manager/owner/admin AND belong to that same outlet, and the
-- order must belong to it too — passing another outlet's id just fails the
-- same "not authorized" check, it never grants cross-outlet access.
-- p_reason is now mandatory (was optional): app_activity_log.reason is NOT
-- NULL, and the UI already refuses to save an edit without one.
-- Every successful edit is written to BOTH order_item_audit (what the
-- Orders List activity log reads) and app_activity_log (the outlet-wide
-- activity trail), inside the same transaction as the edit itself.
-- Approval PIN (2026-11-30): approved with p_editor_pin only (docs/APPROVAL_PIN.md).
drop function if exists edit_order_item(uuid, uuid, integer, text, text, text);
drop function if exists edit_order_item(uuid, uuid, integer, text, text, text, text);
create or replace function edit_order_item(
  p_outlet_id uuid,
  p_order_item_id uuid,
  p_quantity integer,
  p_reason text,
  p_editor_pin text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order_id uuid;
  v_old jsonb;
  v_new jsonb;
  v_order jsonb;
  v_approval jsonb;
begin
  if p_reason is null or trim(p_reason) = '' then
    raise exception 'A reason is required to edit an order item';
  end if;

  select oi.order_id, to_jsonb(oi.*)
    into v_order_id, v_old
  from order_items oi
  join orders o on o.id = oi.order_id
  join profiles p on p.user_id = auth.uid()
  where oi.id = p_order_item_id
    and has_permission('orders.edit')
    and p.outlet_id = p_outlet_id
    and o.outlet_id = p_outlet_id
    and o.status not in ('cancelled', 'completed');

  if v_order_id is null then
    raise exception 'Not authorized, item not found, or the order is not editable in its current status';
  end if;

  -- Second factor: an editor's approval PIN, every call.
  -- Checked only AFTER the caller proved authorized above (see
  -- verify_editor_pin). A wrong PIN returns, not raises, so the
  -- failed-attempt row survives; nothing has been modified yet at this point.
  v_approval := verify_editor_pin(p_outlet_id, p_editor_pin);
  if v_approval ? 'error' then
    return jsonb_build_object('ok', false, 'error', v_approval->>'error');
  end if;

  -- unit_price is deliberately NOT in the SET list. Referencing it on the
  -- right-hand side still reads the row's current (pre-update) value, so
  -- total_price recomputes correctly from the existing price × new quantity.
  update order_items
     set quantity = p_quantity,
         total_price = p_quantity * unit_price,
         edited_at = now(),
         edited_by = auth.uid()
   where id = p_order_item_id
   returning to_jsonb(order_items.*) into v_new;

  insert into order_item_audit (order_item_id, order_id, action, changed_by, old_values, new_values)
  values (
    p_order_item_id, v_order_id, 'edit', auth.uid(),
    v_old, v_new || jsonb_build_object('reason', p_reason,
                                       'approved_by', v_approval->>'editor_email')
  );

  perform recompute_order_totals(v_order_id);

  select jsonb_build_object(
           'order_number', o.order_number, 'invoice_number', o.invoice_number,
           'table_id', o.table_id, 'order_type', o.order_type,
           'status', o.status, 'total_amount', o.total_amount,
           'item_name', v_old->>'name',
           'old_item', v_old, 'new_item', v_new,
           'approved_by', v_approval->>'editor_email',
           'approved_by_id', v_approval->>'editor_id')
    into v_order
  from orders o where o.id = v_order_id;

  insert into app_activity_log
    (order_id, order_item_id, old_quantity, new_quantity, changed_by, changed_at,
     created_at, order_details, reason, activity)
  values (
    v_order_id, p_order_item_id,
    (v_old->>'quantity')::numeric, (v_new->>'quantity')::numeric,
    auth.uid(), now(), now(), v_order::json, trim(p_reason), 'orders.item.edit'
  );

  return jsonb_build_object('ok', true);
end;
$$;

grant execute on function edit_order_item(uuid, uuid, integer, text, text) to authenticated;


-- ---------------------------------------------------------------------------
-- delete_order_item(): soft delete only — never removes the row. Same audit,
-- 'open'-only restriction, and totals recompute as edit_order_item.
-- ---------------------------------------------------------------------------
drop function if exists delete_order_item(uuid, text);
drop function if exists delete_order_item(uuid, uuid, text);

-- Same outlet-parameter / mandatory-reason / dual-audit-write rules as
-- edit_order_item above.
-- Approval PIN (2026-11-30): approved with p_editor_pin only (docs/APPROVAL_PIN.md).
drop function if exists delete_order_item(uuid, uuid, text, text, text);
drop function if exists delete_order_item(uuid, uuid, text, text, text, text);
create or replace function delete_order_item(
  p_outlet_id uuid,
  p_order_item_id uuid,
  p_reason text,
  p_editor_pin text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order_id uuid;
  v_old jsonb;
  v_new jsonb;
  v_order jsonb;
  v_approval jsonb;
begin
  if p_reason is null or trim(p_reason) = '' then
    raise exception 'A reason is required to remove an order item';
  end if;

  select oi.order_id, to_jsonb(oi.*)
    into v_order_id, v_old
  from order_items oi
  join orders o on o.id = oi.order_id
  join profiles p on p.user_id = auth.uid()
  where oi.id = p_order_item_id
    and has_permission('orders.edit')
    and p.outlet_id = p_outlet_id
    and o.outlet_id = p_outlet_id
    and o.status not in ('completed', 'cancelled');

  if v_order_id is null then
    raise exception 'Not authorized, item not found, or the order is not editable in its current status';
  end if;

  -- Removing the last live item would leave an empty (void) order.
  if not exists (select 1 from order_items x
                  where x.order_id = v_order_id and x.id <> p_order_item_id and not x.is_deleted) then
    raise exception 'This is the only item in the order. Cancel the order instead of removing its last item';
  end if;

  -- Second factor — see edit_order_item / verify_editor_pin.
  v_approval := verify_editor_pin(p_outlet_id, p_editor_pin);
  if v_approval ? 'error' then
    return jsonb_build_object('ok', false, 'error', v_approval->>'error');
  end if;

  update order_items
     set is_deleted = true,
         status = 'cancelled',
         edited_at = now(),
         edited_by = auth.uid()
   where id = p_order_item_id
   returning to_jsonb(order_items.*) into v_new;

  insert into order_item_audit (order_item_id, order_id, action, changed_by, old_values, new_values)
  values (
    p_order_item_id, v_order_id, 'delete', auth.uid(),
    v_old, v_new || jsonb_build_object('reason', p_reason,
                                       'approved_by', v_approval->>'editor_email')
  );

  perform recompute_order_totals(v_order_id);

  select jsonb_build_object(
           'order_number', o.order_number, 'invoice_number', o.invoice_number,
           'table_id', o.table_id, 'order_type', o.order_type,
           'status', o.status, 'total_amount', o.total_amount,
           'item_name', v_old->>'name',
           'old_item', v_old, 'new_item', v_new,
           'approved_by', v_approval->>'editor_email',
           'approved_by_id', v_approval->>'editor_id')
    into v_order
  from orders o where o.id = v_order_id;

  -- new_quantity is null for a delete: the line no longer contributes.
  insert into app_activity_log
    (order_id, order_item_id, old_quantity, new_quantity, changed_by, changed_at,
     created_at, order_details, reason, activity)
  values (
    v_order_id, p_order_item_id,
    (v_old->>'quantity')::numeric, null,
    auth.uid(), now(), now(), v_order::json, trim(p_reason), 'orders.item.delete'
  );

  return jsonb_build_object('ok', true);
end;
$$;

grant execute on function delete_order_item(uuid, uuid, text, text) to authenticated;


-- ---------------------------------------------------------------------------
-- cancel_order(): mandatory reason, manager/owner/admin only. Frees the
-- table ONLY if no other still-open order remains on it — a table can now
-- carry several dine-in orders at once (separate rounds), and cancelling one
-- of them must not release a table that's still active for the others. See
-- complete_order()/save_order_payment() below for the matching table-batch
-- model. Raises if the reason is missing/blank — cancellation is a
-- fraud-sensitive action and must never happen silently or without a reason.
-- ---------------------------------------------------------------------------
drop function if exists cancel_order(uuid, text);
drop function if exists cancel_order(uuid, uuid, text);

-- p_outlet_id: same explicit-outlet rule as edit_order_item/list_orders —
-- caller must be manager/owner/admin of THAT outlet and the order must
-- belong to it. The cancellation is also recorded in app_activity_log.
-- Approval PIN (2026-11-30): approved with p_editor_pin only (docs/APPROVAL_PIN.md).
drop function if exists cancel_order(uuid, uuid, text, text, text);
drop function if exists cancel_order(uuid, uuid, text, text, text, text);
create or replace function cancel_order(
  p_outlet_id uuid,
  p_order_id uuid,
  p_reason text,
  p_editor_pin text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_table_id uuid;
  v_order jsonb;
  v_approval jsonb;
begin
  if p_reason is null or trim(p_reason) = '' then
    raise exception 'A reason is required to cancel an order';
  end if;

  if not exists (
    select 1 from orders o
    join profiles p on p.user_id = auth.uid()
    where o.id = p_order_id
      and has_permission('orders.cancel')
      and p.outlet_id = p_outlet_id
      and o.outlet_id = p_outlet_id
  ) then
    raise exception 'Not authorized, or order not found';
  end if;

  if exists (select 1 from orders where id = p_order_id and status = 'cancelled') then
    raise exception 'This order is already cancelled';
  end if;
  if exists (select 1 from orders where id = p_order_id and payment_details is not null) then
    raise exception 'Payment is already recorded for this order, so it cannot be cancelled';
  end if;

  -- Second factor — see edit_order_item / verify_editor_pin.
  v_approval := verify_editor_pin(p_outlet_id, p_editor_pin);
  if v_approval ? 'error' then
    return jsonb_build_object('ok', false, 'error', v_approval->>'error');
  end if;

  update orders
     set status = 'cancelled',
         cancel_reason = p_reason,
         cancelled_by = auth.uid(),
         cancelled_at = now()
   where id = p_order_id
   returning table_id into v_table_id;

  if v_table_id is not null and not exists (
    select 1 from orders
    where table_id = v_table_id
      and status not in ('completed', 'cancelled')
  ) then
    update tables set status = 'available' where id = v_table_id;
  end if;

  select jsonb_build_object(
           'order_number', o.order_number, 'invoice_number', o.invoice_number,
           'table_id', o.table_id, 'order_type', o.order_type,
           'status', o.status, 'total_amount', o.total_amount,
           'approved_by', v_approval->>'editor_email',
           'approved_by_id', v_approval->>'editor_id')
    into v_order
  from orders o where o.id = p_order_id;

  insert into app_activity_log
    (order_id, order_item_id, old_quantity, new_quantity, changed_by, changed_at,
     created_at, order_details, reason, activity)
  values (
    p_order_id, null, null, null,
    auth.uid(), now(), now(), v_order::json, trim(p_reason), 'orders.cancelled'
  );

  return jsonb_build_object('ok', true);
end;
$$;

grant execute on function cancel_order(uuid, uuid, text, text) to authenticated;


-- ---------------------------------------------------------------------------
-- cancel_invoice(): "cancel all" for a dine-in table sitting — cancels every
-- not-yet-cancelled order (round) sharing one invoice_number in ONE
-- transaction, with ONE editor approval for the whole table. Cancelling a
-- single round stays cancel_order() above.
--
-- Same rules as cancel_order: reason required; caller must be
-- manager/owner/admin of p_outlet_id and the invoice must belong to that
-- outlet (authorization raises, and is checked BEFORE editor credentials);
-- bad credentials return {ok:false,error}. Additionally refuses if ANY round
-- already has a payment recorded — a paid sitting can't be cancelled, and
-- cancelling "all but the paid one" would leave a half-cancelled invoice.
-- Settled-but-unpaid (completed) rounds ARE cancelled along with open ones.
-- Frees the table once at the end, and writes one app_activity_log row per
-- round cancelled (activity 'cancel_order', invoice + editor in
-- order_details) so the per-order trail matches single cancels.
-- ---------------------------------------------------------------------------
drop function if exists cancel_invoice(uuid, text, text, text, text);

-- Approval PIN (2026-11-30): approved with p_editor_pin only (docs/APPROVAL_PIN.md).
drop function if exists cancel_invoice(uuid, text, text, text, text);
drop function if exists cancel_invoice(uuid, text, text, text, text, text);
create or replace function cancel_invoice(
  p_outlet_id uuid,
  p_invoice_number text,
  p_reason text,
  p_editor_pin text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_approval jsonb;
  v_ids uuid[];
  v_table_ids uuid[];
  v_id uuid;
  v_tid uuid;
  v_order jsonb;
begin
  if p_reason is null or trim(p_reason) = '' then
    raise exception 'A reason is required to cancel an order';
  end if;

  if not exists (
    select 1 from profiles p
    where p.user_id = auth.uid()
      and has_permission('orders.cancel')
      and p.outlet_id = p_outlet_id
  ) then
    raise exception 'Not authorized, or invoice not found';
  end if;

  select array_agg(o.id order by o.order_number)
    into v_ids
  from orders o
  where o.outlet_id = p_outlet_id
    and o.invoice_number = p_invoice_number
    and o.status <> 'cancelled';

  if v_ids is null then
    raise exception 'No cancellable orders found for this invoice (already cancelled, or not found)';
  end if;

  if exists (
    select 1 from orders o
    where o.outlet_id = p_outlet_id
      and o.invoice_number = p_invoice_number
      and o.payment_details is not null
  ) then
    raise exception 'Payment is already recorded for this invoice, so it cannot be cancelled';
  end if;

  v_approval := verify_editor_pin(p_outlet_id, p_editor_pin);
  if v_approval ? 'error' then
    return jsonb_build_object('ok', false, 'error', v_approval->>'error');
  end if;

  select array_agg(distinct o.table_id) filter (where o.table_id is not null)
    into v_table_ids
  from orders o where o.id = any (v_ids);

  update orders
     set status = 'cancelled',
         cancel_reason = trim(p_reason),
         cancelled_by = auth.uid(),
         cancelled_at = now()
   where id = any (v_ids);

  foreach v_id in array v_ids loop
    select jsonb_build_object(
             'order_number', o.order_number, 'invoice_number', o.invoice_number,
             'table_id', o.table_id, 'order_type', o.order_type,
             'status', o.status, 'total_amount', o.total_amount,
             'cancelled_with', v_ids, 'scope', 'invoice',
             'approved_by', v_approval->>'editor_email',
             'approved_by_id', v_approval->>'editor_id')
      into v_order
    from orders o where o.id = v_id;

    insert into app_activity_log
      (order_id, order_item_id, old_quantity, new_quantity, changed_by, changed_at,
       created_at, order_details, reason, activity)
    values (v_id, null, null, null, auth.uid(), now(), now(), v_order::json,
            trim(p_reason), 'cancel_order');
  end loop;

  if v_table_ids is not null then
    foreach v_tid in array v_table_ids loop
      if not exists (
        select 1 from orders
        where table_id = v_tid and status not in ('completed', 'cancelled')
      ) then
        update tables set state = 'open' where id = v_tid;
      end if;
    end loop;
  end if;

  return jsonb_build_object('ok', true, 'cancelled', cardinality(v_ids));
end;
$$;

grant execute on function cancel_invoice(uuid, text, text, text) to authenticated;

-- ---------------------------------------------------------------------------
-- complete_order(): manual status change from the Orders List page (and the
-- same status flip the Android settle flow applies via the anon-key path in
-- src/main/supabaseClient.ts). Deliberately does NOT print here — printing
-- is its own separate action (see printOrder/isDuplicate in
-- printerManager.ts, and the settle flow in orderManager.ts).
--
-- Table grouping: a table can carry multiple separate dine-in orders at once
-- (rounds ordered separately). Completing ANY one of them completes every
-- still-open order on that same table together, so they settle and bill as
-- one batch. Pickup/delivery orders (table_id null) are unaffected — just
-- this one order completes.
--
-- Does NOT free the table — table release now happens only once payment is
-- recorded for the whole batch, via save_order_payment() below. This is a
-- deliberate change from the old "complete = table available again"
-- behavior: an order (or a table's whole batch) isn't fully done until
-- payment is recorded.
-- ---------------------------------------------------------------------------
create or replace function complete_order(p_order_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_outlet uuid;
begin
  select p.outlet_id into v_outlet
    from profiles p
   where p.user_id = auth.uid()
     and coalesce(p.is_active, true)
     and has_permission('orders.complete');
  if v_outlet is null
     or not exists (select 1 from orders o
                     where o.id = p_order_id and o.outlet_id = v_outlet) then
    raise exception 'Not authorized, or invoice not found';
  end if;

    update orders
       set status = 'completed',
           settled_at = coalesce(settled_at, now())
     where id = p_order_id;

 insert into app_activity_log
    (order_id, changed_by, changed_at, created_at,
     activity)
  values (
    p_order_id, auth.uid(), now(), now(), 'orders.completed'
  );

end;
$$;

grant execute on function complete_order(uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- complete_invoice(): complete EVERY open round of one invoice in one step.
-- Works the same for dine-in (several rounds share an invoice) and takeaway
-- (one order per invoice). Authorised by orders.complete and the caller's own
-- outlet; cancelled rounds are left alone and already completed ones are not
-- touched again. Returns how many orders were completed.
-- ---------------------------------------------------------------------------
create or replace function complete_invoice(p_invoice_number text)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_outlet uuid;
  v_count integer;
begin
  if p_invoice_number is null or btrim(p_invoice_number) = '' then
    raise exception 'An invoice number is required';
  end if;

  select p.outlet_id into v_outlet
    from profiles p
   where p.user_id = auth.uid()
     and coalesce(p.is_active, true)
     and has_permission('orders.complete');
  if v_outlet is null
     or not exists (select 1 from orders o
                     where o.invoice_number = p_invoice_number and o.outlet_id = v_outlet) then
    raise exception 'Not authorized, or invoice not found';
  end if;

  update orders
     set status = 'completed',
         settled_at = coalesce(settled_at, now())
   where outlet_id = v_outlet
     and invoice_number = p_invoice_number
     and status not in ('completed', 'cancelled');
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

grant execute on function complete_invoice(text) to authenticated;


-- ============================================================================
-- get_sales_by_order_type() / get_sales_by_type_bucketed(): order-type
-- statistics for the Sales Report page
-- ============================================================================
-- Same conventions as get_sales_report_uid: auth.uid() -> profiles.outlet_id
-- gate, status = 'completed' only (a sales report reflects closed
-- transactions, not open/cancelled ones), created_at in the caller's outlet timezone (my_timezone()) for
-- bucketing/filtering. order_type values ('dine-in' | 'pickup' | 'delivery')
-- are the confirmed FoodOrder.orderType union already used throughout
-- printerManager.ts — safe to reference by literal value here, unlike most
-- column names in this file which have needed hedging.

-- Range total — one row per type, for the whole selected date range. Backs
-- the three summary stat cards.
create or replace function get_sales_by_order_type(p_outlet_id uuid, p_from date, p_to date)
returns table (order_type text, order_count bigint)
language plpgsql
stable
security definer
set search_path = public
as $$
#variable_conflict use_column
declare
  v_outlet uuid := p_outlet_id;
  v_tz text := outlet_timezone(v_outlet);
begin
  if not has_permission('reports.view')
     or not exists (select 1 from outlets ol where ol.id = p_outlet_id and ol.org_id = current_org_id()) then
    raise exception 'Not allowed to see this report';
  end if;
  return query
  select o.order_type::text, count(*)::bigint as order_count
  from orders o
  where o.outlet_id = v_outlet
    and o.status = 'completed'
    and (o.created_at at time zone v_tz)::date between p_from and p_to
  group by o.order_type
  order by o.order_type;
end;
$$;

revoke all on function get_sales_by_order_type(uuid, date, date) from public;
grant execute on function get_sales_by_order_type(uuid, date, date) to authenticated;


-- Per-bucket breakdown — one row per day/month with a count per type,
-- pivoted server-side (via FILTER) into fixed columns so the client can
-- plot it directly as a grouped bar chart with no client-side reshaping.
create or replace function get_sales_by_type_bucketed(
  p_outlet_id uuid,
  p_from date,
  p_to date,
  p_bucket text default 'day'
)
returns table (
  bucket_date date,
  dine_in_count bigint,
  pickup_count bigint,
  delivery_count bigint
)
language plpgsql
stable
security definer
set search_path = public
as $$
#variable_conflict use_column
declare
  v_outlet uuid := p_outlet_id;
  v_tz text := outlet_timezone(v_outlet);
begin
  if not has_permission('reports.view')
     or not exists (select 1 from outlets ol where ol.id = p_outlet_id and ol.org_id = current_org_id()) then
    raise exception 'Not allowed to see this report';
  end if;
  return query
  select
    date_trunc(
      case when p_bucket = 'month' then 'month' else 'day' end,
      (o.created_at at time zone v_tz)
    )::date as bucket_date,
    count(*) filter (where o.order_type = 'dine_in')::bigint as dine_in_count,
    count(*) filter (where o.order_type = 'takeaway')::bigint as pickup_count,
    count(*) filter (where o.order_type = 'delivery')::bigint as delivery_count
  from orders o
  where o.outlet_id = v_outlet
    and o.status = 'completed'
    and (o.created_at at time zone v_tz)::date between p_from and p_to
  group by 1
  order by 1;
end;
$$;

revoke all on function get_sales_by_type_bucketed(uuid, date, date, text) from public;
grant execute on function get_sales_by_type_bucketed(uuid, date, date, text) to authenticated;

-- ============================================================================
-- RPC: get_top_items(p_outlet_id, p_from, p_to, p_limit)
-- ============================================================================
-- Top-selling items (by quantity sold) in the caller's outlet for the given
-- date range, from completed orders only. Same auth.uid()-via-profiles.user_id
-- resolution and role gate as get_sales_report_uid.
--
-- NOTE: order_items/menu_items column names (oi.quantity, oi.total_price,
-- oi.menu_item_id, mi.name) have NOT been verified against the real schema
-- the way orders/profiles columns were — if this also returns empty/errors,
-- check those column names next using the same approach (confirm real names,
-- fix here).

create or replace function get_top_items(p_outlet_id uuid, p_from date, p_to date, p_limit integer default 10)
returns table (
  menu_item_id uuid,
  name text,
  quantity_sold bigint,
  revenue numeric
)
language plpgsql
stable
security definer
set search_path = public
as $$
#variable_conflict use_column
declare
  v_outlet uuid := p_outlet_id;
  v_tz text := outlet_timezone(v_outlet);
begin
  if not has_permission('reports.view')
     or not exists (select 1 from outlets ol where ol.id = p_outlet_id and ol.org_id = current_org_id()) then
    raise exception 'Not allowed to see this report';
  end if;
  return query
  select
    mi.id as menu_item_id,
    mi.name::text,
    sum(oi.quantity)::bigint as quantity_sold,
    sum(oi.total_price)::numeric as revenue
  from order_items oi
  join orders o on o.id = oi.order_id
  join menu_items mi on mi.id = oi.menu_item_id
  where o.outlet_id = v_outlet
    and o.status = 'completed'
    and (o.created_at at time zone v_tz)::date between p_from and p_to
  group by mi.id, mi.name
  order by 3 desc
  limit p_limit;
end;
$$;

revoke all on function get_top_items(uuid, date, date, integer) from public;
grant execute on function get_top_items(uuid, date, date, integer) to authenticated;

-- Supports both report RPCs.
create index if not exists idx_orders_outlet_status_created
  on orders (outlet_id, status, created_at);

-- ============================================================================
-- RPC: get_sales_report_uid(p_outlet_id, p_from, p_to, p_bucket)
-- ============================================================================
-- Completed orders in the caller's outlet for the given date range,
-- aggregated by day or month (p_bucket = 'day' | 'month', default 'day').
-- Results are grouped by bucket only — one row per day/month, never per
-- order. Bucketing uses the caller's outlet local time (my_timezone(), default Asia/Kolkata) so a late-night order lands
-- in the correct business day rather than shifting across the UTC boundary.
--
-- Buckets by created_at (order-placed time), not a settlement timestamp —
-- confirmed as the intended semantics for this report.
--
-- p_bucket only feeds a CASE expression below (never concatenated into SQL),
-- so there's no injection surface from it; any value other than 'month' is
-- treated as 'day'.
--
-- Outlet and role are resolved from auth.uid() via profiles.user_id (NOT
-- profiles.id — that was the bug in the original version above), not from a
-- client parameter — this is the actual access boundary, the UI's
-- manager/owner/admin nav gating is convenience on top of this. Callers whose
-- profile isn't manager/owner/admin, or who have no outlet_id, get an
-- empty result rather than an error (keeps the client simple).

-- 2026-11-11: takes the outlet as p_outlet_id ; the old
-- (p_from, p_to, p_bucket) form is a wrapper at the end of this file (REPORTS: OLD SIGNATURES).
create or replace function get_sales_report_uid(p_outlet_id uuid, p_from date, p_to date, p_bucket text default 'day')
returns table (
  bucket_date date,
  order_count bigint,
  tax_total numeric,
  net_total numeric,
  avg_order_value numeric
)
language plpgsql
stable
security definer
set search_path = public
as $$
#variable_conflict use_column
declare
  v_outlet uuid := p_outlet_id;
  v_tz text := outlet_timezone(v_outlet);
begin
  if not has_permission('reports.view')
     or not exists (select 1 from outlets ol where ol.id = p_outlet_id and ol.org_id = current_org_id()) then
    raise exception 'Not allowed to see this report';
  end if;
  return query
  select
    date_trunc(
      case when p_bucket = 'month' then 'month' else 'day' end,
      (o.created_at at time zone v_tz)
    )::date as bucket_date,
    count(*)::bigint as order_count,
    sum(o.tax_amount) as tax_total,
    sum(o.total_amount) as net_total,
    round((sum(o.total_amount) / count(*))::numeric, 2) as avg_order_value
  from orders o
  where o.outlet_id = v_outlet
    and o.status = 'completed'
    and (o.created_at at time zone v_tz)::date between p_from and p_to
  group by 1
  order by 1;
end;
$$;

revoke all on function get_sales_report_uid(uuid, date, date, text) from public;
grant execute on function get_sales_report_uid(uuid, date, date, text) to authenticated;


-- ---------------------------------------------------------------------------
-- set_user_active(): soft delete (false) / reactivate (true). Never removes
-- the profile row or the underlying auth login.
-- ---------------------------------------------------------------------------
create or replace function set_user_active(p_user_id uuid, p_is_active boolean)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_org uuid := current_org_id();
begin
  if not has_permission('users.manage') or v_org is null then
    raise exception 'Only admins can change user status';
  end if;
  if p_user_id = auth.uid() and not p_is_active then
    raise exception 'You cannot deactivate your own account';
  end if;

  update profiles set is_active = p_is_active
   where user_id = p_user_id and org_id = v_org;
  if not found then
    raise exception 'User not found in your organization';
  end if;
end;
$$;

grant execute on function set_user_active(uuid, boolean) to authenticated;

-- ============================================================================
-- Multi-tenant helpers used by the app
-- ============================================================================
-- assert_can_create_user(): called by the create-user path BEFORE any login is
-- created. Verifies the caller may manage users, the outlet belongs to the
-- caller's organization and the role is a known one. Returns the caller's
-- organization id so the profile is created inside it.
create or replace function assert_can_create_user(p_outlet_id uuid, p_role text)
returns uuid
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_org uuid := current_org_id();
begin
  if not has_permission('users.manage') or v_org is null then
    raise exception 'Only admins can create users';
  end if;
  if p_role is null or p_role not in ('staff', 'manager', 'owner', 'admin', 'editor') then
    raise exception 'Unknown role';
  end if;
  if p_outlet_id is not null
     and not exists (select 1 from outlets o where o.id = p_outlet_id and o.org_id = v_org) then
    raise exception 'That outlet does not belong to your organization';
  end if;
  return v_org;
end;
$$;

grant execute on function assert_can_create_user(uuid, text) to authenticated;


-- ============================================================================
-- KOT BOARD (see the KOT BOARD section of db/schema.sql)
-- ============================================================================
-- get_kot_board(): everything the board needs in one call, for the caller's
-- outlet: the steps, the allowed moves, the waiting-time levels and the cards.
-- A card = the items of one OPEN order that have the same order_items.status
-- (hidden / final steps, and orders that are cancelled or already billed, are
-- left out), with ALL its items. Needs kot.view.

create or replace function kot_board_for(v_outlet uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  return jsonb_build_object(
    'now', now(),
    'statuses', (
      select coalesce(jsonb_agg(jsonb_build_object(
               'id', s.id, 'code', s.code, 'name', s.name, 'color', s.color,
               'action_label', s.action_label, 'sort_order', s.sort_order,
               'is_initial', s.is_initial, 'is_final', s.is_final,
               'show_on_board', s.show_on_board) order by s.sort_order), '[]'::jsonb)
        from kot_statuses s where s.outlet_id = v_outlet),
    'transitions', (
      select coalesce(jsonb_agg(jsonb_build_object('from', t.from_status, 'to', t.to_status)), '[]'::jsonb)
        from kot_transitions t join kot_statuses s on s.id = t.from_status
       where s.outlet_id = v_outlet),
    'levels', (
      select coalesce(jsonb_agg(jsonb_build_object(
               'id', l.id, 'name', l.name, 'from_minutes', l.from_minutes, 'color', l.color)
               order by l.from_minutes), '[]'::jsonb)
        from kot_time_levels l where l.outlet_id = v_outlet),
    'kots', (
      select coalesce(jsonb_agg(g.card order by g.created_at), '[]'::jsonb)
        from (
          select c.created_at,
                 jsonb_build_object(
                   'status_id', c.status_id,
                   'created_at', c.created_at,
                   'order_id', o.id,
                   'order_number', o.order_number, 'order_type', o.order_type,
                   'table_number', t.table_number,
                   'floor', nullif(btrim(coalesce(t.floor_area, '')), ''),
                   'customer_name', o.customer_name,
                   'notes', o.notes,
                   'kot_no', 1 + (select count(*) from orders e
                                   where o.order_type = 'dine_in' and e.outlet_id = o.outlet_id
                                     and e.id <> o.id and e.status <> 'cancelled'
                                     and e.order_number < o.order_number
                                     and ((o.invoice_number is not null and e.invoice_number = o.invoice_number)
                                          or (o.invoice_number is null and o.table_id is not null
                                              and e.table_id = o.table_id
                                              and e.status not in ('cancelled', 'completed')))),
                   'kot_count', 1 + (select count(*) from orders e
                                      where o.order_type = 'dine_in' and e.outlet_id = o.outlet_id
                                        and e.id <> o.id and e.status <> 'cancelled'
                                        and ((o.invoice_number is not null and e.invoice_number = o.invoice_number)
                                             or (o.invoice_number is null and o.table_id is not null
                                                 and e.table_id = o.table_id
                                                 and e.status not in ('cancelled', 'completed')))),
                   'items', (
                     select coalesce(jsonb_agg(jsonb_build_object(
                              'id', oi.id, 'name', coalesce(mi.name, 'Item'), 'quantity', oi.quantity,
                              'note', oi.notes, 'is_deleted', coalesce(oi.is_deleted, false),
                              'status_id', ks.id, 'status_code', oi.status)
                              order by oi.created_at nulls last, oi.id), '[]'::jsonb)
                       from order_items oi
                       left join menu_items mi on mi.id = oi.menu_item_id
                       left join kot_statuses ks on ks.outlet_id = v_outlet and ks.code = oi.status
                      where oi.order_id = o.id)
                 ) as card
            from (
              -- The card's step: the least advanced live dish among the steps on the board.
              select oi.order_id,
                     coalesce(min(oi.created_at), min(oi.kot_printed_at), now()) as created_at,
                     (array_agg(s.id order by s.sort_order))[1] as status_id
                from order_items oi
                join orders o2 on o2.id = oi.order_id
                join kot_statuses s on s.outlet_id = o2.outlet_id and s.code = oi.status
               where o2.outlet_id = v_outlet
                 and o2.status not in ('cancelled', 'completed')
                 and not coalesce(oi.is_deleted, false)
                 and oi.status <> 'cancelled'
                 and s.show_on_board and not s.is_final
               group by oi.order_id
            ) c
            join orders o on o.id = c.order_id
            left join tables t on t.id = o.table_id
        ) g)
  );
end;
$$;
revoke all on function kot_board_for(uuid) from public, anon, authenticated;

create or replace function get_kot_board(p_user_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_outlet uuid;
begin
   if not user_has_permission(p_user_id, 'kot.view') then
    raise exception 'Not allowed to see the KOT board';
  end if;
  select p.outlet_id into v_outlet
    from profiles p where p.user_id = p_user_id and coalesce(p.is_active, true);
  if v_outlet is null then
    raise exception 'Your account has no outlet';
  end if;

  return kot_board_for(v_outlet);
end;
$$;
grant execute on function get_kot_board(uuid) to authenticated;

-- move_kot(order, to, from): sets order_items.status of the order's items that
-- are in step `from` to step `to`, along ONE allowed transition (forward or
-- back, as defined in kot_transitions), and writes ONE app_activity_log row:
-- order_id, activity 'order.item.status.updated', changed_by = the user,
-- changed_at = now(), order_details {status-from, status-to}. Needs kot.move;
-- the order must belong to the caller's outlet. If nothing is in `from` any
-- more (someone else just moved it) it fails with a clear message.

drop function if exists kot_move_for(uuid, uuid, uuid, uuid, uuid);
create or replace function kot_move_for(p_actor uuid, v_outlet uuid, p_order_id uuid, p_to_status uuid, p_from_status uuid,
                                        p_reason text default null)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_from   text;
  v_to     text;
  v_items  jsonb;
  v_details jsonb;
begin
  select code into v_from from kot_statuses where id = p_from_status and outlet_id = v_outlet;
  select code into v_to   from kot_statuses where id = p_to_status   and outlet_id = v_outlet;
  if v_from is null or v_to is null then
    raise exception 'Unknown step';
  end if;

  -- Lock the items so two people cannot move the same card at once.
  perform 1
    from order_items oi join orders o on o.id = oi.order_id
   where oi.order_id = p_order_id and oi.status = v_from and o.outlet_id = v_outlet
     for update of oi;
  if not found then
    raise exception 'This KOT was just moved by someone else. Refresh the board.';
  end if;
  if not exists (select 1 from kot_transitions t where t.from_status = p_from_status and t.to_status = p_to_status) then
    raise exception 'That move is not allowed';
  end if;

  v_details := jsonb_build_object('status-from', v_from, 'status-to', v_to);
  if v_to = 'cancelled' then
    select coalesce(jsonb_agg(jsonb_build_object(
             'id', oi.id, 'name', coalesce(mi.name, 'Item'), 'quantity', oi.quantity,
             'unit_price', oi.unit_price, 'total_price', oi.total_price) order by oi.created_at), '[]'::jsonb)
      into v_items
      from order_items oi left join menu_items mi on mi.id = oi.menu_item_id
     where oi.order_id = p_order_id and oi.status = v_from and not coalesce(oi.is_deleted, false);
    v_details := v_details || jsonb_build_object('items', v_items);
  end if;

  update order_items set status = v_to where order_id = p_order_id and status = v_from;

  insert into app_activity_log
    (order_id, changed_by, changed_at, created_at, order_details, reason, activity)
  values (p_order_id, p_actor, now(), now(), v_details::json,
          coalesce(nullif(btrim(coalesce(p_reason, '')), ''), v_from || ' to ' || v_to),
          'order.item.status.updated');
end;
$$;
revoke all on function kot_move_for(uuid, uuid, uuid, uuid, uuid, text) from public, anon, authenticated;

create or replace function move_kot(p_user uuid, p_order_id uuid, p_to_status uuid, p_from_status uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_outlet uuid;
  v_mine   uuid;
begin
  if not user_has_permission(p_user, 'kot.move') then
    raise exception 'Not allowed to move KOTs';
  end if;
  select p.outlet_id into v_outlet from profiles p where p.user_id = p_user and coalesce(p.is_active, true);
  select p.outlet_id into v_mine   from profiles p where p.user_id = auth.uid() and coalesce(p.is_active, true);
  if v_outlet is null or v_outlet is distinct from v_mine then
    raise exception 'Your account has no outlet';
  end if;
  perform kot_move_for(p_user, v_outlet, p_order_id, p_to_status, p_from_status);
end;
$$;
grant execute on function move_kot(uuid, uuid, uuid, uuid) to authenticated;

-- kot_move_items_for(actor, outlet, order, items, to, from): moves the chosen dishes
-- of one order from step `from` to step `to` along ONE allowed transition. Every
-- chosen dish must still be in `from` (else "just changed on another screen").
-- Never to a 'cancelled' step: cancelling is done on the Orders list. Writes ONE
-- app_activity_log row: activity 'order.item.status.updated', order_details
-- {status-from, status-to, items: [{id, name, quantity}]}. Internal helper.
create or replace function kot_move_items_for(p_actor uuid, v_outlet uuid, p_order_id uuid, p_item_ids uuid[],
                                              p_to_status uuid, p_from_status uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_from  text;
  v_to    text;
  v_ids   uuid[];
  v_found int;
  v_items jsonb;
begin
  if not user_has_permission(p_actor, 'kot.move') then
    raise exception 'Not allowed to move KOTs';
  end if;
  select code into v_from from kot_statuses where id = p_from_status and outlet_id = v_outlet;
  select code into v_to   from kot_statuses where id = p_to_status   and outlet_id = v_outlet;
  if v_from is null or v_to is null then
    raise exception 'Unknown step';
  end if;
  if v_to = 'cancelled' then
    raise exception 'Dishes are cancelled on the Orders list, not on the KDS board';
  end if;
  v_ids := array(select distinct x from unnest(coalesce(p_item_ids, '{}'::uuid[])) x where x is not null);
  if cardinality(v_ids) = 0 then
    raise exception 'Choose the dishes to move';
  end if;
  if not exists (select 1 from kot_transitions t where t.from_status = p_from_status and t.to_status = p_to_status) then
    raise exception 'That move is not allowed';
  end if;

  -- Lock the order's dishes so two screens cannot move the same dish at once.
  perform 1
    from order_items oi join orders o on o.id = oi.order_id
   where oi.order_id = p_order_id and o.outlet_id = v_outlet
     and o.status not in ('cancelled', 'completed')
     for update of oi;
  if not found then
    raise exception 'Order not found';
  end if;

  select count(*) into v_found
    from order_items oi
   where oi.id = any(v_ids) and oi.order_id = p_order_id
     and oi.status = v_from and not coalesce(oi.is_deleted, false);
  if v_found <> cardinality(v_ids) then
    raise exception 'This dish was just changed on another screen. Refresh the board.';
  end if;

  select coalesce(jsonb_agg(jsonb_build_object('id', oi.id, 'name', coalesce(mi.name, 'Item'),
                                               'quantity', oi.quantity) order by oi.created_at, oi.id), '[]'::jsonb)
    into v_items
    from order_items oi left join menu_items mi on mi.id = oi.menu_item_id
   where oi.id = any(v_ids);

  update order_items set status = v_to where id = any(v_ids);

  insert into app_activity_log
    (order_id, changed_by, changed_at, created_at, order_details, reason, activity)
  values (p_order_id, p_actor, now(), now(),
          jsonb_build_object('status-from', v_from, 'status-to', v_to, 'items', v_items)::json,
          v_from || ' to ' || v_to, 'order.item.status.updated');
end;
$$;
revoke all on function kot_move_items_for(uuid, uuid, uuid, uuid[], uuid, uuid) from public, anon, authenticated;

-- move_kot_items_as(p_user, ...): the same move for a paired kitchen screen. The desktop
-- app (users.manage) calls it; the DEVICE'S USER needs kot.move and is recorded in the
-- activity log. Same-outlet only.
create or replace function move_kot_items(p_user uuid, p_order_id uuid, p_item_ids uuid[], p_to_status uuid, p_from_status uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_outlet uuid;
  v_mine   uuid;
begin
  if not user_has_permission(p_user, 'kot.move') then
    raise exception 'Not allowed to move KOTs';
  end if;
  select p.outlet_id into v_outlet from profiles p where p.user_id = p_user and coalesce(p.is_active, true);
  select p.outlet_id into v_mine   from profiles p where p.user_id = auth.uid() and coalesce(p.is_active, true);
  if v_outlet is null or v_outlet is distinct from v_mine then
    raise exception 'Your account has no outlet';
  end if;
  perform kot_move_items_for(p_user, v_outlet, p_order_id, p_item_ids, p_to_status, p_from_status);
end;
$$;
grant execute on function move_kot_items(uuid, uuid, uuid[], uuid, uuid) to authenticated;

-- get_kot_workflow(): the settings view. Steps in order with their button
-- label, flags, how many KOTs sit in each, and "back_to" as the 1-based
-- positions of the earlier steps a KOT may be moved back to; plus the levels.
-- Needs kot.manage.
create or replace function get_kot_workflow()
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_outlet uuid;
begin
  if not has_permission('kot.manage') then
    raise exception 'Only users with KOT access can view the workflow settings';
  end if;
  select p.outlet_id into v_outlet
    from profiles p where p.user_id = auth.uid() and coalesce(p.is_active, true);
  if v_outlet is null then
    raise exception 'Your account has no outlet';
  end if;
  perform seed_kot_workflow(v_outlet);

  return jsonb_build_object(
    'steps', (
      with pos as (
        select s.id, s.sort_order, row_number() over (order by s.sort_order) as p
          from kot_statuses s where s.outlet_id = v_outlet
      )
      select coalesce(jsonb_agg(jsonb_build_object(
               'id', s.id, 'code', s.code, 'name', s.name, 'color', s.color, 'action_label', s.action_label,
               'show_on_board', s.show_on_board, 'is_initial', s.is_initial, 'is_final', s.is_final,
               'kot_count', (select count(distinct oi.order_id) from order_items oi join orders oo on oo.id = oi.order_id where oo.outlet_id = s.outlet_id and oi.status = s.code),
               'back_to', (select coalesce(jsonb_agg(tp.p order by tp.p), '[]'::jsonb)
                             from kot_transitions t
                             join pos tp on tp.id = t.to_status
                            where t.from_status = s.id and tp.sort_order < s.sort_order)
             ) order by s.sort_order), '[]'::jsonb)
        from kot_statuses s where s.outlet_id = v_outlet),
    'levels', (
      select coalesce(jsonb_agg(jsonb_build_object(
               'name', l.name, 'from_minutes', l.from_minutes, 'color', l.color)
               order by l.from_minutes), '[]'::jsonb)
        from kot_time_levels l where l.outlet_id = v_outlet)
  );
end;
$$;
grant execute on function get_kot_workflow() to authenticated;

-- save_kot_workflow(steps, levels): replaces the outlet's workflow in one
-- transaction. steps = ordered array of {id?, name, color, action_label,
-- show_on_board, back_to:[positions]}. Rules: 2 to 12 steps with distinct
-- names; the first step is where KOTs start; the last is final (off the
-- board); forward is always to the next step; back_to may name earlier steps
-- only; a step that still holds KOTs cannot be removed. levels = array of
-- {name, from_minutes, color}: the first starts at 0 and the rest ascend.
-- Needs kot.manage.
create or replace function save_kot_workflow(p_steps jsonb, p_levels jsonb)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_outlet uuid;
  n        integer;
  i        integer;
  e        jsonb;
  v_id     uuid;
  v_ids    uuid[] := '{}';
  v_name   text;
  v_color  text;
  v_code   text;
  v_pos    integer;
  v_prev   integer := -1;
  m        integer;
  lv       jsonb;
begin
  if not has_permission('kot.manage') then
    raise exception 'Only users with KOT access can change the workflow';
  end if;
  select p.outlet_id into v_outlet
    from profiles p where p.user_id = auth.uid() and coalesce(p.is_active, true);
  if v_outlet is null then
    raise exception 'Your account has no outlet';
  end if;
  if p_steps is null or jsonb_typeof(p_steps) <> 'array' then
    raise exception 'Steps are required';
  end if;
  if p_levels is null or jsonb_typeof(p_levels) <> 'array' then
    raise exception 'Waiting-time levels are required';
  end if;
  n := jsonb_array_length(p_steps);
  if n < 2 or n > 6 then
    raise exception 'A workflow needs between 2 and 6 steps (one per status value)';
  end if;

  -- Names: present, short, distinct.
  if exists (select 1 from jsonb_array_elements(p_steps) s
              where char_length(btrim(coalesce(s->>'name', ''))) not between 1 and 30) then
    raise exception 'Every step needs a name of 1 to 30 characters';
  end if;
  if (select count(distinct lower(btrim(s->>'name'))) from jsonb_array_elements(p_steps) s) <> n then
    raise exception 'Step names must be different from each other';
  end if;

  -- A step that still holds KOTs cannot be removed.
  if exists (
    select 1 from kot_statuses ks
     where ks.outlet_id = v_outlet
       and ks.id not in (select nullif(s->>'id', '')::uuid from jsonb_array_elements(p_steps) s
                          where nullif(s->>'id', '') is not null)
       and exists (select 1 from order_items oi join orders oo on oo.id = oi.order_id
                    where oo.outlet_id = ks.outlet_id and oi.status = ks.code)
  ) then
    raise exception 'A step that still has KOTs cannot be removed. Move those KOTs first';
  end if;
  delete from kot_statuses ks
   where ks.outlet_id = v_outlet
     and ks.id not in (select nullif(s->>'id', '')::uuid from jsonb_array_elements(p_steps) s
                        where nullif(s->>'id', '') is not null);

  update kot_statuses set is_initial = false, is_final = false where outlet_id = v_outlet;

  for i in 1..n loop
    e := p_steps -> (i - 1);
    v_name := btrim(e->>'name');
    v_color := coalesce(nullif(e->>'color', ''), '#7f8c8d');
    if v_color !~ '^#[0-9a-fA-F]{6}$' then
      raise exception 'Step "%" has an invalid colour', v_name;
    end if;
    v_id := nullif(e->>'id', '')::uuid;
    if v_id is not null and not exists (select 1 from kot_statuses where id = v_id and outlet_id = v_outlet) then
      raise exception 'Unknown step';
    end if;

    if v_id is null then
      -- A new step maps to one of the values order_items.status may hold.
      v_code := lower(btrim(coalesce(e->>'code', '')));
      if v_code not in ('new', 'cancelled', 'confirmed', 'preparing', 'ready', 'served') then
        raise exception 'Step "%" needs a status value: new, cancelled, confirmed, preparing, ready or served', v_name;
      end if;
      if exists (select 1 from kot_statuses where outlet_id = v_outlet and code = v_code) then
        raise exception 'The status value "%" is already used by another step', v_code;
      end if;
      insert into kot_statuses (outlet_id, code, name, color, action_label, sort_order, is_initial, is_final, show_on_board)
      values (v_outlet, v_code, v_name, v_color, nullif(btrim(e->>'action_label'), ''), i * 10,
              i = 1, i = n,
              case when i = n then false else coalesce((e->>'show_on_board')::boolean, true) end)
      returning id into v_id;
    else
      update kot_statuses
         set name = v_name, color = v_color,
             action_label = nullif(btrim(e->>'action_label'), ''),
             sort_order = i * 10,
             is_initial = (i = 1), is_final = (i = n),
             show_on_board = case when i = n then false else coalesce((e->>'show_on_board')::boolean, true) end
       where id = v_id;
    end if;
    v_ids := v_ids || v_id;
  end loop;

  if (select code from kot_statuses where id = v_ids[1]) <> 'new' then
    raise exception 'The first step must stay the "New" step: every new item starts there';
  end if;
  if (select code from kot_statuses where id = v_ids[n]) <> 'served' then
    raise exception 'The last step must stay the "Served" step: it takes the card off the board';
  end if;

  delete from kot_transitions
   where from_status in (select id from kot_statuses where outlet_id = v_outlet);
  for i in 1..n loop
    if i < n then
      insert into kot_transitions (from_status, to_status) values (v_ids[i], v_ids[i + 1]);
    end if;
    e := p_steps -> (i - 1);
    if jsonb_typeof(e->'back_to') = 'array' then
      for v_pos in select (x)::integer from jsonb_array_elements_text(e->'back_to') x loop
        if v_pos < 1 or v_pos >= i then
          raise exception 'A step can only go back to an earlier step';
        end if;
        insert into kot_transitions (from_status, to_status) values (v_ids[i], v_ids[v_pos])
        on conflict do nothing;
      end loop;
    end if;
  end loop;

  -- Waiting-time levels.
  m := jsonb_array_length(p_levels);
  if m < 1 or m > 8 then
    raise exception 'Add between 1 and 8 waiting-time levels';
  end if;
  for i in 1..m loop
    lv := p_levels -> (i - 1);
    if char_length(btrim(coalesce(lv->>'name', ''))) not between 1 and 30 then
      raise exception 'Every level needs a name of 1 to 30 characters';
    end if;
    if coalesce(lv->>'color', '') !~ '^#[0-9a-fA-F]{6}$' then
      raise exception 'Level "%" has an invalid colour', lv->>'name';
    end if;
    if (lv->>'from_minutes') is null or (lv->>'from_minutes')::integer < 0 then
      raise exception 'Level start times must be 0 or more minutes';
    end if;
    if i = 1 and (lv->>'from_minutes')::integer <> 0 then
      raise exception 'The first level must start at 0 minutes';
    end if;
    if (lv->>'from_minutes')::integer <= v_prev then
      raise exception 'Level start times must increase';
    end if;
    v_prev := (lv->>'from_minutes')::integer;
  end loop;
  delete from kot_time_levels where outlet_id = v_outlet;
  insert into kot_time_levels (outlet_id, name, from_minutes, color)
  select v_outlet, btrim(l->>'name'), (l->>'from_minutes')::integer, l->>'color'
    from jsonb_array_elements(p_levels) l;
end;
$$;
grant execute on function save_kot_workflow(jsonb, jsonb) to authenticated;

-- ---------------------------------------------------------------------------
-- save_order_payment(): Table Dashboard Save button. Records how a table's
-- whole settled-and-unpaid batch was paid, then frees the table.
--
-- p_invoice_number only needs to identify ONE order in the batch (whichever the
-- card happened to carry) — the function resolves that order's table_id and
-- applies payment to every order on the table that is 'completed' with
-- payment_details still null (i.e. the batch complete_order() just closed).
-- This mirrors complete_order()'s "whole table settles together" model: the
-- printed bill was already the merged total for all of them, so payment is
-- recorded once for the group, not per individual order.
--
-- Pickup/delivery orders (table_id null) have no batch to join, so only
-- p_invoice_number itself is paid.
--
-- Part-payment amounts must sum to the GROUP total (every order's
-- total_amount added together), not just p_invoice_number's own total.
--
-- RACE GUARD: a new dine-in round can be created on this table (Android) in
-- the narrow window between the settle-print's batch being read and this
-- payment being saved (see orderManager.ts handleSettle) — that straggler
-- order lands on the table with status still NOT 'completed'. Freeing the
-- table here would then release it while a genuinely open, unbilled order
-- still sits on it. So the table is only freed when there is no other order
-- left on it that isn't completed or cancelled — same guard cancel_order()
-- above already applies. If a straggler exists, payment for the settled
-- batch is still recorded (that money IS accounted for), the table just
-- stays locked until the straggler is itself settled and paid too.
-- ---------------------------------------------------------------------------
create or replace function save_order_payment(
  p_invoice_number text,
  p_method text, -- 'card' | 'cash' | 'upi' | 'part-payment'
  p_cash_amount numeric default null,
  p_card_amount numeric default null,
  p_upi_amount numeric default null
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_table_id uuid;
  v_total numeric;
  v_sum numeric;
  v_recorded_at timestamptz := now();
begin
  if p_method not in ('card', 'cash', 'upi', 'part-payment') then
    raise exception 'Invalid payment method: %', p_method;
  end if;

  select o.table_id into v_table_id
  from orders o
  join profiles p on p.user_id = auth.uid()
  where o.invoice_number = p_invoice_number
    and has_permission('orders.complete')
    and p.outlet_id = o.outlet_id
    and o.status = 'completed';

  if not found then
    raise exception 'Not authorized, order not found, or order is not completed yet';
  end if;

  if v_table_id is not null then
    select sum(total_amount) into v_total
    from orders
    where table_id = v_table_id
      and status = 'completed'
      and payment_details is null;
  else
    select total_amount into v_total from orders where invoice_number = p_invoice_number;
  end if;

  if p_method = 'part-payment' then
    v_sum := coalesce(p_cash_amount, 0) + coalesce(p_card_amount, 0) + coalesce(p_upi_amount, 0);
    if round(v_sum, 2) != round(coalesce(v_total, 0), 2) then
      raise exception 'Part-payment amounts (%) do not match the order total (%)', v_sum, v_total;
    end if;
  end if;

  if v_table_id is not null then
    update orders
       set
       payment_status = 'completed',
       payment_method = p_method,
       paid_at = now(), 
       payment_details = jsonb_build_object(
         'method', p_method,
         'cashAmount', p_cash_amount,
         'cardAmount', p_card_amount,
         'upiAmount', p_upi_amount,
         'recordedAt', v_recorded_at
       )
     where table_id = v_table_id
       and invoice_number = p_invoice_number
       and status = 'completed'
       and payment_details is null;

    if not exists (
      select 1 from orders
      where table_id = v_table_id
        and status not in ('completed', 'cancelled')
    ) then
      update tables set status = 'available' where id = v_table_id;
    end if;
  else
    update orders
       set
        payment_status = 'completed',
        payment_method = p_method,
        paid_at = now(),
        payment_details = jsonb_build_object(
         'method', p_method,
         'cashAmount', p_cash_amount,
         'cardAmount', p_card_amount,
         'upiAmount', p_upi_amount,
         'recordedAt', v_recorded_at
       )
     where invoice_number = p_invoice_number;
  end if;
end;
$$;

grant execute on function save_order_payment(text, text, numeric, numeric, numeric) to authenticated;

-- ============================================================================
-- RPC: get_unprinted_kots()
-- ============================================================================
-- The "Unprinted KOTs" page: every open order of the caller's outlet that has
-- live line items not yet sent to the kitchen, with those items. Same scope
-- and permission as find_orders_with_pending_kot() (orders.view, own outlet).
-- Oldest order first so the longest-waiting ticket is on top.

create or replace function get_unprinted_kots()
returns table (
  order_id uuid,
  order_number text,
  order_type text,
  table_number text,
  customer_name text,
  waiter_name text,
  special_notes text,
  placed_at timestamptz,
  order_source text,
  device_name text,
  items jsonb
)
language sql
stable
security definer
set search_path = public
as $$
  select o.id,
         o.order_number,
         o.order_type,
         t.table_number,
         o.customer_name,
         p.first_name as waiter_name,
         o.notes as special_notes,
         coalesce(o.created_at, now()),
         o.order_source,
         o.placed_via_device,
         (select jsonb_agg(jsonb_build_object(
                   'name', coalesce(mi.name, 'Item'),
                   'quantity', oi.quantity,
                   'note', oi.notes)
                 order by oi.created_at nulls last, oi.id)
            from order_items oi
            left join menu_items mi on mi.id = oi.menu_item_id
           where oi.order_id = o.id
             and not oi.is_deleted
             and not oi.kot_printed)
  from orders o
  join profiles p on p.user_id = auth.uid()
                 and coalesce(p.is_active, true)
                 and p.outlet_id = o.outlet_id
  left join tables t on t.id = o.table_id
  where has_permission('orders.view')
    and o.status not in ('completed', 'cancelled')
    and exists (select 1 from order_items oi
                 where oi.order_id = o.id
                   and not oi.is_deleted
                   and not oi.kot_printed)
  order by coalesce(o.created_at, now()), o.order_number;
$$;

grant execute on function get_unprinted_kots() to authenticated;

-- Supports the pending-items lookup.
create index if not exists idx_order_items_pending
  on order_items (order_id) where kot_printed = false;

-- get_discount_options(): the discounts the signed-in user may offer, for the
-- discount dialog. { percents: [10, 20, 25], max_percent: 25,
-- can_complimentary: bool }. Empty for a user without orders.discount.
create or replace function get_discount_options()
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_outlet uuid;
  v_percents jsonb;
begin
  if not has_permission('orders.discount') then
    return jsonb_build_object('percents', '[]'::jsonb, 'max_percent', 0, 'can_complimentary', false);
  end if;
  select p.outlet_id into v_outlet
    from profiles p where p.user_id = auth.uid() and coalesce(p.is_active, true);
  select coalesce(jsonb_agg(d.percent order by d.percent), '[]'::jsonb) into v_percents
    from discount_presets d where d.outlet_id = v_outlet and d.is_active;
  return jsonb_build_object(
    'percents', v_percents,
    'max_percent', coalesce((select max(d.percent) from discount_presets d where d.outlet_id = v_outlet and d.is_active), 0),
    'can_complimentary', has_permission('orders.complimentary'));
end;
$$;
grant execute on function get_discount_options() to authenticated;

-- ============================================================================
-- set_order_discount(): discount an order or mark it complimentary
-- ============================================================================
-- p_order_ids: the order, or all rounds of a table (they bill together).
-- p_mode: 'percent' (value must be one of the outlet's active discount_presets),
--         'amount' (value > 0, ONE order only, at most the largest preset's share
--         of the order's value before tax), 'complimentary' (total 0, no tax;
--         needs orders.complimentary), or 'none' (removes a discount).
-- A reason (1 to 200 characters) is required except for 'none'.
-- Needs orders.discount; every order must be in the caller's outlet, not
-- cancelled, not completed and not paid. Totals are recomputed (tax on the
-- discounted value) and one app_activity_log row per order records who did
-- what: activity 'order.discount.updated', order_details with mode, value,
-- reason and the total before and after.
-- Returns [{order_id, discount_amount, tax_amount, total_amount}].
create or replace function set_order_discount(
  p_order_ids uuid[],
  p_mode      text,
  p_value     numeric default null,
  p_reason    text default null
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_outlet uuid;
  v_id     uuid;
  v_before numeric;
  v_reason text := nullif(btrim(coalesce(p_reason, '')), '');
  v_out    jsonb := '[]'::jsonb;
  v_max    numeric;
  r        record;
begin
  if not has_permission('orders.discount') then
    raise exception 'Not allowed to give discounts';
  end if;
  select p.outlet_id into v_outlet
    from profiles p where p.user_id = auth.uid() and coalesce(p.is_active, true);
  if v_outlet is null then
    raise exception 'Your account has no outlet';
  end if;
  if p_order_ids is null or coalesce(array_length(p_order_ids, 1), 0) = 0 then
    raise exception 'Choose an order';
  end if;
  if p_mode not in ('percent', 'amount', 'complimentary', 'none') then
    raise exception 'Unknown discount type';
  end if;
  if p_mode = 'complimentary' and not has_permission('orders.complimentary') then
    raise exception 'Not allowed to mark orders complimentary';
  end if;
  select max(d.percent) into v_max from discount_presets d where d.outlet_id = v_outlet and d.is_active;
  if p_mode in ('percent', 'amount') and v_max is null then
    raise exception 'No discount percentages are set up for this outlet';
  end if;
  if p_mode <> 'none' and (v_reason is null or char_length(v_reason) > 200) then
    raise exception 'A reason of 1 to 200 characters is required';
  end if;
  if p_mode = 'percent' and (p_value is null or not exists (
       select 1 from discount_presets d
        where d.outlet_id = v_outlet and d.is_active and d.percent = p_value)) then
    raise exception 'Choose one of the allowed discounts: %',
      (select string_agg(trim(trailing '.' from trim(trailing '0' from d.percent::text)) || '%', ', ' order by d.percent)
         from discount_presets d where d.outlet_id = v_outlet and d.is_active);
  end if;
  if p_mode = 'amount' then
    if p_value is null or p_value <= 0 then
      raise exception 'A discount amount must be more than 0';
    end if;
    if array_length(p_order_ids, 1) > 1 then
      raise exception 'A fixed amount can only be given on one order. Use a percentage for several orders';
    end if;
  end if;

  for v_id in select distinct x from unnest(p_order_ids) x loop
    select o.* into r from orders o
     where o.id = v_id and o.outlet_id = v_outlet
       for update;
    if not found then
      raise exception 'Order not found';
    end if;
    if r.status in ('cancelled', 'completed') then
      raise exception 'Order #% is already % so its discount cannot be changed', r.order_number, r.status;
    end if;
    if r.payment_details is not null then
      raise exception 'Payment is already recorded for order #%', r.order_number;
    end if;
    v_before := coalesce(r.total_amount, 0);

    if p_mode = 'amount' then
      -- no more than the largest allowed percentage of the order's value (before tax, with packaging)
      if p_value > round((coalesce(r.subtotal_amount, 0) + coalesce(r.container_amount, 0)) * v_max / 100, 2) then
        raise exception 'A discount of % is more than the % allowed (% of the order value of %)',
          p_value, round((coalesce(r.subtotal_amount, 0) + coalesce(r.container_amount, 0)) * v_max / 100, 2),
          v_max, coalesce(r.subtotal_amount, 0) + coalesce(r.container_amount, 0);
      end if;
    end if;

    update orders
       set discount_type  = case when p_mode in ('percent', 'amount') then p_mode end,
           discount_value = case when p_mode in ('percent', 'amount') then p_value end,
           is_complimentary = (p_mode = 'complimentary'),
           discount_reason = case when p_mode = 'none' then null else v_reason end,
           discount_by = case when p_mode = 'none' then null else auth.uid() end,
           discount_at = case when p_mode = 'none' then null else now() end
     where id = v_id;
    perform recompute_order_totals(v_id);

    insert into app_activity_log
      (order_id, changed_by, changed_at, created_at, order_details, reason, activity)
    select v_id, auth.uid(), now(), now(),
           jsonb_build_object('mode', p_mode, 'value', p_value,
                              'discount_amount', o.discount_amount,
                              'total_before', v_before, 'total_after', o.total_amount)::json, 
           coalesce(CONCAT(p_value, '% discount - ', v_reason), 'discount removed'), 'order.discount.updated'
      from orders o where o.id = v_id;

    v_out := v_out || (select jsonb_build_object(
               'order_id', o.id, 'discount_amount', o.discount_amount,
               'tax_amount', o.tax_amount, 'total_amount', o.total_amount)
               from orders o where o.id = v_id);
  end loop;
  return v_out;
end;
$$;
grant execute on function set_order_discount(uuid[], text, numeric, text) to authenticated;

-- get_order_discounts(): the discount / complimentary details of some orders,
-- for the order details screen. Needs orders.view; only orders of the caller's
-- outlet are returned, and only those that have a discount.
-- Returns [{order_id, order_number, mode, value, amount, reason, by_name, at}]
-- where mode is 'percent', 'amount' or 'complimentary'.
create or replace function get_order_discounts(p_order_ids uuid[])
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'order_id', o.id,
           'order_number', o.order_number,
           'mode', case when o.is_complimentary then 'complimentary' else o.discount_type end,
           'value', o.discount_value,
           'amount', coalesce(o.discount_amount, 0),
           'reason', o.discount_reason,
           'by_name', coalesce(nullif(btrim(b.first_name), ''), b.email),
           'at', o.discount_at) order by o.order_number), '[]'::jsonb)
    from orders o
    join profiles me on me.user_id = auth.uid()
    left join profiles b on b.user_id = o.discount_by
   where o.id = any(p_order_ids)
     and o.outlet_id = me.outlet_id
     and has_permission('orders.view')
     and (o.is_complimentary or o.discount_type is not null);
$$;
grant execute on function get_order_discounts(uuid[]) to authenticated;

-- ============================================================================
-- Discount settings (Settings > Discounts)
-- ============================================================================
-- get_discount_settings(): the outlet's allowed discount percentages, active or
-- not, lowest first. Needs discount.manage.
-- Returns { percents: [{percent, is_active}], max_percent }.
create or replace function get_discount_settings()
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_outlet uuid;
begin
  if not has_permission('discount.manage') then
    raise exception 'Not allowed to change discount settings';
  end if;
  select p.outlet_id into v_outlet
    from profiles p where p.user_id = auth.uid() and coalesce(p.is_active, true);
  if v_outlet is null then
    raise exception 'Your account has no outlet';
  end if;
  return jsonb_build_object(
    'percents', (select coalesce(jsonb_agg(jsonb_build_object('percent', d.percent, 'is_active', d.is_active)
                                           order by d.percent), '[]'::jsonb)
                   from discount_presets d where d.outlet_id = v_outlet),
    'max_percent', coalesce((select max(d.percent) from discount_presets d
                              where d.outlet_id = v_outlet and d.is_active), 0));
end;
$$;
grant execute on function get_discount_settings() to authenticated;

-- save_discount_presets(rows): replaces the outlet's list in one step.
-- rows = [{percent, is_active}]: 1 to 10 distinct percentages, each above 0 and
-- below 100 (two decimals at most); at least one must be active. The largest
-- active one becomes the cap for percentages and fixed amounts. Discounts
-- already given are not touched. Needs discount.manage.
create or replace function save_discount_presets(p_rows jsonb)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_outlet uuid;
  n integer;
  e jsonb;
  v_pct numeric;
  v_seen numeric[] := '{}';
  v_active integer := 0;
begin
  if not has_permission('discount.manage') then
    raise exception 'Not allowed to change discount settings';
  end if;
  select p.outlet_id into v_outlet
    from profiles p where p.user_id = auth.uid() and coalesce(p.is_active, true);
  if v_outlet is null then
    raise exception 'Your account has no outlet';
  end if;
  if p_rows is null or jsonb_typeof(p_rows) <> 'array' then
    raise exception 'The list of discounts is required';
  end if;
  n := jsonb_array_length(p_rows);
  if n < 1 or n > 10 then
    raise exception 'Keep between 1 and 10 discount percentages';
  end if;
  for e in select x from jsonb_array_elements(p_rows) x loop
    v_pct := (e->>'percent')::numeric;
    if v_pct is null or v_pct <= 0 or v_pct >= 100 or v_pct <> round(v_pct, 2) then
      raise exception 'A discount must be above 0 and below 100, with at most two decimals';
    end if;
    if v_pct = any(v_seen) then
      raise exception 'The discount % is listed twice', v_pct;
    end if;
    v_seen := v_seen || v_pct;
    if coalesce((e->>'is_active')::boolean, true) then v_active := v_active + 1; end if;
  end loop;
  if v_active = 0 then
    raise exception 'At least one discount percentage must stay active';
  end if;

  delete from discount_presets where outlet_id = v_outlet and percent <> all (v_seen);
  insert into discount_presets (outlet_id, percent, is_active)
  select v_outlet, (x->>'percent')::numeric, coalesce((x->>'is_active')::boolean, true)
    from jsonb_array_elements(p_rows) x
  on conflict (outlet_id, percent) do update set is_active = excluded.is_active;

end;
$$;
grant execute on function save_discount_presets(jsonb) to authenticated;

-- ============================================================================
-- MOBILE DEVICE PAIRING (see docs/DEVICE_PAIRING.md)
-- ============================================================================
-- get_device_owner(): called by the desktop app WITH THE PHONE'S LOGIN when a
-- phone pairs with a one-time code. Returns who that login is, so the desktop
-- can bind the new device to them. No permission needed: it only tells a user
-- about themselves.
create or replace function get_device_owner()
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object(
           'user_id', p.user_id,
           'name', coalesce(nullif(btrim(p.first_name), ''), p.email, 'User'),
           'outlet_id', p.outlet_id,
           'is_active', coalesce(p.is_active, true))
    from profiles p
   where p.user_id = auth.uid();
$$;
grant execute on function get_device_owner() to authenticated;

-- device_owner_status(user ids): called periodically by the desktop app (signed
-- in as a user with users.manage) to learn whether the owners of paired phones
-- are still active and still in the caller's outlet. Unknown ids are reported
-- as inactive. Needs users.manage; only the caller's own outlet is considered.
create or replace function device_owner_status(p_user_ids uuid[])
returns table (user_id uuid, is_active boolean, in_outlet boolean)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_outlet uuid;
begin
  if not has_permission('orders.place') then
    raise exception 'Only users who manage users can check paired devices';
  end if;
  select p.outlet_id into v_outlet
    from profiles p where p.user_id = auth.uid() and coalesce(p.is_active, true);
  return query
    select u.id,
           coalesce(p.is_active, true) and p.user_id is not null,
           p.outlet_id is not distinct from v_outlet and p.user_id is not null
      from unnest(p_user_ids) as u(id)
      left join profiles p on p.user_id = u.id;
end;
$$;
grant execute on function device_owner_status(uuid[]) to authenticated;

-- ============================================================================
-- MY ORDERS (phone): the waiter's unsettled orders
-- ============================================================================
-- get_my_orders(p_waiter_id): called by the desktop app (users.manage) on behalf
-- of a paired phone, GET /api/orders/mine. Returns the orders THAT waiter placed
-- (orders.waiter_id) in the desktop's outlet which are neither completed
-- (settled) nor cancelled, oldest first, each with its items. Deleted items are
-- left out; cancelled items stay, with status 'cancelled'.
-- Returns [{ order_id, order_number, table_id, table_number, floor, outlet,
--            status, total, order_type, created_at,
--            items:[{ id, name, quantity, status }] }]
create or replace function get_my_orders(p_waiter_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_outlet uuid;
begin
  if not has_permission('orders.place') then
    raise exception 'Only the desktop app of this outlet can read a waiter''s orders';
  end if;
  select p.outlet_id into v_outlet
    from profiles p where p.user_id = auth.uid() and coalesce(p.is_active, true);
  if v_outlet is null then
    raise exception 'Your account has no outlet';
  end if;

  return (
    select coalesce(jsonb_agg(jsonb_build_object(
             'order_id', o.id,
             'order_number', o.order_number,
             'table_id', o.table_id,
             'table_number', t.table_number,
             'floor', t.floor_area,
             'outlet', ou.name,
             'status', o.status,
             'total', coalesce(o.total_amount, 0),
             'order_type', o.order_type,
             'created_at', o.created_at,
             'notes', nullif(btrim(o.notes), ''),
             'items', (
               select coalesce(jsonb_agg(jsonb_build_object(
                        'id', oi.id, 'name', mi.name,
                        'quantity', oi.quantity, 'status', oi.status,
                        'note', nullif(btrim(oi.notes), ''))
                        order by oi.created_at, oi.id), '[]'::jsonb)
                 from order_items oi
                 join menu_items mi on mi.id = oi.menu_item_id
                where oi.order_id = o.id and not coalesce(oi.is_deleted, false))
           ) order by o.created_at, o.id), '[]'::jsonb)
      from orders o
      left join tables t on t.id = o.table_id
      left join outlets ou on ou.id = o.outlet_id
     where o.outlet_id = v_outlet
       and o.waiter_id = p_waiter_id
       and o.status not in ('completed', 'cancelled')
  );
end;
$$;
grant execute on function get_my_orders(uuid) to authenticated;


-- mark_item_served(order, item, waiter): called by the desktop app (users.manage)
-- for a paired phone, POST /api/orders/{orderId}/items/{itemId}/served.
-- Sets ONE item to 'served' when the item is in an order that THIS waiter placed
-- (orders.waiter_id) in the desktop's outlet and that is not completed or
-- cancelled. Only an item the kitchen marked 'ready' can be served; a cancelled or
-- deleted item cannot. An item that is
-- already served answers { already: true } and changes nothing (safe to retry).
-- Writes one app_activity_log row ('order.item.status.updated', changed_by = the
-- waiter). Returns { ok, already, order_id, item_id, status, from_status }.
create or replace function mark_item_served(p_order_id uuid, p_item_id uuid, p_waiter_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_outlet uuid;
  v_order  orders%rowtype;
  v_status text;
begin
  if not has_permission('orders.place') then
    raise exception 'Only the desktop app of this outlet can mark items served for a phone';
  end if;
  select p.outlet_id into v_outlet
    from profiles p where p.user_id = auth.uid() and coalesce(p.is_active, true);
  if v_outlet is null then
    raise exception 'Your account has no outlet';
  end if;

  select * into v_order from orders
   where id = p_order_id and outlet_id = v_outlet and waiter_id = p_waiter_id;
  if not found then
    raise exception 'Order not found';
  end if;
  if v_order.status in ('completed', 'cancelled') then
    raise exception 'This order is already %', v_order.status;
  end if;

  select oi.status into v_status from order_items oi
   where oi.id = p_item_id and oi.order_id = p_order_id and not coalesce(oi.is_deleted, false)
     for update;
  if not found then
    raise exception 'Item not found';
  end if;
  if v_status = 'served' then
    return jsonb_build_object('ok', true, 'already', true, 'order_id', p_order_id,
                              'item_id', p_item_id, 'status', 'served', 'from_status', v_status);
  end if;
  if v_status = 'cancelled' then
    raise exception 'A cancelled item cannot be served';
  end if;
  if v_status <> 'ready' then
    raise exception 'The kitchen has not marked this item ready yet';
  end if;

  update order_items set status = 'served' where id = p_item_id;

  insert into app_activity_log
    (order_id, changed_by, changed_at, created_at, order_details, reason, activity)
  values (p_order_id, p_waiter_id, now(), now(),
          jsonb_build_object('status-from', v_status, 'status-to', 'served', 'item_id', p_item_id)::json,
          v_status || ' to served', 'order.item.status.updated');

  return jsonb_build_object('ok', true, 'already', false, 'order_id', p_order_id,
                            'item_id', p_item_id, 'status', 'served', 'from_status', v_status);
end;
$$;
grant execute on function mark_item_served(uuid, uuid, uuid) to authenticated;


-- ============================================================================
-- SALES BY WAITER (incentive report)
-- ============================================================================
-- get_sales_by_waiter(from, to): completed (settled) orders of the caller's
-- outlet in the date range (outlet local time, like the other reports), one row
-- per waiter (orders.waiter_id), best seller first. Needs reports.view AND reports.incentive.
--   order_count    orders (a table with 2 rounds counts 2)
--   invoice_count  distinct invoices (a table with 2 rounds counts 1)
--   items_sold     units sold, deleted and cancelled items excluded
--   subtotal       value of the items before tax and discount
--   discount_total discounts given
--   tax_total      tax
--   sales_excl_tax total_amount - tax_amount: what the sale is worth before tax
--   total_sales    total_amount: what the guests paid
--   eligible_sales value before tax of the lines that earn an incentive
--   incentive_total  the incentive earned, from the rule copied onto each line:
--                  'percent' = value % of the line value before tax (discounts are
--                  not deducted); 'fixed' = value per unit sold.
-- Orders with no waiter are grouped as 'Unassigned' (waiter_id null).
create or replace function get_sales_by_waiter(p_outlet_id uuid, p_from date, p_to date)
returns table (
  waiter_id uuid,
  waiter_name text,
  order_count bigint,
  invoice_count bigint,
  items_sold numeric,
  subtotal numeric,
  discount_total numeric,
  tax_total numeric,
  sales_excl_tax numeric,
  total_sales numeric,
  avg_order_value numeric,
  eligible_sales numeric,
  incentive_total numeric
)
language plpgsql
stable
security definer
set search_path = public
as $$
#variable_conflict use_column
declare
  v_outlet uuid := p_outlet_id;
  v_tz text := outlet_timezone(v_outlet);
begin
  if not has_permission('reports.view') or not has_permission('reports.incentive')
     or not exists (select 1 from outlets ol where ol.id = p_outlet_id and ol.org_id = current_org_id()) then
    raise exception 'Not allowed to see this report';
  end if;
  return query
  with me as (
    select v_outlet as outlet_id
  ),
  mine as (
    select o.*
      from orders o join me on o.outlet_id = me.outlet_id
     where o.status = 'completed'
       and (o.created_at at time zone v_tz)::date between p_from and p_to
  ),
  per_order as (
    select m.waiter_id,
           m.id as order_id,
           m.invoice_number,
           coalesce(m.subtotal_amount, 0) as subtotal,
           coalesce(m.discount_amount, 0) as discount,
           coalesce(m.tax_amount, 0) as tax,
           coalesce(m.total_amount, 0) as total,
           l.qty, l.eligible, l.incentive
      from mine m
      cross join lateral (
        select coalesce(sum(oi.quantity), 0) as qty,
               coalesce(sum(v.net) filter (where oi.incentive_type is not null), 0) as eligible,
               coalesce(sum(case oi.incentive_type
                              when 'percent' then v.net * oi.incentive_value / 100
                              when 'fixed' then oi.quantity * oi.incentive_value
                              else 0 end), 0) as incentive
          from order_items oi
          cross join lateral (
            select case when coalesce(oi.price_includes_tax, false)
                        then coalesce(oi.total_price, 0) * 100 / (100 + coalesce(oi.tax_rate_percent, 0))
                        else coalesce(oi.total_price, 0) end as net
          ) v
         where oi.order_id = m.id and not coalesce(oi.is_deleted, false) and oi.status <> 'cancelled'
      ) l
  )
  select po.waiter_id,
         coalesce(nullif(trim(max(p.first_name)), ''), 
                  case when po.waiter_id is null then 'Unassigned' else 'Unknown' end) as waiter_name,
         count(*)::bigint as order_count,
         count(distinct coalesce(po.invoice_number, po.order_id::text))::bigint as invoice_count,
         sum(po.qty) as items_sold,
         sum(po.subtotal) as subtotal,
         sum(po.discount) as discount_total,
         sum(po.tax) as tax_total,
         sum(po.total - po.tax) as sales_excl_tax,
         sum(po.total) as total_sales,
         round(sum(po.total) / count(*), 2) as avg_order_value,
         round(sum(po.eligible), 2) as eligible_sales,
         round(sum(po.incentive), 2) as incentive_total
    from per_order po
    left join profiles p on p.user_id = po.waiter_id
   group by po.waiter_id
   order by sum(po.total) desc, 2;
end;
$$;
revoke all on function get_sales_by_waiter(uuid, date, date) from public;
grant execute on function get_sales_by_waiter(uuid, date, date) to authenticated;

-- get_kot_settings(): called by the desktop app (orders.place). The outlet's
-- overdue (waiting-time) levels and kitchen steps, so phones can colour an
-- order by how long it has waited and show the same step names and colours.
-- Returns { now, steps:[{code,name,color,sort_order,is_final,notify_waiter}],
--           levels:[{name,from_minutes,color,notify}] }.
create or replace function get_kot_settings(p_waiter_id  uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_outlet uuid;
begin
  if p_waiter_id is null then
    raise exception 'Not authenticated';
  end if;
  if not has_permission('orders.place') then
    raise exception 'Only the desktop app of this outlet can read the KOT settings';
  end if;
  select p.outlet_id into v_outlet
    from profiles p where p.user_id = p_waiter_id and coalesce(p.is_active, true);
  if v_outlet is null then
    raise exception 'Your account has no outlet';
  end if;
  --perform seed_kot_workflow(v_outlet);
  return jsonb_build_object(
    'now', now(),
    'steps', (
      select coalesce(jsonb_agg(jsonb_build_object(
               'code', s.code, 'name', s.name, 'color', s.color, 'sort_order', s.sort_order,
               'is_final', s.is_final, 'notify_waiter', s.notify_waiter) order by s.sort_order), '[]'::jsonb)
        from kot_statuses s where s.outlet_id = v_outlet),
    'levels', (
      select coalesce(jsonb_agg(jsonb_build_object(
               'name', l.name, 'from_minutes', l.from_minutes, 'color', l.color, 'notify', l.notify)
               order by l.from_minutes), '[]'::jsonb)
        from kot_time_levels l where l.outlet_id = v_outlet)
  );
end;
$$;
grant execute on function get_kot_settings(uuid) to authenticated;

-- ============================================================================
-- PHONE NOTIFICATIONS (LAN): what the desktop app watches
-- ============================================================================
-- get_phone_orders(): called by the desktop app (users.manage). Returns, for
-- every open order that was placed from a paired phone, its KOT state, so the
-- desktop can tell the phone that placed it when the status changes or the
-- order waits too long. Also returns the outlet's notification settings
-- (which steps notify the waiter, from which waiting level to alert).
-- Orders placed from a phone in the last 12 hours that are not completed
-- (cancelled ones stay in so the phone hears of the cancellation).
-- Returns { now, steps:[{code,name,notify_waiter}], levels:[{name,from_minutes,notify}],
--           orders:[{order_id,order_number,device_id,user_id,table_number,order_type,
--                    status,created_at,statuses:{code:count}, since: oldest item time in
--                    its earliest unfinished status}] }
create or replace function get_phone_orders()
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_outlet uuid;
begin
  if not has_permission('orders.place') then
    raise exception 'Only the desktop app of this outlet can read phone orders';
  end if;
  select p.outlet_id into v_outlet
    from profiles p where p.user_id = auth.uid() and coalesce(p.is_active, true);
  if v_outlet is null then
    raise exception 'Your account has no outlet';
  end if;

  return jsonb_build_object(
    'now', now(),
    'steps', (
      select coalesce(jsonb_agg(jsonb_build_object(
               'code', s.code, 'name', s.name, 'notify_waiter', s.notify_waiter,
               'sort_order', s.sort_order) order by s.sort_order), '[]'::jsonb)
        from kot_statuses s where s.outlet_id = v_outlet),
    'levels', (
      select coalesce(jsonb_agg(jsonb_build_object(
               'name', l.name, 'from_minutes', l.from_minutes, 'notify', l.notify)
               order by l.from_minutes), '[]'::jsonb)
        from kot_time_levels l where l.outlet_id = v_outlet),
    'orders', (
      select coalesce(jsonb_agg(jsonb_build_object(
               'order_id', o.id, 'order_number', o.order_number,
               'device_id', o.placed_via_device_id, 'user_id', o.waiter_id,
               'table_number', t.table_number, 'order_type', o.order_type,
               'status', o.status, 'created_at', o.created_at,
               'statuses', (select coalesce(jsonb_object_agg(x.status, x.n), '{}'::jsonb)
                              from (select oi.status, count(*) as n
                                      from order_items oi
                                     where oi.order_id = o.id and not coalesce(oi.is_deleted, false)
                                     group by oi.status) x),
               'since', (select min(coalesce(oi.created_at, o.created_at))
                           from order_items oi
                          where oi.order_id = o.id and not coalesce(oi.is_deleted, false)
                            and oi.status not in ('served', 'cancelled'))
             ) order by o.created_at), '[]'::jsonb)
        from orders o
        left join tables t on t.id = o.table_id
       where o.outlet_id = v_outlet
         and o.placed_via_device_id is not null
         and coalesce(o.created_at, now()) > now() - interval '12 hours'
         and o.status <> 'completed')
  );
end;
$$;
grant execute on function get_phone_orders() to authenticated;

-- ============================================================================
-- MENU AVAILABILITY REPORT (from menu_availability_log)
-- ============================================================================
-- get_menu_availability(from, to): when items were turned off, why, and for how long, in the
-- caller's outlet (needs reports.view AND reports.menu_availability). Dates are outlet local dates, like the other reports.
-- An "off period" runs from an 'off' log row to the next 'on' row of the same item (still open
-- = off now). Counts use the periods that STARTED in the range; downtime counts the hours of any
-- period that overlaps the range (an item left off over the weekend counts on both sides).
-- Reasons starting 'Other - ' are grouped as 'Other' in the breakdowns.
-- Estimated lost sales: for every hour an item was off, the units it normally sells in that same
-- hour of the same weekday (average of the 4 previous weeks, completed orders), times the price
-- it sold at (menu price if it had no sales). Hours the outlet is closed sell nothing, so they
-- add nothing. It is an estimate, not a measured loss.
-- Returns { summary, items[], reasons[], category_events[], timeline[], staff[], by_weekday[],
--           by_hour[], currently_off[] }.
create or replace function get_menu_availability(p_outlet_id uuid, p_from date, p_to date)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_outlet uuid;
  v_tz text;
  v_ws timestamp;
  v_we timestamp;
  v_now timestamp;
  v_result jsonb;
begin
  if not has_permission('reports.view') or not has_permission('reports.menu_availability')
     or not exists (select 1 from outlets ol where ol.id = p_outlet_id and ol.org_id = current_org_id()) then
    raise exception 'Not allowed to see this report';
  end if;
  v_outlet := p_outlet_id;
  v_tz := outlet_timezone(v_outlet);
  v_ws := p_from::timestamp;
  v_we := (p_to + 1)::timestamp;
  v_now := now() at time zone v_tz;

  with logrows as (
    select l.*,
           lead(l.action) over w as next_action,
           lead(l.changed_at) over w as next_at
      from menu_availability_log l
     where l.outlet_id = v_outlet
    window w as (partition by l.menu_item_id order by l.changed_at, l.id)
  ),
  periods as (
    select r.id, r.menu_item_id, r.item_name, r.category_id, r.reason,
           case when r.reason like 'Other - %' then 'Other' else r.reason end as reason_grp,
           r.changed_by_name, r.scope, r.batch_id,
           (r.changed_at at time zone v_tz) as off_local,
           case when r.next_action = 'on' then (r.next_at at time zone v_tz) end as on_local
      from logrows r
     where r.action = 'off'
  ),
  clipped as (
    select p.*,
           greatest(p.off_local, v_ws) as lo,
           least(coalesce(p.on_local, v_now), v_we, v_now) as hi,
           (p.off_local >= v_ws and p.off_local < v_we) as starts_in
      from periods p
  ),
  inwin as (
    select c.*, greatest(0, extract(epoch from (c.hi - c.lo)) / 3600.0) as hours,
           extract(epoch from (coalesce(c.on_local, v_now) - c.off_local)) / 3600.0 as full_hours
      from clipped c
     where c.starts_in or c.lo < c.hi
  ),
  lost as (
    select i.id as period_id,
           sum(h.frac * h.exp_units) as units,
           sum(h.frac * h.exp_units * coalesce(h.avg_price, mi.price, 0)) as value
      from inwin i
      left join menu_items mi on mi.id = i.menu_item_id
      cross join lateral (
        select b.frac, e.exp_units, e.avg_price
          from (select g as b0,
                       greatest(0, extract(epoch from (least(g + interval '1 hour', i.hi) - greatest(g, i.lo))) / 3600.0) as frac
                  from generate_series(date_trunc('hour', i.lo), i.hi, interval '1 hour') g) b
          cross join lateral (
            select coalesce(sum(oi.quantity), 0) / 4.0 as exp_units,
                   avg(oi.unit_price) as avg_price
              from order_items oi
              join orders o on o.id = oi.order_id
             where oi.menu_item_id = i.menu_item_id
               and o.outlet_id = v_outlet
               and o.status = 'completed'
               and not coalesce(oi.is_deleted, false)
               and oi.status <> 'cancelled'
               and o.created_at >= (b.b0 - interval '29 days') at time zone v_tz
               and o.created_at <  b.b0 at time zone v_tz
               and date_trunc('hour', o.created_at at time zone v_tz)
                   in (b.b0 - interval '7 days', b.b0 - interval '14 days', b.b0 - interval '21 days', b.b0 - interval '28 days')
          ) e
         where b.frac > 0
      ) h
     where i.lo < i.hi
     group by i.id
  ),
  items as (
    select i.menu_item_id,
           (array_agg(i.item_name order by i.off_local desc))[1] as item_name,
           (array_agg(i.category_id order by i.off_local desc))[1] as category_id,
           count(*) filter (where i.starts_in) as times_off,
           round(sum(i.hours)::numeric, 2) as downtime_hours,
           round(max(i.hours)::numeric, 2) as longest_hours,
           bool_or(i.on_local is null) as still_off,
           mode() within group (order by i.reason_grp) filter (where i.starts_in) as top_reason,
           round(coalesce(sum(l.units), 0)::numeric, 1) as lost_units,
           round(coalesce(sum(l.value), 0)::numeric, 2) as lost_value
      from inwin i left join lost l on l.period_id = i.id
     group by i.menu_item_id
  )
  select jsonb_build_object(
    'summary', jsonb_build_object(
      'off_events', (select count(*) from inwin where starts_in),
      'items_affected', (select count(*) from items),
      'downtime_hours', coalesce((select round(sum(hours)::numeric, 2) from inwin), 0),
      'lost_units', coalesce((select round(sum(lost_units)::numeric, 1) from items), 0),
      'lost_value', coalesce((select round(sum(lost_value)::numeric, 2) from items), 0),
      'category_off_events', (select count(distinct batch_id) from inwin where starts_in and scope = 'category'),
      'top_reason', (select mode() within group (order by reason_grp) from inwin where starts_in),
      'currently_off', (select count(*) from menu_items where outlet_id = v_outlet and not coalesce(is_active, true))
    ),
    'items', coalesce((select jsonb_agg(jsonb_build_object(
        'menu_item_id', it.menu_item_id, 'name', it.item_name,
        'category', (select c.name from categories c where c.id = it.category_id),
        'times_off', it.times_off, 'downtime_hours', it.downtime_hours, 'longest_hours', it.longest_hours,
        'still_off', it.still_off, 'top_reason', it.top_reason,
        'lost_units', it.lost_units, 'lost_value', it.lost_value)
        order by it.times_off desc, it.downtime_hours desc, it.item_name) from items it), '[]'::jsonb),
    'reasons', coalesce((select jsonb_agg(jsonb_build_object('reason', x.reason_grp, 'count', x.n, 'downtime_hours', x.hrs)
        order by x.n desc, x.reason_grp)
      from (select reason_grp, count(*) as n, round(sum(hours)::numeric, 2) as hrs from inwin where starts_in group by reason_grp) x), '[]'::jsonb),
    'category_events', coalesce((select jsonb_agg(jsonb_build_object(
        'category_id', x.category_id,
        'category', coalesce((select c.name from categories c where c.id = x.category_id), 'No category'),
        'off_at', x.off_at, 'reason', x.reason, 'item_count', x.n, 'downtime_hours', x.hrs, 'still_off', x.still_off)
        order by x.off_at desc)
      from (select batch_id, (array_agg(category_id))[1] as category_id, min(off_local) as off_at,
                   (array_agg(reason))[1] as reason, count(*) as n,
                   round(max(hours)::numeric, 2) as hrs, bool_or(on_local is null) as still_off
              from inwin where starts_in and scope = 'category' group by batch_id) x), '[]'::jsonb),
    'timeline', coalesce((select jsonb_agg(jsonb_build_object(
        'menu_item_id', t.menu_item_id, 'name', t.item_name,
        'category', (select c.name from categories c where c.id = t.category_id),
        'off_at', t.off_local, 'on_at', t.on_local, 'hours', round(t.full_hours::numeric, 2),
        'reason', t.reason, 'by', t.changed_by_name, 'scope', t.scope)
        order by t.off_local desc)
      from (select * from inwin order by off_local desc limit 500) t), '[]'::jsonb),
    'staff', coalesce((select jsonb_agg(jsonb_build_object('name', x.nm, 'offs', x.offs, 'ons', x.ons) order by x.offs desc, x.nm)
      from (select coalesce(changed_by_name, 'System') as nm,
                   count(*) filter (where action = 'off') as offs,
                   count(*) filter (where action = 'on') as ons
              from menu_availability_log
             where outlet_id = v_outlet
               and (changed_at at time zone v_tz) >= v_ws and (changed_at at time zone v_tz) < v_we
             group by 1) x), '[]'::jsonb),
    'by_weekday', coalesce((select jsonb_agg(jsonb_build_object('dow', d, 'count', coalesce(c.n, 0)) order by d)
      from generate_series(0, 6) d
      left join (select extract(dow from off_local)::int as dw, count(*) as n from inwin where starts_in group by 1) c on c.dw = d), '[]'::jsonb),
    'by_hour', coalesce((select jsonb_agg(jsonb_build_object('hour', h, 'count', coalesce(c.n, 0)) order by h)
      from generate_series(0, 23) h
      left join (select extract(hour from off_local)::int as hr, count(*) as n from inwin where starts_in group by 1) c on c.hr = h), '[]'::jsonb),
    'currently_off', coalesce((select jsonb_agg(jsonb_build_object(
        'menu_item_id', m.id, 'name', m.name,
        'category', (select c.name from categories c where c.id = m.category_id),
        'reason', m.inactive_reason, 'since', m.inactive_since, 'by', m.inactive_by_name)
        order by m.inactive_since nulls last, m.name)
      from menu_items m where m.outlet_id = v_outlet and not coalesce(m.is_active, true)), '[]'::jsonb)
  ) into v_result;
  return v_result;
end;
$$;
revoke all on function get_menu_availability(uuid, date, date) from public;
grant execute on function get_menu_availability(uuid, date, date) to authenticated;

-- ============================================================================
-- MENU CATEGORIES (add / edit / deactivate)
-- ============================================================================
-- The list needs menu.categories.view; add, rename and deactivate need menu.categories.manage
-- AND .view. All work on the caller's own outlet.

-- get_menu_categories_admin(): every category of the outlet (active or not)
-- with how many items it holds and how many of those are on.
create or replace function get_menu_categories_admin()
returns table (id uuid, name text, sort_order integer, is_active boolean, item_count bigint, active_item_count bigint)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_outlet uuid;
begin
  if not has_permission('menu.categories.view') then
    raise exception 'Not allowed to see categories';
  end if;
  select p.outlet_id into v_outlet
    from profiles p where p.user_id = auth.uid() and coalesce(p.is_active, true);
  if v_outlet is null then
    raise exception 'Your account has no outlet';
  end if;
  return query
    select c.id, c.name, c.sort_order, c.is_active,
           count(mi.id) as item_count,
           count(mi.id) filter (where coalesce(mi.is_active, true)) as active_item_count
      from categories c
      left join menu_items mi on mi.category_id = c.id and mi.outlet_id = c.outlet_id
     where c.outlet_id = v_outlet
     group by c.id, c.name, c.sort_order, c.is_active
     order by c.sort_order nulls last, lower(c.name);
end;
$$;
grant execute on function get_menu_categories_admin() to authenticated;

-- save_menu_category(id, name): add (id null) or rename. Names are unique in the outlet.
create or replace function save_menu_category(p_id uuid, p_name text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_outlet uuid;
  v_org    uuid;
  v_name   text := btrim(coalesce(p_name, ''));
  v_id     uuid;
begin
  if not (has_permission('menu.categories.manage') and has_permission('menu.categories.view')) then
    raise exception 'Not allowed to manage categories';
  end if;
  select p.outlet_id, p.org_id into v_outlet, v_org
    from profiles p where p.user_id = auth.uid() and coalesce(p.is_active, true);
  if v_outlet is null then
    raise exception 'Your account has no outlet';
  end if;
  if char_length(v_name) < 1 or char_length(v_name) > 60 then
    raise exception 'The category name must be 1 to 60 characters';
  end if;
  if exists (select 1 from categories c
              where c.outlet_id = v_outlet and lower(btrim(c.name)) = lower(v_name)
                and c.id is distinct from p_id) then
    raise exception 'A category with this name already exists';
  end if;

  if p_id is null then
    insert into categories (name, outlet_id, is_active)
    values (v_name, v_outlet, true) returning id into v_id;
  else
    update categories set name = v_name, updated_at = now()
     where id = p_id and outlet_id = v_outlet returning id into v_id;
    if v_id is null then
      raise exception 'Category not found';
    end if;
  end if;
  return jsonb_build_object('id', v_id, 'name', v_name);
end;
$$;
grant execute on function save_menu_category(uuid, text) to authenticated;

-- set_menu_category_active(id, active): deactivating also turns the category's
-- items that are on OFF, with the reason 'Category deactivated' (one batch in the
-- availability log, so the downtime report stays right). Activating does NOT
-- turn items back on: switch them on from the Menu page.
create or replace function set_menu_category_active(p_id uuid, p_active boolean)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_outlet uuid;
  v_cat    categories%rowtype;
  v_off    int := 0;
  v_batch  uuid := gen_random_uuid();
begin
  if not (has_permission('menu.categories.manage') and has_permission('menu.categories.view')) then
    raise exception 'Not allowed to manage categories';
  end if;
  select p.outlet_id into v_outlet
    from profiles p where p.user_id = auth.uid() and coalesce(p.is_active, true);
  select * into v_cat from categories where id = p_id and outlet_id = v_outlet for update;
  if not found then
    raise exception 'Category not found';
  end if;
  if v_cat.is_active = p_active then
    return jsonb_build_object('id', p_id, 'is_active', p_active, 'items_turned_off', 0);
  end if;

  if not p_active then
    with moved as (
      update menu_items
         set is_active = false,
             inactive_reason = 'Category deactivated',
             change_scope = 'category',
             change_batch = v_batch
       where outlet_id = v_outlet and category_id = p_id and coalesce(is_active, true)
      returning 1)
    select count(*) into v_off from moved;
  end if;
  update categories set is_active = p_active, updated_at = now() where id = p_id;
  return jsonb_build_object('id', p_id, 'is_active', p_active, 'items_turned_off', v_off);
end;
$$;
grant execute on function set_menu_category_active(uuid, boolean) to authenticated;

-- reorder_menu_categories(ids): sets the display order from the position in the
-- array (10, 20, 30, ...). Pass every category of the outlet in the wanted order;
-- any category left out is placed after them in its current order. Ids must be
-- this outlet's, with no repeats.
create or replace function reorder_menu_categories(p_ids uuid[])
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_outlet uuid;
  v_n int := coalesce(cardinality(p_ids), 0);
begin
  if not (has_permission('menu.categories.manage') and has_permission('menu.categories.view')) then
    raise exception 'Not allowed to manage categories';
  end if;
  select p.outlet_id into v_outlet
    from profiles p where p.user_id = auth.uid() and coalesce(p.is_active, true);
  if v_outlet is null then
    raise exception 'Your account has no outlet';
  end if;
  if v_n = 0 then
    return;
  end if;
  if (select count(distinct x) from unnest(p_ids) x) <> v_n then
    raise exception 'A category is listed twice';
  end if;
  perform 1 from categories c where c.outlet_id = v_outlet for update;
  if (select count(*) from categories c where c.outlet_id = v_outlet and c.id = any (p_ids)) <> v_n then
    raise exception 'Category not found';
  end if;

  update categories c
     set sort_order = t.ord * 10, updated_at = now()
    from unnest(p_ids) with ordinality as t(id, ord)
   where c.id = t.id and c.outlet_id = v_outlet;

  -- categories not in the list follow, in their current order
  update categories c
     set sort_order = v_n * 10 + r.n * 10, updated_at = now()
    from (select id, row_number() over (order by sort_order nulls last, lower(name), id) as n
            from categories where outlet_id = v_outlet and id <> all (p_ids)) r
   where c.id = r.id;
end;
$$;
grant execute on function reorder_menu_categories(uuid[]) to authenticated;

-- ============================================================================
-- RPC: get_order_with_items(p_order_id)
-- ============================================================================
-- Returns a single order (by its UUID id) with its line items and outlet info
-- nested in the response, as one JSON object.
--
-- Call it from the client with:
--   const { data, error } = await supabase.rpc('get_order_with_items', {
--     p_order_id: '550e8400-e29b-41d4-a716-446655440000',
--   });
--
-- Response shape:
--   {
--     id, order_id, order_number, ..., table_number, placed_by_name,
--     outlet: { id, name, city, phone, gst_number, address },
--     items: [ { id, status, quantity, unit_price, total_price, name }, ... ]
--   }
--
-- placed_by_name: the staff member who placed the order (orders.waiter_id ->
-- profiles.full_name), printed as "Placed By: <name>" on the KOT — see
-- printKot() in src/main/printerManager.ts. Null when waiter_id is null
-- (orders from before this existed, or with no resolvable staff login).
--
-- SECURITY DEFINER: the function runs with owner privileges, so the print
-- path (anon key, no user session) can fetch an order even with RLS enabled,
-- without exposing broad table-level SELECT. The only capability is "fetch
-- one order if you know its exact id".
create or replace function get_order_with_items(p_order_id uuid, p_outlet_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
select to_jsonb(o)
  || jsonb_build_object('table_number', tbls.table_number)
  -- table_floor: picks the floor's printers (Settings > Printers, docs/PRINTERS.md).
  || jsonb_build_object('table_floor', tbls.floor_area)
  || jsonb_build_object('placed_by_name', wp.first_name)
  || jsonb_build_object(
    'outlet',
    (select to_jsonb(out) from outlets out where out.id = o.outlet_id)
  )
  || jsonb_build_object(
    'items',
    coalesce(
      (
        select jsonb_agg(
          (select to_jsonb(item_cols) from
            (select oi.id, oi.status, oi.quantity, oi.unit_price, oi.total_price, mi.name, oi.notes)
            item_cols
          )
        )
        from order_items oi
        join menu_items mi on mi.id = oi.menu_item_id
        where oi.order_id = o.id
      ),
      '[]'::jsonb
    )
  )
from orders o
left join tables tbls on tbls.id = o.table_id
left join profiles wp on wp.user_id = o.waiter_id and wp.is_active = true and wp.outlet_id = o.outlet_id
where o.id = p_order_id
and o.outlet_id = p_outlet_id;
$$;

-- Allow API roles to call it.
grant execute on function get_order_with_items(uuid, uuid) to anon, authenticated;

-- Indexes for performance.
create index if not exists idx_order_items_order_id on order_items (order_id);
create index if not exists idx_orders_outlet_id on orders (outlet_id);

-- ============================================================================
-- INVOICE NUMBERING: admin-only status + manual reset
-- ============================================================================
-- The invoice number itself (format YYYY-MM-DD-NNNNN) is assigned entirely
-- by the assign_invoice_number() trigger on orders (db/schema.sql) — neither
-- RPC below ever writes orders.invoice_number. These two only expose the
-- running count (invoice_sequences, locked down with RLS + no policies —
-- see db/schema.sql) for the Settings page's "Invoicing" panel, admin-only
-- per the same "Not sure? go narrower" call as User Management.
--
-- Both resolve the outlet from the CALLER's own profile rather than taking
-- p_outlet_id from the client — an admin only ever manages their own
-- outlet's sequence, same trust boundary as every other admin RPC here.

-- ---------------------------------------------------------------------------
-- get_invoice_sequence_status(): current running count + last manual reset
-- for the caller's own outlet. Returns zero rows for a non-admin (or a
-- caller with no profile/outlet) rather than raising — the Settings page
-- just hides the panel when this comes back empty.
-- ---------------------------------------------------------------------------
create or replace function get_invoice_sequence_status()
returns table (
  outlet_id uuid,
  current_seq integer,
  last_reset_at timestamptz,
  reset_by_name text
)
language sql
stable
security definer
set search_path = public
as $$
  select
    p.outlet_id,
    coalesce(s.current_seq, 0) as current_seq,
    s.last_reset_at,
    coalesce(rb.first_name, rb.email) as reset_by_name
  from profiles p
  left join invoice_sequences s on s.outlet_id = p.outlet_id
  left join profiles rb on rb.user_id = s.reset_by
  where p.user_id = auth.uid()
    and has_permission('invoicing.manage')
    and p.outlet_id is not null;
$$;

grant execute on function get_invoice_sequence_status() to authenticated;


-- ---------------------------------------------------------------------------
-- reset_invoice_sequence(): admin-only manual reset of the caller's own
-- outlet's running invoice sequence back to 0, so the next order gets
-- ...-00001. The YYYY-MM-DD date prefix keeps changing daily regardless —
-- this only resets the 5-digit running count, and only when an admin
-- explicitly asks for it. Nothing here tracks or enforces a cadence
-- (monthly/half-yearly/yearly) — that's the admin's own call each time.
-- ---------------------------------------------------------------------------
create or replace function reset_invoice_sequence()
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_outlet_id uuid;
begin
  select p.outlet_id into v_outlet_id
  from profiles p
  where p.user_id = auth.uid()
    and has_permission('invoicing.manage')
    and p.outlet_id is not null;

  if v_outlet_id is null then
    raise exception 'Not authorized to reset the invoice sequence';
  end if;

  insert into invoice_sequences (outlet_id, current_seq, last_reset_at, reset_by)
  values (v_outlet_id, 0, now(), auth.uid())
  on conflict (outlet_id) do update
    set current_seq = 0,
        last_reset_at = now(),
        reset_by = auth.uid();
end;
$$;

grant execute on function reset_invoice_sequence() to authenticated;


-- set_org_brand_color(): the colour of the desktop app for the caller's whole organization
-- (Settings > Appearance). Needs branding.manage. Pass null to go back to the default green.
create or replace function set_org_brand_color(p_color text)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_org   uuid;
  v_color text := nullif(btrim(coalesce(p_color, '')), '');
begin
  if not has_permission('branding.manage') then
    raise exception 'Not allowed to change the app colour';
  end if;
  if v_color is not null and v_color !~ '^#[0-9a-fA-F]{6}$' then
    raise exception 'The colour must be # followed by six letters or digits, for example #4caf50';
  end if;
  select p.org_id into v_org
    from profiles p where p.user_id = auth.uid() and coalesce(p.is_active, true);
  if v_org is null then
    raise exception 'Your account has no organization';
  end if;
  update organizations
     set brand_color = lower(v_color), brand_color_by = auth.uid(), brand_color_at = now()
   where id = v_org;
  return lower(v_color);
end;
$$;
grant execute on function set_org_brand_color(text) to authenticated;

-- ============================================================================
-- APP RELEASE POLICY: get_app_release_policy() (docs/APP_UPDATES.md)
-- ============================================================================
-- Readable before sign-in (anon) so a blocked version is caught on the login
-- screen too. Holds no business data: only version numbers and a message.
create or replace function get_app_release_policy()
returns table (minimum_version text, blocked_versions text[], message text)
language sql
stable
security definer
set search_path = public
as $$
  select p.minimum_version, p.blocked_versions, p.message
    from app_release_policy p
   where p.id;
$$;
revoke all on function get_app_release_policy() from public;
grant execute on function get_app_release_policy() to anon, authenticated;


-- set_outlet_receipt_text(): the header and footer lines printed on bills for one outlet
-- (Settings > Receipt). Needs receipt.manage; the outlet must belong to the caller's organization.
-- Blank text clears the lines (the bill then prints the outlet's address / phone / GST as before).
create or replace function set_outlet_receipt_text(p_outlet_id uuid, p_business_name text, p_header text, p_footer text)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_org uuid := current_org_id();
  v_h text := nullif(btrim(coalesce(p_header, ''), E' \n\r'), '');
  v_f text := nullif(btrim(coalesce(p_footer, ''), E' \n\r'), '');
begin
  if not has_permission('receipt.manage') or v_org is null then
    raise exception 'Not allowed to change the receipt text';
  end if;
  if not exists (select 1 from outlets o where o.id = p_outlet_id and o.org_id = v_org) then
    raise exception 'That outlet does not belong to your organization';
  end if;
  if length(coalesce(v_h, '')) > 600 or length(coalesce(v_f, '')) > 600 then
    raise exception 'The header and footer must each be 600 characters or fewer';
  end if;
  update outlets set business_name=p_businessName, receipt_header = v_h, receipt_footer = v_f where id = p_outlet_id;
end;
$$;
grant execute on function set_outlet_receipt_text(uuid, text, text, text) to authenticated;


-- ============================================================================
-- SALES AND REVENUE REPORTS (docs/SALES_REPORTS.md)
-- ============================================================================
-- Four reports on the Sales Report page, all for the caller's outlet and all
-- needing reports.view (like the Overview tab):

-- IANA timezone of an outlet: its own override, else its organization's.
create or replace function outlet_timezone(p_outlet_id uuid)
returns text
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(
    (select coalesce(o.timezone, g.timezone)
       from outlets o join organizations g on g.id = o.org_id
      where o.id = p_outlet_id),
    'Asia/Kolkata');
$$;

-- ----------------------------------------------------------------------------
-- get_daily_summary: the Z-report. Optional shift window (outlet-local time of
-- day the order was placed): start <= time < end; when start > end the shift
-- runs past midnight (22:00 to 02:00), and its orders stay on their own date.
-- Both null = the whole day. Returns
--   { summary{...}, tax_lines[], payments[], order_types[], days[] }
-- Payments come from payment_details: cash, card and upi; a part payment is
-- shared between its methods in proportion to the amounts recorded; an order
-- with no payment recorded is 'unpaid'.
-- ----------------------------------------------------------------------------
create or replace function get_daily_summary(
  p_outlet_id uuid,
  p_from date,
  p_to date,
  p_shift_start time default null,
  p_shift_end time default null
)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_outlet uuid := p_outlet_id;
  v_tz text := outlet_timezone(v_outlet);
  v_result jsonb;
begin
  if not has_permission('reports.view')
     or not exists (select 1 from outlets ol where ol.id = p_outlet_id and ol.org_id = current_org_id()) then
    raise exception 'Not allowed to see this report';
  end if;
  if p_from is null or p_to is null or p_from > p_to then
    raise exception 'Pick a valid date range';
  end if;
  if (p_shift_start is null) <> (p_shift_end is null) then
    raise exception 'Give both shift times, or neither';
  end if;

  with base as (
    select o.*, (o.created_at at time zone v_tz) as local_at
      from orders o
     where o.outlet_id = v_outlet
       and o.status in ('completed', 'cancelled')
       and (o.created_at at time zone v_tz)::date between p_from and p_to
  ),
  inshift as (
    select b.* from base b
     where p_shift_start is null
        or (p_shift_start <= p_shift_end and b.local_at::time >= p_shift_start and b.local_at::time < p_shift_end)
        or (p_shift_start > p_shift_end and (b.local_at::time >= p_shift_start or b.local_at::time < p_shift_end))
  ),
  done as (
    select i.*,
           coalesce(i.total_amount, 0) - coalesce(i.tax_amount, 0) as net,
           case when i.is_complimentary then 0 else coalesce(i.discount_amount, 0) end as disc,
           case when i.is_complimentary then coalesce(i.discount_amount, 0) else 0 end as comp
      from inshift i where i.status = 'completed'
  ),
  items as (
    select coalesce(sum(oi.quantity), 0) as qty
      from order_items oi join done d on d.id = oi.order_id
     where not coalesce(oi.is_deleted, false) and oi.status <> 'cancelled'
  ),
  pay as (
    select d.id, d.total_amount, d.payment_details pd,
           coalesce((d.payment_details->>'cashAmount')::numeric, 0) c,
           coalesce((d.payment_details->>'cardAmount')::numeric, 0) k,
           coalesce((d.payment_details->>'upiAmount')::numeric, 0) u
      from done d
  ),
  pay_split as (
    select p.id, m.method, m.amount
      from pay p
      cross join lateral (
        select x.method, x.amount from (values
          ('cash', case when p.pd is null then 0
                        when p.pd->>'method' = 'part-payment' then
                          case when p.c + p.k + p.u > 0 then coalesce(p.total_amount, 0) * p.c / (p.c + p.k + p.u) else 0 end
                        when p.pd->>'method' = 'cash' then coalesce(p.total_amount, 0) else 0 end),
          ('card', case when p.pd is null then 0
                        when p.pd->>'method' = 'part-payment' then
                          case when p.c + p.k + p.u > 0 then coalesce(p.total_amount, 0) * p.k / (p.c + p.k + p.u) else 0 end
                        when p.pd->>'method' = 'card' then coalesce(p.total_amount, 0) else 0 end),
          ('upi',  case when p.pd is null then 0
                        when p.pd->>'method' = 'part-payment' then
                          case when p.c + p.k + p.u > 0 then coalesce(p.total_amount, 0) * p.u / (p.c + p.k + p.u) else 0 end
                        when p.pd->>'method' = 'upi' then coalesce(p.total_amount, 0) else 0 end),
          ('unpaid', case when p.pd is null then coalesce(p.total_amount, 0) else 0 end)
        ) x(method, amount)
      ) m
  ),
  pay_rows as (
    select method,
           count(*) filter (where amount <> 0) as orders,
           round(sum(amount), 2) as amount
      from pay_split ps group by method
  ),
  tax_rows as (
    select coalesce(t->>'name', 'Tax') as name, coalesce((t->>'rate')::numeric, 0) as rate,
           round(sum(coalesce((t->>'taxable')::numeric, 0)), 2) as taxable,
           round(sum(coalesce((t->>'tax')::numeric, 0)), 2) as tax
      from done d
      cross join lateral jsonb_array_elements(case when jsonb_typeof(d.tax_breakdown) = 'array' then d.tax_breakdown else '[]'::jsonb end) t
     group by 1, 2
  ),
  -- Tax on orders saved before per-rate tax (no breakdown): one line so the lines add up to the total tax.
  tax_legacy as (
    select round(sum(coalesce(d.tax_amount, 0)), 2) as tax, round(sum(d.net), 2) as taxable
      from done d
     where not coalesce(jsonb_typeof(d.tax_breakdown) = 'array' and jsonb_array_length(d.tax_breakdown) > 0, false)
       and coalesce(d.tax_amount, 0) <> 0
  ),
  type_rows as (
    select d.order_type, count(*) as orders, round(sum(d.net), 2) as net_sales, round(sum(d.total_amount), 2) as total
      from done d group by d.order_type
  ),
  day_rows as (
    select g::date as day,
           count(d.id) as orders,
           round(coalesce(sum(d.net + d.disc + d.comp), 0), 2) as gross_sales,
           round(coalesce(sum(d.disc + d.comp), 0), 2) as discounts,
           round(coalesce(sum(d.net), 0), 2) as net_sales,
           round(coalesce(sum(d.tax_amount), 0), 2) as tax,
           round(coalesce(sum(d.total_amount), 0), 2) as total
      from generate_series(p_from::timestamp, p_to::timestamp, interval '1 day') g
      left join done d on d.local_at::date = g::date
     group by g order by g
  )
  select jsonb_build_object(
    'summary', (
      select jsonb_build_object(
        'orders', count(*),
        'invoices', count(distinct coalesce(d.invoice_number, d.id::text)),
        'items_sold', (select qty from items),
        'gross_sales', round(coalesce(sum(d.net + d.disc + d.comp), 0), 2),
        'discounts', round(coalesce(sum(d.disc), 0), 2),
        'discount_orders', count(*) filter (where d.disc > 0),
        'complimentary', round(coalesce(sum(d.comp), 0), 2),
        'complimentary_orders', count(*) filter (where d.is_complimentary),
        'net_sales', round(coalesce(sum(d.net), 0), 2),
        'container_charges', round(coalesce(sum(d.container_amount), 0), 2),
        'tax', round(coalesce(sum(d.tax_amount), 0), 2),
        'total', round(coalesce(sum(d.total_amount), 0), 2),
        'avg_order_value', case when count(*) > 0 then round(sum(d.total_amount) / count(*), 2) else 0 end,
        'avg_bill_value', case when count(*) > 0 then round(sum(d.total_amount) / count(distinct coalesce(d.invoice_number, d.id::text)), 2) else 0 end,
        'first_order_at', min(d.local_at),
        'last_order_at', max(d.local_at),
        'cancelled_orders', (select count(*) from inshift where status = 'cancelled'),
        'cancelled_value', (select round(coalesce(sum(total_amount), 0), 2) from inshift where status = 'cancelled')
      ) from done d
    ),
    'tax_lines', coalesce((
      select jsonb_agg(jsonb_build_object('name', name, 'rate', rate, 'taxable', taxable, 'tax', tax) order by rate, name)
        from (select * from tax_rows
              union all
              select 'Tax (no breakdown)', null, taxable, tax from tax_legacy where tax is not null) tl
    ), '[]'::jsonb),
    'payments', coalesce((
      select jsonb_agg(jsonb_build_object('method', method, 'orders', orders, 'amount', amount)
                       order by array_position(array['cash','card','upi','unpaid'], method))
        from pay_rows where amount <> 0
    ), '[]'::jsonb),
    'order_types', coalesce((
      select jsonb_agg(jsonb_build_object('order_type', order_type, 'orders', orders, 'net_sales', net_sales, 'total', total)
                       order by total desc)
        from type_rows
    ), '[]'::jsonb),
    'days', coalesce((
      select jsonb_agg(jsonb_build_object('date', day, 'orders', orders, 'gross_sales', gross_sales, 'discounts', discounts,
                                          'net_sales', net_sales, 'tax', tax, 'total', total) order by day)
        from day_rows
    ), '[]'::jsonb)
  ) into v_result;

  return v_result;
end;
$$;
revoke all on function get_daily_summary(uuid, date, date, time, time) from public;
grant execute on function get_daily_summary(uuid, date, date, time, time) to authenticated;


-- ----------------------------------------------------------------------------
-- get_sales_by_hour: completed orders by weekday (0 = Sunday) and hour of the
-- day they were placed (outlet-local). Returns
--   { cells[{dow, hour, orders, items_sold, net_sales, total}],
--     days[{dow, days, days_open}] }
-- days = how many of that weekday fall in the range; days_open = how many of
-- them had at least one completed order (used for "average per day").
-- ----------------------------------------------------------------------------
create or replace function get_sales_by_hour(p_outlet_id uuid, p_from date, p_to date)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_outlet uuid := p_outlet_id;
  v_tz text := outlet_timezone(v_outlet);
  v_result jsonb;
begin
  if not has_permission('reports.view')
     or not exists (select 1 from outlets ol where ol.id = p_outlet_id and ol.org_id = current_org_id()) then
    raise exception 'Not allowed to see this report';
  end if;
  if p_from is null or p_to is null or p_from > p_to then
    raise exception 'Pick a valid date range';
  end if;

  with done as (
    select o.id, (o.created_at at time zone v_tz) as local_at,
           coalesce(o.total_amount, 0) - coalesce(o.tax_amount, 0) as net,
           coalesce(o.total_amount, 0) as total
      from orders o
     where o.outlet_id = v_outlet
       and o.status = 'completed'
       and (o.created_at at time zone v_tz)::date between p_from and p_to
  ),
  qty as (
    select oi.order_id, sum(oi.quantity) as q
      from order_items oi join done d on d.id = oi.order_id
     where not coalesce(oi.is_deleted, false) and oi.status <> 'cancelled'
     group by oi.order_id
  ),
  cells as (
    select extract(dow from d.local_at)::int as dow, extract(hour from d.local_at)::int as hour,
           count(*) as orders, coalesce(sum(q.q), 0) as items_sold,
           round(sum(d.net), 2) as net_sales, round(sum(d.total), 2) as total
      from done d left join qty q on q.order_id = d.id
     group by 1, 2
  ),
  cal as (
    select extract(dow from g)::int as dow, count(*) as days,
           count(*) filter (where exists (select 1 from done d where d.local_at::date = g::date)) as days_open
      from generate_series(p_from::timestamp, p_to::timestamp, interval '1 day') g
     group by 1
  )
  select jsonb_build_object(
    'cells', coalesce((select jsonb_agg(to_jsonb(c) order by c.dow, c.hour) from cells c), '[]'::jsonb),
    'days', coalesce((select jsonb_agg(to_jsonb(k) order by k.dow) from cal k), '[]'::jsonb)
  ) into v_result;
  return v_result;
end;
$$;
revoke all on function get_sales_by_hour(uuid, date, date) from public;
grant execute on function get_sales_by_hour(uuid, date, date) to authenticated;

-- Value of an order line before tax (and before any order discount).
create or replace function order_line_net(p_total numeric, p_includes_tax boolean, p_rate numeric)
returns numeric
language sql
immutable
as $$
  select case when coalesce(p_includes_tax, false)
              then coalesce(p_total, 0) * 100 / (100 + coalesce(p_rate, 0))
              else coalesce(p_total, 0) end;
$$;
grant execute on function order_line_net(numeric, boolean, numeric) to authenticated;


-- ----------------------------------------------------------------------------
-- get_product_mix: every menu item of the outlet with what it sold in the
-- range and in the period of the same length just before it (for the
-- change). Active items that sold nothing are included (qty 0) so slow
-- sellers show up; inactive items only when they sold something. Lines whose
-- menu item was deleted are grouped as one 'Removed item' row. Returns
--   { items[{menu_item_id, name, category, is_active, qty, net_sales, orders,
--            avg_price, comp_qty, prev_qty, prev_net_sales}],
--     totals{qty, net_sales, orders, prev_from, prev_to} }
-- comp_qty = units given on complimentary orders (included in qty, worth 0
-- to the business but kept at menu value here, like the bill shows them).
-- ----------------------------------------------------------------------------
create or replace function get_product_mix(p_outlet_id uuid, p_from date, p_to date)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_outlet uuid := p_outlet_id;
  v_tz text := outlet_timezone(v_outlet);
  v_prev_to date;
  v_prev_from date;
  v_result jsonb;
begin
  if not has_permission('reports.view')
     or not exists (select 1 from outlets ol where ol.id = p_outlet_id and ol.org_id = current_org_id()) then
    raise exception 'Not allowed to see this report';
  end if;
  if p_from is null or p_to is null or p_from > p_to then
    raise exception 'Pick a valid date range';
  end if;
  v_prev_to := p_from - 1;
  v_prev_from := p_from - (p_to - p_from + 1);

  with lines as (
    select oi.menu_item_id, oi.order_id, oi.quantity,
           order_line_net(oi.total_price, oi.price_includes_tax, oi.tax_rate_percent) as net,
           o.is_complimentary,
           ((o.created_at at time zone v_tz)::date >= p_from) as cur
      from order_items oi
      join orders o on o.id = oi.order_id
     where o.outlet_id = v_outlet
       and o.status = 'completed'
       and (o.created_at at time zone v_tz)::date between v_prev_from and p_to
       and not coalesce(oi.is_deleted, false) and oi.status <> 'cancelled'
  ),
  agg as (
    select l.menu_item_id,
           coalesce(sum(l.quantity) filter (where l.cur), 0) as qty,
           coalesce(sum(l.net) filter (where l.cur), 0) as net_sales,
           count(distinct l.order_id) filter (where l.cur) as orders,
           coalesce(sum(l.quantity) filter (where l.cur and l.is_complimentary), 0) as comp_qty,
           coalesce(sum(l.quantity) filter (where not l.cur), 0) as prev_qty,
           coalesce(sum(l.net) filter (where not l.cur), 0) as prev_net_sales
      from lines l
     group by l.menu_item_id
  ),
  rows as (
    select mi.id as menu_item_id, mi.name,
           coalesce(c.name, 'Uncategorised') as category,
           coalesce(mi.is_active, true) as is_active,
           coalesce(a.qty, 0) as qty, round(coalesce(a.net_sales, 0), 2) as net_sales,
           coalesce(a.orders, 0) as orders,
           case when coalesce(a.qty, 0) > 0 then round(a.net_sales / a.qty, 2) else 0 end as avg_price,
           coalesce(a.comp_qty, 0) as comp_qty,
           coalesce(a.prev_qty, 0) as prev_qty, round(coalesce(a.prev_net_sales, 0), 2) as prev_net_sales
      from menu_items mi
      left join agg a on a.menu_item_id = mi.id
      left join categories c on c.id = mi.category_id
     where mi.outlet_id = v_outlet
       and (coalesce(mi.is_active, true) or coalesce(a.qty, 0) > 0 or coalesce(a.prev_qty, 0) > 0)
    union all
    select null, 'Removed item', 'Uncategorised', false,
           sum(a.qty), round(sum(a.net_sales), 2), sum(a.orders),
           case when sum(a.qty) > 0 then round(sum(a.net_sales) / sum(a.qty), 2) else 0 end,
           sum(a.comp_qty), sum(a.prev_qty), round(sum(a.prev_net_sales), 2)
      from agg a
     where a.menu_item_id is null or not exists (select 1 from menu_items mi where mi.id = a.menu_item_id and mi.outlet_id = v_outlet)
    having sum(a.qty) > 0 or sum(a.prev_qty) > 0
  )
  select jsonb_build_object(
    'items', coalesce((select jsonb_agg(to_jsonb(r) order by r.qty desc, r.net_sales desc, r.name) from rows r), '[]'::jsonb),
    'totals', jsonb_build_object(
      'qty', (select coalesce(sum(quantity), 0) from lines where cur),
      'net_sales', (select round(coalesce(sum(net), 0), 2) from lines where cur),
      'orders', (select count(distinct order_id) from lines where cur),
      'prev_qty', (select coalesce(sum(quantity), 0) from lines where not cur),
      'prev_net_sales', (select round(coalesce(sum(net), 0), 2) from lines where not cur),
      'prev_from', v_prev_from,
      'prev_to', v_prev_to
    )
  ) into v_result;
  return v_result;
end;
$$;
revoke all on function get_product_mix(uuid, date, date) from public;
grant execute on function get_product_mix(uuid, date, date) to authenticated;

-- ----------------------------------------------------------------------------
-- get_sales_by_channel: revenue by dining option (order_type: dine-in,
-- pickup = Takeaway, delivery) and where it was placed (order_source: pos,
-- mobile), and item sales by menu category. Returns
--   { channels[{order_type, order_source, orders, gross_sales, discounts,
--               net_sales, tax, total}],
--     categories[{category_id, category, qty, net_sales, orders, items}] }
-- Category figures are item values before tax and before the order discount,
-- so their sum is the item sales total, not the channels' net sales.
-- ----------------------------------------------------------------------------
create or replace function get_sales_by_channel(p_outlet_id uuid, p_from date, p_to date)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_outlet uuid := p_outlet_id;
  v_tz text := outlet_timezone(v_outlet);
  v_result jsonb;
begin
  if not has_permission('reports.view')
     or not exists (select 1 from outlets ol where ol.id = p_outlet_id and ol.org_id = current_org_id()) then
    raise exception 'Not allowed to see this report';
  end if;
  if p_from is null or p_to is null or p_from > p_to then
    raise exception 'Pick a valid date range';
  end if;

  with done as (
    select o.*, coalesce(o.total_amount, 0) - coalesce(o.tax_amount, 0) as net
      from orders o
     where o.outlet_id = v_outlet
       and o.status = 'completed'
       and (o.created_at at time zone v_tz)::date between p_from and p_to
  ),
  ch as (
    select d.order_type, coalesce(d.order_source, 'pos') as order_source,
           count(*) as orders,
           round(sum(d.net + coalesce(d.discount_amount, 0)), 2) as gross_sales,
           round(sum(coalesce(d.discount_amount, 0)), 2) as discounts,
           round(sum(d.net), 2) as net_sales,
           round(sum(coalesce(d.tax_amount, 0)), 2) as tax,
           round(sum(coalesce(d.total_amount, 0)), 2) as total
      from done d group by 1, 2
  ),
  cat as (
    select c.id as category_id,
           coalesce(c.name, 'Uncategorised') as category,
           sum(oi.quantity) as qty,
           round(sum(order_line_net(oi.total_price, oi.price_includes_tax, oi.tax_rate_percent)), 2) as net_sales,
           count(distinct oi.order_id) as orders,
           count(distinct oi.menu_item_id) as items
      from order_items oi
      join done d on d.id = oi.order_id
      left join menu_items mi on mi.id = oi.menu_item_id
      left join categories c on c.id = mi.category_id
     where not coalesce(oi.is_deleted, false) and oi.status <> 'cancelled'
     group by 1, 2
  )
  select jsonb_build_object(
    'channels', coalesce((select jsonb_agg(to_jsonb(x) order by x.total desc) from ch x), '[]'::jsonb),
    'categories', coalesce((select jsonb_agg(to_jsonb(y) order by y.net_sales desc, y.category) from cat y), '[]'::jsonb)
  ) into v_result;
  return v_result;
end;
$$;
revoke all on function get_sales_by_channel(uuid, date, date) from public;
grant execute on function get_sales_by_channel(uuid, date, date) to authenticated;

-- ============================================================================
-- VOIDS, CANCELLATIONS AND DISCOUNTS REPORT (from app_activity_log)
-- ============================================================================
-- get_voids_discounts(from, to): every void, cancellation and discount in the caller's
-- outlet whose log row falls in the range (outlet local dates). Needs reports.view AND
-- reports.voids. One event per app_activity_log row:
--   item_removed      delete_item                        value = the line's total_price
--   qty_reduced       edit_item with a lower quantity    value = (old - new) * unit_price
--   order_cancelled   cancel_order (and each round of cancel_invoice)  value = order total
--   kitchen_cancelled order.item.status.updated to a 'orders.cancelled' step  value = items moved
--                     (rows written before 2026-11-08 have no item list, so value 0)
--   discount          order.discount.updated, mode percent or amount   value = amount off
--   complimentary     order.discount.updated, mode complimentary       value = amount off
--   discount_removed  order.discount.updated, mode none                value = 0
-- "by" is the signed-in user who did it (changed_by), "approved_by" the editor account
-- that approved it (edits, removals and cancels ask for one). Quantity increases are not
-- voids and are left out.
-- Summary discount and complimentary totals come from the orders themselves (discount
-- still in place, given in the range, order not cancelled), so a discount that was changed
-- twice counts once; the event list keeps every change.
-- Returns { summary, events[], staff[], reasons[] }.
create or replace function get_voids_discounts(p_outlet_id uuid, p_from date, p_to date)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_outlet uuid;
  v_tz text;
  v_out jsonb;
begin
  if not has_permission('reports.view') or not has_permission('reports.voids')
     or not exists (select 1 from outlets ol where ol.id = p_outlet_id and ol.org_id = current_org_id()) then
    raise exception 'Not allowed to see this report';
  end if;
  v_outlet := p_outlet_id;
  v_tz := outlet_timezone(v_outlet);

  with raw as (
    select l.id, l.activity, coalesce(l.changed_at, l.created_at) as at, l.changed_by,
           l.reason, coalesce(l.order_details::jsonb, '{}'::jsonb) as d,
           l.old_quantity, l.new_quantity, l.order_item_id,
           o.id as order_id, o.order_number, o.invoice_number, o.order_type, o.status as order_status,
           t.table_number
      from app_activity_log l
      join orders o on o.id = l.order_id
      left join tables t on t.id = o.table_id
     where o.outlet_id = v_outlet
       and l.created_at >= (p_from::timestamp at time zone v_tz) - interval '1 day'
       and l.created_at < ((p_to + 1)::timestamp at time zone v_tz) + interval '1 day'
       and (coalesce(l.changed_at, l.created_at) at time zone v_tz)::date between p_from and p_to
       and (l.activity in ('delete_item', 'orders.cancelled', 'order.discount.updated')
            or (l.activity = 'edit_item' and l.new_quantity < l.old_quantity)
            or (l.activity = 'order.item.status.updated'
                and l.order_details::jsonb->>'status-to' = 'cancelled'))
  ),
  ev as (
    select r.*,
           case r.activity
             when 'delete_item' then 'item_removed'
             when 'edit_item' then 'qty_reduced'
             when 'orders.cancelled' then 'order_cancelled'
             when 'order.item.status.updated' then 'kitchen_cancelled'
             else case r.d->>'mode'
                    when 'complimentary' then 'complimentary'
                    when 'none' then 'discount_removed'
                    else 'discount' end
           end as kind,
           case
             when r.activity in ('delete_item', 'edit_item')
               then coalesce(nullif(r.d->>'item_name', ''), nullif(r.d->'old_item'->>'name', ''), mi.name, 'Item')
             when r.activity = 'order.item.status.updated'
               then (select string_agg((x->>'quantity') || ' x ' || (x->>'name'), ', ')
                       from jsonb_array_elements(case when jsonb_typeof(r.d->'items') = 'array' then r.d->'items' else '[]'::jsonb end) x)
           end as item,
           case
             when r.activity = 'delete_item' then r.old_quantity
             when r.activity = 'edit_item' then r.old_quantity - r.new_quantity
             when r.activity = 'order.item.status.updated'
               then (select sum((x->>'quantity')::numeric)
                       from jsonb_array_elements(case when jsonb_typeof(r.d->'items') = 'array' then r.d->'items' else '[]'::jsonb end) x)
           end as qty,
           round(coalesce(case
             when r.activity = 'delete_item'
               then coalesce((r.d->'old_item'->>'total_price')::numeric,
                             r.old_quantity * (r.d->'old_item'->>'unit_price')::numeric)
             when r.activity = 'edit_item'
               then (r.old_quantity - r.new_quantity) * (r.d->'old_item'->>'unit_price')::numeric
             when r.activity = 'orders.cancelled' then (r.d->>'total_amount')::numeric
             when r.activity = 'order.item.status.updated'
               then (select sum((x->>'total_price')::numeric)
                       from jsonb_array_elements(case when jsonb_typeof(r.d->'items') = 'array' then r.d->'items' else '[]'::jsonb end) x)
             when r.d->>'mode' = 'none' then 0
             else (r.d->>'discount_amount')::numeric
           end, 0), 2) as value,
           case
             when r.activity = 'edit_item'
               then 'Quantity ' || trim(trailing '.' from trim(trailing '0' from r.old_quantity::text))
                    || ' to ' || trim(trailing '.' from trim(trailing '0' from r.new_quantity::text))
             when r.activity = 'orders.cancelled' and r.d->>'scope' = 'invoice' then 'Whole bill cancelled'
             when r.activity = 'order.discount.updated' and r.d->>'mode' = 'percent'
               then trim(trailing '.' from trim(trailing '0' from (r.d->>'value'))) || '% off'
             when r.activity = 'order.discount.updated' and r.d->>'mode' = 'amount' then 'Fixed amount off'
             when r.activity = 'order.discount.updated' and r.d->>'mode' = 'none' then 'Discount removed'
           end as detail,
           -- discount_removed rows carry the placeholder text 'discount removed'; the KOT
           -- board's moves without a reason carry '<from> to <to>'.
           case
             when r.activity = 'order.discount.updated' and r.d->>'mode' = 'none' then null
             when r.activity = 'order.item.status.updated'
                  and r.reason = (r.d->>'status-from') || ' to ' || (r.d->>'status-to') then null
             else nullif(btrim(r.reason), '')
           end as why,
           coalesce(nullif(btrim(p.first_name), ''), p.email, u.email,
                    case when r.changed_by is null then 'Unknown' else 'Unknown user' end) as by_name,
           nullif(r.d->>'approved_by', '') as approved_by
      from raw r
      left join menu_items mi on mi.id = nullif(r.d->'old_item'->>'menu_item_id', '')::uuid
                                and r.activity in ('delete_item', 'edit_item')
      left join profiles p on p.user_id = r.changed_by
      left join auth.users u on u.id = r.changed_by
  ),
  disc as (
    select coalesce(count(*) filter (where not coalesce(o.is_complimentary, false)), 0) as discount_orders,
           coalesce(sum(o.discount_amount) filter (where not coalesce(o.is_complimentary, false)), 0) as discount_value,
           coalesce(count(*) filter (where coalesce(o.is_complimentary, false)), 0) as comp_orders,
           coalesce(sum(o.discount_amount) filter (where coalesce(o.is_complimentary, false)), 0) as comp_value
      from orders o
     where o.outlet_id = v_outlet
       and o.status <> 'cancelled'
       and o.discount_at is not null
       and (o.discount_at at time zone v_tz)::date between p_from and p_to
       and (coalesce(o.is_complimentary, false) or coalesce(o.discount_amount, 0) > 0)
  )
  select jsonb_build_object(
    'summary', (
      select jsonb_build_object(
        'events', count(*),
        'void_count', count(*) filter (where kind in ('item_removed', 'qty_reduced')),
        'void_qty', coalesce(sum(qty) filter (where kind in ('item_removed', 'qty_reduced')), 0),
        'void_value', coalesce(sum(value) filter (where kind in ('item_removed', 'qty_reduced')), 0),
        'kitchen_cancel_count', count(*) filter (where kind = 'kitchen_cancelled'),
        'kitchen_cancel_value', coalesce(sum(value) filter (where kind = 'kitchen_cancelled'), 0),
        'cancelled_orders', count(distinct order_id) filter (where kind = 'order_cancelled'),
        'cancelled_value', coalesce(sum(value) filter (where kind = 'order_cancelled'), 0),
        'discount_orders', (select discount_orders from disc),
        'discount_value', (select discount_value from disc),
        'complimentary_orders', (select comp_orders from disc),
        'complimentary_value', (select comp_value from disc),
        'no_reason', count(*) filter (where why is null and kind <> 'discount_removed'))
      from ev),
    'events', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', id, 'at', at, 'kind', kind, 'order_id', order_id, 'order_number', order_number,
               'invoice_number', invoice_number, 'order_type', order_type, 'order_status', order_status,
               'table_number', table_number, 'item', item, 'qty', qty, 'value', value, 'detail', detail,
               'reason', why, 'by', by_name, 'approved_by', approved_by)
             order by at desc, id desc)
        from ev), '[]'::jsonb),
    'staff', coalesce((
      select jsonb_agg(s order by (s->>'total_value')::numeric desc, s->>'name')
        from (select jsonb_build_object(
                       'name', by_name,
                       'voids', count(*) filter (where kind in ('item_removed', 'qty_reduced', 'kitchen_cancelled')),
                       'void_value', coalesce(sum(value) filter (where kind in ('item_removed', 'qty_reduced', 'kitchen_cancelled')), 0),
                       'cancels', count(*) filter (where kind = 'order_cancelled'),
                       'cancel_value', coalesce(sum(value) filter (where kind = 'order_cancelled'), 0),
                       'discounts', count(*) filter (where kind in ('discount', 'complimentary')),
                       'discount_value', coalesce(sum(value) filter (where kind in ('discount', 'complimentary')), 0),
                       'total_value', coalesce(sum(value), 0)) as s
                from ev group by by_name) z), '[]'::jsonb),
    'reasons', coalesce((
      select jsonb_agg(jsonb_build_object('reason', reason, 'count', n, 'value', v) order by n desc, v desc)
        from (select coalesce(why, 'No reason given') as reason, count(*) as n, coalesce(sum(value), 0) as v
                from ev where kind <> 'discount_removed'
               group by coalesce(why, 'No reason given')) z), '[]'::jsonb)
  ) into v_out;
  return v_out;
end;
$$;
revoke all on function get_voids_discounts(uuid, date, date) from public;
grant execute on function get_voids_discounts(uuid, date, date) to authenticated;


-- add_table(outlet, number, floor, capacity, state, p_user): adds a table and records
-- who added it (tables.created_by). Used by the Tables page (p_user null: the
-- signed-in user adds it, needs tables.manage) and by a paired phone through the
-- desktop (POST /api/tables: p_user = the phone's user, who needs tables.manage;
-- the caller must hold users.manage, as for the other _as calls). The outlet must be
-- the acting user's own. Same rules as the Tables page: trimmed number of 1 to 32
-- characters, unique per outlet ignoring case, capacity > 0. The log row comes from the
-- trigger log_table_change() below (table_activity_log). Returns the new id.
create or replace function add_table(
  p_outlet_id uuid,
  p_table_number text,
  p_floor text default null,
  p_capacity integer default null,
  p_state text default 'open',
  p_user uuid default null
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_actor  uuid := coalesce(p_user, auth.uid());
  v_outlet uuid;
  v_number text := btrim(coalesce(p_table_number, ''));
  v_floor  text := nullif(btrim(coalesce(p_floor, '')), '');
  v_state  text := coalesce(p_state, 'open');
  v_id     uuid;
begin
  if p_user is null then
    if not has_permission('tables.manage') then
      raise exception 'Not allowed to add tables';
    end if;
  else
    -- The desktop and the phone's user must be in the same outlet.
    if not exists (select 1 from profiles p where p.user_id = p_user and coalesce(p.is_active, true)
                     and p.outlet_id = p_outlet_id) then
      raise exception 'Not allowed to add tables in this outlet';
    end if;
  end if;
  select p.outlet_id into v_outlet from profiles p where p.user_id = v_actor and coalesce(p.is_active, true);
  if v_outlet is null or v_outlet is distinct from p_outlet_id then
    raise exception 'Not allowed to add tables in this outlet';
  end if;
  if v_number = '' then
    raise exception 'Table number is required';
  end if;
  if length(v_number) > 32 then
    raise exception 'Invalid table number: keep it to 32 characters';
  end if;
  if v_floor is not null and length(v_floor) > 64 then
    raise exception 'Invalid floor: keep it to 64 characters';
  end if;
  if p_capacity is not null and p_capacity <= 0 then
    raise exception 'Capacity must be a whole number greater than 0';
  end if;
  -- if v_state not in ('available', 'occupied', 'reserved', 'cleaning') then
  --   raise exception 'Invalid status';
  -- end if;
  if exists (select 1 from tables t where t.outlet_id = p_outlet_id and lower(t.table_number) = lower(v_number)) then
    raise exception 'Table "%" already exists in this outlet', v_number;
  end if;

  insert into tables (outlet_id, table_number, floor_area, capacity, status, created_by)
  values (p_outlet_id, v_number, v_floor, p_capacity, v_state, v_actor)
  returning id into v_id;
  return v_id;
exception
  when unique_violation then
    raise exception 'Table "%" already exists in this outlet', v_number;
end;
$$;
revoke all on function add_table(uuid, text, text, integer, text, uuid) from public, anon;
grant execute on function add_table(uuid, text, text, integer, text, uuid) to authenticated;

-- -- log_table_change(): AFTER INSERT / UPDATE / DELETE trigger on tables. Every change to a
-- -- table, whichever app version or function makes it, is written to table_activity_log:
-- --   table.created         (details: number, floor, capacity, state)
-- --   table.updated         (details.changes: field -> {from, to} for number, floor, capacity, state)
-- --   table.status.changed  (only the state changed: details {from, to}; includes the automatic
-- --                          flips when an order is placed, settled or cancelled)
-- --   table.deleted         (details: the values it had)
-- -- changed_by is the signed-in user, or the phone's user when add_table() set app.table_actor
-- -- for the transaction (then via = 'phone' and details.desktopUser is the desktop's user).
-- -- via is 'app' for everything else. Updates that change none of those four fields (the
-- -- legacy status column, created_by) are not logged.
-- create or replace function log_table_change()
-- returns trigger
-- language plpgsql
-- security definer
-- set search_path = public
-- as $$
-- declare
--   v_actor   uuid := coalesce(nullif(current_setting('app.table_actor', true), '')::uuid, auth.uid());
--   v_via     text := coalesce(nullif(current_setting('app.table_via', true), ''), 'app');
--   v_desktop text := nullif(current_setting('app.table_desktop_user', true), '');
--   v_name    text;
--   v_activity text;
--   v_details jsonb;
--   v_changes jsonb := '{}'::jsonb;
--   v_row     tables;
-- begin
--   if tg_op = 'DELETE' then v_row := old; else v_row := new; end if;
--   if tg_op = 'INSERT' then
--     v_activity := 'table.created';
--     v_details := jsonb_build_object('tableNumber', new.table_number, 'floor', new.floor,
--                                     'capacity', new.capacity, 'state', new.state);
--   elsif tg_op = 'DELETE' then
--     v_activity := 'table.deleted';
--     v_details := jsonb_build_object('tableNumber', old.table_number, 'floor', old.floor,
--                                     'capacity', old.capacity, 'state', old.state);
--   else
--     if new.table_number is distinct from old.table_number then
--       v_changes := v_changes || jsonb_build_object('tableNumber', jsonb_build_object('from', old.table_number, 'to', new.table_number));
--     end if;
--     if new.floor is distinct from old.floor then
--       v_changes := v_changes || jsonb_build_object('floor', jsonb_build_object('from', old.floor, 'to', new.floor));
--     end if;
--     if new.capacity is distinct from old.capacity then
--       v_changes := v_changes || jsonb_build_object('capacity', jsonb_build_object('from', old.capacity, 'to', new.capacity));
--     end if;
--     if new.state is distinct from old.state then
--       v_changes := v_changes || jsonb_build_object('state', jsonb_build_object('from', old.state, 'to', new.state));
--     end if;
--     if v_changes = '{}'::jsonb then
--       return null;
--     end if;
--     if v_changes ? 'state' and (select count(*) from jsonb_object_keys(v_changes)) = 1 then
--       v_activity := 'table.status.changed';
--       v_details := jsonb_build_object('tableNumber', new.table_number, 'from', old.state, 'to', new.state);
--     else
--       v_activity := 'table.updated';
--       v_details := jsonb_build_object('tableNumber', new.table_number, 'changes', v_changes);
--     end if;
--   end if;
--   if v_via = 'phone' and v_desktop is not null then
--     v_details := v_details || jsonb_build_object('desktopUser', v_desktop);
--   end if;
--   select coalesce(nullif(btrim(coalesce(p.full_name, '')), ''), p.email) into v_name from profiles p where p.user_id = v_actor;
--   insert into table_activity_log (outlet_id, table_id, activity, changed_by, changed_by_name, via, details)
--   values (v_row.outlet_id, v_row.id, v_activity, v_actor, v_name, v_via, jsonb_strip_nulls(v_details));
--   return null;
-- end;
-- $$;
-- revoke all on function log_table_change() from public, anon, authenticated;


-- menu_log_item_change(old, new, source, batch, file): writes one menu_activity_logs row for an item
-- that was created (p_old null) or changed. Writes nothing when no tracked field differs.
-- Switching on or off alone is left to menu_availability_log, except in an upload. Called only by
-- the two functions below; not granted to users.
create or replace function menu_log_item_change(p_old menu_items, p_new menu_items, p_source text, p_batch uuid, p_file text)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid     uuid := auth.uid();
  v_old     jsonb;
  v_new     jsonb;
  v_cols    text[][] := array[
    ['name', 'Name'], ['price', 'Price'], ['is_veg', 'Veg'], ['is_active', 'Status'], ['inactive_reason', 'Off reason'],
    ['is_available', 'Available'], ['container_charge', 'Container charge'], ['tax_name', 'Tax'],
    ['tax_rate_percent', 'Tax %'], ['price_includes_tax', 'Price includes tax'], ['incentive_applicable', 'Incentive'],
    ['incentive_type', 'Incentive type'], ['incentive_value', 'Incentive value'], ['cost_price', 'Cost price'],
    ['cooking_time', 'Cooking time'], ['sort_order', 'Sort order'], ['search_key', 'Search key'],
    ['description', 'Description'], ['image_url', 'Image']];
  v_changes jsonb := '[]'::jsonb;
  v_other   boolean := false;
  v_created boolean := (p_old is null);
  v_i       int;
  v_col     text;
  v_label   text;
  v_o       text;
  v_n       text;
  v_uname   text;
  v_cat     text;
begin
  if p_source not in ('upload', 'manual') then
    raise exception 'Unknown log source';
  end if;
  if not v_created then
    v_old := to_jsonb(p_old);
    v_new := to_jsonb(p_new);
    for v_i in 1 .. array_length(v_cols, 1) loop
      v_col := v_cols[v_i][1];
      v_label := v_cols[v_i][2];
      -- jsonb compares numbers by value, so 80 and 80.00 are the same
      if (v_old -> v_col) is distinct from (v_new -> v_col) then
        v_o := v_old ->> v_col;
        v_n := v_new ->> v_col;
        if v_col in ('is_veg') then
          v_o := case v_o when 'true' then 'Veg' when 'false' then 'Non-veg' end;
          v_n := case v_n when 'true' then 'Veg' when 'false' then 'Non-veg' end;
        elsif v_col = 'is_active' then
          v_o := case v_o when 'false' then 'Off' else 'Available' end;
          v_n := case v_n when 'false' then 'Off' else 'Available' end;
        elsif v_col in ('is_available', 'price_includes_tax', 'incentive_applicable') then
          v_o := case v_o when 'true' then 'Yes' when 'false' then 'No' end;
          v_n := case v_n when 'true' then 'Yes' when 'false' then 'No' end;
        elsif v_col in ('description', 'image_url') then
          v_o := case when v_o is null then null else 'set' end;
          v_n := case when v_n is null then null else 'set' end;
          if v_o is not distinct from v_n then v_o := 'old'; v_n := 'new'; end if;
        end if;
        v_changes := v_changes || jsonb_build_array(jsonb_build_object(
          'field', v_label, 'from', coalesce(v_o, 'blank'), 'to', coalesce(v_n, 'blank')));
        if v_col not in ('is_active', 'inactive_reason') then v_other := true; end if;
      end if;
    end loop;
    if p_old.category_id is distinct from p_new.category_id then
      v_changes := v_changes || jsonb_build_array(jsonb_build_object(
        'field', 'Category',
        'from', coalesce((select c.name from categories c where c.id = p_old.category_id), 'blank'),
        'to',   coalesce((select c.name from categories c where c.id = p_new.category_id), 'blank')));
      v_other := true;
    end if;
    if jsonb_array_length(v_changes) = 0 then
      return;                            -- nothing changed that is worth a log row
    end if;
    -- switching on or off alone belongs to menu_availability_log (an upload logs it too)
    if p_source <> 'upload' and not v_other then
      return;
    end if;
  end if;

  if v_uid is not null then
    select coalesce(nullif(btrim(p.first_name), ''), p.email)
      into v_uname from profiles p where p.user_id = v_uid;
  end if;
  select c.name into v_cat from categories c where c.id = p_new.category_id;
  insert into menu_activity_logs (outlet_id, batch_id, changed_by, changed_by_name, source, file_name,
                                  menu_item_id, item_name, category_name, action, changes)
  values (p_new.outlet_id, coalesce(p_batch, gen_random_uuid()), v_uid, v_uname, p_source,
          case when p_source = 'upload' then nullif(btrim(coalesce(p_file, '')), '') end,
          p_new.id, p_new.name, v_cat, case when v_created then 'created' else 'updated' end, v_changes);
end;
$$;
revoke all on function menu_log_item_change(menu_items, menu_items, text, uuid, text) from public, anon, authenticated;

-- save_menu_item(p_item): the Menu Items page's add (no "id") and edit (with "id") in one call, and the
-- manual entry in menu_activity_logs. Needs menu.edit; works only on the caller's outlet.
-- Keys: id, name, category_id, price, description, is_veg, container_charge, cost_price, search_key,
-- cooking_time, sort_order, image_url, is_available, is_active, inactive_reason (only used when the save
-- turns the item off; an item that stays off keeps its reason), tax_name, tax_rate_percent,
-- price_includes_tax, incentive_applicable, incentive_type, incentive_value.
-- Returns the item's id. Turning the item off or on still goes through menu_items_track_active
-- (reason needed, menu_availability_log).
create or replace function save_menu_item(p_item jsonb)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_outlet uuid;
  v_id     uuid := nullif(p_item->>'id', '')::uuid;
  v_name   text := btrim(coalesce(p_item->>'name', ''));
  v_cat    uuid := nullif(p_item->>'category_id', '')::uuid;
  v_price  numeric := (p_item->>'price')::numeric;
  v_cc     numeric := nullif(p_item->>'container_charge', '')::numeric;
  v_cost   numeric := nullif(p_item->>'cost_price', '')::numeric;
  v_cook   integer := coalesce(nullif(p_item->>'cooking_time', '')::integer, 0);
  v_sort   integer := coalesce(nullif(p_item->>'sort_order', '')::integer, 0);
  v_taxn   text := btrim(coalesce(p_item->>'tax_name', ''));
  v_taxp   numeric := (p_item->>'tax_rate_percent')::numeric;
  v_inc    boolean := coalesce((p_item->>'incentive_applicable')::boolean, false);
  v_incv   numeric := nullif(p_item->>'incentive_value', '')::numeric;
  v_inct   text := p_item->>'incentive_type';
  v_active boolean := coalesce((p_item->>'is_active')::boolean, true);
  v_reason text := nullif(btrim(coalesce(p_item->>'inactive_reason', '')), '');
  v_image  text := nullif(btrim(coalesce(p_item->>'image_url', '')), '');
  v_old    menu_items;
  v_new    menu_items;
begin
  if not has_permission('menu.edit') then
    raise exception 'Not allowed to edit the menu';
  end if;
  select p.outlet_id into v_outlet
    from profiles p where p.user_id = auth.uid() and coalesce(p.is_active, true);
  if v_outlet is null then
    raise exception 'Your account has no outlet';
  end if;
  if char_length(v_name) < 1 or char_length(v_name) > 200 then
    raise exception 'Name is required (200 characters at most)';
  end if;
  if v_cat is null or not exists (select 1 from categories c where c.id = v_cat and c.outlet_id = v_outlet) then
    raise exception 'Choose a category';
  end if;
  if v_price is null or v_price < 0 or v_price > 1000000 then
    raise exception 'Price must be 0 or more';
  end if;
  if v_cc is not null and (v_cc < 0 or v_cc > 100) then
    raise exception 'Container charge must be between 0 and 100';
  end if;
  if v_cost is not null and (v_cost < 0 or v_cost > 1000000) then
    raise exception 'Cost price must be 0 or more';
  end if;
  if v_cook < 0 or v_cook > 1000 then
    raise exception 'Cooking time must be whole minutes (0 to 1000)';
  end if;
  if v_sort < -100000 or v_sort > 100000 then
    raise exception 'Sort order must be between -100000 and 100000';
  end if;
  if char_length(v_taxn) < 1 or char_length(v_taxn) > 30 or v_taxp is null or v_taxp < 0 or v_taxp > 100 then
    raise exception 'Choose a tax for this item';
  end if;
  if v_inc and (coalesce(v_inct, '') not in ('percent', 'fixed') or v_incv is null or v_incv < 0
                or (v_inct = 'percent' and v_incv > 100)) then
    raise exception 'The incentive is not valid';
  end if;
  if v_image is not null and v_image !~* '^https?://' then
    raise exception 'Image URL must start with http:// or https://';
  end if;
  if length(v_reason) > 200 then
    raise exception 'The reason is too long (200 characters at most)';
  end if;
  -- one save at a time per outlet, so two saves cannot create the same name twice
  perform pg_advisory_xact_lock(hashtext('save_menu_item:' || v_outlet::text));
  if exists (select 1 from menu_items m
             where m.outlet_id = v_outlet and lower(btrim(m.name)) = lower(v_name)
               and m.id is distinct from v_id) then
    raise exception 'A menu item named "%" already exists.', v_name;
  end if;

  if v_id is not null then
    select * into v_old from menu_items m where m.id = v_id and m.outlet_id = v_outlet;
    if not found then
      raise exception 'Not allowed, or the item no longer exists.';
    end if;
    update menu_items set
           name = v_name, category_id = v_cat, price = v_price,
           description = nullif(btrim(coalesce(p_item->>'description', '')), ''),
           is_veg = coalesce((p_item->>'is_veg')::boolean, true),
           container_charge = v_cc, cost_price = v_cost,
           search_key = nullif(btrim(coalesce(p_item->>'search_key', '')), ''),
           cooking_time = v_cook, sort_order = v_sort, image_url = v_image,
           is_available = coalesce((p_item->>'is_available')::boolean, true),
           is_active = v_active,
           inactive_reason = coalesce(v_reason, inactive_reason),
           tax_name = v_taxn, tax_rate_percent = round(v_taxp, 2),
           price_includes_tax = coalesce((p_item->>'price_includes_tax')::boolean, false),
           incentive_applicable = v_inc,
           incentive_type = case when v_inc then v_inct end,
           incentive_value = case when v_inc then round(v_incv, 2) end,
           updated_at = now()
     where id = v_id and outlet_id = v_outlet
     returning * into v_new;
  else
    insert into menu_items (outlet_id, name, category_id, price, description, is_veg, container_charge, cost_price,
                            search_key, cooking_time, sort_order, image_url, is_available, is_active, inactive_reason,
                            tax_name, tax_rate_percent, price_includes_tax, incentive_applicable, incentive_type,
                            incentive_value)
    values (v_outlet, v_name, v_cat, v_price, nullif(btrim(coalesce(p_item->>'description', '')), ''),
            coalesce((p_item->>'is_veg')::boolean, true), v_cc, v_cost,
            nullif(btrim(coalesce(p_item->>'search_key', '')), ''), v_cook, v_sort, v_image,
            coalesce((p_item->>'is_available')::boolean, true), v_active, v_reason,
            v_taxn, round(v_taxp, 2), coalesce((p_item->>'price_includes_tax')::boolean, false), v_inc,
            case when v_inc then v_inct end, case when v_inc then round(v_incv, 2) end)
    returning * into v_new;
  end if;
  perform menu_log_item_change(v_old, v_new, 'manual', null, null);
  return v_new.id;
end;
$$;
grant execute on function save_menu_item(jsonb) to authenticated;

-- import_menu_items(p_items): adds and updates many menu items of the caller's outlet in ONE
-- transaction (all or nothing). Needs the menu.upload permission. The desktop app has already read
-- the file, matched the rows to items by name and worked out each item's final values; this
-- function re-checks what the database must guarantee and writes:
--   * "id" set    -> update that item (it must belong to the caller's outlet)
--   * "id" empty  -> create it (the name must not exist yet in the outlet, ignoring case)
--   * a category name that does not exist yet is created (added to the end of the order)
--   * nothing is ever deleted; the item's name, description, image, search key and sort order are
--     not touched on update.
-- Turning an item off or on goes through the usual trigger, so it needs a reason and is written to
-- menu_availability_log (scope 'item', one batch id for the whole upload).
-- Every item created or updated is logged in menu_activity_logs by menu_log_item_change()
-- (source 'upload', with this upload's batch id and p_file_name); rows with errors never reach this
-- function, so they are not logged.
-- Item keys: id, name, category, price, is_veg, is_active, inactive_reason, container_charge,
-- cost_price, cooking_time, tax_name, tax_rate_percent, price_includes_tax, incentive_applicable,
-- incentive_type, incentive_value. At most 1000 items. Returns {created, updated, categories_created}.
drop function if exists import_menu_items(jsonb);
create or replace function import_menu_items(p_items jsonb, p_file_name text default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_outlet uuid;
  v_org    uuid;
  v_it     jsonb;
  v_id     uuid;
  v_name   text;
  v_catn   text;
  v_cat    uuid;
  v_cats   jsonb := '{}'::jsonb;
  v_batch  uuid := gen_random_uuid();
  v_active boolean;
  v_reason text;
  v_inc    boolean;
  v_incv   numeric;
  v_price  numeric;
  v_cc     numeric;
  v_cost   numeric;
  v_cook   integer;
  v_taxp   numeric;
  v_tax_given boolean;
  v_n      integer;
  v_created int := 0;
  v_updated int := 0;
  v_cats_created int := 0;
  v_old    menu_items;
  v_new    menu_items;
begin
  if not has_permission('menu.upload') then
    raise exception 'Not allowed to upload the menu';
  end if;
  select p.outlet_id, p.org_id into v_outlet, v_org
    from profiles p where p.user_id = auth.uid() and coalesce(p.is_active, true);
  if v_outlet is null then
    raise exception 'Your account has no outlet';
  end if;
  if p_items is null or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then
    raise exception 'Nothing to import';
  end if;
  if jsonb_array_length(p_items) > 1000 then
    raise exception 'A file can have at most 1000 items';
  end if;
  -- one upload at a time per outlet, so two uploads cannot create the same item twice
  perform pg_advisory_xact_lock(hashtext('import_menu_items:' || v_outlet::text));

  for v_it in select * from jsonb_array_elements(p_items) loop
    v_name := btrim(coalesce(v_it->>'name', ''));
    if char_length(v_name) < 1 or char_length(v_name) > 200 then
      raise exception 'Every item needs a name (200 characters at most)';
    end if;
    v_price := (v_it->>'price')::numeric;
    if v_price is null or v_price < 0 or v_price > 1000000 then
      raise exception 'Price of "%" must be 0 or more', v_name;
    end if;
    v_cc := nullif(v_it->>'container_charge', '')::numeric;
    if v_cc is not null and (v_cc < 0 or v_cc > 100) then
      raise exception 'Container charge of "%" must be between 0 and 100', v_name;
    end if;
    v_cost := nullif(v_it->>'cost_price', '')::numeric;
    if v_cost is not null and (v_cost < 0 or v_cost > 1000000) then
      raise exception 'Cost price of "%" must be 0 or more', v_name;
    end if;
    v_cook := coalesce(nullif(v_it->>'cooking_time', '')::integer, 0);
    if v_cook < 0 or v_cook > 1000 then
      raise exception 'Cooking time of "%" must be whole minutes (0 to 1000)', v_name;
    end if;
    -- the tax is needed for a new item; an update without one keeps the item's current tax
    v_taxp := (v_it->>'tax_rate_percent')::numeric;
    v_tax_given := nullif(btrim(coalesce(v_it->>'tax_name', '')), '') is not null;
    if (v_tax_given or nullif(v_it->>'id', '') is null)
       and (not v_tax_given or char_length(v_it->>'tax_name') > 30 or v_taxp is null or v_taxp < 0 or v_taxp > 100) then
      raise exception 'Tax of "%" is missing or not valid', v_name;
    end if;
    v_inc := coalesce((v_it->>'incentive_applicable')::boolean, false);
    v_incv := nullif(v_it->>'incentive_value', '')::numeric;
    if v_inc and (coalesce(v_it->>'incentive_type', '') not in ('percent', 'fixed') or v_incv is null or v_incv < 0
                  or (v_it->>'incentive_type' = 'percent' and v_incv > 100)) then
      raise exception 'Incentive of "%" is not valid', v_name;
    end if;
    v_active := coalesce((v_it->>'is_active')::boolean, true);
    v_reason := nullif(btrim(coalesce(v_it->>'inactive_reason', '')), '');
    v_id := nullif(v_it->>'id', '')::uuid;

    -- category: by name (ignoring case and spaces), created when new
    v_catn := btrim(coalesce(v_it->>'category', ''));
    v_cat := (v_cats->>lower(v_catn))::uuid;
    if v_cat is null then
      select c.id into v_cat from categories c
       where c.outlet_id = v_outlet and lower(btrim(c.name)) = lower(v_catn);
      if v_cat is null then
        if char_length(v_catn) < 1 or char_length(v_catn) > 60 then
          raise exception 'The category name must be 1 to 60 characters';
        end if;
        insert into categories (name, outlet_id, is_active, sort_order)
        values (v_catn, v_outlet, true,
                (select coalesce(max(c.sort_order), 0) + 10 from categories c where c.outlet_id = v_outlet))
        returning id into v_cat;
        v_cats_created := v_cats_created + 1;
      end if;
      v_cats := v_cats || jsonb_build_object(lower(v_catn), v_cat);
    end if;

    v_old := null;
    if v_id is not null then
      select * into v_old from menu_items m where m.id = v_id and m.outlet_id = v_outlet;
      update menu_items set
             category_id = v_cat,
             price = v_price,
             is_veg = coalesce((v_it->>'is_veg')::boolean, true),
             is_active = v_active,
             inactive_reason = case when v_active then null else coalesce(v_reason, inactive_reason) end,
             container_charge = v_cc,
             cost_price = v_cost,
             cooking_time = v_cook,
             tax_name = case when v_tax_given then btrim(v_it->>'tax_name') else tax_name end,
             tax_rate_percent = case when v_tax_given then v_taxp else tax_rate_percent end,
             price_includes_tax = coalesce((v_it->>'price_includes_tax')::boolean, false),
             incentive_applicable = v_inc,
             incentive_type = case when v_inc then v_it->>'incentive_type' else null end,
             incentive_value = case when v_inc then v_incv else null end,
             search_key = case when v_it ? 'search_key' then nullif(btrim(coalesce(v_it->>'search_key', '')), '')
                               else search_key end,
             change_scope = 'item',
             change_batch = v_batch,
             updated_at = now()
       where id = v_id and outlet_id = v_outlet
       returning * into v_new;
      if not found then
        raise exception '"%" is no longer on the menu. Choose the file again.', v_name;
      end if;
      v_updated := v_updated + 1;
    else
      if exists (select 1 from menu_items m
                  where m.outlet_id = v_outlet and lower(btrim(m.name)) = lower(v_name)) then
        raise exception 'A menu item named "%" already exists. Choose the file again.', v_name;
      end if;
      insert into menu_items (outlet_id, name, category_id, price, is_veg, is_active, inactive_reason,
                              container_charge, cost_price, cooking_time, tax_name, tax_rate_percent,
                              price_includes_tax, incentive_applicable, incentive_type, incentive_value,
                              search_key, change_scope, change_batch)
      values (v_outlet, v_name, v_cat, v_price, coalesce((v_it->>'is_veg')::boolean, true), v_active, v_reason,
              v_cc, v_cost, v_cook, btrim(v_it->>'tax_name'), v_taxp,
              coalesce((v_it->>'price_includes_tax')::boolean, false), v_inc,
              case when v_inc then v_it->>'incentive_type' else null end,
              case when v_inc then v_incv else null end,
              nullif(btrim(coalesce(v_it->>'search_key', '')), ''),
              'item', v_batch)
      returning * into v_new;
      v_created := v_created + 1;
    end if;
    perform menu_log_item_change(v_old, v_new, 'upload', v_batch, p_file_name);
  end loop;

  return jsonb_build_object('created', v_created, 'updated', v_updated, 'categories_created', v_cats_created);
end;
$$;
grant execute on function import_menu_items(jsonb, text) to authenticated;


-- ---------------------------------------------------------------------------
-- list_table_bills_for_outlet(): Dashboard tiles, one row per BILL (2026-11-18,
-- docs/TABLE_BILLS.md). A table can carry a running bill and bills waiting for
-- payment (a printed bill never takes new rounds, assign_invoice_number()), so
-- each unpaid invoice of a table is its own row; a free table gives one row
-- with no bill. Same columns as list_tables_for_outlet(), which stays for
-- older app builds.
-- ---------------------------------------------------------------------------
create or replace function list_table_bills_for_outlet()
returns table (
  table_id uuid,
  table_number text,
  table_state text,
  order_ids uuid[],
  order_numbers text[],
  invoice_number text,
  order_status text,
  order_created_at timestamptz,
  order_total_amount numeric,
  payment_recorded boolean,
  order_discount_amount numeric
)
language sql
stable
security definer
set search_path = public
as $$
  with me as (
    select p.outlet_id from profiles p
     where p.user_id = auth.uid() and has_permission('dashboard.view')
  ),
  unpaid as (
    select ord.*
      from orders ord
      join tables t on t.id = ord.table_id
      join me on me.outlet_id = t.outlet_id
     where ord.status <> 'cancelled'
       and not (ord.status = 'completed' and ord.payment_details is not null)
  ),
  bills as (
    select
      u.table_id,
      array_agg(u.id order by u.order_number) as order_ids,
      array_agg(u.order_number order by u.order_number) as order_numbers,
      max(u.invoice_number) as invoice_number,
      case when bool_or(u.status <> 'completed') then 'available' else 'completed' end as order_status,
      min(u.created_at) as order_created_at,
      sum(u.total_amount) as order_total_amount,
      bool_and(u.payment_details is not null) as payment_recorded,
      sum(coalesce(u.discount_amount, 0)) as order_discount_amount
    from unpaid u
    -- An old order without an invoice number groups with the others of its table.
    group by u.table_id, coalesce(u.invoice_number, '')
  )
  select
    t.id, t.table_number::text, t.status,
    b.order_ids, b.order_numbers, b.invoice_number, b.order_status,
    b.order_created_at, b.order_total_amount, b.payment_recorded, b.order_discount_amount
  from tables t
  join me on me.outlet_id = t.outlet_id
  left join bills b on b.table_id = t.id
  -- Within a table: bills waiting for payment first (oldest first), the running bill last.
  order by t.table_number, (b.order_status = 'available') nulls first, b.order_created_at;
$$;

grant execute on function list_table_bills_for_outlet() to authenticated;


create or replace function create_order_for(
  p_actor          uuid,
  p_order_type     text,
  p_table_id       uuid,
  p_outlet_id      uuid,
  p_items          jsonb,
  p_customer_name  text default null,
  p_customer_phone text default null,
  p_notes          text default null,
  p_device_name    text default null,
  p_request_id     text default null,
  p_device_id      text default null
) returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_outlet      uuid;
  v_waiter_name text;
  v_order_id    uuid;
  v_dine_in     boolean := (p_order_type = 'dine_in');
begin
  if p_order_type not in ('dine_in', 'takeaway') then
    raise exception 'Unknown order type';
  end if;
  if p_actor is null then
    raise exception 'Not authenticated';
  end if;
  if not user_has_permission(p_actor, 'orders.place') then
    raise exception 'Not allowed to place orders';
  end if;

  select p.outlet_id, p.first_name into v_outlet, v_waiter_name
    from profiles p
   where p.user_id = p_actor;
  if v_outlet is null then
    raise exception 'Your account has no outlet';
  end if;
  if p_outlet_id is not null and p_outlet_id <> v_outlet then
    raise exception 'Not allowed to place orders for this outlet';
  end if;

  if v_dine_in and not exists (select 1 from tables t
                                where t.id = p_table_id and t.outlet_id = v_outlet
                                  and t.is_active = true) then
    raise exception 'Table not found in your outlet';
  end if;

  perform assert_order_items_valid(p_items, v_outlet);

  insert into orders (
    table_id, order_type, status, waiter_id, outlet_id, order_number,
    customer_name, customer_phone, notes,
    subtotal_amount, tax_amount, total_amount, confirmed_at,
    placed_via_device, client_request_id, placed_via_device_id, order_source
  ) values (
    case when v_dine_in then p_table_id end, p_order_type, 'preparing', p_actor,
    v_outlet, get_next_order_number(v_outlet),
    nullif(btrim(p_customer_name), ''), nullif(btrim(p_customer_phone), ''), nullif(btrim(p_notes), ''),
    0, 0, 0, now(),
    nullif(btrim(p_device_name), ''), nullif(btrim(p_request_id), ''),
    nullif(btrim(p_device_id), ''),
    case when nullif(btrim(p_device_id), '') is not null or nullif(btrim(p_device_name), '') is not null
         then 'mobile' else 'pos' end
  )
  returning id into v_order_id;

  perform insert_order_items(v_order_id, v_outlet, p_items);
  perform recompute_order_totals(v_order_id);

  if v_dine_in then
    update tables set status = 'occupied' where id = p_table_id;
  end if;

  return v_order_id;
end;
$$;

revoke all on function create_order_for(uuid, text, uuid, uuid, jsonb, text, text, text, text, text, text) from public, anon, authenticated;
