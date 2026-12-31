begin;
create table private.trip_close_push_config(id boolean primary key default true check(id),enabled boolean not null default false);
insert into private.trip_close_push_config values(true,false);
create table private.trip_close_push_jobs(
 id uuid primary key default gen_random_uuid(),subscription_id uuid not null references private.web_push_subscriptions(id) on delete cascade,
 tenant_id uuid not null references public.tenants(id),trip_id uuid not null,user_id uuid not null references auth.users(id),slot timestamptz not null,
 state text not null default 'pending' check(state in ('pending','sent','cancelled')),attempts integer not null default 0,
 lease_until timestamptz,claim_token uuid,created_at timestamptz not null default now(),finished_at timestamptz,
 foreign key(tenant_id,trip_id) references public.inventory_trips(tenant_id,id),unique(subscription_id,tenant_id,trip_id,user_id,slot)
);
create index trip_close_push_pending on private.trip_close_push_jobs(slot,id) where state='pending';
alter table private.trip_close_push_config enable row level security;
alter table private.trip_close_push_jobs enable row level security;
revoke all on private.trip_close_push_config,private.trip_close_push_jobs from public,anon,authenticated;

create function private.trip_close_slot(service_day date,at_time timestamptz) returns timestamptz language sql immutable set search_path='' as $$
 select case when (at_time at time zone 'America/Argentina/Buenos_Aires')::date=service_day and extract(hour from at_time at time zone 'America/Argentina/Buenos_Aires')=23
 or (at_time at time zone 'America/Argentina/Buenos_Aires')::date>service_day and extract(hour from at_time at time zone 'America/Argentina/Buenos_Aires') in (8,12,16,20)
 then date_trunc('hour',at_time at time zone 'America/Argentina/Buenos_Aires') at time zone 'America/Argentina/Buenos_Aires' end;
$$;
create function private.trip_close_push_eligible(t uuid,r uuid,u uuid,s timestamptz,at_time timestamptz) returns boolean language sql stable security definer set search_path='' as $$
 select exists(select 1 from public.inventory_trips x join public.tenant_members m on m.tenant_id=x.tenant_id and m.user_id=u and m.active
 join public.licenses l on l.tenant_id=x.tenant_id and l.status='active' and (l.kind='permanent' or l.expires_at>at_time)
 join auth.users a on a.id=u and a.deleted_at is null and (a.banned_until is null or a.banned_until<=at_time)
 where x.tenant_id=t and x.id=r and x.status in ('active','submitted') and x.removed_at is null
 and (m.role='owner' or (m.role='driver' and x.driver_id=u and x.status='active' and exists(select 1 from public.trip_invitations i where i.tenant_id=t and i.trip_id=r and i.driver_id=u and i.state='accepted')))
 and s=private.trip_close_slot(coalesce(x.service_date,(x.started_at at time zone 'America/Argentina/Buenos_Aires')::date),at_time)
 and exists(select 1 from private.web_push_config w cross join private.trip_close_push_config c where w.enabled and c.enabled));
$$;
create function public.push_claim_trip_close_notifications(p_limit integer default 20,p_now timestamptz default now()) returns jsonb language plpgsql security definer set search_path='' as $$
declare result jsonb;
begin
 if p_limit is null or p_limit not between 1 and 50 or p_now is null then raise exception 'Lote invalido'; end if;
 insert into private.trip_close_push_jobs(subscription_id,tenant_id,trip_id,user_id,slot)
 select s.id,t.tenant_id,t.id,m.user_id,private.trip_close_slot(coalesce(t.service_date,(t.started_at at time zone 'America/Argentina/Buenos_Aires')::date),p_now)
 from public.inventory_trips t join public.tenant_members m on m.tenant_id=t.tenant_id and m.active join private.web_push_subscriptions s on s.user_id=m.user_id and s.active
 where t.status in ('active','submitted') and private.trip_close_push_eligible(t.tenant_id,t.id,m.user_id,private.trip_close_slot(coalesce(t.service_date,(t.started_at at time zone 'America/Argentina/Buenos_Aires')::date),p_now),p_now)
 and not exists(select 1 from private.trip_close_push_jobs j where j.subscription_id=s.id and j.tenant_id=t.tenant_id and j.trip_id=t.id and j.user_id=m.user_id and j.slot=private.trip_close_slot(coalesce(t.service_date,(t.started_at at time zone 'America/Argentina/Buenos_Aires')::date),p_now))
 order by t.service_date,t.id,s.id limit 500 on conflict do nothing;
 with candidates as (
 select j.id from private.trip_close_push_jobs j join private.web_push_subscriptions s on s.id=j.subscription_id and s.user_id=j.user_id and s.active
 where j.state='pending' and j.attempts<3 and (j.lease_until is null or j.lease_until<=p_now)
 and private.trip_close_push_eligible(j.tenant_id,j.trip_id,j.user_id,j.slot,p_now)
 order by j.slot,j.id for update of j skip locked limit p_limit
 ), claimed as (update private.trip_close_push_jobs j set attempts=attempts+1,lease_until=p_now+interval '2 minutes',claim_token=gen_random_uuid() from candidates c where j.id=c.id returning j.*)
 select coalesce(jsonb_agg(jsonb_build_object('id',j.id,'claim_token',j.claim_token,'tenant_id',j.tenant_id,'trip_id',j.trip_id,'user_id',j.user_id,'slot',j.slot,'expires_at',j.slot+interval '1 hour','endpoint',s.endpoint,'keys',jsonb_build_object('p256dh',s.p256dh,'auth',s.auth_key))),'[]'::jsonb) into result from claimed j join private.web_push_subscriptions s on s.id=j.subscription_id;
 return result;
