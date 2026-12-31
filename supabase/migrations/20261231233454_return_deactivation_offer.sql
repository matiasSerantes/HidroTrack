begin;
alter table public.customer_deactivations add column require_zero_debt boolean not null default false;
create table private.return_deactivation_commands(tenant_id uuid not null references public.tenants(id),id uuid not null,actor_id uuid not null references auth.users(id),customer_id uuid not null,operation_id uuid not null,trip_id uuid,result jsonb not null,primary key(tenant_id,id));
alter table private.return_deactivation_commands enable row level security;
revoke all on private.return_deactivation_commands from public,anon,authenticated;

create function private.customer_remaining_debt(t uuid,c uuid) returns numeric language sql stable security definer set search_path='' as $$
 select coalesce(sum(greatest(s.total-coalesce((select sum(p.amount) from public.payments p where p.tenant_id=s.tenant_id and p.sale_id=s.id),0),0)),0) from public.sales s where s.tenant_id=t and s.customer_id=c;
$$;
create function private.customer_return_context(t uuid,c uuid,o uuid,r uuid) returns boolean language plpgsql stable security definer set search_path='' as $$
declare owner_access boolean:=private.has_role(t,array['owner']);
begin
 if not owner_access and (r is null or not private.operational_trip_access(t,r) or not exists(select 1 from public.inventory_trips where tenant_id=t and id=r and status='active') or not exists(select 1 from public.route_stops where tenant_id=t and trip_id=r and customer_id=c and active)) then raise exception 'Cliente fuera de tu reparto activo' using errcode='42501'; end if;
 if not (exists(select 1 from public.inventory_operations x where x.tenant_id=t and x.id=o and x.customer_id=c and (owner_access or (x.trip_id=r and x.actor_id=auth.uid())) and (x.kind='dispenser_return' or (x.kind='delivery' and exists(select 1 from jsonb_array_elements(x.items) i where coalesce((i->>'returned')::numeric,0)>0))))
 or exists(select 1 from private.trip_dispenser_return_commands x where x.tenant_id=t and x.id=o and x.request->>'customer'=c::text and (owner_access or (x.request->>'trip'=r::text and x.actor_id=auth.uid())))
 or exists(select 1 from public.dispenser_events x where x.tenant_id=t and x.id=o and x.old_value->>'customer_id'=c::text and x.old_value->>'ownership'='company' and x.new_value->>'location' in ('depot','truck') and x.new_value->>'customer_id' is null and (owner_access or (x.new_value->>'trip_id'=r::text and x.actor_id=auth.uid())))) then raise exception 'No encontramos una devolucion registrada para este cliente'; end if;
 return owner_access;
end $$;
create function public.return_deactivation_state(p_tenant uuid,p_customer uuid,p_operation uuid,p_trip uuid default null) returns jsonb language plpgsql stable security definer set search_path='' as $$
declare owner_access boolean; customer public.customers; debt numeric; empty boolean;
begin
 owner_access:=private.customer_return_context(p_tenant,p_customer,p_operation,p_trip);
 select * into customer from public.customers where tenant_id=p_tenant and id=p_customer;
 debt:=private.customer_remaining_debt(p_tenant,p_customer);
 empty:=not exists(select 1 from public.inventory_movements m join public.inventory_operations o on o.tenant_id=m.tenant_id and o.id=m.operation_id where m.tenant_id=p_tenant and o.customer_id=p_customer group by m.product_id having sum(m.customer_held)<>0)
 and not exists(select 1 from public.dispenser_assignments where tenant_id=p_tenant and customer_id=p_customer and status='active')
 and not exists(select 1 from public.dispensers where tenant_id=p_tenant and customer_id=p_customer and ownership='company' and not retired);
 return jsonb_build_object('eligible',coalesce(customer.active and customer.removed_at is null and empty and debt=0 and (owner_access or not customer.pending_recovery),false),'is_owner',owner_access,'customer',customer.name,'debt',debt);
