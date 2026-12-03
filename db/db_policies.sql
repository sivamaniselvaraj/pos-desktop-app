
create policy "allow auth user to read the data"
on "public"."orders"
as PERMISSIVE
for SELECT
to authenticated
using (
(EXISTS ( SELECT 1   FROM profiles p  WHERE ((p.user_id = auth.uid()) AND COALESCE(p.  is_active, true))))
);

create policy "authenticated user can update the row"
on "public"."order_items"
as PERMISSIVE
for UPDATE
to authenticated
using (
(EXISTS ( SELECT 1   FROM profiles p  WHERE ((p.user_id = auth.uid()) AND COALESCE(p.  is_active, true))))
);


create policy "allow auth user to read the data"
on "public"."order_items"
as PERMISSIVE
for SELECT
to authenticated
using (
(EXISTS ( SELECT 1   FROM profiles p  WHERE ((p.user_id = auth.uid()) AND COALESCE(p.  is_active, true))))
);
