-- Order queue (2026-11-30, docs/ORDER_QUEUE.md): ONE idempotent function for
-- every new order, from New order on the desktop and from the waiters' phones.
-- The desktop saves each order request on the computer first (the order queue)
-- and sends it with a request id; a retry of the same request id returns the
-- order already created instead of a second one.
--
--   place_order_once(..., p_waiter_id => null)  New order: the order is the
--                                               signed-in user's own.
--   place_order_once(..., p_waiter_id => id)    a phone's order, placed by the
--                                               desktop for that waiter.
--
-- The old order functions (place_order_as, place_order, place_pickup_order,
-- create_order_internal) are dropped: no older apps to support until the MVP ships.
-- Re-runnable. The same functions are in db/functions.sql.

-- Online or offline (2026-11-30): an order the desktop took while the database
-- could not be reached is 'offline' and keeps the temporary numbers it was
-- shown with until it got its final ones.
alter table orders
  add column if not exists entry_mode text not null default 'online',
  add column if not exists offline_order_ref text,
  add column if not exists offline_invoice_ref text;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'orders_entry_mode_check') then
    alter table orders add constraint orders_entry_mode_check check (entry_mode in ('online', 'offline'));
  end if;
end $$;

-- An earlier draft of this migration had place_order_once without the phone
-- parameters; it is replaced.
drop function if exists place_order_once(text, uuid, jsonb, text, uuid, text, text, text);
drop function if exists place_order_once(text, uuid, jsonb, text, uuid, text, text, text, uuid, text, text);
drop function if exists place_order_once(text, uuid, jsonb, text, uuid, text, text, text, uuid, text, text, boolean);

