begin;
create table private.customer_service_commands(tenant_id uuid not null references public.tenants(id),id uuid not null,customer_id uuid not null,expected_request uuid,actor_id uuid not null references auth.users(id),created_at timestamptz not null default now(),primary key(tenant_id,id));
alter table private.customer_service_commands enable row level security;
revoke all on private.customer_service_commands from public,anon,authenticated;
create function public.owner_customer_service_state(p_tenant uuid,p_customer uuid) returns jsonb language plpgsql stable security definer set search_path='' as $$
declare customer public.customers;request public.customer_deactivations;held bigint;equipment bigint;assignments bigint;
begin
 if not private.has_role(p_tenant,array['owner']) then raise exception 'Solo el jefe puede consultar el estado de servicio' using errcode='42501';end if;
 select * into customer from public.customers where tenant_id=p_tenant and id=p_customer and removed_at is null;
 if not found then raise exception 'Cliente no disponible';end if;
 select * into request from public.customer_deactivations where tenant_id=p_tenant and customer_id=p_customer order by (status='pending') desc,created_at desc,id desc limit 1;
 select coalesce(sum(quantity),0) into held from public.inventory_customer_containers where tenant_id=p_tenant and customer_id=p_customer;
 select count(*) into equipment from public.dispensers where tenant_id=p_tenant and customer_id=p_customer and ownership='company' and not retired;
 select count(*) into assignments from public.dispenser_assignments where tenant_id=p_tenant and customer_id=p_customer and status='active';
 return jsonb_build_object('active',customer.active,'pending_recovery',customer.pending_recovery,'held',held,'equipment',equipment,'assignments',assignments,
 'can_approve',coalesce(request.status='pending' and held=0 and equipment=0 and assignments=0,false),
 'request',case when request.id is not null then jsonb_build_object('id',request.id,'status',request.status,'reason',request.reason,'created_at',request.created_at,'decided_at',request.decided_at,'decision_note',request.decision_note) end);
end $$;
create function public.owner_recovery_inbox(p_tenant uuid,p_offset integer default 0) returns jsonb language plpgsql stable security definer set search_path='' as $$
begin
 if not private.has_role(p_tenant,array['owner']) then raise exception 'Solo el jefe puede consultar recuperaciones' using errcode='42501';end if;
 if p_offset is null or p_offset<0 then raise exception 'Pagina invalida';end if;
 return jsonb_build_object('count',(select count(*) from public.customer_deactivations where tenant_id=p_tenant and status='pending'),
 'items',coalesce((select jsonb_agg(to_jsonb(v) order by v.created_at,v.id) from (select r.id,r.customer_id,c.name,c.address,r.reason,r.created_at from public.customer_deactivations r join public.customers c on c.tenant_id=r.tenant_id and c.id=r.customer_id where r.tenant_id=p_tenant and r.status='pending' and c.removed_at is null order by r.created_at,r.id limit 20 offset p_offset) v),'[]'::jsonb));
end $$;
create function public.owner_reactivate_customer(p_tenant uuid,p_id uuid,p_customer uuid,p_expected_request uuid) returns uuid language plpgsql security definer set search_path='' as $$
declare prior private.customer_service_commands;customer public.customers;last_request uuid;
begin
 if not private.has_role(p_tenant,array['owner']) then raise exception 'Solo el jefe puede rehabilitar clientes' using errcode='42501';end if;
 if p_id is null then raise exception 'ID invalido';end if;
 perform 1 from public.tenants where id=p_tenant for update;
 select * into prior from private.customer_service_commands where tenant_id=p_tenant and id=p_id;
 if found then
  if prior.actor_id=auth.uid() and prior.customer_id=p_customer and prior.expected_request is not distinct from p_expected_request then return p_customer;end if;
  raise exception 'ID de rehabilitacion ya utilizado';
 end if;
 select * into customer from public.customers where tenant_id=p_tenant and id=p_customer for update;
 if not found or customer.removed_at is not null then raise exception 'Cliente eliminado: recuperar desde la papelera de administracion';end if;
 select id into last_request from public.customer_deactivations where tenant_id=p_tenant and customer_id=p_customer order by (status='pending') desc,created_at desc,id desc limit 1;
 if customer.pending_recovery or last_request is distinct from p_expected_request then raise exception 'El estado cambio: revisa la solicitud de baja';end if;
 update public.customers set active=true where tenant_id=p_tenant and id=p_customer;
 insert into private.customer_service_commands(tenant_id,id,customer_id,expected_request,actor_id) values(p_tenant,p_id,p_customer,p_expected_request,auth.uid());
 return p_customer;
end $$;
create function public.assistant_request_customer_deactivation(p_tenant uuid,p_id uuid,p_trip uuid,p_customer uuid,p_version integer,p_reason text) returns jsonb language plpgsql security definer set search_path='' as $$
declare previous public.customer_deactivations;stop public.route_stops;
begin
 if not private.operational_trip_access(p_tenant,p_trip) or not exists(select 1 from public.inventory_trips where tenant_id=p_tenant and id=p_trip and status='active') then raise exception 'Reparto no accesible' using errcode='42501';end if;
 if p_id is null or p_reason is null or length(trim(p_reason)) not between 1 and 400 then raise exception 'Indica el motivo de la futura baja';end if;
 perform 1 from public.tenants where id=p_tenant for update;
 select * into previous from public.customer_deactivations where tenant_id=p_tenant and id=p_id;
 if found then
  if previous.customer_id=p_customer and previous.requested_by=auth.uid() and previous.reason=p_reason then return jsonb_build_object('id',p_id,'pending_recovery',true);end if;
  raise exception 'ID de solicitud ya utilizado';
 end if;
 select * into stop from public.route_stops where tenant_id=p_tenant and trip_id=p_trip and customer_id=p_customer and active for update;
 if not found or stop.version is distinct from p_version then raise exception 'La parada cambio: actualiza la planilla';end if;
 if not exists(select 1 from public.customers where tenant_id=p_tenant and id=p_customer and active and not pending_recovery and removed_at is null) then raise exception 'Cliente inactivo o con baja pendiente';end if;
 insert into public.customer_deactivations(tenant_id,id,customer_id,requested_by,reason) values(p_tenant,p_id,p_customer,auth.uid(),p_reason);
 update public.customers set pending_recovery=true where tenant_id=p_tenant and id=p_customer;
 insert into public.owner_notifications(tenant_id,recipient_id,kind,source_id,customer_id,trip_id) select p_tenant,user_id,'recovery_pending',p_id,p_customer,p_trip from public.tenant_members where tenant_id=p_tenant and role='owner' and active;
 return jsonb_build_object('id',p_id,'pending_recovery',true);
end $$;
revoke all on function public.owner_customer_service_state(uuid,uuid),public.owner_recovery_inbox(uuid,integer),public.owner_reactivate_customer(uuid,uuid,uuid,uuid),public.assistant_request_customer_deactivation(uuid,uuid,uuid,uuid,integer,text) from public,anon,authenticated;
grant execute on function public.owner_customer_service_state(uuid,uuid),public.owner_recovery_inbox(uuid,integer),public.owner_reactivate_customer(uuid,uuid,uuid,uuid),public.assistant_request_customer_deactivation(uuid,uuid,uuid,uuid,integer,text) to authenticated;
notify pgrst,'reload schema';
commit;
