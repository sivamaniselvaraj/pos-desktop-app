-- ============================================================================
-- OFFLINE BILLS (2026-12-03, docs/OFFLINE_BILLS.md)
-- ============================================================================
-- Print Bill, Print duplicate bill and Record payment work on the desktop
-- while the database cannot be reached. The bill prints at once (temporary
-- invoice number off-... when its orders are not in the database yet) and the
-- desktop sends these two calls later, in order, behind the orders:
--   1. record_offline_bill(order ids, printed at, complete): new.
--   2. save_order_payment(..., p_recorded_at, p_entered_offline): two new
--      optional parameters; an already paid bill is no longer an error, so a
--      resend changes nothing. The 6-argument form is dropped.
-- The same functions are in db/functions.sql; running either one is enough.
-- Re-runnable. Needs db/migrations/table_bills.sql (or the same functions.sql)
-- first. Install the app build with offline bills right after running it: the
-- older build calls save_order_payment with 6 arguments, which still matches
-- (the new parameters have defaults).
begin;

-- ---------------------------------------------------------------------------
-- OFFLINE BILLS (2026-12-03, docs/OFFLINE_BILLS.md): a bill printed and a
-- payment taken while the database could not be reached wait in the desktop's
-- order queue behind the orders and are sent later, strictly in order. Both
-- calls below are idempotent: the desktop may send the same one again (a lost
-- reply, a restart) and nothing changes the second time.
-- ---------------------------------------------------------------------------

-- save_order_payment(): two more optional parameters.
--   p_recorded_at:      when the payment was taken (sent later from offline);
--                       kept as payment_details.recordedAt, never later than now.
--   p_entered_offline:  true for a payment recorded offline
--                       (payment_details.enteredOffline).
-- A bill that is already paid (a resend) is not an error: nothing is changed.
-- The 6-argument form is dropped (no compatibility with older apps until the
-- MVP ships).
drop function if exists save_order_payment(uuid, text, numeric, numeric, numeric);
drop function if exists save_order_payment(uuid, text, numeric, numeric, numeric, text);

create or replace function save_order_payment(
  p_order_id uuid,
  p_method text, -- 'card' | 'cash' | 'upi' | 'part-payment'
  p_cash_amount numeric default null,
  p_card_amount numeric default null,
  p_upi_amount numeric default null,
  p_invoice_number text default null,
  p_recorded_at timestamptz default null,
  p_entered_offline boolean default false
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_table_id uuid;
  v_outlet uuid;
  v_invoice text := nullif(btrim(p_invoice_number), '');
  v_total numeric;
  v_unpaid integer;
  v_sum numeric;
  v_recorded_at timestamptz := least(coalesce(p_recorded_at, now()), now());
  v_payment jsonb;
begin
  if p_method not in ('card', 'cash', 'upi', 'part-payment') then
    raise exception 'Invalid payment method: %', p_method;
  end if;

  select o.table_id, o.outlet_id into v_table_id, v_outlet
  from orders o
  join profiles p on p.user_id = auth.uid()
  where o.id = p_order_id
    and has_permission('orders.complete')
    and p.outlet_id = o.outlet_id
    and o.status = 'completed'
    and (v_invoice is null or o.invoice_number = v_invoice);

  if not found then
    raise exception 'Not authorized, order not found, or order is not completed yet';
  end if;

  if v_table_id is not null then
    select sum(total_amount), count(*) into v_total, v_unpaid
    from orders
    where table_id = v_table_id
      and status = 'completed'
      and payment_details is null
      and (v_invoice is null or invoice_number = v_invoice);
  else
    select total_amount, (payment_details is null)::int into v_total, v_unpaid
    from orders where id = p_order_id;
  end if;

  -- Already paid (the same payment sent again): nothing to do.
  if coalesce(v_unpaid, 0) = 0 then
    return;
  end if;

  if p_method = 'part-payment' then
    v_sum := coalesce(p_cash_amount, 0) + coalesce(p_card_amount, 0) + coalesce(p_upi_amount, 0);
    if round(v_sum, 2) != round(coalesce(v_total, 0), 2) then
      raise exception 'Part-payment amounts (%) do not match the order total (%)', v_sum, v_total;
    end if;
  end if;

  v_payment := jsonb_build_object(
    'method', p_method,
    'cashAmount', p_cash_amount,
    'cardAmount', p_card_amount,
    'upiAmount', p_upi_amount,
    'recordedAt', v_recorded_at
  );
  if p_entered_offline then
    v_payment := v_payment || jsonb_build_object('enteredOffline', true);
  end if;

  if v_table_id is not null then
    update orders
       set payment_details = v_payment
     where table_id = v_table_id
       and status = 'completed'
       and payment_details is null
       and (v_invoice is null or invoice_number = v_invoice);

    -- Free the table only when no round is open and no other bill waits for payment.
    if not exists (
      select 1 from orders
      where table_id = v_table_id
        and status <> 'cancelled'
        and (status <> 'completed' or payment_details is null)
    ) then
      update tables set status = 'available' where id = v_table_id;
    end if;
  else
    update orders set payment_details = v_payment where id = p_order_id and payment_details is null;
  end if;
end;
$$;

grant execute on function save_order_payment(uuid, text, numeric, numeric, numeric, text, timestamptz, boolean) to authenticated;

-- record_offline_bill(): a bill printed on the desktop while the database
-- could not be reached. Marks the bill printed (is_printed, printed_at at the
-- time it printed, kept when already set) on every order of the bill and,
-- with p_complete (Print Bill on a running bill), completes the orders that
-- are still open (settled_at at that time), the same as an online settle; the
-- table is freed later by save_order_payment(). Cancelled orders are left
-- alone. Times are never later than now. Every order must be in the caller's
-- outlet; the caller needs orders.place or orders.complete. Returns how many
-- orders changed (0 when the same bill is sent again).
create or replace function record_offline_bill(
  p_order_ids uuid[],
  p_printed_at timestamptz default null,
  p_complete boolean default true
)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_outlet uuid;
  v_at timestamptz := least(coalesce(p_printed_at, now()), now());
  v_found integer;
  v_changed integer := 0;
  v_n integer;
begin
  select p.outlet_id into v_outlet from profiles p where p.user_id = auth.uid();
  if v_outlet is null or not (has_permission('orders.place') or has_permission('orders.complete')) then
    raise exception 'Not authorized';
  end if;
  if p_order_ids is null or cardinality(p_order_ids) = 0 then
    return 0;
  end if;

  select count(*) into v_found from orders where id = any(p_order_ids) and outlet_id = v_outlet;
  if v_found <> (select count(distinct x) from unnest(p_order_ids) x) then
    raise exception 'Order not found in this outlet';
  end if;

  update orders
     set is_printed = true,
         printed_at = coalesce(printed_at, v_at)
   where id = any(p_order_ids)
     and status <> 'cancelled'
     and is_printed is distinct from true;
  get diagnostics v_n = row_count;
  v_changed := v_n;

  if p_complete then
    update orders
       set status = 'completed',
           settled_at = coalesce(settled_at, v_at)
     where id = any(p_order_ids)
       and status not in ('completed', 'cancelled');
    get diagnostics v_n = row_count;
    v_changed := greatest(v_changed, v_n);
  end if;
  return v_changed;
end;
$$;

grant execute on function record_offline_bill(uuid[], timestamptz, boolean) to authenticated;

commit;
