-- ============================================================================
-- DIRECT-QUERY ITEM EDIT/DELETE: RLS for order_items / order_item_audit / orders
-- ============================================================================
-- editOrderItem()/deleteOrderItem() (src/main/ordersListManager.ts) now do a
-- pre-flight read as plain .from('order_items')/.from('orders') SELECTs
-- (easier to see and debug — the network tab and Supabase logs show the
-- actual table/filter, not an opaque rpc() call) before calling
-- edit_order_item()/delete_order_item() to do the actual write. Those two
-- RPCs are still `security definer` and still fully re-check "caller is
-- manager/owner/admin of the item's outlet, and the order is still open"
-- themselves, same as always — the write side of this was deliberately kept
-- as one atomic RPC call rather than split into several client requests, so
-- it doesn't rely on RLS for its authorization or its atomicity.
--
-- What DOES rely on RLS is the pre-flight read above: without a policy,
-- either every authenticated-but-unprivileged account could read any item/
-- order (RLS off), or none of them could (RLS on, no policy) — including the
-- manager/owner/admin accounts that should be able to. The SELECT policies
-- below reproduce the RPCs' own role/outlet rule for that read. The UPDATE/
-- INSERT policies on these tables are not currently exercised by the app
-- (the RPC path bypasses RLS as security definer) — they're left in as
-- defense-in-depth in case a future direct write is ever added here.
--
-- IMPORTANT: the Android-facing print/settle path (src/main/supabaseClient.ts,
-- via getClient() / the ANON key, no user session) ALSO queries orders/
-- order_items/tables directly and must keep working exactly as before —
-- turning RLS on for a table blocks every role that has no matching policy,
-- so each table below gets an explicit "anon: unrestricted" policy that
-- reproduces today's no-RLS behavior for anon, alongside the new restricted
-- policy for `authenticated`. Only the new authenticated-role direct-query
-- code path is actually constrained by this.
--
-- Every RPC elsewhere in db/functions.sql (list_orders, get_order_detail,
-- complete_order, save_order_payment, etc.) is `security definer`, so it
-- keeps running with the function owner's privileges and is unaffected by
-- RLS being turned on here — nothing else needs to change for those to keep
-- working.
--
-- Uses profiles.user_id (not profiles.id) to match auth.uid() — this file's
-- already-confirmed real join, per every RPC above and the note near
-- get_sales_report_uid().
-- Permission tables and has_permission() come first: every policy below uses it.
-- ============================================================================
-- ROLE PERMISSIONS + NAVIGATION MENU (database-driven access)
-- ============================================================================
-- permissions       : the things a user can be allowed to do
-- role_permissions  : which role has which permission  (role = profiles.role)
-- app_menus         : sidebar entries; each requires one permission (or none)
--
-- The seed below reproduces today's hardcoded rules exactly. The 'editor'
-- role gets NO permissions on purpose: editors only approve edits/deletes/
-- cancels (verify_editor_approval checks role = 'editor' directly and does
-- not use this table). 'admin' always passes has_permission() (see
-- db/functions.sql), so a bad edit here can never lock every admin out.
-- Configuration is changed with SQL for now; there is deliberately no write
-- policy, so the app itself cannot change who can do what.
create table if not exists permissions (
  code        text primary key,
  description text not null default ''
);

alter table permissions      enable row level security;

drop policy if exists "authenticated read permissions" on permissions;
create policy "authenticated read permissions" on permissions for select to authenticated using (true);

-- Platform staff (you), managed only with SQL / the service role.
create table if not exists platform_admins (
  user_id uuid primary key references auth.users(id) on delete cascade
);
alter table platform_admins enable row level security; 

create table if not exists app_menus (
  code                text primary key,          -- the route id the app knows about
  label               text not null,
  icon                text not null default 'info',
  sort_order          integer not null default 0,
  required_permission text references permissions(code) on delete set null,
  is_active           boolean not null default true
);

alter table app_menus        enable row level security;

drop policy if exists "authenticated read menus" on app_menus;
create policy "authenticated read menus" on app_menus for select to authenticated using (true);

-- ============================================================================
-- OUTLETS: Store/Restaurant information
-- ============================================================================
-- Each order belongs to one outlet/store. The outlet contains branding, 
-- contact info, and location data for the receipt.

create table if not exists outlets (
  id uuid not null default gen_random_uuid (),
  name text not null,
  address text null,
  phone text null,
  email text null,
  city varchar(100) null,
  created_at timestamp with time zone not null default now(),
  updated_at timestamp with time zone not null default now(),
  gst_number text null,
  is_active boolean not null default true,
  constraint outlets_pkey primary key (id)
);

create trigger update_outlets_updated_at BEFORE
update on outlets for EACH row
execute FUNCTION update_updated_at_column ();


create table if not exists public.tables (
  id uuid not null default gen_random_uuid (),
  outlet_id uuid not null,
  table_number text not null,
  capacity integer not null default 4,
  floor_area text null default 'Main'::text,
  status text null default 'available'::text,
  position_x integer null default 0,
  position_y integer null default 0,
  created_at timestamp with time zone not null default now(),
  updated_at timestamp with time zone not null default now(),
  constraint tables_pkey primary key (id),
  constraint tables_outlet_id_table_number_key unique (outlet_id, table_number),
  constraint tables_outlet_id_fkey foreign KEY (outlet_id) references outlets (id) on delete CASCADE,
  constraint tables_status_check check (
    (
      status = any (
        array[
          'available'::text,
          'occupied'::text,
          'reserved'::text,
          'cleaning'::text
        ]
      )
    )
  )
);

create policy "authenticated read tables" on tables for select to authenticated using (true);

create trigger update_tables_updated_at BEFORE
update on tables for EACH row
execute FUNCTION update_updated_at_column ();

-- ============================================================================
-- AUTH: profiles + authorization
-- ============================================================================
-- The app authenticates operators with Supabase Auth and authorizes them via
-- this profiles table: an account must have a profile row and is_active = true.