end $$;
create function public.confirm_return_deactivation(p_tenant uuid,p_id uuid,p_customer uuid,p_operation uuid,p_trip uuid default null) returns jsonb language plpgsql security definer set search_path='' as $$
declare owner_access boolean; prior private.return_deactivation_commands; state jsonb; request_id uuid; result jsonb;
begin
 if p_id is null then raise exception 'Identificador invalido'; end if;
 owner_access:=private.customer_return_context(p_tenant,p_customer,p_operation,p_trip);
 perform 1 from public.tenants where id=p_tenant for update;
 select * into prior from private.return_deactivation_commands where tenant_id=p_tenant and id=p_id;
 if found then
  if prior.actor_id=auth.uid() and prior.customer_id=p_customer and prior.operation_id=p_operation and prior.trip_id is not distinct from p_trip then return prior.result; end if;
  raise exception 'Identificador utilizado con otros datos';
 end if;
 state:=public.return_deactivation_state(p_tenant,p_customer,p_operation,p_trip);
 if not coalesce((state->>'eligible')::boolean,false) then raise exception 'La ficha cambio: quedan productos, deuda o una baja ya solicitada. Actualiza antes de confirmar'; end if;
 select id into request_id from public.customer_deactivations where tenant_id=p_tenant and customer_id=p_customer and status='pending';
 if request_id is null then
  request_id:=p_id;
  insert into public.customer_deactivations(tenant_id,id,customer_id,requested_by,reason,require_zero_debt) values(p_tenant,request_id,p_customer,auth.uid(),'Devolvio todos los productos y no tiene deuda',true);
  update public.customers set pending_recovery=true where tenant_id=p_tenant and id=p_customer;
 else update public.customer_deactivations set require_zero_debt=true where tenant_id=p_tenant and id=request_id; end if;
 if owner_access then perform public.customer_review_deactivation(p_tenant,request_id,true,'Confirmada tras devolver todos los productos y saldar deuda');
 else
  insert into public.owner_notifications(tenant_id,recipient_id,kind,source_id,customer_id,trip_id) select p_tenant,user_id,'recovery_pending',request_id,p_customer,p_trip from public.tenant_members where tenant_id=p_tenant and role='owner' and active on conflict do nothing;
 end if;
 result:=jsonb_build_object('id',p_id,'status',case when owner_access then 'approved' else 'pending' end);
 insert into private.return_deactivation_commands values(p_tenant,p_id,auth.uid(),p_customer,p_operation,p_trip,result);
 return result;
end $$;
do $$ declare definition text; begin
 definition:=pg_get_functiondef('public.customer_review_deactivation(uuid,uuid,boolean,text)'::regprocedure);
 if position('if p_approve and (' in definition)=0 then raise exception 'Contrato de aprobacion inesperado'; end if;
 definition:=replace(definition,'if p_approve and (','if p_approve and r.require_zero_debt and private.customer_remaining_debt(p_tenant,r.customer_id)>0 then raise exception ''Esta baja necesita que el cliente no tenga deuda pendiente''; end if; if p_approve and (');
 execute definition;
 definition:=pg_get_functiondef('public.owner_customer_service_state(uuid,uuid)'::regprocedure);
 definition:=replace(definition,'''can_approve'',coalesce(request.status=''pending'' and held=0 and equipment=0 and assignments=0,false)', '''debt'',private.customer_remaining_debt(p_tenant,p_customer),''requires_zero_debt'',coalesce(request.require_zero_debt,false),''can_approve'',coalesce(request.status=''pending'' and held=0 and equipment=0 and assignments=0 and (not request.require_zero_debt or private.customer_remaining_debt(p_tenant,p_customer)=0),false)');
 execute definition;
end $$;
revoke all on function private.customer_remaining_debt(uuid,uuid),private.customer_return_context(uuid,uuid,uuid,uuid),public.return_deactivation_state(uuid,uuid,uuid,uuid),public.confirm_return_deactivation(uuid,uuid,uuid,uuid,uuid) from public,anon,authenticated;
grant execute on function public.return_deactivation_state(uuid,uuid,uuid,uuid),public.confirm_return_deactivation(uuid,uuid,uuid,uuid,uuid) to authenticated;
notify pgrst,'reload schema';
commit;
