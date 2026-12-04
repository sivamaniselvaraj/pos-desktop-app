-- Approval PIN (2026-11-30, docs/APPROVAL_PIN.md): edit / remove / cancel / cancel all are
-- approved with an editor's PIN only; the editor email + password check is removed.
-- Re-runnable. Not additive on purpose (still in development, no customers yet).

-- Approval PIN (2026-11-30, docs/APPROVAL_PIN.md): one PIN per editor, bcrypt
-- hash only, set by an admin (set_editor_pin). RLS on with NO policies: only
-- the security-definer functions read or write it.
create table if not exists editor_approval_pins (
  user_id uuid primary key,
  outlet_id uuid not null,
  pin_hash text not null,
  set_by uuid,
  set_at timestamptz not null default now()
);
alter table editor_approval_pins enable row level security;

-- The email + password verifier is gone.
drop function if exists verify_editor_approval(uuid, text, text, text);
drop function if exists verify_editor_approval(uuid, text, text);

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
  where pr.user_role = 'editor'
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
  select pr.outlet_id, pr.user_role into v_outlet, v_role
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
    where ep.user_id <> p_user_id and pr.outlet_id = v_outlet and pr.user_role = 'editor' and pr.is_active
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
    and o.status = 'open';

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
  v_approval := verify_editor_pin(p_outlet_id, p_editor_pin);
  if v_approval ? 'error' then
    return jsonb_build_object('ok', false, 'error', v_approval->>'error');
  end if;

  update order_items
     set is_deleted = true,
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
    update tables set state = 'open' where id = v_table_id;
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

grant execute on function cancel_invoice(uuid, text, text, text) to authenticated;
