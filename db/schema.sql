-- Run this in the database SQL editor to create the orders table.

create table if not exists orders (
  id uuid primary key default gen_random_uuid(),
  order_id varchar(50) unique not null,
  order_number integer not null,
  customer_name varchar(255) not null,
  customer_phone varchar(50),
  delivery_address text,
  items jsonb not null default '[]'::jsonb,
  subtotal decimal(10,2) not null default 0,
  tax decimal(10,2) not null default 0,
  total decimal(10,2) not null default 0,
  order_type varchar(20) not null default 'pickup',
  special_notes text,
  status varchar(20) not null default 'pending',
  created_at timestamp with time zone default now(),
  updated_at timestamp with time zone default now()
);

-- Example seed row for testing:
insert into orders (order_id, order_number, customer_name, customer_phone, delivery_address, items, subtotal, tax, total, order_type, special_notes)
values (
  'ORD-2024-001', 1, 'John Doe', '+1 555 123 4567', '123 Main St, City',
  '[{"id":"1","name":"Burger","quantity":2,"price":8.50},{"id":"2","name":"Fries","quantity":1,"price":3.99,"specialInstructions":"Extra salt"}]'::jsonb,
  20.99, 2.00, 22.99, 'delivery', 'Ring doorbell twice'
)
on conflict (order_id) do nothing;


-- ============================================================================
-- AUTH: profiles + authorization
-- ============================================================================
-- The app authenticates operators with the database's auth service and authorizes them via
-- this profiles table: an account must have a profile row and is_active = true.

create table if not exists profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  email text,
  full_name text,
  role text not null default 'staff',          -- e.g. 'staff' | 'admin'
  is_active boolean not null default true,
  created_at timestamptz default now()
);

alter table profiles enable row level security;

-- A signed-in user may read and update only their own profile.
drop policy if exists "read own profile" on profiles;
create policy "read own profile" on profiles
  for select using (auth.uid() = id);

drop policy if exists "update own profile" on profiles;
create policy "update own profile" on profiles
  for update using (auth.uid() = id);

-- Automatically create a profile row whenever a new auth user is created.
create or replace function handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.profiles (id, email, full_name)
  values (new.id, new.email, coalesce(new.raw_user_meta_data->>'full_name', ''));
  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function handle_new_user();

-- ----------------------------------------------------------------------------
-- Creating the first operator:
--   1. In the database's user admin page, "Add user"
--      (set email + password; the trigger creates the profile automatically).
--   2. Optionally promote to admin / set name:
--        update profiles set role = 'admin', full_name = 'Owner'
--        where email = 'you@restaurant.com';
--   3. To disable an account without deleting it:
--        update profiles set is_active = false where email = '...';
-- ----------------------------------------------------------------------------

-- NOTE on the orders table and the print pipeline:
-- The local print HTTP endpoint runs without an operator session, so it reads
-- orders using the anon key. If you enable RLS on `orders`, add a policy that
-- permits the print path, or (recommended for production) give the desktop's
-- main process a DB_SERVICE_KEY used only server-side for fetching
-- orders, and keep the anon key for operator auth.


-- ============================================================================
-- OUTLETS: Store/Restaurant information
-- ============================================================================
-- Each order belongs to one outlet/store. The outlet contains branding, 
-- contact info, and location data for the receipt.

create table if not exists outlets (
  id uuid primary key default gen_random_uuid(),
  name varchar(255) not null,
  city varchar(100),
  phone varchar(50),
  gst_number varchar(50),
  address text,
  is_active boolean not null default true,
  created_at timestamptz default now()
);

-- Add outlet_id to orders (if not already present).
-- Uncomment and run if your orders table doesn't have this column:
-- alter table orders add column outlet_id uuid references outlets(id);

-- Example outlets:
-- insert into outlets (name, city, phone, gst_number, address) values
--   ('Aasife Biryani - Main', 'Bengaluru', '+91 80 1234 5678', '33ABIFM6725D1ZF', 'ESI Ring Road, Hosur - 635109'),
--   ('Aasife Biryani - HSR', 'Bengaluru', '+91 80 9876 5432', '33ABIFM6725D1ZF', 'HSR Layout, Bengaluru');


-- ============================================================================
-- SETTINGS: Application configuration (per machine/operator)
-- ============================================================================
-- Stores user-configurable settings like selected printer, app preferences, etc.
-- One row per setting key-value pair, or a single row for all settings.

create table if not exists settings (
  id uuid primary key default gen_random_uuid(),
  key varchar(100) not null unique,
  value text,
  description text,
  updated_at timestamptz default now(),
  updated_by uuid references auth.users(id) on delete set null
);

-- Example initial settings:
-- insert into settings (key, value, description) values
--   ('printer_device', 'USB001', 'Default thermal printer device name'),
--   ('printer_type', 'EPSON', 'Thermal printer type (EPSON, STAR, TANCA, etc)');



-- ============================================================================
-- INCREMENTAL KOT + SETTLE support
-- ============================================================================
-- Run these migrations for the confirm->KOT (delta) and settle->bill flow.

-- Per-line-item KOT tracking. A row is printed to the kitchen exactly once,
-- on the confirm that first includes it. Increments arrive as new rows.
alter table order_items
  add column if not exists kot_printed boolean not null default false,
  add column if not exists kot_printed_at timestamptz,
  add column if not exists kot_claimed_at timestamptz;

-- Fast lookup of the unprinted delta for an order.
create index if not exists idx_order_items_unprinted
  on order_items (order_id) where kot_printed = false;

-- Order lifecycle: 'open' while the table is active, 'completed' once billed
-- (see get_sales_report_uid in db/functions.sql — the real orders table uses
-- 'completed', not 'settled'; this file's status/timestamp assumptions were
-- written speculatively before the real schema was confirmed and may not
-- match column-for-column — treat as documentation, verify against the
-- actual database before relying on it literally).
-- Used as the settle idempotency guard (second settle on a 'completed' order
-- is a no-op).
alter table orders
  add column if not exists status varchar(20) not null default 'open',
  add column if not exists settled_at timestamptz;

-- Table availability. 'open' = free/available for the next customer.
-- (#4: table<->order linkage is provisional; settle frees the table if the
-- order carries table_id.)
alter table tables
  add column if not exists state varchar(20) not null default 'open';


-- ============================================================================
-- SALES REPORT support
-- ============================================================================
-- Links a staff profile to the outlet whose data they see in reports. The
-- report RPCs resolve outlet + role from auth.uid() server-side — never from
-- a client-supplied parameter — so a modified client can't request another
-- outlet's figures.

alter table profiles
  add column if not exists outlet_id uuid references outlets(id);

create index if not exists idx_profiles_outlet_id on profiles (outlet_id);


-- ============================================================================
-- USER MANAGEMENT support
-- ============================================================================
alter table profiles
  add column if not exists phone varchar(30),
  add column if not exists created_at timestamptz default now();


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

-- Failed/successful approval attempts, used to throttle password guessing
-- (5 failures per username per 10 minutes). RLS on with NO policies: only the
-- security-definer verifier reads/writes it. No password is ever stored.
create table if not exists editor_approval_attempts (
  id bigint generated always as identity primary key,
  outlet_id uuid not null,
  username text not null,
  requested_by uuid,
  succeeded boolean not null,
  attempted_at timestamptz not null default now()
);
create index if not exists idx_editor_approval_attempts_recent
  on editor_approval_attempts (outlet_id, lower(username), attempted_at desc)
  where not succeeded;
alter table editor_approval_attempts enable row level security;

-- app_activity_log: outlet-wide trail of order edits/removals/cancellations,
-- written by edit_order_item()/delete_order_item()/cancel_order() in
-- db/functions.sql (alongside order_item_audit, which the Orders List
-- activity log reads). Mirrors the columns of the table as it already exists
-- in the database; `create table if not exists` is a no-op there. activity is one
-- of 'edit_item' | 'delete_item' | 'cancel_order'. Assumes id and created_at
-- have defaults (the functions also set created_at explicitly). RLS is left
-- as-is on the existing table; the functions are security definer, so they
-- write regardless.
create table if not exists app_activity_log (
  id bigint generated by default as identity primary key,
  order_id uuid not null,
  order_item_id uuid,
  old_quantity numeric,
  new_quantity numeric,
  changed_by uuid,
  changed_at timestamptz,
  created_at timestamptz not null default now(),
  order_details json,
  reason text not null default ''::text,
  activity text not null
);
create index if not exists idx_app_activity_log_order_id on app_activity_log (order_id);