create table if not exists public.profiles (
  id uuid not null default gen_random_uuid (),
  user_id uuid not null,
  outlet_id uuid null,
  first_name text not null,
  last_name text not null,
  email text not null,
  phone text null,
  user_role text null default 'waiter'::text,
  is_active boolean null default true,
  created_at timestamp with time zone not null default now(),
  updated_at timestamp with time zone not null default now(),
  org_id uuid null,
  constraint profiles_pkey primary key (id),
  constraint profiles_user_id_key unique (user_id),
  constraint profiles_org_id_fkey foreign KEY (org_id) references organizations (id),
  constraint profiles_outlet_id_fkey foreign KEY (outlet_id) references outlets (id) on delete CASCADE
);

create index IF not exists idx_profiles_org on public.profiles using btree (org_id);


-- A signed-in user may read and update only their own profile.
drop policy if exists "read own profile" on profiles;
create policy "read own profile" on profiles
  for select using (auth.uid() = id);

drop policy if exists "update own profile" on profiles;
create policy "update own profile" on profiles
  for update using (auth.uid() = id);

-- GST rate per outlet. The New Order page reads the newest active row for the
-- signed-in user's outlet. Only manager/owner/admin may change it.
create table if not exists tax_settings (
  id           uuid primary key default gen_random_uuid(),
  outlet_id    uuid not null references outlets(id),
  name         text not null default 'GST',
  rate_percent numeric(5,2) not null check (rate_percent >= 0 and rate_percent <= 100),
  is_active    boolean not null default true,
  updated_at   timestamptz not null default now()
);
create index if not exists idx_tax_settings_outlet on tax_settings (outlet_id, is_active, updated_at desc);

alter table tax_settings enable row level security;

drop policy if exists "staff read own outlet tax" on tax_settings;
create policy "staff read own outlet tax" on tax_settings
  for select to authenticated
  using (exists (select 1 from profiles p
                  where p.user_id = auth.uid() and p.outlet_id = tax_settings.outlet_id));

drop policy if exists "managers manage own outlet tax" on tax_settings;
create policy "managers manage own outlet tax" on tax_settings
  for all to authenticated
  using (exists (select 1 from profiles p
                  where p.user_id = auth.uid() and p.outlet_id = tax_settings.outlet_id
                    ))
  with check (exists (select 1 from profiles p
                  where p.user_id = auth.uid() and p.outlet_id = tax_settings.outlet_id
                    ));

-- ============================================================================
-- MULTI-TENANT FOUNDATION: organizations
-- ============================================================================
-- A tenant is an ORGANIZATION (a restaurant business); it owns one or more
-- outlets, and every profile belongs to exactly one organization. Everything
-- an admin can do is scoped to the caller's organization (see the user
-- functions in db/functions.sql). Platform staff are listed in
-- platform_admins and are deliberately NOT a profile role: nothing in the
-- desktop app can grant it.
--
-- Safe to run on an existing single-customer database: it creates one
-- default organization and assigns every existing outlet and profile to it.
create table if not exists organizations (
  id            uuid primary key default gen_random_uuid(),
  name          text not null,
  status        text not null default 'active' check (status in ('trial', 'active', 'suspended')),
  -- Presentation defaults for every outlet of the organization.
  currency_code text not null default 'INR',
  locale        text not null default 'en-IN',
  timezone      text not null default 'Asia/Kolkata',
  tax_label     text not null default 'GST',
  created_at    timestamptz not null default now()
);

alter table outlets  add column if not exists org_id   uuid references organizations(id);
alter table outlets  add column if not exists timezone text;   -- optional per-outlet override of the organization's
alter table profiles add column if not exists org_id   uuid references organizations(id);

do $$
declare
  v_org uuid;
begin
  if exists (select 1 from outlets where org_id is null)
     or exists (select 1 from profiles where org_id is null) then
    select id into v_org from organizations order by created_at limit 1;
    if v_org is null then
      insert into organizations (name) values ('Default organization') returning id into v_org;
    end if;
    update outlets set org_id = v_org where org_id is null;
    update profiles p
       set org_id = coalesce((select o.org_id from outlets o where o.id = p.outlet_id), v_org)
     where p.org_id is null;
  end if;
end $$;

alter table outlets alter column org_id set not null;
create index if not exists idx_outlets_org on outlets (org_id);
create index if not exists idx_profiles_org on profiles (org_id);

