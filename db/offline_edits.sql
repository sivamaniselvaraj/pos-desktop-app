-- Offline edits (2026-12-11, docs/OFFLINE_EDITS.md): edit / remove / cancel / cancel all and discounts made while the
-- desktop could not reach the database are sent later with the editor's cached approval (never the PIN) and the time
-- they were made. Re-runnable. The old signatures are dropped (no compatibility with older apps until the MVP ships).


-- ---------------------------------------------------------------------------
-- OFFLINE EDITS (2026-12-11, docs/OFFLINE_EDITS.md)
-- ---------------------------------------------------------------------------
-- Edit / remove / cancel / cancel all and discounts made while the desktop could
-- not reach the database are sent later, behind the orders they belong to. The
-- editor's PIN was checked on that computer against the PIN hashes of the
-- outlet's editors (list_editor_approvals), so the database is sent the editor
-- (p_approved_by) and the hash that computer matched (p_approval_hash), never the
-- PIN. The hash must still be the editor's current one and the editor must still be
-- an active editor of the outlet: a PIN changed, an editor removed or deactivated
-- while the computer was offline is refused and shows as "Not done" in the app.
-- p_entered_at is when the action was made (never later than now): it is kept
-- as the edit / cancel / discount time and the activity log marks the row
-- entered_offline. Wrong hashes count in the same 5-in-10-minutes throttle as
-- wrong PINs.
create or replace function verify_offline_approval(p_outlet_id uuid, p_editor_id uuid, p_hash text)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_failures integer;
  v_email text;
begin
  select count(*) into v_failures
  from editor_approval_attempts a
  where a.outlet_id = p_outlet_id
    and a.username = 'offline'
    and a.requested_by is not distinct from auth.uid()
    and not a.succeeded
    and a.attempted_at > now() - interval '10 minutes';
  if v_failures >= 5 then
    return jsonb_build_object('error', 'Too many wrong approvals. Try again in a few minutes.');
  end if;

  select coalesce(u.email, pr.email)
    into v_email
  from editor_approval_pins ep
  join profiles pr on pr.user_id = ep.user_id
  left join auth.users u on u.id = pr.user_id
  where ep.user_id = p_editor_id
    and ep.pin_hash = coalesce(p_hash, '')
    and pr.role = 'editor'
    and pr.is_active
    and pr.outlet_id = p_outlet_id;

  if found then
    insert into editor_approval_attempts (outlet_id, username, requested_by, succeeded)
    values (p_outlet_id, 'offline', auth.uid(), true);
    return jsonb_build_object('editor_id', p_editor_id, 'editor_email', v_email);
  end if;

  insert into editor_approval_attempts (outlet_id, username, requested_by, succeeded)
  values (p_outlet_id, 'offline', auth.uid(), false);
  return jsonb_build_object('error', 'The editor''s approval PIN was changed or removed while this computer was offline. Ask an editor to approve it again.');
end;
$$;
revoke execute on function verify_offline_approval(uuid, uuid, text) from public;
revoke execute on function verify_offline_approval(uuid, uuid, text) from authenticated;

-- The one approval check of edit / remove / cancel / cancel all: the editor's PIN, or, for an action
-- made offline, the editor and PIN hash that computer matched.
create or replace function resolve_approval(p_outlet_id uuid, p_pin text, p_approved_by uuid, p_hash text)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
begin
  if p_approved_by is not null then
    return verify_offline_approval(p_outlet_id, p_approved_by, p_hash);
  end if;
  return verify_editor_pin(p_outlet_id, p_pin);
end;
$$;
revoke execute on function resolve_approval(uuid, text, uuid, text) from public;
revoke execute on function resolve_approval(uuid, text, uuid, text) from authenticated;

