import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import {it,expect,vi,afterEach} from 'vitest';
afterEach(()=>vi.useRealTimers());
async function worker(){
 const listeners={},store=new Map(),showNotification=vi.fn(async()=>{}),close=vi.fn();
 const indexedDB={open(){const request={};queueMicrotask(()=>{request.result={createObjectStore(){},close(){},transaction(){const tx={objectStore(){return {put(value,key){const op={};queueMicrotask(()=>{store.set(key,value);op.result=key;op.onsuccess?.();queueMicrotask(()=>tx.oncomplete?.());});return op;},get(key){const op={};queueMicrotask(()=>{op.result=store.get(key);op.onsuccess?.();queueMicrotask(()=>tx.oncomplete?.());});return op;}};}};return tx;}};request.onsuccess?.();});return request;}};
 const openWindow=vi.fn();const self={addEventListener:(event,fn)=>{listeners[event]=fn;},registration:{showNotification,getNotifications:async()=>[{data:{tripId:'r',customerId:'c'},close}]},clients:{claim:vi.fn(),matchAll:async()=>[],openWindow},location:{origin:'https://example.test'}};
 vm.runInNewContext(await readFile(new URL('../public/sw.js',import.meta.url),'utf8'),{self,indexedDB,Date,URL,JSON,Promise,String,Number});
 async function message(data){let promise;listeners.message({data,waitUntil:p=>{promise=p;}});await promise;}
 async function push(overrides={}){let promise;listeners.push({data:{json:()=>({type:'visit-time',id:'j',user_id:'u',trip_id:'r',customer_id:'c',customer:'Ficticio',start:'16:00',end:'17:00',expires_at:new Date(Date.now()+60000).toISOString(),...overrides})},waitUntil:p=>{promise=p;}});await promise;}
 async function click(data){let promise;listeners.notificationclick({notification:{data,close:vi.fn()},waitUntil:p=>{promise=p;}});await promise;}
 return {message,push,showNotification,close,click,openWindow};
}
it('cambio de recorrido muestra aviso generico una vez y abre solo destino interno de cuenta actual',async()=>{
 const w=await worker(),tenant='10000000-0000-0000-0000-000000000001',trip='20000000-0000-0000-0000-000000000001';
 await w.message({type:'PUSH_SESSION',userId:'u'});
 const payload={type:'route-change',id:'event',tenant_id:tenant,trip_id:trip,customer:'Nombre privado',address:'Domicilio privado'};
 await w.push(payload);await w.push(payload);expect(w.showNotification).toHaveBeenCalledTimes(1);
 const options=w.showNotification.mock.calls[0][1];expect(options.body).not.toContain('Nombre privado');expect(options.body).not.toContain('Domicilio privado');
 await w.click({...options.data,url:'https://malicious.test'});const url=new URL(w.openWindow.mock.calls[0][0]);expect(url.origin).toBe('https://example.test');expect(url.searchParams.get('recorrido')).toBe(trip);expect(url.searchParams.get('empresa')).toBe(tenant);
 await w.message({type:'PUSH_SESSION',userId:null});await w.click(options.data);expect(w.openWindow).toHaveBeenCalledTimes(1);
});
it('muestra aviso solo para cuenta actual y no despues de cerrar sesion',async()=>{const w=await worker();await w.message({type:'PUSH_SESSION',userId:'u'});await w.push();expect(w.showNotification).toHaveBeenCalledTimes(1);await w.push({user_id:'otro'});expect(w.showNotification).toHaveBeenCalledTimes(1);await w.message({type:'PUSH_SESSION',userId:null});await w.push();expect(w.showNotification).toHaveBeenCalledTimes(1);});
it('ignora mensajes vencidos y paradas ya resueltas, cierra notificacion anterior',async()=>{const w=await worker();await w.message({type:'PUSH_SESSION',userId:'u'});await w.push({expires_at:new Date(Date.now()-1000).toISOString()});expect(w.showNotification).not.toHaveBeenCalled();await w.message({type:'VISITS_RESOLVED',tripId:'r',customers:['c']});expect(w.close).toHaveBeenCalledTimes(1);await w.push();expect(w.showNotification).not.toHaveBeenCalled();});
it('planificacion se muestra una vez por cuenta empresa y dia, independiente de paradas resueltas',async()=>{
 const w=await worker(),payload={type:'next-day-planning',tenant_id:'10000000-0000-0000-0000-000000000001',date:'2026-10-28',customer_count:3,has_route:false};await w.message({type:'PUSH_SESSION',userId:'u'});await w.message({type:'VISITS_RESOLVED',tripId:'r',customers:['c']});await w.push(payload);await w.push(payload);expect(w.showNotification).toHaveBeenCalledTimes(1);await w.push({...payload,user_id:'other'});expect(w.showNotification).toHaveBeenCalledTimes(1);
});
it('planificacion invalida no abre enlaces arbitrarios y click usa fecha y empresa',async()=>{
 const w=await worker(),tenant='10000000-0000-0000-0000-000000000001';await w.message({type:'PUSH_SESSION',userId:'u'});await w.push({type:'next-day-planning',tenant_id:tenant,date:'2026-02-31',customer_count:3});expect(w.showNotification).not.toHaveBeenCalled();await w.click({type:'next-day-planning',tenantId:tenant,date:'2026-10-28',url:'https://malicious.test'});const url=new URL(w.openWindow.mock.calls[0][0]);expect(url.origin).toBe('https://example.test');expect(url.searchParams.get('planificar')).toBe('2026-10-28');expect(url.searchParams.get('empresa')).toBe(tenant);
});

