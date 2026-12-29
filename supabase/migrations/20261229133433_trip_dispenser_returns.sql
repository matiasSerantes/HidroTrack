begin;
create table private.trip_dispenser_return_commands(
 tenant_id uuid not null references public.tenants(id),id uuid not null,
 actor_id uuid not null references auth.users(id),request jsonb not null,result jsonb not null,
 created_at timestamptz not null default now(),primary key(tenant_id,id)
);
alter table private.trip_dispenser_return_commands enable row level security;
revoke all on private.trip_dispenser_return_commands from public,anon,authenticated;

create function public.assistant_dispenser_returns(p_tenant uuid,p_trip uuid,p_customer uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare result jsonb;
begin
 if not private.operational_trip_access(p_tenant,p_trip) or not exists(select 1 from public.inventory_trips where tenant_id=p_tenant and id=p_trip and status='active') then raise exception 'Reparto no aceptado o no activo' using errcode='42501'; end if;
 if not exists(select 1 from public.route_stops where tenant_id=p_tenant and trip_id=p_trip and customer_id=p_customer and active) then raise exception 'Cliente fuera del reparto' using errcode='42501'; end if;
 select jsonb_build_object('version',s.version,'models',coalesce((select jsonb_agg(jsonb_build_object('id',a.id,'product_id',a.product_id,'name',p.name,'mode',a.mode) order by p.name,a.id) from public.dispenser_assignments a join public.products p on p.tenant_id=a.tenant_id and p.id=a.product_id where a.tenant_id=p_tenant and a.customer_id=p_customer and a.status='active'),'[]'::jsonb),
 'equipment',coalesce((select jsonb_agg(jsonb_build_object('id',a.id,'name',a.name,'serial',a.serial) order by a.name,a.id) from public.dispensers a where a.tenant_id=p_tenant and a.customer_id=p_customer and a.location='customer' and a.ownership='company' and not a.retired),'[]'::jsonb)) into result from public.route_stops s where s.tenant_id=p_tenant and s.trip_id=p_trip and s.customer_id=p_customer and s.active;
 return result;
end $$;

create function public.assistant_return_dispensers(p_tenant uuid,p_id uuid,p_trip uuid,p_customer uuid,p_version integer,p_assignments uuid[],p_equipment uuid[],p_note text default '') returns jsonb
language plpgsql security definer set search_path='' as $$
declare prior private.trip_dispenser_return_commands; request jsonb; result jsonb; item record; old_asset public.dispensers; new_asset public.dispensers; stop public.route_stops; today date:=(now() at time zone 'America/Argentina/Buenos_Aires')::date; payload jsonb;
begin
 if not private.operational_trip_access(p_tenant,p_trip) then raise exception 'Reparto no aceptado o acceso finalizado' using errcode='42501'; end if;
 if p_id is null or p_version is null or p_note is null or length(p_note)>400 or p_assignments is null or p_equipment is null or cardinality(p_assignments)+cardinality(p_equipment) not between 1 and 1000
 or exists(select 1 from unnest(p_assignments||p_equipment) x group by x having x is null or count(*)>1) then raise exception 'Devolucion invalida'; end if;
 request:=jsonb_build_object('trip',p_trip,'customer',p_customer,'version',p_version,'assignments',(select coalesce(jsonb_agg(x order by x),'[]'::jsonb) from unnest(p_assignments) x),'equipment',(select coalesce(jsonb_agg(x order by x),'[]'::jsonb) from unnest(p_equipment) x),'note',p_note);
 perform 1 from public.tenants where id=p_tenant for update;
 select * into prior from private.trip_dispenser_return_commands where tenant_id=p_tenant and id=p_id;
 if found then
  if prior.actor_id=auth.uid() and prior.request=request then return prior.result; end if;
  raise exception 'ID reutilizado con otros datos';
 end if;
 if not exists(select 1 from public.inventory_trips where tenant_id=p_tenant and id=p_trip and status='active') then raise exception 'El reparto ya no esta activo'; end if;
 select * into stop from public.route_stops where tenant_id=p_tenant and trip_id=p_trip and customer_id=p_customer and active for update;
 if not found or stop.version<>p_version then raise exception 'La planilla cambio. Actualiza antes de retirar dispenser'; end if;
 if exists(select 1 from public.inventory_operations where tenant_id=p_tenant and id=p_id) then raise exception 'ID de operacion ya utilizado'; end if;
 if (select count(*) from public.dispenser_assignments where tenant_id=p_tenant and id=any(p_assignments) and customer_id=p_customer and status='active' and greatest(occurred_on,coalesce(last_exchange_on,occurred_on))<=today)<>cardinality(p_assignments)
 or (select count(*) from public.dispensers where tenant_id=p_tenant and id=any(p_equipment) and customer_id=p_customer and location='customer' and ownership='company' and not retired)<>cardinality(p_equipment) then raise exception 'Dispenser no asignado al cliente o ya devuelto. Actualiza la planilla'; end if;
 for item in select a.product_id,count(*) quantity from public.dispenser_assignments a where a.tenant_id=p_tenant and a.id=any(p_assignments) group by a.product_id loop
  if (select coalesce(sum(m.customer_held),0) from public.inventory_movements m join public.inventory_operations o on o.tenant_id=m.tenant_id and o.id=m.operation_id where m.tenant_id=p_tenant and m.product_id=item.product_id and o.customer_id=p_customer)<item.quantity then raise exception 'El saldo de dispenser no coincide. Revisa la planilla con el jefe'; end if;
 end loop;
 if cardinality(p_assignments)>0 then
  select jsonb_agg(jsonb_build_object('product_id',a.product_id,'quantity',a.quantity,'assignment_ids',a.ids)) into payload from (select product_id,count(*) quantity,jsonb_agg(id order by id) ids from public.dispenser_assignments where tenant_id=p_tenant and id=any(p_assignments) group by product_id) a;
  insert into public.inventory_operations(tenant_id,id,kind,trip_id,customer_id,actor_id,items,note,occurred_on,source) values(p_tenant,p_id,'dispenser_return',p_trip,p_customer,auth.uid(),payload,p_note,today,'customer_held');
  insert into public.inventory_movements(tenant_id,operation_id,product_id,truck_ready,customer_held,unit_price) select p_tenant,p_id,a.product_id,count(*),-count(*),p.price from public.dispenser_assignments a join public.products p on p.tenant_id=a.tenant_id and p.id=a.product_id where a.tenant_id=p_tenant and a.id=any(p_assignments) group by a.product_id,p.price;
  update public.dispenser_assignments set status='returned',closed_on=today,last_operation=p_id where tenant_id=p_tenant and id=any(p_assignments);
 end if;
 for old_asset in select * from public.dispensers where tenant_id=p_tenant and id=any(p_equipment) order by id for update loop
  update public.dispensers set location='truck',trip_id=p_trip,customer_id=null,mode=null,monthly=0,updated_at=now() where tenant_id=p_tenant and id=old_asset.id returning * into new_asset;
  insert into public.dispenser_events(tenant_id,id,dispenser_id,actor_id,old_value,new_value,occurred_on) values(p_tenant,gen_random_uuid(),old_asset.id,auth.uid(),to_jsonb(old_asset),to_jsonb(new_asset),today);
 end loop;
 update public.route_stops set version=version+1,updated_at=now() where tenant_id=p_tenant and trip_id=p_trip and customer_id=p_customer returning version into p_version;
 result:=jsonb_build_object('id',p_id,'version',p_version,'quantity',cardinality(p_assignments)+cardinality(p_equipment));
 insert into private.trip_dispenser_return_commands(tenant_id,id,actor_id,request,result) values(p_tenant,p_id,auth.uid(),request,result);
 return result;
end $$;

create function public.owner_customer_removal_status(p_tenant uuid,p_customer uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare trips jsonb; held jsonb; equipment bigint; recovery boolean;
begin
 if not private.has_role(p_tenant,array['owner']) then raise exception 'Solo el jefe' using errcode='42501'; end if;
 if not exists(select 1 from public.customers where tenant_id=p_tenant and id=p_customer) then raise exception 'Cliente no encontrado'; end if;
 select coalesce(jsonb_agg(jsonb_build_object('name',t.name,'status',t.status,'date',t.service_date) order by t.service_date,t.name),'[]'::jsonb) into trips from public.route_stops s join public.inventory_trips t on t.tenant_id=s.tenant_id and t.id=s.trip_id where s.tenant_id=p_tenant and s.customer_id=p_customer and s.active and t.status in ('active','submitted');
 select coalesce(jsonb_agg(to_jsonb(x)),'[]'::jsonb) into held from (select p.name,sum(m.customer_held) quantity from public.inventory_movements m join public.inventory_operations o on o.tenant_id=m.tenant_id and o.id=m.operation_id join public.products p on p.tenant_id=m.tenant_id and p.id=m.product_id where m.tenant_id=p_tenant and o.customer_id=p_customer group by p.id,p.name having sum(m.customer_held)>0) x;
 select (select count(*) from public.dispenser_assignments where tenant_id=p_tenant and customer_id=p_customer and status='active')+(select count(*) from public.dispensers where tenant_id=p_tenant and customer_id=p_customer and ownership='company' and not retired) into equipment;
 select exists(select 1 from public.customers c where c.tenant_id=p_tenant and c.id=p_customer and c.pending_recovery and exists(select 1 from public.customer_deactivations d where d.tenant_id=c.tenant_id and d.customer_id=c.id and d.status='pending')) into recovery;
 return jsonb_build_object('can_remove',jsonb_array_length(trips)=0 and jsonb_array_length(held)=0 and equipment=0 and not recovery,'trips',trips,'held',held,'equipment',equipment,'pending_recovery',recovery);
end $$;
revoke all on function public.assistant_dispenser_returns(uuid,uuid,uuid),public.assistant_return_dispensers(uuid,uuid,uuid,uuid,integer,uuid[],uuid[],text),public.owner_customer_removal_status(uuid,uuid) from public,anon,authenticated;
grant execute on function public.assistant_dispenser_returns(uuid,uuid,uuid),public.assistant_return_dispensers(uuid,uuid,uuid,uuid,integer,uuid[],uuid[],text),public.owner_customer_removal_status(uuid,uuid) to authenticated;
-- A serialized return from the customer must appear as returned in the receipt.
do $$ declare definition text; begin
 definition:=pg_get_functiondef('private.trip_equipment_close_detail(uuid,uuid)'::regprocedure);
 if position('when e.new_value->>''location''=''truck'' and e.new_value->>''trip_id''=r::text then ''loaded''' in definition)=0 then raise exception 'Contrato de cierre de equipos inesperado'; end if;
 definition:=replace(definition,'when e.new_value->>''location''=''truck'' and e.new_value->>''trip_id''=r::text then ''loaded''','when e.new_value->>''location''=''truck'' and e.old_value->>''location''=''customer'' then ''returned'' when e.new_value->>''location''=''truck'' and e.new_value->>''trip_id''=r::text then ''loaded''');
 execute definition;
end $$;
notify pgrst,'reload schema';
commit;
