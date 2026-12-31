// @vitest-environment jsdom
import React from 'react';
import {it,expect,vi,afterEach} from 'vitest';
import {cleanup,render,screen,fireEvent,waitFor} from '@testing-library/react';
import {CustomerServicePanel} from '../src/features/CustomerServicePanel';
import {AssistantVisitActions} from '../src/features/AssistantVisitActions';
afterEach(cleanup);
const pending={active:true,pending_recovery:true,held:2,equipment:0,assignments:0,can_approve:false,request:{id:'request',status:'pending',reason:'Deja el servicio',created_at:'2026-11-02T12:00:00Z',decided_at:null,decision_note:''}};
it('jefe solo aprueba tras recuperar y puede rehabilitar conservando historial',async()=>{
 let state=structuredClone(pending);const onStatus=vi.fn(),rpc=vi.fn(async(name,args)=>{
  if(name==='owner_customer_service_state')return {data:state,error:null};
  if(name==='customer_review_deactivation'){state={...state,active:false,pending_recovery:false,request:{...state.request,status:'approved',decided_at:'2026-11-02T13:00:00Z'}};return {data:'approved',error:null};}
  state={...state,active:true};return {data:args.p_customer,error:null};
 });render(<CustomerServicePanel client={{rpc}} tenantId="company" customerId="customer" disabled={false} onLock={vi.fn()} onStatus={onStatus}/>);
 expect((await screen.findByRole('option',{name:'Aprobar baja: todo recuperado'})).disabled).toBe(true);
 state={...state,held:0,can_approve:true};fireEvent.click(screen.getByRole('button',{name:'Actualizar estado del servicio'}));await waitFor(()=>expect(screen.getByRole('option',{name:'Aprobar baja: todo recuperado'}).disabled).toBe(false));
 fireEvent.change(screen.getByLabelText('Decisión del jefe'),{target:{value:'approve'}});fireEvent.click(screen.getByRole('button',{name:'Confirmar decisión del servicio'}));
 fireEvent.click(await screen.findByRole('button',{name:'Volver a habilitar cliente'}));await waitFor(()=>expect(rpc).toHaveBeenCalledWith('owner_reactivate_customer',expect.objectContaining({p_expected_request:'request',p_customer:'customer'})));
 expect(await screen.findByText('Cliente activo')).toBeTruthy();expect(onStatus).toHaveBeenLastCalledWith({active:true,pending_recovery:false});
});
it('asistente solicita futura baja con motivo y conserva ID ante respuesta perdida',async()=>{
 let lost=true;const onDone=vi.fn(),rpc=vi.fn(async(name,args)=>lost?{data:null,error:{message:'Respuesta perdida'}}:{data:{id:args.p_id},error:null});
 render(<AssistantVisitActions client={{rpc}} tenantId="company" tripId="trip" customerId="customer" version={3} resolved={false} disabled={false} onLock={vi.fn()} onDone={onDone}/>);
 fireEvent.click(screen.getByRole('button',{name:'Solicitar futura baja'}));fireEvent.change(screen.getByLabelText('Motivo de la futura baja'),{target:{value:'Se muda'}});fireEvent.click(screen.getByRole('button',{name:'Enviar futura baja al jefe'}));
 expect(await screen.findByText('Respuesta perdida')).toBeTruthy();const original=rpc.mock.calls[0];expect(original[0]).toBe('assistant_request_customer_deactivation');expect(original[1]).toMatchObject({p_trip:'trip',p_customer:'customer',p_version:3,p_reason:'Se muda'});
 lost=false;fireEvent.click(screen.getByRole('button',{name:'Reintentar misma solicitud'}));await waitFor(()=>expect(onDone).toHaveBeenCalledTimes(1));expect(rpc.mock.calls[1]).toEqual(original);
});