-- Cancellation: mandatory reason, who, when — enforced in cancel_order() below.
alter table orders
  add column if not exists cancel_reason text,
  add column if not exists cancelled_by uuid references auth.users(id),
  add column if not exists cancelled_at timestamptz;


-- ============================================================================
-- TAX / CONTAINER CHARGE recompute support
-- ============================================================================
-- NEW columns (added by this migration, did not exist before):
alter table orders
  add column if not exists subtotal_amount numeric,
  add column if not exists container_charge_amount numeric;

-- order_items.container_charge is NOT added here — per-item container charge
-- is stated to already exist on the real table. If recompute_order_totals()
-- (db/functions.sql) errors on that column, that assumption was wrong —
-- same class of risk as order_items.quantity/unit_price/total_price, which
-- remain unverified too.


-- ============================================================================
-- TABLES: outlet scoping for the table-cards Dashboard view
-- ============================================================================
-- table_number and state were already real, confirmed columns (table_number
-- via get_order_with_items' join, state via closeOrderAndFreeTable/settle).
-- outlet_id was never confirmed either way — every other outlet-scoped
-- entity in this schema (orders, profiles, menu_items) has one, so this
-- follows that established pattern. If it already exists, this is a no-op.
alter table tables
  add column if not exists outlet_id uuid references outlets(id);


-- ============================================================================
-- MENU ITEMS: availability toggle ("item ran out, take it off the menu")
-- ============================================================================
-- No existing availability/active column was found anywhere in this project
-- before now — if you already have one under a different name, this creates
-- a redundant column; reconcile by telling me the real name instead.
--
-- Deliberately does NOT require any get_menu_items_for_outlet() change: that
-- RPC already does `to_jsonb(mi)` (a full-row wildcard serialize), so this
-- column flows through automatically to both the Menu page and Android's
-- /api/menu-items cache the moment it exists — no RPC edit needed for reads.
alter table menu_items
  add column if not exists is_active boolean not null default true;

-- ---------------------------------------------------------------------------
-- payment_details: records how an order was paid (method + amounts). Written
-- once via save_order_payment() (db/functions.sql) from the Table Dashboard's
-- Save button. A dine-in table is only freed (tables.state -> 'open') once
-- payment_details is set on every order in its settled-and-unpaid batch — see
-- list_tables_for_outlet()/complete_order()/save_order_payment() for the full
-- flow. null means "not yet paid".
-- ---------------------------------------------------------------------------
alter table orders
  add column if not exists payment_details jsonb;

-- ---------------------------------------------------------------------------
-- waiter_id: which staff member (profiles row) placed the order, sent by the
-- Android app on order creation. Used to print "Placed By: <name>" on the
-- KOT (see get_order_with_items() in db/functions.sql, which joins this to
-- profiles.full_name, and printKot() in src/main/printerManager.ts). Nullable
-- — orders placed before this existed, or without a resolvable staff login,
-- simply omit the line.
-- ---------------------------------------------------------------------------
alter table orders
  add column if not exists waiter_id uuid references profiles(id);


-- ============================================================================
-- DIRECT-QUERY ITEM EDIT/DELETE: RLS for order_items / order_item_audit / orders
-- ============================================================================
-- editOrderItem()/deleteOrderItem() (src/main/ordersListManager.ts) now do a
-- pre-flight read as plain .from('order_items')/.from('orders') SELECTs
-- (easier to see and debug — the network tab and database logs show the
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
-- IMPORTANT: the Android-facing print/settle path (src/main/data/<provider>/orders.ts,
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

create table if not exists role_permissions (
  role            text not null,
  permission_code text not null references permissions(code) on delete cascade,
  primary key (role, permission_code)
);

create table if not exists app_menus (
  code                text primary key,          -- the route id the app knows about
  label               text not null,
  icon                text not null default 'info',
  sort_order          integer not null default 0,
  required_permission text references permissions(code) on delete set null,
  is_active           boolean not null default true
);

alter table permissions      enable row level security;
alter table role_permissions enable row level security;
alter table app_menus        enable row level security;

drop policy if exists "authenticated read permissions" on permissions;
create policy "authenticated read permissions" on permissions for select to authenticated using (true);
drop policy if exists "authenticated read role permissions" on role_permissions;
create policy "authenticated read role permissions" on role_permissions for select to authenticated using (true);
drop policy if exists "authenticated read menus" on app_menus;
create policy "authenticated read menus" on app_menus for select to authenticated using (true);

-- (Bootstrap version. It is replaced further down, in USER GROUPS, by the final
-- groups-only rule; the tables that rule needs do not exist yet at this point.)
-- has_permission(code): true when the caller has an active profile and either
-- is an admin (always, so these tables can never lock every admin out) or
-- their role is granted that permission. 'editor' has no grants. Stable +
-- security definer so it works inside RLS policies and functions.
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
        p.role = 'admin'
        or exists (select 1 from role_permissions rp
                    where rp.role = p.role and rp.permission_code = p_code)
      )
  );
$$;

grant execute on function has_permission(text) to authenticated;

insert into permissions (code, description) values
  ('dashboard.view',  'See the table dashboard'),
  ('orders.place',    'Place new orders'),
  ('history.view',    'See order history'),
  ('orders.view',     'See and manage the Orders list'),
  ('tables.view',     'See the tables list and toggle available/occupied'),
  ('tables.manage',   'Add, edit and delete tables'),
  ('menu.view',       'See menu items'),
  ('menu.edit',       'Add and edit menu items'),
  ('reports.view',    'See the sales report'),
  ('users.manage',    'Manage users'),
  ('orders.edit',     'Edit and delete items on open orders'),
  ('orders.cancel',   'Cancel orders and invoices'),
  ('orders.complete', 'Complete orders and record payment (settle)'),
  ('dashboard.tables','See live table cards with their orders'),
  ('tables.toggle',   'Switch a table between available and occupied'),
  ('tax.manage',      'Change GST rates'),
  ('invoicing.manage','See and reset invoice numbering'),
  ('settings.view',   'Open settings'),
  ('about.view',      'See the About page')
on conflict (code) do nothing;

insert into role_permissions (role, permission_code)
select r.role, p.code
from (values
  ('staff',   array['dashboard.view','orders.place','history.view','tables.view','tables.toggle','menu.view','settings.view','about.view']),
  ('manager', array['dashboard.view','dashboard.tables','orders.place','history.view','orders.view','orders.edit','orders.cancel','orders.complete','tables.view','tables.toggle','tables.manage','menu.view','menu.edit','reports.view','tax.manage','settings.view','about.view']),
  ('owner',   array['dashboard.view','dashboard.tables','orders.place','history.view','orders.view','orders.edit','orders.cancel','orders.complete','tables.view','tables.toggle','tables.manage','menu.view','menu.edit','reports.view','tax.manage','settings.view','about.view']),
  ('admin',   array['dashboard.view','dashboard.tables','orders.place','history.view','orders.view','orders.edit','orders.cancel','orders.complete','tables.view','tables.toggle','tables.manage','menu.view','menu.edit','reports.view','tax.manage','users.manage','invoicing.manage','settings.view','about.view'])
) as r(role, perms)
cross join lateral unnest(r.perms) as p(code)
on conflict do nothing;

insert into app_menus (code, label, icon, sort_order, required_permission) values
  ('dashboard',    'Dashboard',    'dashboard', 10, 'dashboard.view'),
  ('new-order',    'New Order',    'plus',      20, 'orders.place'),
  ('history',      'History',      'history',   30, 'history.view'),
  ('orders-list',  'Orders',       'print',     40, 'orders.view'),
  ('tables',       'Tables',       'table',     50, 'tables.view'),
  ('menu-items',   'Menu Items',   'menu',      60, 'menu.view'),
  ('sales-report', 'Sales Report', 'reports',   70, 'reports.view'),
  ('users',        'Users',        'users',     80, 'users.manage'),
  ('settings',     'Settings',     'settings',  90, 'settings.view'),
  ('about',        'About',        'info',     100, 'about.view')
on conflict (code) do nothing;


alter table order_items enable row level security;
alter table order_item_audit enable row level security;
alter table orders enable row level security;

drop policy if exists "anon full access" on order_items;
create policy "anon full access" on order_items
  for all to anon using (true) with check (true);

drop policy if exists "anon full access" on order_item_audit;
create policy "anon full access" on order_item_audit
  for all to anon using (true) with check (true);

drop policy if exists "anon full access" on orders;
create policy "anon full access" on orders
  for all to anon using (true) with check (true);

-- authenticated desktop users: read/edit items only in their own outlet, and
-- only while the parent order is still open — same rule
-- edit_order_item()/delete_order_item() enforced in SQL before.
drop policy if exists "staff read own outlet order items" on order_items;
create policy "staff read own outlet order items" on order_items
  for select to authenticated
  using (
    exists (
      select 1 from orders o
      join profiles p on p.user_id = auth.uid()
      where o.id = order_items.order_id
        and has_permission('orders.view')
        and p.outlet_id = o.outlet_id
    )
  );

drop policy if exists "staff edit open order items" on order_items;
create policy "staff edit open order items" on order_items
  for update to authenticated
  using (
    exists (
      select 1 from orders o
      join profiles p on p.user_id = auth.uid()
      where o.id = order_items.order_id
        and has_permission('orders.edit')
        and p.outlet_id = o.outlet_id
        and o.status = 'open'
    )
  )
  with check (
    exists (
      select 1 from orders o
      join profiles p on p.user_id = auth.uid()
      where o.id = order_items.order_id
        and has_permission('orders.edit')
        and p.outlet_id = o.outlet_id
        and o.status = 'open'
    )
  );

drop policy if exists "staff insert own outlet audit rows" on order_item_audit;
create policy "staff insert own outlet audit rows" on order_item_audit
  for insert to authenticated
  with check (
    exists (
      select 1 from orders o
      join profiles p on p.user_id = auth.uid()
      where o.id = order_item_audit.order_id
        and has_permission('orders.edit')
        and p.outlet_id = o.outlet_id
    )
  );

drop policy if exists "staff read own outlet audit rows" on order_item_audit;
create policy "staff read own outlet audit rows" on order_item_audit
  for select to authenticated
  using (
    exists (
      select 1 from orders o
      join profiles p on p.user_id = auth.uid()
      where o.id = order_item_audit.order_id
        and has_permission('orders.view')
        and p.outlet_id = o.outlet_id
    )
  );

drop policy if exists "staff read own outlet orders" on orders;
create policy "staff read own outlet orders" on orders
  for select to authenticated
  using (
    exists (
      select 1 from profiles p
      where p.user_id = auth.uid()
        and has_permission('orders.view')
        and p.outlet_id = orders.outlet_id
    )
  );

-- Only the totals-recompute UPDATE from editOrderItem/deleteOrderItem goes
-- through this policy today, and that only ever runs right after an
-- order_items UPDATE that itself required status = 'open' — checked again
-- here in USING for defense in depth (a completed/cancelled order's totals
-- can no longer be changed this way, same as before).
drop policy if exists "staff update own outlet open orders totals" on orders;
create policy "staff update own outlet open orders totals" on orders
  for update to authenticated
  using (
    exists (
      select 1 from profiles p
      where p.user_id = auth.uid()
        and has_permission('orders.edit')
        and p.outlet_id = orders.outlet_id
    )
    and orders.status = 'open'
  )
  with check (
    exists (
      select 1 from profiles p
      where p.user_id = auth.uid()
        and has_permission('orders.edit')
        and p.outlet_id = orders.outlet_id
    )
  );


-- ============================================================================
-- INVOICE NUMBERING
-- ============================================================================
-- Format: YYYY-MM-DD-NNNNN (today's date + a 5-digit running count, e.g.
-- "2026-09-28-00042"). Assigned automatically the moment an order is
-- INSERTed (by Android, via the anon key — see assign_invoice_number()
-- below), not at settle/complete time:
--   - dine-in: the table's FIRST order of a new sitting gets a fresh number;
--     every later round on that same table reuses it while that bill is
--     still running (a round on it is neither completed nor cancelled).
--     Once the bill is printed (settled, rounds completed) the next round
--     starts a NEW number even before the first bill is paid, so a table
--     can carry one running bill plus bills waiting for payment
--     (2026-11-18, docs/TABLE_BILLS.md).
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

-- Locked down completely: no anon/authenticated policies at all. The ONLY
-- way to read or write this table is through the security-definer functions
-- below (assign_invoice_number(), db/functions.sql's
-- get_invoice_sequence_status()/reset_invoice_sequence()), which run with
-- elevated privileges and so aren't blocked by RLS having zero policies —
-- direct client access (anon or authenticated) is not needed anywhere and
-- is fully denied.
alter table invoice_sequences enable row level security;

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

  if new.order_type = 'dine-in' and new.table_id is not null then
    perform pg_advisory_xact_lock(hashtext(new.table_id::text));

    -- Join the table's running bill: an invoice with a round that is still open.
    -- A printed bill (completed, payment pending) never takes new rounds
    -- (2026-11-18, docs/TABLE_BILLS.md, db/migrations/table_bills.sql).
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

drop trigger if exists trg_assign_invoice_number on orders;
create trigger trg_assign_invoice_number
  before insert on orders
  for each row execute function assign_invoice_number();


-- ============================================================================
-- TABLES MANAGEMENT page: floor + capacity, text table numbers
-- ============================================================================
-- table_number must hold strings like '1A' / '2a'. Convert only when it isn't
-- already a text type (a no-op if it is). tables.state keeps its existing
-- values: 'open' (= Available — what settle/cancel already write), plus the
-- manually-set 'occupied', 'reserved', 'cleaning'. The RPCs translate
-- 'open' <-> 'available' so the app only ever sees the four names.
do $$
begin
  if exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'tables'
      and column_name = 'table_number'
      and data_type not in ('text', 'character varying')
  ) then
    alter table tables alter column table_number type text using table_number::text;
  end if;