it('aviso de manana resume extraordinarias y primera hora sin exponer nombre',async()=>{
 const w=await worker();await w.message({type:'PUSH_SESSION',userId:'u'});await w.push({type:'next-day-planning',tenant_id:'10000000-0000-0000-0000-000000000001',date:'2026-11-09',customer_count:2,extra_count:1,first_extra_time:'18:30',customer:'Nombre privado',has_route:false});
 const body=w.showNotification.mock.calls[0][1].body;expect(body).toContain('1 visita extraordinaria desde las 18:30');expect(body).not.toContain('Nombre privado');
});
it('reparto abierto notifica en horario acordado una vez y abre solo ruta interna',async()=>{
 vi.useFakeTimers();vi.setSystemTime(new Date('2026-12-31T11:05:00Z'));
 const w=await worker(),tenant='10000000-0000-0000-0000-000000000001',trip='20000000-0000-0000-0000-000000000001';await w.message({type:'PUSH_SESSION',userId:'u'});
 const payload={type:'trip-close',id:'close-job',tenant_id:tenant,trip_id:trip,slot:'2026-12-31T11:00:00Z',expires_at:'2026-12-31T12:00:00Z',customer:'Privado'};
 await w.push(payload);await w.push(payload);expect(w.showNotification).toHaveBeenCalledTimes(1);const options=w.showNotification.mock.calls[0][1];expect(options.body).not.toContain('Privado');expect(options.renotify).toBe(true);await w.click({...options.data,url:'https://malicious.test'});const url=new URL(w.openWindow.mock.calls[0][0]);expect(url.origin).toBe('https://example.test');expect(url.searchParams.get('recorrido')).toBe(trip);
});
it('no muestra recordatorios de cierre atrasados de madrugada ni para otra cuenta',async()=>{
 vi.useFakeTimers();vi.setSystemTime(new Date('2026-12-31T06:05:00Z'));const w=await worker();await w.message({type:'PUSH_SESSION',userId:'u'});await w.push({type:'trip-close',tenant_id:'10000000-0000-0000-0000-000000000001',trip_id:'20000000-0000-0000-0000-000000000001',slot:'2026-12-31T06:00:00Z',expires_at:'2026-12-31T07:00:00Z'});expect(w.showNotification).not.toHaveBeenCalled();
});
