import {seedProgram,confirmDemoReturnDeactivation,demoCustomerEmpty} from '../src/domain/programDemo';
// @vitest-environment jsdom
import {cleanup,render,screen,fireEvent,waitFor} from '@testing-library/react';
import {afterEach,it,expect,vi} from 'vitest';
import {ReturnDeactivationPrompt} from '../src/features/ReturnDeactivationPrompt';
afterEach(cleanup);
it('no ofrece baja cuando el servidor informa bienes o deuda pendientes',async()=>{
 const rpc=vi.fn(async()=>({data:{eligible:false,is_owner:true},error:null}));render(<ReturnDeactivationPrompt client={{rpc}} tenantId="t" customerId="c" operationId="o" onLock={()=>{}} onChanged={()=>{}}/>);await waitFor(()=>expect(rpc).toHaveBeenCalled());expect(screen.queryByText(/Este cliente se queda/)).toBeNull();expect(rpc).toHaveBeenCalledTimes(1);
});
it('requiere decision explicita y No conserva el cliente sin enviar baja',async()=>{
 const rpc=vi.fn(async()=>({data:{eligible:true,is_owner:true,customer:'Ficticio'},error:null}));render(<ReturnDeactivationPrompt client={{rpc}} tenantId="t" customerId="c" operationId="o" onLock={()=>{}} onChanged={()=>{}}/>);fireEvent.click(await screen.findByRole('button',{name:'No, mantener activo'}));expect(screen.queryByRole('button',{name:'Sí, dar de baja'})).toBeNull();expect(rpc).toHaveBeenCalledTimes(1);
});
it('chofer solicita sin aprobar y reintenta con el mismo ID tras respuesta perdida',async()=>{
 let tries=0;const changed=vi.fn(),rpc=vi.fn(async(name,args)=>name==='return_deactivation_state'?{data:{eligible:true,is_owner:false},error:null}:++tries===1?{data:null,error:{message:'Sin conexión'}}:{data:{id:args.p_id,status:'pending'},error:null});render(<ReturnDeactivationPrompt client={{rpc}} tenantId="t" customerId="c" operationId="o" tripId="r" onLock={()=>{}} onChanged={changed}/>);fireEvent.click(await screen.findByRole('button',{name:'Solicitar baja al jefe'}));fireEvent.click(await screen.findByRole('button',{name:'Reintentar misma baja'}));await screen.findByText(/Solicitud de baja enviada/);const calls=rpc.mock.calls.filter(([n])=>n==='confirm_return_deactivation');expect(calls[0][1]).toEqual(calls[1][1]);expect(changed).toHaveBeenCalledTimes(1);
});

it('demo exige cero deuda y confirmacion y conserva ficha e historial',()=>{
 const s=seedProgram(),c=s.clients[0];c.held={};c.rentals=[];c.debt=0;s.zeroReturnOffer={clientId:c.id,actorId:'owner'};s.sales=[];expect(demoCustomerEmpty(s,c.id)).toBe(true);const after=confirmDemoReturnDeactivation(s,'owner');expect(after.clients.find(v=>v.id===c.id).active).toBe(false);expect(after.clients).toHaveLength(s.clients.length);expect(after.sales).toEqual(s.sales);c.debt=100;expect(()=>confirmDemoReturnDeactivation(s,'owner')).toThrow(/deuda/);
});