end $$;

alter table tables add column if not exists floor text;
alter table tables add column if not exists capacity integer;
-- Who added the table (2026-11-15). The default records the signed-in user for apps
-- that insert directly; add_table() sets it, also for a phone's user.
alter table tables add column if not exists created_by uuid default auth.uid();
alter table tables add column if not exists created_at timestamptz default now();
-- Soft delete (2026-11-24, docs/TABLE_SOFT_DELETE.md): deleting a table on the Tables page
-- sets deleted_at / deleted_by through delete_table(); the row stays, so past orders, bills
-- and reports keep its number. Every list and check of tables skips rows with deleted_at set,
-- and the number can be used again for a new table.
alter table tables add column if not exists deleted_at timestamptz;
alter table tables add column if not exists deleted_by uuid;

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

-- The Tables page queries `tables` directly (no RPCs), so access control is
-- RLS. Enabling RLS here would lock out the anon-key path (Android settle /
-- cancel frees a table via tables.state), so — same as orders/order_items
-- above — anon keeps full access, and signed-in desktop users get access only
-- as a manager/owner/admin of the row's own outlet.
alter table tables enable row level security;

drop policy if exists "anon full access" on tables;
create policy "anon full access" on tables
  for all to anon
  using (true) with check (true);

drop policy if exists "staff manage own outlet tables" on tables;
create policy "staff manage own outlet tables" on tables
  for all to authenticated
  using (
    exists (
      select 1 from profiles p
      where p.user_id = auth.uid()
        and has_permission('tables.manage')
        and p.outlet_id = tables.outlet_id
    )
    and tables.deleted_at is null  -- soft-deleted tables are hidden (2026-11-24)
  )
  with check (
    exists (
      select 1 from profiles p
      where p.user_id = auth.uid()
        and has_permission('tables.manage')
        and p.outlet_id = tables.outlet_id
    )
    and tables.deleted_at is null  -- soft-deleted tables are hidden (2026-11-24)
  );

-- Backstops for the page's own validation. Both are skipped (with a notice)
-- if existing data would violate them, rather than failing the whole script.
do $$
begin
  -- Unique among the tables that are not deleted (2026-11-24): a deleted table's number
  -- can be used again. Replaces the older uq_tables_outlet_number, which counted every row.
  create unique index if not exists uq_tables_outlet_number_live
    on tables (outlet_id, lower(table_number)) where deleted_at is null;
  drop index if exists uq_tables_outlet_number;