-- The active editors of the caller's outlet with their PIN hash, for the desktop to check approvals itself while
-- offline. Needs orders.edit or orders.cancel; only editors that have a PIN are listed. Hashes are bcrypt
-- (never the PINs); the desktop keeps them in its encrypted local database and refreshes them with its copy.
create or replace function list_editor_approvals()
returns table (user_id uuid, editor_name text, pin_hash text, set_at timestamptz)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_outlet uuid;
begin
  if not (has_permission('orders.edit') or has_permission('orders.cancel')) then
    return;
  end if;
  select p.outlet_id into v_outlet
    from profiles p where p.user_id = auth.uid() and coalesce(p.is_active, true);
  if v_outlet is null then
    return;
  end if;
  return query
    select ep.user_id,
           coalesce(nullif(btrim(pr.first_name), ''), nullif(btrim(pr.full_name), ''), pr.email, 'Editor'),
           ep.pin_hash,
           ep.set_at
      from editor_approval_pins ep
      join profiles pr on pr.user_id = ep.user_id
     where pr.role = 'editor' and pr.is_active and pr.outlet_id = v_outlet and ep.outlet_id = v_outlet;
end;
$$;
grant execute on function list_editor_approvals() to authenticated;


drop function if exists edit_order_item(uuid, uuid, integer, text, text);
create or replace function edit_order_item(
  p_outlet_id uuid,
  p_order_item_id uuid,
  p_quantity integer,
  p_reason text,
  p_editor_pin text default null,
  p_approved_by uuid default null,
  p_approval_hash text default null,
  p_entered_at timestamptz default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_at timestamptz := least(coalesce(p_entered_at, now()), now());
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
    and o.status = 'open';

  if v_order_id is null then
    raise exception 'Not authorized, item not found, or the order is not editable in its current status';
  end if;

  -- Second factor: an editor's approval PIN, every call.
  -- Checked only AFTER the caller proved authorized above (see
  -- verify_editor_pin). A wrong PIN returns, not raises, so the
  -- failed-attempt row survives; nothing has been modified yet at this point.
  v_approval := resolve_approval(p_outlet_id, p_editor_pin, p_approved_by, p_approval_hash);
  if v_approval ? 'error' then
    return jsonb_build_object('ok', false, 'error', v_approval->>'error');
  end if;

  -- unit_price is deliberately NOT in the SET list. Referencing it on the
  -- right-hand side still reads the row's current (pre-update) value, so
  -- total_price recomputes correctly from the existing price × new quantity.
  update order_items
     set quantity = p_quantity,
         total_price = p_quantity * unit_price,
         edited_at = v_at,
         edited_by = auth.uid()
   where id = p_order_item_id
   returning to_jsonb(order_items.*) into v_new;

  insert into order_item_audit (order_item_id, order_id, action, changed_by, changed_at, old_values, new_values)
  values (
    p_order_item_id, v_order_id, 'edit', auth.uid(), v_at,
    v_old, v_new || jsonb_build_object('reason', p_reason,
                                       'approved_by', v_approval->>'editor_email',
                                       'entered_offline', p_entered_at is not null)
  );

  perform recompute_order_totals(v_order_id);

  select jsonb_build_object(
           'order_number', o.order_number, 'invoice_number', o.invoice_number,
           'table_id', o.table_id, 'order_type', o.order_type,
           'status', o.status, 'total_amount', o.total_amount,
           'item_name', v_old->>'name',
           'old_item', v_old, 'new_item', v_new,
           'approved_by', v_approval->>'editor_email',
           'approved_by_id', v_approval->>'editor_id',
           'entered_offline', p_entered_at is not null, 'entered_at', v_at)
    into v_order
  from orders o where o.id = v_order_id;

  insert into app_activity_log
    (order_id, order_item_id, old_quantity, new_quantity, changed_by, changed_at,
     created_at, order_details, reason, activity)
  values (
    v_order_id, p_order_item_id,
    (v_old->>'quantity')::numeric, (v_new->>'quantity')::numeric,
    auth.uid(), v_at, now(), v_order::json, trim(p_reason), 'orders.item.edit'
  );

  return jsonb_build_object('ok', true);
end;
$$;

grant execute on function edit_order_item(uuid, uuid, integer, text, text, uuid, text, timestamptz) to authenticated;

drop function if exists delete_order_item(uuid, uuid, text, text);
create or replace function delete_order_item(
  p_outlet_id uuid,
  p_order_item_id uuid,
  p_reason text,
  p_editor_pin text default null,
  p_approved_by uuid default null,
  p_approval_hash text default null,
  p_entered_at timestamptz default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_at timestamptz := least(coalesce(p_entered_at, now()), now());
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
    and o.status = 'open';

  if v_order_id is null then
    raise exception 'Not authorized, item not found, or the order is not editable in its current status';
  end if;

  -- Removing the last live item would leave an empty (void) order.
  if not exists (select 1 from order_items x
                  where x.order_id = v_order_id and x.id <> p_order_item_id and not x.is_deleted) then
    raise exception 'This is the only item in the order. Cancel the order instead of removing its last item';
  end if;

  -- Second factor — see edit_order_item / verify_editor_pin.
  v_approval := resolve_approval(p_outlet_id, p_editor_pin, p_approved_by, p_approval_hash);
  if v_approval ? 'error' then
    return jsonb_build_object('ok', false, 'error', v_approval->>'error');
  end if;

  update order_items
     set is_deleted = true,
         edited_at = v_at,
         edited_by = auth.uid()
   where id = p_order_item_id
   returning to_jsonb(order_items.*) into v_new;

  insert into order_item_audit (order_item_id, order_id, action, changed_by, changed_at, old_values, new_values)
  values (
    p_order_item_id, v_order_id, 'delete', auth.uid(), v_at,
    v_old, v_new || jsonb_build_object('reason', p_reason,
                                       'approved_by', v_approval->>'editor_email',
                                       'entered_offline', p_entered_at is not null)
  );

  perform recompute_order_totals(v_order_id);

  select jsonb_build_object(
           'order_number', o.order_number, 'invoice_number', o.invoice_number,
           'table_id', o.table_id, 'order_type', o.order_type,
           'status', o.status, 'total_amount', o.total_amount,
           'item_name', v_old->>'name',
           'old_item', v_old, 'new_item', v_new,
           'approved_by', v_approval->>'editor_email',
           'approved_by_id', v_approval->>'editor_id',
           'entered_offline', p_entered_at is not null, 'entered_at', v_at)
    into v_order
  from orders o where o.id = v_order_id;

  -- new_quantity is null for a delete: the line no longer contributes.
  insert into app_activity_log
    (order_id, order_item_id, old_quantity, new_quantity, changed_by, changed_at,
     created_at, order_details, reason, activity)
  values (
    v_order_id, p_order_item_id,
    (v_old->>'quantity')::numeric, null,
    auth.uid(), v_at, now(), v_order::json, trim(p_reason), 'orders.item.delete'
  );

  return jsonb_build_object('ok', true);
end;
$$;

grant execute on function delete_order_item(uuid, uuid, text, text, uuid, text, timestamptz) to authenticated;

drop function if exists cancel_order(uuid, uuid, text, text);
create or replace function cancel_order(
  p_outlet_id uuid,
  p_order_id uuid,
  p_reason text,
  p_editor_pin text default null,
  p_approved_by uuid default null,
  p_approval_hash text default null,
  p_entered_at timestamptz default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_at timestamptz := least(coalesce(p_entered_at, now()), now());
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
  v_approval := resolve_approval(p_outlet_id, p_editor_pin, p_approved_by, p_approval_hash);
  if v_approval ? 'error' then
    return jsonb_build_object('ok', false, 'error', v_approval->>'error');
  end if;

  update orders
     set status = 'cancelled',
         cancel_reason = p_reason,
         cancelled_by = auth.uid(),
         cancelled_at = v_at
   where id = p_order_id
   returning table_id into v_table_id;

  if v_table_id is not null and not exists (
    select 1 from orders
    where table_id = v_table_id
      and status not in ('completed', 'cancelled')
  ) then
    update tables set state = 'open' where id = v_table_id;
  end if;

  select jsonb_build_object(
           'order_number', o.order_number, 'invoice_number', o.invoice_number,
           'table_id', o.table_id, 'order_type', o.order_type,
           'status', o.status, 'total_amount', o.total_amount,
           'approved_by', v_approval->>'editor_email',
           'approved_by_id', v_approval->>'editor_id',
           'entered_offline', p_entered_at is not null, 'entered_at', v_at)
    into v_order
  from orders o where o.id = p_order_id;

  insert into app_activity_log
    (order_id, order_item_id, old_quantity, new_quantity, changed_by, changed_at,
     created_at, order_details, reason, activity)
  values (
    p_order_id, null, null, null,
    auth.uid(), v_at, now(), v_order::json, trim(p_reason), 'orders.cancelled'
  );

  return jsonb_build_object('ok', true);
end;
$$;

grant execute on function cancel_order(uuid, uuid, text, text, uuid, text, timestamptz) to authenticated;

drop function if exists cancel_invoice(uuid, text, text, text);
create or replace function cancel_invoice(
  p_outlet_id uuid,
  p_invoice_number text,
  p_reason text,
  p_editor_pin text default null,
  p_approved_by uuid default null,
  p_approval_hash text default null,
  p_entered_at timestamptz default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_at timestamptz := least(coalesce(p_entered_at, now()), now());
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

  v_approval := resolve_approval(p_outlet_id, p_editor_pin, p_approved_by, p_approval_hash);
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
         cancelled_at = v_at
   where id = any (v_ids);

  foreach v_id in array v_ids loop
    select jsonb_build_object(
             'order_number', o.order_number, 'invoice_number', o.invoice_number,
             'table_id', o.table_id, 'order_type', o.order_type,
             'status', o.status, 'total_amount', o.total_amount,
             'cancelled_with', v_ids, 'scope', 'invoice',
             'approved_by', v_approval->>'editor_email',
             'approved_by_id', v_approval->>'editor_id',
           'entered_offline', p_entered_at is not null, 'entered_at', v_at)
      into v_order
    from orders o where o.id = v_id;

    insert into app_activity_log
      (order_id, order_item_id, old_quantity, new_quantity, changed_by, changed_at,
       created_at, order_details, reason, activity)
    values (v_id, null, null, null, auth.uid(), v_at, now(), v_order::json,
            trim(p_reason), 'orders.cancelled');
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

grant execute on function cancel_invoice(uuid, text, text, text, uuid, text, timestamptz) to authenticated;

drop function if exists set_order_discount(uuid[], text, numeric, text);
create or replace function set_order_discount(
  p_order_ids uuid[],
  p_mode      text,
  p_value     numeric default null,
  p_reason    text default null,
  p_entered_at timestamptz default null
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
  v_at     timestamptz := least(coalesce(p_entered_at, now()), now());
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
      if p_value > round((coalesce(r.subtotal_amount, 0) + coalesce(r.container_charge_amount, 0)) * v_max / 100, 2) then
        raise exception 'A discount of % is more than the % allowed (% of the order value of %)',
          p_value, round((coalesce(r.subtotal_amount, 0) + coalesce(r.container_charge_amount, 0)) * v_max / 100, 2),
          v_max, coalesce(r.subtotal_amount, 0) + coalesce(r.container_charge_amount, 0);
      end if;
    end if;

    update orders
       set discount_type  = case when p_mode in ('percent', 'amount') then p_mode end,
           discount_value = case when p_mode in ('percent', 'amount') then p_value end,
           is_complimentary = (p_mode = 'complimentary'),
           discount_reason = case when p_mode = 'none' then null else v_reason end,
           discount_by = case when p_mode = 'none' then null else auth.uid() end,
           discount_at = case when p_mode = 'none' then null else v_at end
     where id = v_id;
    perform recompute_order_totals(v_id);

    insert into app_activity_log
      (order_id, changed_by, changed_at, created_at, order_details, reason, activity)
    select v_id, auth.uid(), v_at, now(),
           jsonb_build_object('mode', p_mode, 'value', p_value,
                              'discount_amount', o.discount_amount,
                              'total_before', v_before, 'total_after', o.total_amount,
                              'entered_offline', p_entered_at is not null)::json,
           coalesce(v_reason, 'discount removed'), 'order.discount.updated'
      from orders o where o.id = v_id;

    v_out := v_out || (select jsonb_build_object(
               'order_id', o.id, 'discount_amount', o.discount_amount,
               'tax_amount', o.tax_amount, 'total_amount', o.total_amount)
               from orders o where o.id = v_id);
  end loop;
  return v_out;
end;
$$;
grant execute on function set_order_discount(uuid[], text, numeric, text, timestamptz) to authenticated;