-- ============================================================================
-- USER GROUPS (identity-management style access)
-- ============================================================================
-- A group is a named bundle of permissions inside one organization. A user who
-- is a member of a group gets everything the group grants IN ADDITION to what
-- their role grants (groups only add; they never remove a role's access).
-- Remove the user from the group and the access goes away immediately.
--
--   user_groups         : the groups of an organization
--   group_permissions   : which permission codes a group grants
--   user_group_members  : which users belong to which group
--
-- Menus need no extra table: every sidebar entry requires a permission, so a
-- group that grants it shows the menu. All writes go through the admin
-- functions in db/functions.sql (users.manage, same organization only); there
-- are deliberately no write policies.
create table if not exists user_groups (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references organizations(id) on delete cascade,
  name        text not null check (char_length(btrim(name)) between 1 and 60),
  description text not null default '',
  created_at  timestamptz not null default now()
);
create unique index if not exists user_groups_org_name_uq on user_groups (org_id, lower(btrim(name)));

create table if not exists group_permissions (
  group_id        uuid not null references user_groups(id) on delete cascade,
  permission_code text not null references permissions(code) on delete cascade,
  primary key (group_id, permission_code)
);

create table if not exists user_group_members (
  group_id uuid not null references user_groups(id) on delete cascade,
  user_id  uuid not null,                       -- profiles.user_id
  added_by uuid,
  added_at timestamptz not null default now(),
  primary key (group_id, user_id)
);
create index if not exists user_group_members_user_idx on user_group_members (user_id);

alter table user_groups        enable row level security;
alter table group_permissions  enable row level security;
alter table user_group_members enable row level security;

drop policy if exists "admins read own org groups" on user_groups;
create policy "admins read own org groups" on user_groups
  for select to authenticated
  using (org_id = current_org_id() and has_permission('users.manage'));

drop policy if exists "admins read own org group permissions" on group_permissions;
create policy "admins read own org group permissions" on group_permissions
  for select to authenticated
  using (has_permission('users.manage')
         and exists (select 1 from user_groups g where g.id = group_id and g.org_id = current_org_id()));

drop policy if exists "admins read own org group members" on user_group_members;
create policy "admins read own org group members" on user_group_members
  for select to authenticated
  using (has_permission('users.manage')
         and exists (select 1 from user_groups g where g.id = group_id and g.org_id = current_org_id()));


create table if not exists public.app_activity_log (
   id  uuid default gen_random_uuid(),
  order_id uuid not null,
  order_item_id uuid null,
  old_quantity numeric null,
  new_quantity numeric null,
  reason text not null,
  created_at timestamp with time zone not null default now(),
  order_details json null,
  activity text not null default ''::text,
  changed_by uuid null,
  changed_at timestamp with time zone null,
  constraint log_table_pkey primary key (id),
  constraint log_table_order_id_fkey foreign KEY (order_id) references orders (id),
  constraint log_table_order_item_id_fkey foreign KEY (order_item_id) references order_items (id)
);

create policy "authenticated read app_activity_log" on app_activity_log for select to authenticated using (true);


create table if not exists public.categories (
  id uuid not null default gen_random_uuid (),
  outlet_id uuid not null,
  name text not null,
  description text null,
  sort_order integer null default 0,
  is_active boolean null default true,
  created_at timestamp with time zone not null default now(),
  updated_at timestamp with time zone not null default now(),
  constraint categories_pkey primary key (id),
  constraint categories_outlet_id_fkey foreign KEY (outlet_id) references outlets (id) on delete CASCADE
);

create policy "authenticated read categories" on categories for select to authenticated using (true);

create trigger update_categories_updated_at BEFORE
update on categories for EACH row
execute FUNCTION update_updated_at_column ();

-- Failed/successful approval attempts, used to throttle password guessing
-- (5 failures per username per 10 minutes). RLS on with NO policies: only the
-- security-definer verifier reads/writes it. No password is ever stored.
create table if not exists editor_approval_attempts (
  id bigint generated always as identity primary key,
  outlet_id uuid not null,
  username text not null,
  requested_by uuid null,
  succeeded boolean not null,
  attempted_at timestamptz not null default now()
);
create index if not exists idx_editor_approval_attempts_recent
  on editor_approval_attempts (outlet_id, lower(username), attempted_at desc)
  where not succeeded;
alter table editor_approval_attempts enable row level security;


-- Locked down completely: no anon/authenticated policies at all. The ONLY
-- way to read or write this table is through the security-definer functions
-- below (assign_invoice_number(), db/functions.sql's
-- get_invoice_sequence_status()/reset_invoice_sequence()), which run with
-- elevated privileges and so aren't blocked by RLS having zero policies —
-- direct client access (anon or authenticated) is not needed anywhere and
--e is fully denied.

create table if not exists public.menu_items (
  id uuid not null default gen_random_uuid (),
  outlet_id uuid not null,
  category_id uuid not null,
  name text not null,
  description text null,
  search_key character varying null,
  price numeric(10, 2) not null,
  cost_price numeric(10, 2) null,
  image_url text null,
  is_available boolean null default true,
  is_active boolean null default true,
  is_veg boolean not null default true,
  cooking_time integer null default 0,
  sort_order integer null default 0,
  created_at timestamp with time zone not null default now(),
  updated_at timestamp with time zone not null default now(),
  container_charge numeric null default '5'::numeric,
  constraint menu_items_pkey primary key (id),
  constraint menu_items_category_id_fkey foreign KEY (category_id) references categories (id) on delete CASCADE,
  constraint menu_items_outlet_id_fkey foreign KEY (outlet_id) references outlets (id) on delete CASCADE
);

alter table menu_items add column if not exists tax_name text;
alter table menu_items add column if not exists tax_rate_percent numeric(5,2);
alter table menu_items add column if not exists price_includes_tax boolean not null default false;
alter table order_items add column if not exists price_includes_tax boolean not null default false;

create policy "authenticated read menu_items" on menu_items for select to authenticated using (true);

create trigger update_menu_items_updated_at BEFORE
update on menu_items for EACH row
execute FUNCTION update_updated_at_column ();

-- create policy "insert own menu items rows"
-- on "public"."menu_items"
-- as PERMISSIVE
-- for INSERT
-- to authenticated
-- using (
--   exists (
--     select 1 from profiles p       
--     where p.user_id = auth.uid() 
--     and has_permission('menu.edit')    
--   )
-- );

create policy "update own menu items rows"
on "public"."menu_items"
as PERMISSIVE
for UPDATE
to authenticated
using (
  exists (
    select 1 from profiles p       
    where p.user_id = auth.uid() 
    and has_permission('menu.edit')    
  )
);


-- create the orders table.

create table if not exists public.orders (
  id uuid not null default gen_random_uuid (),
  outlet_id uuid not null,
  table_id uuid null,
  order_number text not null,
  order_type text null default 'dine_in'::text,
  status text null default 'pending'::text,
  subtotal_amount numeric(10, 2) null default 0,
  tax_amount numeric(10, 2) null default 0,
  tax_rate numeric(10,2) not null default 0,
  discount_amount numeric(10, 2) null default 0,
  total_amount numeric(10, 2) null default 0,
  payment_status text null default 'pending'::text,
  payment_method text null,
  notes text null,
  waiter_id uuid null,
  cancelled_by uuid null,
  customer_name varchar(255) null,
  customer_phone varchar(50) null,
  created_at timestamp with time zone not null default now(),
  updated_at timestamp with time zone not null default now(),
  token_number integer null,
  container_amount numeric null default '0'::numeric,
  paid_at timestamp with time zone null,
  confirmed_at timestamp with time zone null,
  settled_at timestamp with time zone null,
  cancelled_at timestamp with time zone null,
  cancel_reason text,  
  payment_details jsonb null,
  invoice_number text null,
  constraint orders_pkey primary key (id),
  constraint orders_outlet_id_order_number_key unique (outlet_id, order_number),
  constraint orders_table_id_fkey foreign KEY (table_id) references tables (id) on delete set null,
  constraint orders_outlet_id_fkey foreign KEY (outlet_id) references outlets (id) on delete CASCADE,
  constraint orders_payment_status_check check (
    (
      payment_status = any (
        array[
          'pending'::text,
          'partial'::text,
          'completed'::text,
          'refunded'::text
        ]
      )
    )
  ),
  constraint orders_order_type_check check (
    (
      order_type = any (
        array[
          'dine_in'::text,
          'takeaway'::text,
          'delivery'::text
        ]
      )
    )
  ),
  constraint orders_status_check check (
    (
      status = any (
        array[
          'pending'::text,
          'confirmed'::text,
          'preparing'::text,
          'ready'::text,
          'served'::text,
          'completed'::text,
          'cancelled'::text
        ]
      )
    )
  )
);


-- Which phone placed the order, and the phone's own request id (a retry of the
-- same request returns the same order instead of creating a second one).
alter table orders
  add column if not exists placed_via_device text,
  add column if not exists client_request_id text;