exception when others then
  raise notice 'uq_tables_outlet_number_live not created (duplicate table numbers exist?): %', sqlerrm;
end $$;

do $$
begin
  alter table tables add constraint tables_capacity_positive
    check (capacity is null or capacity > 0);
exception
  when duplicate_object then null;
  when others then raise notice 'tables_capacity_positive not added: %', sqlerrm;
end $$;

-- "Is this table in use?" lookup (live = not cancelled, not yet paid).
create index if not exists idx_orders_live_by_table
  on orders (table_id)
  where status <> 'cancelled' and payment_details is null;

-- ---------------------------------------------------------------------------
-- Staff / waiter access to the Tables page: they may VIEW their outlet's tables
-- and flip a table between Available ('open') and Occupied — nothing else.
-- RLS can't restrict WHICH columns an UPDATE touches, so the policy lets a
-- staff user update own-outlet rows and a trigger enforces the narrow rule
-- (state only, open <-> occupied, never while the table has a live order).
-- Managers/owners/admins are unaffected (the "manage" policy above, and the
-- trigger lets them through); the anon-key path (auth.uid() is null) too.
-- ---------------------------------------------------------------------------
drop policy if exists "staff view own outlet tables" on tables;
create policy "staff view own outlet tables" on tables
  for select to authenticated
  using (
    exists (
      select 1 from profiles p
      where p.user_id = auth.uid()
        and has_permission('tables.view')
        and p.outlet_id = tables.outlet_id
    )
    and tables.deleted_at is null  -- soft-deleted tables are hidden (2026-11-24)
  );

drop policy if exists "staff toggle own outlet tables" on tables;
create policy "staff toggle own outlet tables" on tables
  for update to authenticated
  using (
    exists (
      select 1 from profiles p
      where p.user_id = auth.uid()
        and has_permission('tables.toggle')
        and p.outlet_id = tables.outlet_id
    )
    and tables.deleted_at is null  -- soft-deleted tables are hidden (2026-11-24)
  )
  with check (
    exists (
      select 1 from profiles p
      where p.user_id = auth.uid()
        and has_permission('tables.toggle')
        and p.outlet_id = tables.outlet_id
    )
    and tables.deleted_at is null  -- soft-deleted tables are hidden (2026-11-24)
  );

create or replace function enforce_staff_table_update()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if auth.uid() is null then
    return new; -- anon-key / service path (Android settle, etc.)
  end if;

  if has_permission('tables.manage') then
    return new;
  end if;

  -- Anyone else (staff): only `state` may change...
  if (to_jsonb(new) - 'state') is distinct from (to_jsonb(old) - 'state') then
    raise exception 'Staff can only change a table''s status';
  end if;
  -- ...and only between available ('open') and occupied.
  if old.state not in ('open', 'occupied') or new.state not in ('open', 'occupied') then
    raise exception 'Staff can only switch a table between available and occupied';
  end if;
  -- ...and not while it has a live (not cancelled, not yet paid) order.
  if new.state is distinct from old.state and exists (
    select 1 from orders o
    where o.table_id = old.id
      and o.status <> 'cancelled'
      and o.payment_details is null
  ) then
    raise exception 'This table has a live order, so its status can''t be changed manually';
  end if;
  return new;
end;
$$;

drop trigger if exists trg_enforce_staff_table_update on tables;
create trigger trg_enforce_staff_table_update
  before update on tables
  for each row execute function enforce_staff_table_update();


-- ============================================================================
-- New Order page: veg/non-veg flag + GST rates
-- ============================================================================
-- menu_items had no veg/non-veg column. Existing items default to veg;
-- flag the non-veg ones once (update menu_items set is_veg = false where ...).
alter table menu_items add column if not exists is_veg boolean not null default true;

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
                    and has_permission('tax.manage')))
  with check (exists (select 1 from profiles p
                  where p.user_id = auth.uid() and p.outlet_id = tax_settings.outlet_id
                    and has_permission('tax.manage')));

-- Seed example (run once per outlet with your real outlet id):
--   insert into tax_settings (outlet_id, name, rate_percent) values ('<outlet uuid>', 'GST', 5);


-- ============================================================================
-- menu_items: RLS for the Menu Items add/edit modal (direct queries)
-- ============================================================================
-- The desktop app now inserts/updates menu_items directly (no RPC). Same
-- pattern as `tables`: anon keeps today's unrestricted behaviour (the Android
-- path), authenticated users can read their own outlet's items, and only
-- manager/owner/admin of that outlet can write.
alter table menu_items enable row level security;

drop policy if exists "anon full access" on menu_items;
create policy "anon full access" on menu_items
  for all to anon using (true) with check (true);

drop policy if exists "staff view own outlet menu" on menu_items;
create policy "staff view own outlet menu" on menu_items
  for select to authenticated
  using (exists (select 1 from profiles p
                  where p.user_id = auth.uid() and p.outlet_id = menu_items.outlet_id));

drop policy if exists "managers manage own outlet menu" on menu_items;
create policy "managers manage own outlet menu" on menu_items
  for all to authenticated
  using (exists (select 1 from profiles p
                  where p.user_id = auth.uid() and p.outlet_id = menu_items.outlet_id
                    and has_permission('menu.edit')))
  with check (exists (select 1 from profiles p
                  where p.user_id = auth.uid() and p.outlet_id = menu_items.outlet_id
                    and has_permission('menu.edit')));

-- Sensible limits on the new numeric fields.
alter table menu_items drop constraint if exists menu_items_price_nonneg;
alter table menu_items add constraint menu_items_price_nonneg check (price >= 0) not valid;
alter table menu_items drop constraint if exists menu_items_container_pct;
alter table menu_items add constraint menu_items_container_pct
  check (container_charge is null or (container_charge >= 0 and container_charge <= 100)) not valid;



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

-- BRAND COLOUR: the colour of the desktop app for the whole business, set in Settings > Appearance
-- by a user with branding.manage (set_org_brand_color()). Null = the app's default green.
alter table organizations add column if not exists brand_color    text;
alter table organizations add column if not exists brand_color_by uuid;
alter table organizations add column if not exists brand_color_at timestamptz;
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'organizations_brand_color_chk') then
    alter table organizations add constraint organizations_brand_color_chk
      check (brand_color is null or brand_color ~ '^#[0-9a-fA-F]{6}$');
  end if;
end $$;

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

-- Platform staff (you), managed only with SQL / the service role.
create table if not exists platform_admins (
  user_id uuid primary key references auth.users(id) on delete cascade
);
alter table platform_admins enable row level security;   -- no policies: unreadable from the app

-- Categories are per organization (the table may be shared by every customer
-- today, so existing rows go to the default organization).
do $$
begin
  if to_regclass('public.categories') is not null then
    alter table categories add column if not exists org_id uuid references organizations(id);
    update categories
       set org_id = (select id from organizations order by created_at limit 1)
     where org_id is null;
  end if;
end $$;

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

create or replace function is_platform_admin()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (select 1 from platform_admins pa where pa.user_id = auth.uid());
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

-- ---------------------------------------------------------------------------
-- Integrity: a profile's organization always equals its outlet's organization
-- ---------------------------------------------------------------------------
create or replace function enforce_profile_org()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_outlet_org uuid;
begin
  if new.outlet_id is not null then
    select o.org_id into v_outlet_org from outlets o where o.id = new.outlet_id;
    if v_outlet_org is null then
      raise exception 'Unknown outlet';
    end if;
    if new.org_id is not null and new.org_id <> v_outlet_org then
      raise exception 'The outlet belongs to a different organization';
    end if;
    new.org_id := v_outlet_org;
  elsif new.org_id is null then
    -- No outlet: inherit the creating admin's organization, if there is one.
    new.org_id := current_org_id();
  end if;
  return new;
end;
$$;

drop trigger if exists trg_enforce_profile_org on profiles;
create trigger trg_enforce_profile_org
  before insert or update of outlet_id, org_id on profiles
  for each row execute function enforce_profile_org();

-- A menu item may only use a category of its own organization.
create or replace function enforce_menu_item_category_org()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_cat_org uuid;
  v_outlet_org uuid;