end $$;
create function public.push_trip_close_job_still_valid(p_id uuid,p_claim uuid,p_now timestamptz default now()) returns boolean language sql stable security definer set search_path='' as $$
 select exists(select 1 from private.trip_close_push_jobs j join private.web_push_subscriptions s on s.id=j.subscription_id and s.user_id=j.user_id and s.active where j.id=p_id and j.claim_token=p_claim and j.state='pending' and j.lease_until>p_now and private.trip_close_push_eligible(j.tenant_id,j.trip_id,j.user_id,j.slot,p_now));
$$;
create function public.push_finish_trip_close_job(p_id uuid,p_claim uuid,p_result text) returns void language plpgsql security definer set search_path='' as $$
declare sub uuid;
begin
 if p_result is null or p_result not in ('sent','gone','cancelled','retry') then raise exception 'Resultado invalido'; end if;
 update private.trip_close_push_jobs set state=case when p_result='sent' then 'sent' when p_result in ('gone','cancelled') then 'cancelled' else 'pending' end,finished_at=case when p_result='retry' then null else now() end where id=p_id and claim_token=p_claim and state='pending' returning subscription_id into sub;
 if p_result='gone' and sub is not null then update private.web_push_subscriptions set active=false where id=sub; end if;
end $$;
create function private.dispatch_trip_close_reminders() returns bigint language plpgsql security definer set search_path='' as $$
declare secret text; request_id bigint;
begin
 if extract(hour from now() at time zone 'America/Argentina/Buenos_Aires') not in (8,12,16,20,23) or not exists(select 1 from private.trip_close_push_config where enabled) then return null; end if;
 delete from private.trip_close_push_jobs where id in(select id from private.trip_close_push_jobs where slot<now()-interval '7 days' order by slot limit 500);
 if not exists(select 1 from public.inventory_trips t join public.tenant_members m on m.tenant_id=t.tenant_id and m.active join private.web_push_subscriptions s on s.user_id=m.user_id and s.active where t.status in ('active','submitted') and private.trip_close_push_eligible(t.tenant_id,t.id,m.user_id,private.trip_close_slot(coalesce(t.service_date,(t.started_at at time zone 'America/Argentina/Buenos_Aires')::date),now()),now()) and not exists(select 1 from private.trip_close_push_jobs j where j.subscription_id=s.id and j.tenant_id=t.tenant_id and j.trip_id=t.id and j.user_id=m.user_id and j.slot=private.trip_close_slot(coalesce(t.service_date,(t.started_at at time zone 'America/Argentina/Buenos_Aires')::date),now()) and (j.state<>'pending' or j.attempts>=3 or j.lease_until>now()))) then return null; end if;
 select decrypted_secret into secret from vault.decrypted_secrets where name='hidrotrack_visit_push_cron' limit 1;
 if secret is null then return null; end if;
 select net.http_post(url:='https://tuqdutglubkmuxumjqyv.supabase.co/functions/v1/trip-close-reminders',headers:=jsonb_build_object('Content-Type','application/json','Authorization','Bearer '||secret),body:='{}'::jsonb,timeout_milliseconds:=30000) into request_id;
 return request_id;
end $$;
revoke all on function private.trip_close_slot(date,timestamptz),private.trip_close_push_eligible(uuid,uuid,uuid,timestamptz,timestamptz),private.dispatch_trip_close_reminders(),public.push_claim_trip_close_notifications(integer,timestamptz),public.push_trip_close_job_still_valid(uuid,uuid,timestamptz),public.push_finish_trip_close_job(uuid,uuid,text) from public,anon,authenticated;
grant execute on function public.push_claim_trip_close_notifications(integer,timestamptz),public.push_trip_close_job_still_valid(uuid,uuid,timestamptz),public.push_finish_trip_close_job(uuid,uuid,text) to service_role;
do $$ begin if to_regnamespace('cron') is not null then perform cron.schedule('hidrotrack-trip-close-reminders','* * * * *','select private.dispatch_trip_close_reminders();'); end if; end $$;
notify pgrst,'reload schema';
commit;
