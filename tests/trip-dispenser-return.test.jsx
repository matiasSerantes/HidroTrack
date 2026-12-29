// @vitest-environment jsdom
import {cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react';
import {afterEach,expect,it,vi} from 'vitest';
import {AssistantVisit} from '../src/features/AssistantVisit';
import {TripDispenserReturn} from '../src/features/TripDispenserReturn';
import {CustomerRemovalCheck} from '../src/features/CustomerRemovalCheck';
import {returnDemoDispenser,seedProgram} from '../src/domain/programDemo';
afterEach(()=>{cleanup();vi.restoreAllMocks();});
const detail={version:4,models:[{id:'a',product_id:'p',name:'Basico',mode:'loan'},{id:'b',product_id:'p',name:'Basico',mode:'loan'}],equipment:[{id:'s',name:'Frio calor',serial:'SERIE'}]};
it('registra cantidad parcial y equipo elegido y reintenta con el mismo identificador',async()=>{
 vi.spyOn(window,'confirm').mockReturnValue(true);let attempts=0;const onDone=vi.fn(),rpc=vi.fn(async(name,args)=>{if(name==='assistant_dispenser_returns')return {data:detail,error:null};attempts++;return attempts===1?{data:null,error:{message:'Sin conexion'}}:{data:{id:args.p_id,quantity:2},error:null};});
 render(<TripDispenserReturn client={{rpc}} tenantId="t" tripId="r" customerId="c" onLock={()=>{}} onDone={onDone}/>);fireEvent.click(screen.getByRole('button',{name:'Retirar dispenser del cliente'}));const q=await screen.findByLabelText('Devuelve Basico · 2 asignados');fireEvent.change(q,{target:{value:'1'}});fireEvent.click(screen.getByLabelText('Devuelve Frio calor · SERIE'));fireEvent.click(screen.getByRole('button',{name:'Registrar devolución al camión'}));await screen.findByText('Sin conexion');expect(onDone).not.toHaveBeenCalled();fireEvent.click(screen.getByRole('button',{name:'Reintentar misma devolución'}));await waitFor(()=>expect(onDone).toHaveBeenCalled());const requests=rpc.mock.calls.filter(([n])=>n==='assistant_return_dispensers').map(([,a])=>a);expect(requests).toHaveLength(2);expect(requests[0]).toEqual(requests[1]);expect(requests[0]).toMatchObject({p_version:4,p_assignments:['a'],p_equipment:['s'],p_note:''});
});
it('si no tiene equipos muestra estado claro sin ofrecer devolucion ficticia',async()=>{
 render(<TripDispenserReturn client={{rpc:vi.fn(async()=>({data:{version:1,models:[],equipment:[]},error:null}))}} tenantId="t" tripId="r" customerId="c" onLock={()=>{}} onDone={()=>{}}/>);fireEvent.click(screen.getByRole('button',{name:'Retirar dispenser del cliente'}));await screen.findByText(/No tiene dispenser/);expect(screen.queryByRole('button',{name:'Registrar devolución al camión'})).toBeNull();
});
it('explica que reparto impide eliminar y no ejecuta la eliminacion',async()=>{
 const onRemove=vi.fn(),rpc=vi.fn(async()=>({data:{can_remove:false,trips:[{name:'Ruta ficticia',date:'2026-12-29',status:'active'}],held:[],equipment:0,pending_recovery:false},error:null}));render(<CustomerRemovalCheck client={{rpc}} tenantId="t" customerId="c" disabled={false} onRemove={onRemove}/>);fireEvent.click(screen.getByRole('button',{name:'Eliminar cliente'}));await screen.findByText(/Ruta ficticia/);expect(onRemove).not.toHaveBeenCalled();expect(rpc).toHaveBeenCalledWith('owner_customer_removal_status',{p_tenant:'t',p_customer:'c'});
});
it('solo continua con la eliminacion si no quedan pendientes',async()=>{
 const onRemove=vi.fn();render(<CustomerRemovalCheck client={{rpc:vi.fn(async()=>({data:{can_remove:true},error:null}))}} tenantId="t" customerId="c" disabled={false} onRemove={onRemove}/>);fireEvent.click(screen.getByRole('button',{name:'Eliminar cliente'}));await waitFor(()=>expect(onRemove).toHaveBeenCalledTimes(1));
});
it('demo devuelve equipo sin generar venta o deuda y no duplica retiro',()=>{
 const s=seedProgram(),client=s.clients.find(c=>c.rentals.some(r=>r.mode!=='customer_owned')),trip=s.trips.find(t=>t.stops.some(p=>p.clientId===client.id)),rental=client.rentals.find(r=>r.mode!=='customer_owned');trip.stage='active';const after=returnDemoDispenser(s,trip.id,client.id,rental.id,'owner');expect(after.sales).toEqual(s.sales);expect(after.clients.find(c=>c.id===client.id).debt).toBe(client.debt);expect(after.trips.find(t=>t.id===trip.id).stock[rental.productId]).toBe((trip.stock[rental.productId]||0)+1);expect(()=>returnDemoDispenser(after,trip.id,client.id,rental.id,'owner')).toThrow(/ya fue devuelto/);
});

it('retiro sigue disponible en visita ya atendida y no bloquea su propio reintento',async()=>{
 vi.spyOn(window,'confirm').mockReturnValue(true);let tries=0;const changed=vi.fn(),rpc=vi.fn(async(name,args)=>{
 if(name==='assistant_customer_visit')return {data:{customer:{id:'c',name:'Cliente ficticio',pending_recovery:false},version:4,outcome:'delivered',balance:0,products:[],equipment:[]},error:null};
 if(name==='assistant_dispenser_returns')return {data:detail,error:null};tries++;return tries===1?{data:null,error:{message:'Respuesta perdida'}}:{data:{id:args.p_id,quantity:1},error:null};});
 render(<AssistantVisit client={{rpc}} tenantId="t" tripId="r" customerId="c" resolved onLock={()=>{}} onChanged={changed}/>);fireEvent.click(screen.getByRole('button',{name:'Ver planilla y cobros'}));fireEvent.click(await screen.findByRole('button',{name:'Retirar dispenser del cliente'}));const field=await screen.findByLabelText(/Devuelve Basico/);fireEvent.change(field,{target:{value:'1'}});fireEvent.click(screen.getByRole('button',{name:'Registrar devoluci\u00f3n al cami\u00f3n'}));await screen.findByText('Respuesta perdida');const retry=screen.getByRole('button',{name:'Reintentar misma devoluci\u00f3n'});expect(retry.disabled).toBe(false);fireEvent.click(retry);await waitFor(()=>expect(changed).toHaveBeenCalledTimes(1));expect(screen.queryByRole('button',{name:'Registrar devoluci\u00f3n al cami\u00f3n'})).toBeNull();
});