begin
  execute 'select org_id from categories where id = $1' into v_cat_org using new.category_id;
  select o.org_id into v_outlet_org from outlets o where o.id = new.outlet_id;
  if v_cat_org is not null and v_outlet_org is not null and v_cat_org <> v_outlet_org then
    raise exception 'That category belongs to a different organization';
  end if;
  return new;
end;
$$;

drop trigger if exists trg_menu_item_category_org on menu_items;
create trigger trg_menu_item_category_org
  before insert or update of category_id, outlet_id on menu_items
  for each row execute function enforce_menu_item_category_org();

-- Organizations are readable by their own members only; no write policies
-- (organizations are created and changed by platform staff with SQL).
alter table organizations enable row level security;
drop policy if exists "members read own organization" on organizations;
create policy "members read own organization" on organizations
  for select to authenticated
  using (id = current_org_id());


-- ---------------------------------------------------------------------------
-- caller_may_access_outlet(): tenant guard for the RPCs that take an outlet or
-- order id (get_order_with_items, get_outlet_by_id, get_pending_kot_items,
-- mark_kot_printed, mark_order_kot_printed, get_menu_items_for_outlet).
--   * signed-in caller  -> only their own outlet (their profile's outlet_id)
--   * no session (anon) -> true, so today's Android/desktop print path keeps
--     working. db/migrations/lockdown_anon.sql revokes anon EXECUTE on these
--     functions, which closes that path for good.
-- ---------------------------------------------------------------------------
create or replace function caller_may_access_outlet(p_outlet_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select case
    when auth.uid() is null then true
    else exists (
      select 1 from profiles p
       where p.user_id = auth.uid()
         and coalesce(p.is_active, true)
         and p.outlet_id = p_outlet_id
    )
  end;
$$;

grant execute on function caller_may_access_outlet(uuid) to anon, authenticated;


-- ============================================================================
-- OUTLETS and CATEGORIES: row-level security
-- ============================================================================
-- The desktop app reads these with plain queries (no wrapper functions), so the
-- tenant boundary is enforced here. anon keeps today's access (the legacy
-- Android path, same as orders/tables/menu_items); a signed-in user sees only
-- their own organization's rows. Writes to both tables are done with SQL or
-- the service role (provisioning), never from the app.
alter table outlets enable row level security;

drop policy if exists "anon read outlets" on outlets;
create policy "anon read outlets" on outlets for select to anon using (true);

drop policy if exists "members read own org outlets" on outlets;
create policy "members read own org outlets" on outlets
  for select to authenticated
  using (org_id = current_org_id());

do $$
begin
  if to_regclass('public.categories') is not null then
    alter table categories enable row level security;

    drop policy if exists "anon full access" on categories;
    create policy "anon full access" on categories for all to anon using (true) with check (true);

    drop policy if exists "members read own org categories" on categories;
    create policy "members read own org categories" on categories
      for select to authenticated using (org_id = current_org_id());
  end if;
end $$;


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
        p.role = 'admin'
        or exists (select 1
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
-- Default groups: one per role template (Staff, Manager, Owner), seeded from
-- role_permissions, so a new organization starts with sensible groups.
-- Call seed_default_groups(<org id>) when provisioning an organization.
-- Safe to repeat: existing groups are left alone.
-- ---------------------------------------------------------------------------
create or replace function seed_default_groups(p_org uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  r text;
  gid uuid;
begin
  foreach r in array array['staff', 'manager', 'owner'] loop
    insert into user_groups (org_id, name, description)
    values (p_org, initcap(r), 'Default group for the ' || r || ' role')
    on conflict (org_id, lower(btrim(name))) do nothing;

    select id into gid from user_groups where org_id = p_org and lower(btrim(name)) = r;
    insert into group_permissions (group_id, permission_code)
    select gid, rp.permission_code from role_permissions rp where rp.role = r
    on conflict do nothing;
  end loop;
end;
$$;
-- Provisioning only (service role / SQL editor). Never callable by app users.
revoke all on function seed_default_groups(uuid) from public, anon, authenticated;

-- One-time switch to groups-only access. Runs only the first time groups are
-- introduced (no group exists yet): creates the default groups for every
-- organization and puts each existing staff/manager/owner user in the group
-- matching their role, so nobody loses access. Admins need no group.
do $$
declare
  o record;
begin
  if not exists (select 1 from user_groups) then
    for o in select id from organizations loop
      perform seed_default_groups(o.id);
    end loop;
    insert into user_group_members (group_id, user_id)
    select g.id, p.user_id
    from profiles p
    join user_groups g on g.org_id = p.org_id and lower(g.name) = p.role
    where p.role in ('staff', 'manager', 'owner')
    on conflict do nothing;
  end if;
end $$;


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

-- One-time moves, only the first time tax_rates is introduced:
--  1. each outlet's current tax_settings rate becomes its default rate,
--     effective since 2000 so it covers every existing order;
--  2. existing order lines get the rate their order was really taxed at
--     (tax / taxable value), so editing an old order keeps its total.
do $$
begin
  if not exists (select 1 from tax_rates) then
    if to_regclass('public.tax_settings') is not null then
      insert into tax_rates (outlet_id, category_id, name, rate_percent, effective_from)
      select distinct on (ts.outlet_id) ts.outlet_id, null, ts.name, ts.rate_percent, timestamptz '2000-01-01'
        from tax_settings ts
       where ts.is_active
       order by ts.outlet_id, ts.updated_at desc;
    end if;

    update order_items oi
       set tax_rate_percent = coalesce(round(
             o.tax_amount / nullif(coalesce(o.subtotal_amount, 0) + coalesce(o.container_charge_amount, 0), 0) * 100, 2), 0),
           tax_name = 'GST'
      from orders o
     where o.id = oi.order_id and oi.tax_rate_percent is null;
  end if;
exception when undefined_column or undefined_table then
  raise notice 'tax backfill skipped: %', sqlerrm;
end $$;

-- The Tax screen is a tab inside Settings (needs tax.manage); it no longer has
-- a sidebar entry of its own.
delete from app_menus where code = 'tax-rates';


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
insert into permissions (code, description) values
  ('kot.view',   'See the KDS board'),
  ('kot.move',   'Move orders and dishes on the KDS board'),
  ('kot.manage', 'Change KDS steps and waiting-time colours')
on conflict (code) do nothing;
-- KDS board rename (2026-11-16): old default texts on existing databases.
update permissions set description = 'See the KDS board' where code = 'kot.view' and description = 'See the KOT board';
update permissions set description = 'Move orders and dishes on the KDS board' where code = 'kot.move' and description = 'Move KOTs between steps';
update permissions set description = 'Change KDS steps and waiting-time colours' where code = 'kot.manage' and description = 'Change KOT steps and waiting-time colours';

insert into role_permissions (role, permission_code)
select r.role, p.code
from (values
  ('staff',   array['kot.view','kot.move']),
  ('manager', array['kot.view','kot.move','kot.manage']),
  ('owner',   array['kot.view','kot.move','kot.manage']),
  ('admin',   array['kot.view','kot.move','kot.manage'])
) as r(role, perms)
cross join lateral unnest(r.perms) as p(code)
on conflict do nothing;

-- Groups that already exist get the new permissions, matched to what they
-- could already do (admins need no group). Runs once: only while no group
-- holds kot.view yet.
do $$
begin
  if to_regclass('public.group_permissions') is not null
     and not exists (select 1 from group_permissions where permission_code = 'kot.view') then
    insert into group_permissions (group_id, permission_code)
    select distinct gp.group_id, x.code
      from group_permissions gp
      cross join (values ('kot.view'), ('kot.move')) x(code)
     where gp.permission_code in ('orders.place', 'orders.view', 'dashboard.view')
    on conflict do nothing;
    insert into group_permissions (group_id, permission_code)
    select distinct gp.group_id, 'kot.manage'
      from group_permissions gp
     where gp.permission_code = 'tax.manage'
    on conflict do nothing;
  end if;
end $$;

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

-- Phone notifications (see the PHONE NOTIFICATIONS section below).
do $$
begin
  if not exists (select 1 from information_schema.columns
                  where table_schema = 'public' and table_name = 'kot_statuses' and column_name = 'notify_waiter') then
    alter table kot_statuses add column notify_waiter boolean not null default false;
    update kot_statuses set notify_waiter = true where code <> 'new';
  end if;
  if not exists (select 1 from information_schema.columns
                  where table_schema = 'public' and table_name = 'kot_time_levels' and column_name = 'notify') then
    alter table kot_time_levels add column notify boolean not null default false;
    -- the delay alert starts at 10 minutes
    update kot_time_levels set notify = true where from_minutes = 10;
  end if;
end $$;

-- There are no KOT records. The kitchen state lives on order_items itself:
-- order_items.status is the item's current step (the code of a row in
-- kot_statuses). insert_order_items() sets a new item's status to the code of
-- the outlet's initial step (is_initial), or 'new' (also the column default)
-- when there is none. The first step of the workflow is the initial one and
-- may use any status value except cancelled; the last stays 'served'. The
-- allowed values are the column's check constraint: new, cancelled, confirmed,
-- preparing, ready, served. A workflow step uses one of them as its code. A
-- board card is the items of one open order that sit in the same step; moving
-- a card updates those items by order_id and writes one app_activity_log row
-- (activity 'order.item.status.updated') in move_kot().
-- (kots / kot_items / kot_counters existed only in an unreleased draft.)
drop table if exists kot_items;
drop table if exists kots;
drop table if exists kot_counters;
drop index if exists idx_order_items_kot_board;
alter table order_items
  drop column if exists kot_no,
  drop column if exists kot_date,
  drop column if exists kot_status_id,
  drop column if exists kot_status_changed_at;
do $$
begin
  if not exists (select 1 from information_schema.columns
                  where table_schema = 'public' and table_name = 'order_items' and column_name = 'status') then
    alter table order_items add column status text
      constraint order_items_status_check
      check (status in ('new', 'cancelled', 'confirmed', 'preparing', 'ready', 'served'));
    -- Items that existed before the board are treated as done (the last step).
    update order_items set status = 'served';
  end if;
  alter table order_items alter column status set default 'new';
end $$;
create index if not exists idx_order_items_kot_status
  on order_items (order_id, status) where status is not null;

-- No policies on purpose: the app reaches these only through the security
-- definer functions, which check permission and outlet.
alter table kot_statuses    enable row level security;
alter table kot_transitions enable row level security;
alter table kot_time_levels enable row level security;

-- The default workflow for an outlet. Does nothing when the outlet has steps.
create or replace function seed_kot_workflow(p_outlet uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  s_new uuid; s_prep uuid; s_ready uuid; s_served uuid;
begin
  if exists (select 1 from kot_statuses where outlet_id = p_outlet) then
    return;
  end if;
  insert into kot_statuses (outlet_id, code, name, color, action_label, sort_order, is_initial, is_final, show_on_board)
  values (p_outlet, 'new', 'New', '#7f8c8d', null, 10, true, false, true)
  returning id into s_new;
  insert into kot_statuses (outlet_id, code, name, color, action_label, sort_order, notify_waiter)
  values (p_outlet, 'preparing', 'Preparing', '#2980b9', 'Start preparing', 20, true)
  returning id into s_prep;
  insert into kot_statuses (outlet_id, code, name, color, action_label, sort_order, notify_waiter)
  values (p_outlet, 'ready', 'Ready', '#1e8449', 'Mark ready', 30, true)
  returning id into s_ready;
  insert into kot_statuses (outlet_id, code, name, color, action_label, sort_order, is_final, show_on_board, notify_waiter)
  values (p_outlet, 'served', 'Served', '#34495e', 'Served', 40, true, false, true)
  returning id into s_served;

  insert into kot_transitions (from_status, to_status) values
    (s_new, s_prep), (s_prep, s_ready), (s_ready, s_served),
    (s_prep, s_new), (s_ready, s_prep);

  insert into kot_time_levels (outlet_id, name, from_minutes, color, notify) values
    (p_outlet, 'On time', 0, '#1e8449', false),
    (p_outlet, 'Getting late', 10, '#f1c40f', true),
    (p_outlet, 'Late', 20, '#c0392b', false)
  on conflict do nothing;
end;
$$;
revoke all on function seed_kot_workflow(uuid) from public, anon, authenticated;

create or replace function seed_kot_workflow_for_new_outlet()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  perform seed_kot_workflow(new.id);
  return new;
end;
$$;
drop trigger if exists seed_kot_workflow_on_outlet on outlets;
create trigger seed_kot_workflow_on_outlet
  after insert on outlets
  for each row execute function seed_kot_workflow_for_new_outlet();

do $$
declare o record;
begin
  for o in select id from outlets loop
    perform seed_kot_workflow(o.id);
  end loop;
end $$;

insert into app_menus (code, label, icon, sort_order, required_permission) values
  ('kot-board', 'KDS Board', 'menu', 45, 'kot.view')
on conflict (code) do nothing;
-- KDS board rename (2026-11-16): only the old default label; a custom label is kept.
update app_menus set label = 'KDS Board' where code = 'kot-board' and label = 'KOT Board';

-- Unprinted KOTs: tickets that never reached the kitchen printer, with a manual print.
insert into app_menus (code, label, icon, sort_order, required_permission) values
  ('unprinted-kots', 'Unprinted KOTs', 'print', 46, 'orders.view')
on conflict (code) do nothing;

-- Tables menu uses its own table icon (was the dashboard grid). Only changes
-- the old default, so a custom icon set by hand is kept. App versions before
-- this change do not know 'table' and show the info icon until they update.
update app_menus set icon = 'table' where code = 'tables' and icon = 'dashboard';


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
        p.role = 'admin'
        or exists (select 1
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
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'orders_order_source_check') then
    alter table orders add constraint orders_order_source_check check (order_source in ('pos', 'mobile'));
  end if;
end $$;
update orders set order_source = 'mobile'
 where order_source = 'pos' and (placed_via_device_id is not null or placed_via_device is not null);

create index if not exists orders_device_idx on orders (outlet_id, placed_via_device_id, created_at)
  where placed_via_device_id is not null;


-- ============================================================================
-- ITEM TAX: each menu item carries its own tax and whether its price includes it
-- ============================================================================
-- menu_items.tax_name / tax_rate_percent: the tax chosen for the item (required
-- when adding or editing an item in the app). It REPLACES the category rate for
-- that item. An item with no tax set (legacy row) still falls back to the
-- category / outlet rate in tax_rate_for().
-- menu_items.price_includes_tax: false = the price is before tax and tax is
-- added on top (the previous behaviour, and the default); true = the price
-- already contains the tax.
-- order_items.price_includes_tax: what the line was priced as when it was
-- created, so a later menu change never touches an existing order.
alter table menu_items add column if not exists tax_name text;
alter table menu_items add column if not exists tax_rate_percent numeric(5,2);
alter table menu_items add column if not exists price_includes_tax boolean not null default false;
alter table order_items add column if not exists price_includes_tax boolean not null default false;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'menu_items_tax_rate_chk') then
    alter table menu_items add constraint menu_items_tax_rate_chk
      check (tax_rate_percent is null or (tax_rate_percent >= 0 and tax_rate_percent <= 100));
  end if;
  -- One-time: existing items keep what they are taxed at today (their
  -- category's current rate), still priced before tax.
  update menu_items mi
     set tax_name = (select tr.tax_name from tax_rate_for(mi.outlet_id, mi.category_id, now()) tr),
         tax_rate_percent = (select tr.rate from tax_rate_for(mi.outlet_id, mi.category_id, now()) tr)
   where mi.tax_rate_percent is null and mi.outlet_id is not null;
exception when others then
  raise notice 'item tax backfill skipped: %', sqlerrm;
end $$;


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
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'orders_discount_type_chk') then
    alter table orders add constraint orders_discount_type_chk
      check (discount_type is null or discount_type in ('percent', 'amount'));
  end if;
end $$;

insert into permissions (code, description) values
  ('orders.discount', 'Give a discount on an order or mark it complimentary')
on conflict (code) do nothing;

insert into role_permissions (role, permission_code)
select r.role, 'orders.discount'
from (values ('manager'), ('owner'), ('admin')) as r(role)
on conflict do nothing;

insert into permissions (code, description) values
  ('branding.manage', 'Change the app colour for the whole business')
on conflict (code) do nothing;

insert into role_permissions (role, permission_code)
select r.role, 'branding.manage'
from (values ('owner'), ('admin')) as r(role)
on conflict do nothing;

-- Settings > Menu upload (docs/MENU_UPLOAD.md): add and update many menu items from an Excel or CSV
-- file. A permission of its own, separate from menu.edit. Admins always pass; other roles and
-- groups get it by ticking it in User groups.
insert into permissions (code, description) values
  ('menu.upload', 'Upload the menu from an Excel or CSV file (add and update many items)')
on conflict (code) do nothing;

insert into role_permissions (role, permission_code)
select r.role, 'menu.upload'
from (values ('admin')) as r(role)
on conflict do nothing;

-- Receipt header / footer lines (Settings > Receipt): one text per outlet, one line per row.
alter table outlets add column if not exists receipt_header text;
alter table outlets add column if not exists receipt_footer text;

insert into permissions (code, description) values
  ('receipt.manage', 'Change the header and footer lines printed on bills')
on conflict (code) do nothing;

insert into role_permissions (role, permission_code)
select r.role, 'receipt.manage'
from (values ('manager'), ('owner'), ('admin')) as r(role)
on conflict do nothing;

-- Groups that could cancel orders get the new permission once (admins need no group).
do $$
begin
  if to_regclass('public.group_permissions') is not null
     and not exists (select 1 from group_permissions where permission_code = 'orders.discount') then
    insert into group_permissions (group_id, permission_code)
    select distinct gp.group_id, 'orders.discount'
      from group_permissions gp
     where gp.permission_code = 'orders.cancel'
    on conflict do nothing;
  end if;
end $$;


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

insert into discount_presets (outlet_id, percent)
select o.id, p.percent from outlets o cross join (values (10), (20), (25)) as p(percent)
on conflict do nothing;

create or replace function seed_discount_presets_for_new_outlet()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  insert into discount_presets (outlet_id, percent)
  select new.id, p.percent from (values (10), (20), (25)) as p(percent)
  on conflict do nothing;
  return new;
end;
$$;
drop trigger if exists trg_seed_discount_presets on outlets;
create trigger trg_seed_discount_presets after insert on outlets
  for each row execute function seed_discount_presets_for_new_outlet();

insert into permissions (code, description) values
  ('orders.complimentary', 'Mark an order complimentary (customer pays nothing)')
on conflict (code) do nothing;
insert into role_permissions (role, permission_code)
select r.role, 'orders.complimentary' from (values ('owner'), ('admin')) as r(role)
on conflict do nothing;


-- Who may change the allowed discount percentages (Settings > Discounts).
insert into permissions (code, description) values
  ('discount.manage', 'Change the allowed discount percentages')
on conflict (code) do nothing;
insert into role_permissions (role, permission_code)
select r.role, 'discount.manage' from (values ('owner'), ('admin')) as r(role)
on conflict do nothing;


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
drop policy if exists "read own outlet availability log" on menu_availability_log;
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
    select coalesce(nullif(btrim(p.first_name), ''), nullif(btrim(p.full_name), ''), p.email)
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


-- ============================================================================
-- reports.menu_availability: the Menu availability tab of Sales Report
-- ============================================================================
-- Seeing the report needs BOTH reports.view (to open Sales Report) and this permission.
-- New organizations get it for manager, owner and admin through the default groups.
-- Groups that already hold reports.view get it once, so nobody loses access at
-- the upgrade; remove it from a group in User groups to take the report away.
-- (Admins always have every permission.)
insert into permissions (code, description) values
  ('reports.menu_availability', 'See the Menu availability report (when items were turned off, why, for how long)')
on conflict (code) do nothing;

insert into role_permissions (role, permission_code)
select r.role, 'reports.menu_availability'
from (values ('manager'), ('owner'), ('admin')) as r(role)
on conflict do nothing;

do $$
begin
  if to_regclass('public.group_permissions') is not null
     and not exists (select 1 from group_permissions where permission_code = 'reports.menu_availability') then
    insert into group_permissions (group_id, permission_code)
    select distinct gp.group_id, 'reports.menu_availability'
      from group_permissions gp
     where gp.permission_code = 'reports.view'
    on conflict do nothing;
  end if;
end $$;


-- ============================================================================
-- reports.incentive: the By waiter tab of Sales Report (earlier name: reports.waiter_sales)
-- ============================================================================
-- Same rule as reports.menu_availability: the tab needs reports.view AND this permission.
-- New organizations get it for manager, owner and admin; groups that already hold
-- reports.view get it once so nobody loses access at the upgrade. Remove it from a group
-- in User groups to take the tab away. (Admins always have every permission.)
insert into permissions (code, description) values
  ('reports.incentive', 'See the By waiter report (sales and incentive per waiter)')
on conflict (code) do nothing;

-- Renamed from reports.waiter_sales: carry over every grant of the old name, then drop it.
-- Does nothing when the old name never existed.
do $$
begin
  if exists (select 1 from permissions where code = 'reports.waiter_sales') then
    insert into permissions (code, description)
    select 'reports.incentive', description from permissions where code = 'reports.waiter_sales'
    on conflict (code) do nothing;
    insert into role_permissions (role, permission_code)
    select role, 'reports.incentive' from role_permissions where permission_code = 'reports.waiter_sales'
    on conflict do nothing;
    if to_regclass('public.group_permissions') is not null then
      insert into group_permissions (group_id, permission_code)
      select group_id, 'reports.incentive' from group_permissions where permission_code = 'reports.waiter_sales'
      on conflict do nothing;
      delete from group_permissions where permission_code = 'reports.waiter_sales';
    end if;
    delete from role_permissions where permission_code = 'reports.waiter_sales';
    delete from permissions where code = 'reports.waiter_sales';
  end if;
end $$;

insert into role_permissions (role, permission_code)
select r.role, 'reports.incentive'
from (values ('manager'), ('owner'), ('admin')) as r(role)
on conflict do nothing;

do $$
begin
  if to_regclass('public.group_permissions') is not null
     and not exists (select 1 from group_permissions where permission_code = 'reports.incentive') then
    insert into group_permissions (group_id, permission_code)
    select distinct gp.group_id, 'reports.incentive'
      from group_permissions gp
     where gp.permission_code = 'reports.view'
    on conflict do nothing;
  end if;
end $$;


-- ============================================================================
-- MENU CATEGORIES PER OUTLET (add / edit / deactivate on the Menu page)
-- ============================================================================
-- Categories used to be shared by every outlet of an organization. Each outlet
-- now owns its own, so one outlet can add, rename or retire a category without
-- touching the others. Managed by users with menu.categories (functions in
-- db/functions.sql); everyone in the outlet can read them.
--
-- Upgrade (runs once): every existing category is copied to every outlet of its
-- organization. The first outlet keeps the original row; the others get a copy,
-- and that outlet's menu items, tax rates and availability history are pointed
-- at its own copy. Nothing about prices or tax changes.
create table if not exists categories (
  id     uuid primary key default gen_random_uuid(),
  name   text,
  org_id uuid references organizations(id)
);
alter table categories add column if not exists outlet_id  uuid references outlets(id) on delete cascade;
alter table categories add column if not exists is_active  boolean not null default true;
alter table categories add column if not exists created_at timestamptz not null default now();
alter table categories add column if not exists updated_at timestamptz not null default now();
-- Display order: categories are listed by sort_order (lowest first, empty last), then by name.
alter table categories add column if not exists sort_order integer;

do $$
declare
  c record;
  o record;
  v_first boolean;
  v_new uuid;
begin
  for c in select * from categories where outlet_id is null and org_id is not null loop
    v_first := true;
    for o in select id from outlets where org_id = c.org_id order by id loop
      if v_first then
        update categories set outlet_id = o.id where id = c.id;
        v_first := false;
      else
        insert into categories (name, org_id, outlet_id, is_active, sort_order)
        values (c.name, c.org_id, o.id, c.is_active, c.sort_order) returning id into v_new;
        update menu_items set category_id = v_new where outlet_id = o.id and category_id = c.id;
        update tax_rates  set category_id = v_new where outlet_id = o.id and category_id = c.id;
        if to_regclass('public.menu_availability_log') is not null then
          update menu_availability_log set category_id = v_new where outlet_id = o.id and category_id = c.id;
        end if;
      end if;
    end loop;
  end loop;
end $$;

-- Two categories of one outlet may not share a name (ignoring case and spaces).
-- Old duplicates get a number so the unique index can be created.
update categories c
   set name = btrim(c.name) || ' (' || d.n || ')'
  from (select id, row_number() over (partition by outlet_id, lower(btrim(name)) order by created_at, id) as n
          from categories where outlet_id is not null) d
 where c.id = d.id and d.n > 1;
-- Categories without an order go after the ones that have one, in name order.
update categories c
   set sort_order = d.base + d.n * 10
  from (select id,
               coalesce(max(sort_order) over (partition by outlet_id), 0) as base,
               row_number() over (partition by outlet_id order by lower(btrim(name)), id) as n
          from categories where outlet_id is not null) d
 where c.id = d.id and c.sort_order is null;
create unique index if not exists categories_outlet_name_uq
  on categories (outlet_id, lower(btrim(name))) where outlet_id is not null;

-- Readable by the outlet's own users (replaces the organization-wide read).
-- There are no write policies: writes go through save_menu_category() and
-- set_menu_category_active().
drop policy if exists "members read own org categories" on categories;
drop policy if exists "members read own outlet categories" on categories;
create policy "members read own outlet categories" on categories
  for select to authenticated
  using (exists (select 1 from profiles p
                  where p.user_id = auth.uid() and p.outlet_id = categories.outlet_id));

-- A menu item must use a category of its own outlet (and organization).
create or replace function enforce_menu_item_category_org()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_cat_org uuid;
  v_cat_outlet uuid;
  v_outlet_org uuid;
begin
  if new.category_id is null then
    return new;
  end if;
  select c.org_id, c.outlet_id into v_cat_org, v_cat_outlet from categories c where c.id = new.category_id;
  select o.org_id into v_outlet_org from outlets o where o.id = new.outlet_id;
  if v_cat_org is not null and v_outlet_org is not null and v_cat_org <> v_outlet_org then
    raise exception 'That category belongs to a different organization';
  end if;
  if v_cat_outlet is not null and new.outlet_id is not null and v_cat_outlet <> new.outlet_id then
    raise exception 'That category belongs to a different outlet';
  end if;
  return new;
end;
$$;

-- An item cannot be turned on, or moved, into a deactivated category.
create or replace function menu_item_category_active_guard()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.category_id is not null and coalesce(new.is_active, true)
     and exists (select 1 from categories c where c.id = new.category_id and not c.is_active) then
    raise exception 'This category is deactivated. Activate the category first.';
  end if;
  return new;
end;
$$;
drop trigger if exists menu_items_category_active_guard on menu_items;
create trigger menu_items_category_active_guard
  before insert or update of is_active, category_id on menu_items
  for each row execute function menu_item_category_active_guard();

-- Permissions for the Categories tab on the Menu page:
--   menu.categories.view    see the tab and the list of categories
--   menu.categories.manage  add, rename and deactivate (also needs .view, to reach the tab)
-- Manager, owner and admin get both. Groups that already hold menu.edit get both
-- once, so nobody loses access at the upgrade. (Earlier name: menu.categories,
-- which is moved to .manage + .view and then removed.)
insert into permissions (code, description) values
  ('menu.categories.view',   'See the menu categories'),
  ('menu.categories.manage', 'Add, rename and deactivate menu categories')
on conflict (code) do nothing;

insert into role_permissions (role, permission_code)
select r.role, c.code
from (values ('manager'), ('owner'), ('admin')) as r(role)
cross join (values ('menu.categories.view'), ('menu.categories.manage')) as c(code)
on conflict do nothing;

do $$
begin
  if to_regclass('public.group_permissions') is not null then
    -- from the earlier single permission
    insert into group_permissions (group_id, permission_code)
    select gp.group_id, c.code
      from group_permissions gp
      cross join (values ('menu.categories.view'), ('menu.categories.manage')) as c(code)
     where gp.permission_code = 'menu.categories'
    on conflict do nothing;
    -- first install: groups that can edit the menu
    if not exists (select 1 from group_permissions where permission_code in ('menu.categories.view', 'menu.categories.manage')) then
      insert into group_permissions (group_id, permission_code)
      select distinct gp.group_id, c.code
        from group_permissions gp
        cross join (values ('menu.categories.view'), ('menu.categories.manage')) as c(code)
       where gp.permission_code = 'menu.edit'
      on conflict do nothing;
    end if;
    delete from group_permissions where permission_code = 'menu.categories';
  end if;
  delete from role_permissions where permission_code = 'menu.categories';
  delete from permissions where code = 'menu.categories';
end $$;


-- ============================================================================
-- TABLES BELONG TO AN OUTLET (each outlet has its own layout)
-- ============================================================================
-- Table numbers are already unique per outlet (uq_tables_outlet_number) and
-- every policy and query filters by outlet. This closes the last gap: a table
-- must have an outlet, and that outlet must exist. Skipped with a notice if
-- old rows have no outlet (give them one, then re-run).
do $$
begin
  if to_regclass('public.tables') is not null then
    if not exists (select 1 from tables where outlet_id is null) then
      alter table tables alter column outlet_id set not null;
    else
      raise notice 'tables.outlet_id left nullable: some tables have no outlet';
    end if;
    if not exists (select 1 from pg_constraint where conname = 'tables_outlet_fk') then
      alter table tables add constraint tables_outlet_fk foreign key (outlet_id) references outlets(id);
    end if;
  end if;
exception when others then
  raise notice 'tables outlet constraints skipped: %', sqlerrm;
end $$;


-- ============================================================================
-- BILL PRINTED: orders.is_printed / orders.printed_at
-- ============================================================================
-- is_printed turns true the first time the order's bill (receipt) prints.
-- printed_at keeps the time of that FIRST print; later reprints do not change it.
-- Any later print of the same order shows a "DUPLICATE BILL" heading.
--
-- Existing orders: the bill of a completed order has already been handed out
-- (settle prints the bill before marking the order completed), so completed
-- orders are marked printed, with printed_at = settled_at (else updated_at,
-- else created_at). The backfill runs only once, when the column is first
-- added, so re-running this file never marks newer orders as printed.
-- Also in db/migrations/order_bill_printed.sql, to run on its own.
do $$
begin
  if not exists (select 1 from information_schema.columns
                  where table_schema = 'public' and table_name = 'orders' and column_name = 'is_printed') then
    alter table orders add column is_printed boolean not null default false;
    alter table orders add column if not exists printed_at timestamptz;
    update orders
       set is_printed = true,
           printed_at = coalesce(settled_at, updated_at, created_at)
     where status = 'completed';
  end if;
end $$;
alter table orders add column if not exists printed_at timestamptz;


-- ============================================================================
-- APP RELEASE POLICY (docs/APP_UPDATES.md)
-- ============================================================================
-- One row for the whole project (all businesses run the same desktop app).
-- Set by the developer in the database SQL editor, never from the app:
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


-- ============================================================================
-- reports.voids: the Voids and discounts tab of Sales Report (2026-11-08)
-- ============================================================================
-- Same rule as reports.menu_availability: the tab needs reports.view AND this permission.
-- Manager, owner and admin get it; groups that already hold reports.view get it once so
-- nobody loses access at the upgrade. Remove it from a group in User groups to take the
-- tab away. (Admins always have every permission.) The report reads app_activity_log by
-- date, hence the index.
insert into permissions (code, description) values
  ('reports.voids', 'See the Voids and discounts report (every removed or cancelled item, cancelled order and discount, who did it and why)')
on conflict (code) do nothing;

insert into role_permissions (role, permission_code)
select r.role, 'reports.voids'
from (values ('manager'), ('owner'), ('admin')) as r(role)
on conflict do nothing;

do $$
begin
  if to_regclass('public.group_permissions') is not null
     and not exists (select 1 from group_permissions where permission_code = 'reports.voids') then
    insert into group_permissions (group_id, permission_code)
    select distinct gp.group_id, 'reports.voids'
      from group_permissions gp
     where gp.permission_code = 'reports.view'
    on conflict do nothing;
  end if;
end $$;

create index if not exists idx_app_activity_log_created_at on app_activity_log (created_at);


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