-- place_order_once(): creates a dine-in (needs p_table_id) or pickup order.
--   p_waiter_id null: for the signed-in user, who needs orders.place.
--   p_waiter_id set:  for that waiter, on behalf of the desktop: the caller
--                     needs users.manage, the waiter must be active, in the
--                     caller's outlet and have orders.place (so the desktop
--                     can never order for someone in another outlet).
--   p_device_name / p_device_id: the phone that sent it (order_source
--                     'mobile', notifications go to that phone); null from
--                     New order (order_source 'pos').
--   p_kot_printed:    true when the desktop already printed this order's KOT
--                     while it waited in the order queue (no database): the
--                     lines are saved as printed (kot_printed, kot_printed_at
--                     now) in the same transaction, so the KOT never prints twice.
--   p_offline_order_ref / p_offline_invoice_ref: the temporary numbers the
--                     desktop gave the order while the database could not be
--                     reached ("off-118", "off-2026-11-30-00043"). Either one
--                     set: orders.entry_mode = 'offline' and both are kept, so
--                     a KOT or screen that showed them can be matched to the
--                     final numbers this call returns.
-- Prices come from the menu here, never from the caller; items that are off
-- or not on this outlet's menu are refused.
-- p_items: [{ "menu_item_id": uuid, "quantity": 1..99, "note": optional text }]
-- p_client_request_id: 1 to 64 letters, digits, - or _ (required; the apps send 8+). Kept in
-- orders.client_request_id, unique per outlet (orders_client_request_uidx), so
-- two calls with the same id never make two orders, even when they race.
-- Returns { order_id, order_number, invoice_number, duplicate }.
create or replace function place_order_once(
  p_order_type        text,
  p_table_id          uuid,
  p_items             jsonb,
  p_client_request_id text,
  p_outlet_id         uuid default null,
  p_customer_name     text default null,
  p_customer_phone    text default null,
  p_notes             text default null,
  p_waiter_id         uuid default null,
  p_device_name       text default null,
  p_device_id         text default null,
  p_kot_printed       boolean default false,
  p_offline_order_ref   text default null,
  p_offline_invoice_ref text default null
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_outlet   uuid;
  v_w_outlet uuid;
  v_actor    uuid;
  v_req      text := btrim(coalesce(p_client_request_id, ''));
  v_priced   jsonb;
  v_id       uuid;
  v_no       integer;
  v_inv      text;
begin
  if auth.uid() is null then
    raise exception 'Not authenticated';
  end if;
  if v_req !~ '^[A-Za-z0-9_-]{1,64}$' then
    raise exception 'Invalid request id';
  end if;
  select p.outlet_id into v_outlet from profiles p where p.user_id = auth.uid();
  if v_outlet is null then
    raise exception 'Your account has no outlet';
  end if;
  if p_outlet_id is not null and p_outlet_id <> v_outlet then
    raise exception 'Not allowed to place orders for this outlet';
  end if;

  if p_waiter_id is null then
    -- New order on the desktop: the signed-in user's own order.
    v_actor := auth.uid();
  else
    -- A phone's order, placed by the desktop for its waiter.
    if not has_permission('users.manage') then
      raise exception 'Only the desktop app of this outlet can place orders for a phone';
    end if;
    select p.outlet_id into v_w_outlet from profiles p
     where p.user_id = p_waiter_id and coalesce(p.is_active, true);
    if v_w_outlet is distinct from v_outlet then
      raise exception 'That user cannot place orders at this outlet';
    end if;
    v_actor := p_waiter_id;
  end if;
  if not user_has_permission(v_actor, 'orders.place') then
    raise exception 'Not allowed to place orders';
  end if;

  -- A retry of a request that already succeeded returns the same order.
  select o.id, o.order_number, o.invoice_number into v_id, v_no, v_inv
    from orders o
   where o.outlet_id = v_outlet and o.client_request_id = v_req;
  if v_id is not null then
    return jsonb_build_object('order_id', v_id, 'order_number', v_no,
                              'invoice_number', v_inv, 'duplicate', true);
  end if;

  if p_items is null or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then
    raise exception 'An order needs at least one item';
  end if;
  if exists (
    select 1 from jsonb_array_elements(p_items) it
     where coalesce((it->>'quantity')::int, 0) not between 1 and 99
        or nullif(it->>'menu_item_id', '') is null
  ) then
    raise exception 'Invalid quantity or item in the item list';
  end if;

  -- Prices from the menu; refuse items that are off or not on this menu.
  select jsonb_agg(jsonb_build_object(
           'menu_item_id', mi.id, 'quantity', (it->>'quantity')::int, 'unit_price', mi.price,
           'note', it->>'note'))
    into v_priced
    from jsonb_array_elements(p_items) it
    join menu_items mi on mi.id = (it->>'menu_item_id')::uuid and mi.outlet_id = v_outlet
   where coalesce(mi.is_active, true) and coalesce(mi.is_available, true);
  if v_priced is null or jsonb_array_length(v_priced) <> jsonb_array_length(p_items) then
    raise exception 'An item is not available. Refresh the menu.';
  end if;

  v_id := create_order_for(v_actor, p_order_type, p_table_id, v_outlet, v_priced,
                           p_customer_name, p_customer_phone, p_notes,
                           p_device_name, v_req, p_device_id);
  if coalesce(p_kot_printed, false) then
    update order_items set kot_printed = true, kot_printed_at = now() where order_id = v_id;
  end if;
  if nullif(btrim(p_offline_order_ref), '') is not null or nullif(btrim(p_offline_invoice_ref), '') is not null then
    update orders
       set entry_mode = 'offline',
           offline_order_ref = left(nullif(btrim(p_offline_order_ref), ''), 40),
           offline_invoice_ref = left(nullif(btrim(p_offline_invoice_ref), ''), 40)
     where id = v_id;
  end if;
  select o.order_number, o.invoice_number into v_no, v_inv from orders o where o.id = v_id;
  return jsonb_build_object('order_id', v_id, 'order_number', v_no,
                            'invoice_number', v_inv, 'duplicate', false);
exception when unique_violation then
  -- Two calls with the same request id raced: hand back the one that won.
  select o.id, o.order_number, o.invoice_number into v_id, v_no, v_inv
    from orders o
   where o.outlet_id = v_outlet and o.client_request_id = v_req;
  if v_id is null then raise; end if;
  return jsonb_build_object('order_id', v_id, 'order_number', v_no,
                            'invoice_number', v_inv, 'duplicate', true);
end;
$$;
revoke all on function place_order_once(text, uuid, jsonb, text, uuid, text, text, text, uuid, text, text, boolean, text, text) from public, anon;
grant execute on function place_order_once(text, uuid, jsonb, text, uuid, text, text, text, uuid, text, text, boolean, text, text) to authenticated;

-- get_last_order_numbers(): the outlet's latest order number and invoice
-- number, for the desktop to keep while online and count on from for its
-- temporary numbers while offline ("off-<n>"). Needs orders.place.
-- Returns { order_number, invoice_number } (either may be null).
create or replace function get_last_order_numbers()
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_outlet uuid;
  v_no     integer;
  v_inv    text;
begin
  if auth.uid() is null then
    raise exception 'Not authenticated';
  end if;
  if not user_has_permission(auth.uid(), 'orders.place') then
    raise exception 'Not allowed to place orders';
  end if;
  select p.outlet_id into v_outlet from profiles p where p.user_id = auth.uid();
  if v_outlet is null then
    raise exception 'Your account has no outlet';
  end if;
  select o.order_number into v_no from orders o
   where o.outlet_id = v_outlet and o.order_number is not null
   order by o.created_at desc, o.order_number desc limit 1;
  select o.invoice_number into v_inv from orders o
   where o.outlet_id = v_outlet and o.invoice_number is not null
   order by o.created_at desc, o.invoice_number desc limit 1;
  return jsonb_build_object('order_number', v_no, 'invoice_number', v_inv);
end;
$$;
revoke all on function get_last_order_numbers() from public, anon;
grant execute on function get_last_order_numbers() to authenticated;

-- Old order functions, dropped 2026-11-30 (docs/ORDER_QUEUE.md): every new
-- order is created by place_order_once (New order and, with p_waiter_id, phones).
-- No older apps to support until the MVP ships.
drop function if exists place_order_as(uuid, text, uuid, jsonb, text, text, text, text, text, text);
drop function if exists place_order_as(uuid, text, uuid, jsonb, text, text, text, text, text);
drop function if exists public.place_order(uuid, jsonb, numeric, numeric, numeric, uuid, uuid, text, text, text);
drop function if exists public.place_order(uuid, jsonb, numeric, numeric, numeric, uuid, uuid);
drop function if exists place_pickup_order(jsonb, numeric, numeric, numeric, numeric, text, text, text, uuid);
drop function if exists create_order_internal(text, uuid, uuid, jsonb, text, text, text);

-- Order sync page (docs/ORDER_QUEUE.md): orders saved on this computer on their
-- way to the database, with their temporary and final numbers.
insert into app_menus (code, label, icon, sort_order, required_permission) values
  ('order-sync', 'Order Sync', 'refresh', 47, 'orders.place')
on conflict (code) do nothing;


alter table tables
  add column if not exists is_active boolean not null default true;