create unique index if not exists orders_client_request_uidx
  on orders (outlet_id, client_request_id) where client_request_id is not null;

create index IF not exists idx_orders_outlet_created_at on public.orders using btree (outlet_id, created_at desc) ;

create index IF not exists idx_orders_outlet_invoice_number on public.orders using btree (outlet_id, invoice_number) 
where
  (invoice_number is not null);

create index IF not exists idx_orders_outlet_settled on public.orders using btree (outlet_id, status, settled_at) ;

create index IF not exists idx_orders_outlet_completed on public.orders using btree (outlet_id, status, created_at) ;

create trigger trg_assign_invoice_number BEFORE INSERT on orders for EACH row
execute FUNCTION assign_invoice_number ();

create trigger update_orders_updated_at BEFORE
update on orders for EACH row
execute FUNCTION update_updated_at_column ();

-- ============================================================================
-- INVOICE NUMBERING
-- ============================================================================
-- Format: YYYY-MM-DD-NNNNN (today's date + a 5-digit running count, e.g.
-- "2026-09-28-00042"). Assigned automatically the moment an order is
-- INSERTed (by Android, via the anon key — see assign_invoice_number()
-- below), not at settle/complete time:
--   - dine-in: the table's FIRST order of a new sitting gets a fresh number;
--     every later round on that same table reuses it, until the table is
--     settled + fully paid (same "current batch" predicate used everywhere
--     else — list_tables_for_outlet()/fetchTableBatchOrders() — status <>
--     'cancelled' and not (completed and payment_details is not null)).
--     Once paid, the table frees and the NEXT sitting gets a new number.
--   - takeaway/pickup: every order gets its own fresh number, no reuse.
-- The running count (NNNNN) is per-outlet and does NOT reset daily — it
-- keeps climbing across days until an admin manually resets it from the
-- Settings page (reset_invoice_sequence(), db/functions.sql). Cancelled
-- orders keep whatever number they were assigned — numbers are never
-- reused or renumbered, so gaps from a cancellation are expected, not a
-- bug (standard for audit-safe invoice numbering).
alter table orders
  add column if not exists invoice_number text;

create table if not exists invoice_sequences (
  outlet_id uuid primary key references outlets(id),
  current_seq integer not null default 0,
  last_reset_at timestamptz,
  reset_by uuid references auth.users(id)
);

create table if not exists public.order_items (
  id uuid not null default gen_random_uuid (),
  order_id uuid not null,
  menu_item_id uuid not null,
  quantity integer not null default 1,
  unit_price numeric(10, 2) not null,
  total_price numeric(10, 2) not null,
  status text null default 'pending'::text,
  notes text null,
  created_at timestamp with time zone not null default now(),
  updated_at timestamp with time zone not null default now(),
  kot_printed boolean null default false,
  kot_printed_at timestamp with time zone null default now(),
  is_deleted boolean null default false,
  edited_at timestamp with time zone null,
  edited_by uuid null,
  constraint order_items_pkey primary key (id),
  constraint order_items_menu_item_id_fkey foreign KEY (menu_item_id) references menu_items (id) on delete CASCADE,
  constraint order_items_order_id_fkey foreign KEY (order_id) references orders (id) on delete CASCADE,
  constraint order_items_status_check check (
    (
      status = any (
        array[
          'pending'::text,
          'new'::text,
          'cancelled'::text,
          'confirmed'::text,
          'preparing'::text,
          'ready'::text,
          'served'::text
        ]
      )
    )
  )
);

alter table order_items add column if not exists price_includes_tax boolean not null default false;

create index IF not exists idx_order_items_order_id on public.order_items using btree (order_id) ;

create index IF not exists idx_order_items_pending on public.order_items using btree (order_id) 
where
  (kot_printed = false);

create index IF not exists idx_order_items_not_deleted on public.order_items using btree (order_id) 
where
  (not is_deleted);

create trigger update_order_items_updated_at BEFORE
update on order_items for EACH row
execute FUNCTION update_updated_at_column ();


create table public.order_sequences (
  id uuid not null default gen_random_uuid (),
  outlet_id uuid not null,
  current_number integer not null,
  starting_number integer not null,
  last_reset timestamp with time zone not null default now(),
  constraint order_sequences_pkey primary key (id),
  constraint order_sequences_outlet_id_key unique (outlet_id),
  constraint order_sequences_outlet_id_fkey foreign KEY (outlet_id) references outlets (id) on delete CASCADE
);

