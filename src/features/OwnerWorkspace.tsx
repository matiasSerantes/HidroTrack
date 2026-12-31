import {OwnerPlanUsage} from './OwnerPlanUsage';
import './OwnerPlanUsage.css';
import {CustomerContactFields,readContactPatch} from './CustomerContactFields';
import {OwnerFleet} from './OwnerFleet';
import {readCustomerSince} from '../domain/customerSince';
import {stockToday} from './OwnerStockIncident';
import {readPlanningLink} from '../domain/visitPlanning';
import {NextDayPlanning} from './NextDayPlanning';
import {signOutWithPushCleanup} from '../lib/pushSession';
import { matchesCustomer, matchesCustomerStreet } from '../domain/customerSearch';
import { currency } from '../domain/demo';
import { useCustomerBalances } from './useCustomerBalances';
import { AssistantWorkspace } from './AssistantWorkspace';
import { OwnerAssistants } from './OwnerAssistants';
import { OwnerPromotions } from './OwnerPromotions';
import { CustomerLocationPicker, readCustomerLocation } from './CustomerLocationPicker';
import { useEffect, useState, type FormEvent } from 'react';
import type { SupabaseClient } from '@supabase/supabase-js';
import { Plus, RefreshCw, FileText } from 'lucide-react';
import './OwnerWorkspace.css';
import { OwnerStock } from './OwnerStock';
import { OwnerCustomerSheet } from './OwnerCustomerSheet';
import { OwnerOverview, OwnerShell, ownerViewTitle, type OwnerView } from './OwnerShell';

type Membership = { tenant_id: string; role: string };
type Customer = {phone2?:string;phone3?:string;phone2_name?:string;phone3_name?:string;phone4?:string;phone5?:string;phone6?:string;phone4_name?:string;phone5_name?:string;phone6_name?:string;delivery_notes?:string;active?:boolean;pending_recovery?:boolean;latitude?:number|null;longitude?:number|null;created_at?:string;customer_since?:string|null; id: string; name: string; address: string; phone: string };
type License = { kind: string; status: string; expires_at: string | null };
type Workspace = { ownerName: string; tenantName: string; license: License; customers: Customer[] };

export function OwnerWorkspace({ client, userId }: { client: SupabaseClient; userId: string }) {
  const [memberships, setMemberships] = useState<Membership[] | null>(null);
  const [tenantId, setTenantId] = useState('');
  const [workspace, setWorkspace] = useState<Workspace | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [busy, setBusy] = useState(false);
  const [showForm, setShowForm] = useState(false);
  const [editing,setEditing]=useState<Customer|null>(null);
  const [selectedCustomer,setSelectedCustomer]=useState<Customer|null>(null);
  const [search, setSearch] = useState('');
  const [customerStatus,setCustomerStatus]=useState('active');
  const [streetSearch,setStreetSearch]=useState('');
  const [stockLocked,setStockLocked]=useState(false);
  const [locationBusy,setLocationBusy]=useState(false);
  const [planningRevision,setPlanningRevision]=useState(0);
  const [planningDate,setPlanningDate]=useState<string|undefined>(()=>readPlanningLink(window.location.search).date);
  const [view,setView] = useState<OwnerView>(()=>new URLSearchParams(window.location.search).get('recordatorio')==='1'||readPlanningLink(window.location.search).date?'trips':'overview');
  const {balances,failed:balancesFailed,refreshBalances}=useCustomerBalances(client,tenantId,(view==='overview'||(view==='customers'&&!selectedCustomer))&&!busy&&!stockLocked);
  const visibleCustomers=workspace?.customers.filter(c=>(customerStatus==='inactive'?c.active===false:c.active!==false)&&matchesCustomer(c,search)&&matchesCustomerStreet(c,streetSearch))||[];
  useEffect(() => {
    let active = true;
    setMemberships(null); setError('');
    void (async () => {
      try {
        const result = await client.from('tenant_members').select('tenant_id, role').eq('user_id', userId).eq('active', true);
        if (result.error) throw result.error;
        if (!active) return;
        const items = (result.data ?? []) as Membership[];
        setMemberships(items);
        setTenantId(items.find(item=>item.role==='owner'&&item.tenant_id===readPlanningLink(window.location.search).tenant)?.tenant_id??items.find(item => item.role === 'owner')?.tenant_id ?? '');
      } catch { if (active) setError('No pudimos consultar tu acceso. Revisá la conexión e intentá nuevamente.'); }
    })();
    return () => { active = false; };
  }, [client, userId, refresh]);
  useEffect(() => {
    let active = true;
    setWorkspace(null); setShowForm(false); setEditing(null);setSelectedCustomer(null); setNotice(''); setSearch('');setStreetSearch('');setCustomerStatus('active');
    if (!tenantId) return;
    void (async () => {
      try {
        const licenseResult = await client.from('licenses').select('kind, status, expires_at').eq('tenant_id', tenantId).maybeSingle();
        if (licenseResult.error) throw licenseResult.error;
        const license = licenseResult.data as License | null;
        if (!license) throw new Error('Tu reparto todavía no tiene una licencia configurada. Contactá al administrador.');
        if (license.status !== 'active') throw new Error('La licencia de tu reparto está suspendida. Contactá al administrador.');
        if (license.kind === 'monthly' && (!license.expires_at || Date.parse(license.expires_at) <= Date.now())) throw new Error('La licencia de tu reparto venció. Contactá al administrador.');
        async function loadCustomers(){
          const rows:Customer[]=[];
          for(let offset=0;;offset+=500){
            const result=await client.from('customers').select('id, name, address, phone, phone2, phone3, phone2_name, phone3_name, phone4, phone5, phone6, phone4_name, phone5_name, phone6_name, delivery_notes, latitude, longitude, created_at, customer_since, active, pending_recovery').eq('tenant_id',tenantId).is('removed_at',null).order('name').order('id').range(offset,offset+499);
            if(result.error||!Array.isArray(result.data))throw new Error('No pudimos consultar todos los clientes.');
            rows.push(...result.data);if(result.data.length<500)return {data:rows,error:null};
          }
        }
        const [tenantResult, customersResult, profileResult] = await Promise.all([
          client.from('tenants').select('name').eq('id', tenantId).single(),
          loadCustomers(),
          client.from('user_profiles').select('full_name').eq('user_id',userId).maybeSingle(),
        ]);
        if (tenantResult.error || customersResult.error || profileResult.error) throw new Error('No pudimos consultar los datos del reparto. Revisá la conexión y tu acceso.');
        if (active) setWorkspace({ ownerName: profileResult.data?.full_name || 'Repartidor jefe', tenantName: tenantResult.data.name, license, customers: customersResult.data ?? [] });
      } catch (err) { if (active) setError(err instanceof Error ? err.message : 'No pudimos cargar tu reparto. Intentá nuevamente.'); }
    })();
    return () => { active = false; };
  }, [client, tenantId, memberships]);
  async function createCustomer(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!workspace || busy || stockLocked) return;
    const form = event.currentTarget;
    const data = new FormData(form);
    const name = String(data.get('name') ?? '').trim(), address = String(data.get('address') ?? '').trim(), phone = String(data.get('phone') ?? '').trim();
    if (!name || !address) { setNotice('Completá nombre y dirección.'); return; }
    let customerSince:string|null;
    try{customerSince=readCustomerSince(String(data.get('customer_since')??''),stockToday());}catch(err){setNotice((err as Error).message);return;}
    setBusy(true); setNotice('');
    try {
      const point=readCustomerLocation(data);
      const values={name,address,phone,...readContactPatch(data,editing||undefined),customer_since:customerSince,...(point?{latitude:point.lat,longitude:point.lng}:editing?.latitude!=null?{latitude:null,longitude:null}:{})};
      const request=editing?client.from('customers').update(values).eq('tenant_id',tenantId).eq('id',editing.id):client.from('customers').insert({tenant_id:tenantId,...values});
      const result=await request.select('id, name, address, phone, phone2, phone3, phone2_name, phone3_name, phone4, phone5, phone6, phone4_name, phone5_name, phone6_name, delivery_notes, latitude, longitude, created_at, customer_since, active, pending_recovery').single();
      if (result.error) throw result.error;
      setWorkspace(current => current ? { ...current, customers: [...current.customers.filter(c=>c.id!==result.data.id), result.data].sort((a, b) => a.name.localeCompare(b.name, 'es')) } : null);
      setShowForm(false);setEditing(null);setSelectedCustomer(null); setNotice('Cliente guardado en tu reparto.');
    } catch (err) { const message=(err as {message?:string}).message||'';setNotice(message.startsWith('Cupo del plan alcanzado:')?message:'No se pudo guardar el cliente. Revisá la conexión y tu licencia. Si perdiste la conexión, actualizá la lista antes de reintentar.'); }
    finally { setBusy(false); }
  }
  async function archive(customer: Customer) {
    if (busy || stockLocked || !confirm(`¿Eliminar a ${customer.name} y retirarlo de los clientes activos? Irá a la papelera de superadministración durante 10 días. Los movimientos contables se conservan.`)) return;
    setBusy(true); setNotice('');
    try {
      const result = await client.rpc('owner_remove_customer',{p_tenant:tenantId,p_customer:customer.id});
      if (result.error) throw result.error;
      setWorkspace(current => current ? { ...current, customers: current.customers.filter(item => item.id !== customer.id) } : null);
      setSelectedCustomer(null);setEditing(null);setShowForm(false);setNotice('Cliente eliminado de tu lista. Su historial se conserva.');
    } catch(err) { setNotice((err as {message?:string}).message || 'No se pudo eliminar. Revisá la conexión y volvé a intentar.'); }
    finally { setBusy(false); }
  }
  async function signOut() {
    setBusy(true);
    try {
      const result = await signOutWithPushCleanup(client);
      if (result.error) throw result.error;
    } catch { setNotice('No pudimos cerrar la sesión. Intentá nuevamente.'); setBusy(false); }
  }
  const owners = memberships?.filter(item => item.role === 'owner') ?? [];
  const ready=Boolean(workspace&&!error&&owners.length);
  function navigate(next:OwnerView) {if(busy||stockLocked||locationBusy||!ready)return;setShowForm(false);setEditing(null);setSelectedCustomer(null);setView(next);}
  if(memberships!==null&&!owners.length&&!error)return <AssistantWorkspace key={userId} client={client} userId={userId}/>;
  return <OwnerShell view={view} go={navigate} company={workspace?.tenantName} owner={workspace?.ownerName} locked={busy||stockLocked||locationBusy} ready={ready} signOut={signOut}>
    <div className="hd-page-heading"><div><span className="hd-kicker">TU ESPACIO DE TRABAJO</span><h1>{ownerViewTitle(view)}</h1>{workspace&&<p>{workspace.ownerName} · Jefe de reparto</p>}</div></div>
    {owners.length > 1 && <label>Reparto<select disabled={busy||stockLocked||locationBusy} value={tenantId} onChange={e => { setError(''); setTenantId(e.target.value); }}>{owners.map(item => <option key={item.tenant_id} value={item.tenant_id}>{item.tenant_id}</option>)}</select></label>}
    {error ? <section className="notice" role="alert"><p>{error}</p><button onClick={() => setRefresh(value => value + 1)}><RefreshCw size={16}/> Reintentar</button></section> : memberships === null ? <p role="status">Consultando tu acceso…</p> : !workspace ? <p role="status">Cargando tu reparto…</p> : <>
    <div className="hd-demo-strip owner-license-strip"><span>Cuenta de titular · {workspace.license.kind === 'permanent' ? 'Licencia permanente' : `Licencia vigente hasta ${new Date(workspace.license.expires_at!).toLocaleDateString('es-AR', { timeZone: 'America/Argentina/Buenos_Aires' })}`}</span><button disabled={busy||stockLocked||locationBusy} onClick={() => setRefresh(value => value + 1)}>Actualizar datos</button></div>
    <OwnerPlanUsage client={client} tenantId={tenantId} revision={refresh} disabled={busy||stockLocked||locationBusy}/>
    {view==='overview'&&<NextDayPlanning client={client} tenantId={tenantId} disabled={busy||stockLocked||locationBusy} onPrepare={date=>{navigate('trips');setPlanningDate(date);setPlanningRevision(v=>v+1);}}/>}
    {view==='fleet'?<OwnerFleet key={tenantId} client={client} tenantId={tenantId}/>:view==='assistants' ? <OwnerAssistants key={tenantId} client={client} tenantId={tenantId} onLock={setStockLocked}/> : view==='overview' ? <><section className="panel"><h2>Deuda total acumulada pendiente</h2>{balances?<strong style={{fontSize:'1.8rem'}}>{currency(Object.values(balances).reduce((sum,value)=>sum+value,0))}</strong>:<p>{balancesFailed?'No pudimos verificar la deuda total.':'Consultando deuda total...'} </p>}<p>Saldo pendiente de todos los clientes de la empresa, incluidos los dados de baja. Los pagos registrados lo van reduciendo.</p><button onClick={refreshBalances}>Actualizar deuda total</button></section><OwnerOverview company={workspace.tenantName} customers={workspace.customers.filter(c=>c.active!==false)} go={navigate} addCustomer={()=>{setView('customers');setShowForm(true);}}/></> : view==='promotions' ? <OwnerPromotions key={tenantId} client={client} tenantId={tenantId} userId={userId} onLock={setStockLocked} onConverted={()=>setRefresh(v=>v+1)}/> : view!=='customers' ? <OwnerStock initialDate={planningDate} onOpenCustomer={id=>{if(busy||stockLocked||locationBusy)return;const c=workspace.customers.find(c=>c.id===id);if(c){setView('customers');setShowForm(false);setSelectedCustomer(c);}}} section={view==='stock'?'inventory':view} key={`${tenantId}.${planningDate||''}.${planningRevision}`} client={client} tenantId={tenantId} customers={workspace.customers.filter(c=>c.active!==false)} userId={userId} onLock={setStockLocked}/> : selectedCustomer&&!showForm?<OwnerCustomerSheet key={`${tenantId}.${selectedCustomer.id}`} client={client} tenantId={tenantId} userId={userId} customer={selectedCustomer} onServiceStatus={state=>{const id=selectedCustomer.id;setWorkspace(current=>{if(!current)return current;const existing=current.customers.find(c=>c.id===id);if(!existing||(existing.active===state.active&&existing.pending_recovery===state.pending_recovery))return current;return {...current,customers:current.customers.map(c=>c.id===id?{...c,...state}:c)};});setSelectedCustomer(current=>current?.id===id&&(current.active!==state.active||current.pending_recovery!==state.pending_recovery)?{...current,...state}:current);}} disabled={busy} onArchive={()=>void archive(selectedCustomer)} onLock={setStockLocked} onClose={()=>setSelectedCustomer(null)} onEdit={()=>{setEditing(selectedCustomer);setShowForm(true);}}/> : <section className="panel"><div className="section-heading"><div><h2>Clientes de tu reparto</h2><p className="muted">{workspace.customers.filter(c=>c.active!==false).length} clientes activos</p></div><button className="primary" disabled={busy||stockLocked||locationBusy} onClick={() => {setEditing(null);setSelectedCustomer(null);setShowForm(value=>!value);}}><Plus size={16}/> Nuevo cliente</button></div>
    {showForm && <form key={editing?.id||'new'} className="customer-form" onSubmit={createCustomer}><h3>{editing?'Editar cliente':'Nuevo cliente'}</h3><label>Nombre completo<input name="name" defaultValue={editing?.name||''} required maxLength={100} autoFocus disabled={busy||stockLocked||locationBusy}/></label><label>Dirección<input name="address" defaultValue={editing?.address||''} required maxLength={200} disabled={busy||stockLocked||locationBusy}/></label><CustomerContactFields initial={editing||undefined} disabled={busy||stockLocked||locationBusy}/><label>Cliente desde<input name="customer_since" type="date" min="1900-01-01" max={stockToday()} defaultValue={editing?editing.customer_since||'':stockToday()} disabled={busy||stockLocked||locationBusy}/><small>Fecha en que empezó a comprar. Si no la sabés, dejala vacía.</small></label><CustomerLocationPicker onBusy={setLocationBusy} initial={editing?.latitude!=null&&editing.longitude!=null?{lat:editing.latitude,lng:editing.longitude}:undefined} disabled={busy||stockLocked||locationBusy}/><button className="primary" disabled={busy||stockLocked||locationBusy}>{busy ? 'Guardando…' : 'Guardar cliente'}</button><button type="button" disabled={busy||stockLocked||locationBusy} onClick={() => {setShowForm(false);setEditing(null);}}>Cancelar</button></form>}
    <div className="customer-search-tools"><label>Estado del cliente<select value={customerStatus} onChange={e=>setCustomerStatus(e.target.value)}><option value="active">Activos y futuras bajas</option><option value="inactive">Bajas del servicio</option></select></label><label>Buscar clientes<input type="search" value={search} onChange={e => setSearch(e.target.value)} placeholder="Nombre, dirección o teléfono" autoComplete="off"/></label><label>Buscar por calle<input type="search" value={streetSearch} onChange={e=>setStreetSearch(e.target.value)} placeholder="Ej.: San Martín, sin la altura" autoComplete="off"/></label>{(search||streetSearch)&&<button disabled={busy||stockLocked||locationBusy} onClick={()=>{setSearch('');setStreetSearch('');}}>Limpiar búsqueda</button>}<button disabled={busy||stockLocked||locationBusy} onClick={refreshBalances}>Actualizar saldos</button></div><p role="status">{visibleCustomers.length} clientes encontrados{streetSearch.trim()?` en la calle: ${streetSearch.trim()}`: ''}</p>{balancesFailed&&<p className="stock-error" role="alert">No pudimos verificar los saldos. Actualizalos o abrí la planilla; no se muestran como cero.</p>}<div className="table-wrap"><table className="owner-customers-table"><thead><tr><th>Cliente</th><th>Dirección</th><th>Teléfono</th><th>Saldo pendiente</th><th/></tr></thead><tbody>{visibleCustomers.map(c => <tr key={c.id} className={c.active===false?'customer-service-inactive':undefined}><td><button className="customer-name-link" disabled={busy||stockLocked||locationBusy} onClick={()=>{setShowForm(false);setSelectedCustomer(c);}}>{c.name}</button>{c.active===false?<small>Baja del servicio</small>:c.pending_recovery?<small>Futura baja: recuperar elementos</small>:null}</td><td>{c.address}</td><td>{[c.phone,c.phone2,c.phone3].filter(Boolean).join(' / ')||'—'}</td><td><span className={balances&&Number(balances[c.id]||0)>0?'customer-debt-badge':'customer-balance-badge'}>{balances?(Number(balances[c.id]||0)>0?`Debe ${currency(balances[c.id])}`:'Sin deuda pendiente'):balancesFailed?'Saldo sin verificar':'Consultando saldo…'}</span></td><td><div className="customer-actions"><button className="primary" disabled={busy||stockLocked||locationBusy} onClick={()=>{setShowForm(false);setSelectedCustomer(c);}}><FileText size={16}/>Planilla</button></div></td></tr>)}</tbody></table></div>{workspace.customers.length>0&&!visibleCustomers.length&&<p className="empty">No hay coincidencias. Probá con una parte del nombre, la calle o el teléfono.</p>}{!workspace.customers.length && <p className="empty">Tu reparto todavía no tiene clientes. Agregá el primero para comenzar.</p>}</section>}</>}
    {notice && <p className="notice" role="status">{notice}</p>}
  </OwnerShell>;
}