-- ============================================================================
-- TAX RATES: per category, effective-dated, fixed on each order line
-- ============================================================================
-- See docs/TAX_PLAN.md. Prices are tax-exclusive.
--
-- tax_rates is APPEND-ONLY. To change a rate you add a row with a later
-- effective_from; the newest row that has taken effect wins. A row with a
-- category_id applies to that category; category_id null is the outlet's
-- DEFAULT rate, used by every category without a rate of its own. A category
-- row with a null rate means "use the default from this date" (it undoes an
-- override). An explicit 0 means exempt. Rows are written only through
-- add_tax_rate() / delete_tax_rate() (tax.manage, own outlet); a row can be
-- deleted only while it is still scheduled for the future.
--
-- Every order line keeps the rate it was created with (order_items
-- .tax_rate_percent / .tax_name), so a later rate change never touches an
-- existing order. orders.tax_breakdown stores the per-rate split for the bill.
create table if not exists tax_rates (
  id             uuid primary key default gen_random_uuid(),
  outlet_id      uuid not null references outlets(id) on delete cascade,
  category_id    uuid,
  name           text not null default 'GST' check (char_length(btrim(name)) between 1 and 30),
  rate_percent   numeric(5,2) check (rate_percent is null or (rate_percent >= 0 and rate_percent <= 100)),
  effective_from timestamptz not null,
  created_by     uuid,
  created_at     timestamptz not null default now(),
  check (category_id is not null or rate_percent is not null)
);
create unique index if not exists tax_rates_scope_time_uq
  on tax_rates (outlet_id, coalesce(category_id, '00000000-0000-0000-0000-000000000000'::uuid), effective_from);
create index if not exists tax_rates_lookup_idx on tax_rates (outlet_id, category_id, effective_from desc);

do $$
begin
  if to_regclass('public.categories') is not null
     and not exists (select 1 from pg_constraint where conname = 'tax_rates_category_fk') then
    alter table tax_rates
      add constraint tax_rates_category_fk foreign key (category_id) references categories(id) on delete cascade;
  end if;
end $$;

alter table tax_rates enable row level security;

-- Reading the table is for the Tax screen (tax.manage). Everyone who places
-- orders gets the current rates through effective_tax_rates() instead.
drop policy if exists "tax managers read own outlet rates" on tax_rates;
create policy "tax managers read own outlet rates" on tax_rates
  for select to authenticated
  using (has_permission('tax.manage')
         and exists (select 1 from profiles p
                      where p.user_id = auth.uid() and p.outlet_id = tax_rates.outlet_id));

-- What each order line was taxed at, and the per-rate split of each order.
alter table order_items add column if not exists tax_rate_percent numeric(5,2);
alter table order_items add column if not exists tax_name text;
alter table orders      add column if not exists tax_breakdown jsonb;


-- ============================================================================
-- KOT BOARD: kitchen tickets with a configurable workflow
-- ============================================================================
-- A KOT is created when a kitchen ticket prints (record_kot()). It then moves
-- through the steps the outlet defined in kot_statuses (default: New ->
-- Preparing -> Ready -> Served). Which move is allowed is data, in
-- kot_transitions (forward is the next step, "back" is any listed earlier
-- step). The last step is final: a KOT in it leaves the board. Card colours
-- by waiting time come from kot_time_levels. Nothing here is hard-coded in the
-- app. Tables are written only through the functions in db/functions.sql.

create table if not exists kot_statuses (
  id            uuid primary key default gen_random_uuid(),
  outlet_id     uuid not null references outlets(id) on delete cascade,
  code          text not null,
  name          text not null check (char_length(btrim(name)) between 1 and 30),
  color         text not null default '#7f8c8d' check (color ~ '^#[0-9a-fA-F]{6}$'),
  action_label  text,            -- label of the button that moves a KOT INTO this step
  sort_order    integer not null,
  is_initial    boolean not null default false,
  is_final      boolean not null default false,
  show_on_board boolean not null default true,
  created_at    timestamptz not null default now(),
  unique (outlet_id, code)
);
create unique index if not exists kot_statuses_one_initial on kot_statuses (outlet_id) where is_initial;
create unique index if not exists kot_statuses_one_final   on kot_statuses (outlet_id) where is_final;

create table if not exists kot_transitions (
  from_status uuid not null references kot_statuses(id) on delete cascade,
  to_status   uuid not null references kot_statuses(id) on delete cascade,
  primary key (from_status, to_status),
  check (from_status <> to_status)
);

create table if not exists kot_time_levels (
  id           uuid primary key default gen_random_uuid(),
  outlet_id    uuid not null references outlets(id) on delete cascade,
  name         text not null check (char_length(btrim(name)) between 1 and 30),
  from_minutes integer not null check (from_minutes >= 0),
  color        text not null check (color ~ '^#[0-9a-fA-F]{6}$'),
  unique (outlet_id, from_minutes)
);

create table if not exists kot_counters (
  outlet_id uuid not null references outlets(id) on delete cascade,
  kot_date  date not null,
  last_no   integer not null default 0,
  primary key (outlet_id, kot_date)
);

-- ============================================================================
-- REMOTE ORDERING (phones order through the desktop app; see place_order_as())
-- ============================================================================
-- Same check as has_permission(), for a named user instead of the signed-in
-- one. Used to check the WAITER when the desktop places an order for a phone.
create or replace function user_has_permission(p_user uuid, p_code text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from profiles p
    where p.user_id = p_user
      and coalesce(p.is_active, true)
      and (
        -- p.role = 'admin' or 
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
revoke all on function user_has_permission(uuid, text) from public, anon, authenticated;


-- Discount limits: the percentages staff may give are a list kept in the database,
-- per outlet (default 10, 20 and 25). The largest active one is the cap: a
-- percentage must be one of the list, and a fixed amount may not be more than
-- the cap's share of the order's value. Change them with plain SQL, for example:
--   update discount_presets set is_active = false where outlet_id = '<outlet>' and percent = 25;
--   insert into discount_presets (outlet_id, percent) values ('<outlet>', 15);
-- Marking an order complimentary (100% off) needs its own permission,
-- orders.complimentary, so it is not a way round the cap.
create table if not exists discount_presets (
  id         uuid primary key default gen_random_uuid(),
  outlet_id  uuid not null references outlets(id) on delete cascade,
  percent    numeric(5,2) not null check (percent > 0 and percent < 100),
  is_active  boolean not null default true,
  unique (outlet_id, percent)
);

alter table discount_presets enable row level security;  -- no policies: read through get_discount_options()


-- Which phone placed the order, and the phone's own request id (a retry of the
-- same request returns the same order instead of creating a second one).
alter table orders
  add column if not exists placed_via_device text,
  add column if not exists client_request_id text;
create unique index if not exists orders_client_request_uidx
  on orders (outlet_id, client_request_id) where client_request_id is not null;


-- ============================================================================
-- PHONE NOTIFICATIONS (LAN): who gets told what
-- ============================================================================
-- The desktop app tells the phone that placed an order when the order reaches a
-- step flagged notify_waiter, when it has waited past a level flagged notify,
-- or when it is cancelled. Nothing is sent for orders placed on the desktop.
-- (notify_waiter / notify columns are added next to the kot tables above)

-- Which phone (paired device id) placed the order, so notifications go to it.
alter table orders add column if not exists placed_via_device_id text;

-- Where the order was placed: 'pos' (the desktop app) or 'mobile' (a paired phone).
-- Existing rows: anything a phone placed (device name or id present) is 'mobile'.
alter table orders add column if not exists order_source text not null default 'pos';

-- ============================================================================
-- ORDER DISCOUNT / COMPLIMENTARY
-- ============================================================================
-- A discount (percent of the order's value before tax, or a fixed amount) or a
-- complimentary flag on an order, set with set_order_discount() by a user with
-- orders.discount. The reason is required and every change is logged in
-- app_activity_log. Tax is worked out on the DISCOUNTED value
-- (recompute_order_totals); a complimentary order has total 0 and no tax but keeps
-- its items and real value (discount_amount = the value given away).
--   discount_type  'percent' | 'amount' | null
--   discount_value the percent (0-100] or the amount entered
--   discount_amount the money taken off (always kept in step by recompute)

alter table orders add column if not exists discount_amount numeric default 0;
alter table orders add column if not exists discount_type text;
alter table orders add column if not exists discount_value numeric;
alter table orders add column if not exists discount_reason text;
alter table orders add column if not exists discount_by uuid;
alter table orders add column if not exists discount_at timestamptz;
alter table orders add column if not exists is_complimentary boolean not null default false;


-- ============================================================================
-- ITEM INCENTIVES (waiter incentive)
-- ============================================================================
-- menu_items.incentive_applicable: waiters earn an incentive when this item is sold.
-- incentive_type 'percent' = incentive_value % of the line value before tax;
-- 'fixed' = incentive_value (money) for every unit sold.
-- order_items.incentive_type / incentive_value: the rule copied onto the line when
-- it is created (insert_order_items), so changing the menu later never changes
-- the incentive of an order already placed. null = no incentive on that line.
alter table menu_items add column if not exists incentive_applicable boolean not null default false;
alter table menu_items add column if not exists incentive_type text;
alter table menu_items add column if not exists incentive_value numeric(10,2);
alter table menu_items drop constraint if exists menu_items_incentive_rule;
alter table menu_items add constraint menu_items_incentive_rule check (
  (not incentive_applicable)
  or (incentive_type in ('percent', 'fixed') and incentive_value is not null and incentive_value >= 0
      and (incentive_type <> 'percent' or incentive_value <= 100))
);
alter table order_items add column if not exists incentive_type text;
alter table order_items add column if not exists incentive_value numeric(10,2);
alter table order_items drop constraint if exists order_items_incentive_type_check;
alter table order_items add constraint order_items_incentive_type_check
  check (incentive_type is null or incentive_type in ('percent', 'fixed'));


-- Phone notifications (see the PHONE NOTIFICATIONS section below).
alter table kot_statuses add column notify_waiter boolean not null default false;
    update kot_statuses set notify_waiter = true where code <> 'new';

alter table kot_time_levels add column notify boolean not null default false;
    -- the delay alert starts at 10 minutes
    update kot_time_levels set notify = true where from_minutes = 10;




-- ============================================================================
-- WHY A MENU ITEM IS OFF (reason on every on/off change)
-- ============================================================================
-- Turning an item off (the On/Off toggle, a whole category, or the Active box in the
-- item form) needs a reason. menu_items keeps the CURRENT reason (inactive_reason,
-- inactive_since, inactive_by, inactive_by_name); menu_availability_log keeps the whole
-- history (one row per item per change, 'off' with its reason, 'on' without).
-- Enforced by a trigger, so every way of changing is_active is covered. Changes made
-- with no signed-in user (migrations, scripts) are not blocked; they record
-- 'Changed by the system'. Items that were already off keep no reason.
alter table menu_items add column if not exists inactive_reason text;
alter table menu_items add column if not exists inactive_since timestamptz;
alter table menu_items add column if not exists inactive_by uuid;
alter table menu_items add column if not exists inactive_by_name text;
-- Written by the app together with is_active, read (and cleared) by the trigger below, so the log can tell
-- a whole-category switch from a single item switch: change_scope 'item' | 'category'; change_batch is one
-- id shared by every item changed by the same category switch.
alter table menu_items add column if not exists change_scope text;
alter table menu_items add column if not exists change_batch uuid;

create table if not exists menu_availability_log (
  id           uuid primary key default gen_random_uuid(),
  outlet_id    uuid not null,
  menu_item_id uuid not null,   -- no foreign key: the history outlives a deleted item
  item_name    text,
  category_id  uuid,
  action       text not null check (action in ('on', 'off')),
  reason       text,
  changed_by   uuid,
  changed_by_name text,
  changed_at   timestamptz not null default now(),
  scope        text not null default 'item' check (scope in ('item', 'category')),
  batch_id     uuid           -- the same for every item turned off or on by one category switch
);
alter table menu_availability_log add column if not exists scope text not null default 'item';
alter table menu_availability_log add column if not exists batch_id uuid;
create index if not exists idx_menu_availability_log_item on menu_availability_log (menu_item_id, changed_at desc);
create index if not exists idx_menu_availability_log_outlet on menu_availability_log (outlet_id, changed_at desc);
alter table menu_availability_log enable row level security;
--drop policy if exists "read own outlet availability log" on menu_availability_log;
create policy "read own outlet availability log" on menu_availability_log
  for select to authenticated
  using (exists (select 1 from profiles p
                  where p.user_id = auth.uid() and p.outlet_id = menu_availability_log.outlet_id
                    and has_permission('menu.view')));


create or replace function menu_items_track_active()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid  uuid := auth.uid();
  v_name text;
  v_reason text := nullif(btrim(new.inactive_reason), '');
  v_turning_off boolean;
  v_turning_on boolean;
  v_scope text;
  v_batch uuid;
begin
  v_turning_off := (not coalesce(new.is_active, true))
                   and (tg_op = 'INSERT' or coalesce(old.is_active, true));
  v_turning_on  := coalesce(new.is_active, true)
                   and tg_op = 'UPDATE' and not coalesce(old.is_active, true);
  v_scope := case when new.change_scope = 'category' then 'category' else 'item' end;
  v_batch := new.change_batch;
  new.change_scope := null;
  new.change_batch := null;
  if not (v_turning_off or v_turning_on) then
    -- still off: only a reason edit is possible; keep it trimmed
    if tg_op = 'UPDATE' and not coalesce(new.is_active, true) then
      new.inactive_reason := coalesce(v_reason, old.inactive_reason);
    end if;
    return new;
  end if;

  if v_uid is not null then
    select coalesce(nullif(btrim(p.first_name), ''), p.email)
      into v_name from profiles p where p.user_id = v_uid;
  end if;

  if v_turning_off then
    if v_reason is null then
      if v_uid is not null then
        raise exception 'Give a reason for turning this item off';
      end if;
      v_reason := 'Changed by the system';
    end if;
    if char_length(v_reason) > 200 then
      raise exception 'The reason is too long (200 characters at most)';
    end if;
    new.inactive_reason := v_reason;
    new.inactive_since := now();
    new.inactive_by := v_uid;
    new.inactive_by_name := v_name;
    insert into menu_availability_log (outlet_id, menu_item_id, item_name, category_id, action, reason, changed_by, changed_by_name, scope, batch_id)
    values (new.outlet_id, new.id, new.name, new.category_id, 'off', v_reason, v_uid, v_name, v_scope, v_batch);
  else
    new.inactive_reason := null;
    new.inactive_since := null;
    new.inactive_by := null;
    new.inactive_by_name := null;
    insert into menu_availability_log (outlet_id, menu_item_id, item_name, category_id, action, reason, changed_by, changed_by_name, scope, batch_id)
    values (new.outlet_id, new.id, new.name, new.category_id, 'on', null, v_uid, v_name, v_scope, v_batch);
  end if;
  return new;
end;
$$;
drop trigger if exists menu_items_track_active on menu_items;
create trigger menu_items_track_active
  before insert or update on menu_items
  for each row execute function menu_items_track_active();


-- BRAND COLOUR: the colour of the desktop app for the whole business, set in Settings > Appearance
-- by a user with branding.manage (set_org_brand_color()). Null = the app's default green.
alter table organizations add column if not exists brand_color    text;
alter table organizations add column if not exists brand_color_by uuid;
alter table organizations add column if not exists brand_color_at timestamptz;


-- is_printed turns true the first time the order's bill (receipt) prints.
-- printed_at keeps the time of that FIRST print; later reprints do not change it.
-- Any later print of the same order shows a "DUPLICATE BILL" heading.
alter table orders add column if not exists is_printed boolean not null default false;
alter table orders add column if not exists printed_at timestamptz;


drop policy if exists "Staff can only change the status of the order" on orders;
create policy "Staff can only change the status of the order"
on "public"."orders"
as PERMISSIVE
for UPDATE
to authenticated
using 
(EXISTS ( SELECT 1
   FROM (orders o
     JOIN profiles p ON ((p.user_id = auth.uid())))
  WHERE (has_permission('orders.complete'::text) AND (p.outlet_id = o.outlet_id) AND (o.status not in ('completed', 'cancelled')))));


-- ============================================================================
-- APP RELEASE POLICY (docs/APP_UPDATES.md)
-- ============================================================================
-- One row for the whole project (all businesses run the same desktop app).
-- Set by the developer in the Supabase SQL editor, never from the app:
--   update app_release_policy set blocked_versions = array['1.2.0'],
--     message = 'Please install the update.' where id = true;
-- A desktop whose version is in blocked_versions, or below minimum_version,
-- shows "Update required" until it installs a newer version.
-- Read only through get_app_release_policy(); no direct table access.
create table if not exists app_release_policy (
  id boolean primary key default true check (id),
  minimum_version text,
  blocked_versions text[] not null default '{}',
  message text,
  updated_at timestamptz not null default now()
);
insert into app_release_policy (id) values (true) on conflict (id) do nothing;
alter table app_release_policy enable row level security;
revoke all on app_release_policy from anon, authenticated;

-- Added new column to store the business name and outlet image
alter table outlets add column if not exists business_name text default null;
alter table outlets add column if not exists outlet_image text default null;

-- Who added the table (2026-11-15). The default records the signed-in user for apps
-- that insert directly; add_table() sets it, also for a phone's user.
alter table tables add column if not exists created_by uuid default auth.uid();
alter table tables add column if not exists updated_by uuid default auth.uid();

-- table_activity_log (2026-11-15): everything that happens to a table (created, edited, status
-- changed, deleted), who did it, from where and when. app_activity_log is per order
-- (order_id is required), so tables have their own trail. No foreign key: the history
-- outlives a deleted table. Written only by the trigger log_table_change() (security
-- definer, db/functions.sql); clients can read their outlet's rows with tables.manage.
create table if not exists table_activity_log (
  id            bigint generated by default as identity primary key,
  outlet_id     uuid not null,
  table_id      uuid not null,
  activity      text not null,          -- table.created / table.updated / table.status.changed / table.deleted
  changed_by    uuid,                   -- the user who added it (a phone's user for POST /api/tables)
  changed_by_name text,
  via           text not null,          -- 'phone' (POST /api/tables) or 'app' (everything else)
  details       jsonb,                  -- see log_table_change(); for a phone add also desktopUser
  created_at    timestamptz not null default now()
);
create index if not exists idx_table_activity_log_outlet on table_activity_log (outlet_id, created_at desc);
create index if not exists idx_table_activity_log_table on table_activity_log (table_id, created_at desc);
alter table table_activity_log enable row level security;
drop policy if exists "read own outlet table log" on table_activity_log;
create policy "read own outlet table log" on table_activity_log
  for select to authenticated
  using (exists (select 1 from profiles p
                  where p.user_id = auth.uid() and p.outlet_id = table_activity_log.outlet_id
                    and has_permission('tables.manage')));

-- ============================================================================
-- MENU UPLOAD (Settings > Menu upload, docs/MENU_UPLOAD.md)
-- ============================================================================
-- menu_activity_logs (named menu_upload_log until 2026-11-17): who created or changed a menu item
-- and what changed. One row for every item that was CREATED or CHANGED, from two sources:
--   source 'upload'  an item created or updated by Settings > Menu upload (import_menu_items sets
--                    the upload's batch id and file name for the trigger below)
--   source 'manual'  an item added or edited on the Menu Items page (or any other direct write)
-- Written only by menu_log_item_change() (called from save_menu_item and import_menu_items); users have no write policy. Rows with
-- errors never reach the database, unchanged saves write nothing, and switching items on or off
-- (single, bulk or by category) is left to menu_availability_log. Users with menu.upload or
-- menu.edit can read their own outlet's rows.
create table if not exists menu_activity_logs (
  id              uuid primary key default gen_random_uuid(),
  outlet_id       uuid not null,
  batch_id        uuid not null,          -- the same for every item of one upload; one per manual change
  changed_at      timestamptz not null default now(),
  changed_by      uuid,
  changed_by_name text,
  source          text not null default 'upload' check (source in ('upload', 'manual')),
  file_name       text,                   -- uploads only
  menu_item_id    uuid,                   -- no foreign key: the history outlives a deleted item
  item_name       text not null,
  category_name   text,
  action          text not null check (action in ('created', 'updated')),
  changes         jsonb not null default '[]'::jsonb   -- [{field, from, to}] for an update
);

create index if not exists idx_menu_activity_logs_outlet on menu_activity_logs (outlet_id, changed_at desc);
alter table menu_activity_logs enable row level security;

create policy "read own outlet menu activity log" on menu_activity_logs
  for select to authenticated
  using (exists (select 1 from profiles p
                  where p.user_id = auth.uid() and p.outlet_id = menu_activity_logs.outlet_id
                    and (has_permission('menu.upload') or has_permission('menu.edit'))));


-- 2026-11-23: live updates (docs/LIVE_UPDATES.md).
-- One small row per outlet with two change counters. Triggers bump
-- orders_version when an order or order item of the outlet is added, changed or
-- deleted, and tables_version when one of its tables is. The desktop app reads
-- the counters every few seconds with get_live_version() and reloads its
-- screens only when one moved. This is how the current backend answers the
-- app's "did anything change for this outlet?" question; another backend may
-- answer it in its own way (see the doc).
--
-- Additive and re-runnable: older app builds ignore the table and the function.

create table if not exists outlet_live_versions (
  outlet_id uuid primary key,          -- no foreign key: deleting an outlet must not fail here
  orders_version bigint not null default 0,
  tables_version bigint not null default 0,
  updated_at timestamptz not null default now()
);

-- Read only through get_live_version(); nobody reads or writes the table directly.
alter table outlet_live_versions enable row level security;
revoke all on outlet_live_versions from public;
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on outlet_live_versions from anon';
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    execute 'revoke all on outlet_live_versions from authenticated';
  end if;
end $$;


-- Receipt header / footer lines (Settings > Receipt): one text per outlet, one line per row.
alter table outlets add column if not exists receipt_header text;
alter table outlets add column if not exists receipt_footer text;


-- ============================================================================
-- ORDERS LIST: item editing/audit trail + order cancellation
-- ============================================================================
-- Item edit/delete is a full, permanent supersede of the earlier "a separate
-- system handles bill edits after KOT, out of scope" decision — see the
-- Orders List feature discussion. Every edit/delete is now audited here.

alter table order_items
  add column if not exists is_deleted boolean not null default false,
  add column if not exists edited_at timestamptz,
  add column if not exists edited_by uuid references auth.users(id);

create table if not exists order_item_audit (
  id uuid primary key default gen_random_uuid(),
  order_item_id uuid not null,
  order_id uuid not null,
  action varchar(20) not null, -- 'edit' | 'delete'
  changed_by uuid references auth.users(id),
  changed_at timestamptz not null default now(),
  old_values jsonb,
  new_values jsonb
);

create index if not exists idx_order_item_audit_order_id on order_item_audit (order_id);
create index if not exists idx_order_items_not_deleted on order_items (order_id) where not is_deleted;
-- General order_id index (not the partial "not deleted" one above) — needed
-- by get_order_detail()/the activity-log RPCs, which must see deleted/
-- edited rows too, not just the not-deleted subset the partial index above
-- covers. (list_orders()'s own item_count lookup only needs not-deleted
-- rows — the partial index alone already serves it — since has_edits was
-- dropped from that query; see db/functions.sql.)
create index if not exists idx_order_items_order_id on order_items (order_id);

-- list_orders() (Orders List page) filters/sorts by outlet_id + created_at
-- and groups by invoice_number on every call; orders had NO index at all
-- before this, so every call was a full sequential scan of the whole orders
-- table — the direct cause of "canceling statement due to statement
-- timeout" once the table grew. These make the outlet-scoped date-range
-- scan and the invoice grouping both index-backed.
create index if not exists idx_orders_outlet_created_at on orders (outlet_id, created_at desc);
create index if not exists idx_orders_outlet_invoice_number
  on orders (outlet_id, invoice_number)
  where invoice_number is not null;

-- Free-text search in list_orders() is a %fragment% match on the order UUID
-- as text, which no btree index can serve (it forced a scan of the outlet's
-- whole history: ~1.4s at 1.5M orders). A trigram index makes it index-backed.
create extension if not exists pg_trgm;
create index if not exists idx_orders_id_text_trgm on orders using gin ((id::text) gin_trgm_ops);

-- Editor approval (second factor for edit/delete/cancel — see
-- verify_editor_approval() in db/functions.sql). Passwords are checked with
-- pgcrypto's crypt() against auth.users.encrypted_password (the auth schema keeps
-- pgcrypto in the `extensions` schema).
create extension if not exists pgcrypto with schema extensions;