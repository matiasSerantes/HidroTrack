import { readFile, readdir } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { beforeAll, afterAll, beforeEach, afterEach, it, expect } from 'vitest';
const db=new PGlite();

it('mensual genera una fila sin dias elegidos y calendario respeta fin de mes',async()=>{
 await actor(owner);const c=(await db.query('select id from public.customers where tenant_id=$1',[tenant])).rows[0].id;await db.query("select public.owner_set_customer_visit_cycle($1,$2,0,'2026-01-31')",[tenant,c]);expect((await db.query('select weekday,every_weeks from public.customer_schedule_cycles where customer_id=$1',[c])).rows).toEqual([{weekday:0,every_weeks:0}]);
 await db.exec('reset role');expect((await db.query("select private.monthly_customer_visit_date('2026-02-01','2026-01-31')::text d")).rows[0].d).toBe('2026-02-28');expect((await db.query("select private.customer_visit_cycle_due($1,$2,'2026-03-31') due",[tenant,c])).rows[0].due).toBe(true);expect((await db.query("select private.customer_visit_cycle_due($1,$2,'2026-03-28') due",[tenant,c])).rows[0].due).toBe(false);
 await actor(owner);await db.query('insert into public.customer_schedules values($1,$2,1)',[tenant,c]);expect((await db.query('select weekday from public.customer_schedule_cycles where customer_id=$1',[c])).rows).toEqual([{weekday:0}]);await db.query('select public.owner_set_customer_visit_cycle($1,$2,1,null)',[tenant,c]);expect((await db.query('select weekday from public.customer_schedule_cycles where customer_id=$1',[c])).rows).toEqual([{weekday:1}]);
});
it('recordatorio mensual funciona sin dia semanal asignado',async()=>{
 const c=await planningFixture();await db.query('delete from public.customer_schedules where tenant_id=$1',[tenant]);await db.query('select public.owner_set_customer_visit_cycle($1,$2,0,current_date+1)',[tenant,c]);expect((await planningAt('20:00'))[0].customer_count).toBe(1);
});
it('planilla autorizada del chofer incluye nombre del telefono adicional',async()=>{
 const v=await deliveryFixture();await actor(owner);await db.query("update public.customers set phone2='222',phone2_name='Contacto ficticio' where tenant_id=$1 and id=$2",[tenant,v.customer]);await actor(driver);expect((await visitDetail(v)).customer).toMatchObject({phone2:'222',phone2_name:'Contacto ficticio',phone3_name:''});await actor(otherOwner);await denied(()=>db.query('select public.assistant_customer_visit($1,$2,$3)',[tenant,v.trip,v.customer]),/acceso|asignado|aceptado|reparto/i);
});
it('cada tres semanas conserva lunes y el aviso diario respeta el ciclo',async()=>{
 const customer=await planningFixture();await db.query('select public.owner_set_customer_visit_cycle($1,$2,3,current_date-6)',[tenant,customer]);expect(await planningAt('20:00')).toHaveLength(0);
 await actor(owner);await db.query('select public.owner_set_customer_visit_cycle($1,$2,3,current_date-20)',[tenant,customer]);expect((await planningAt('20:01'))[0].customer_count).toBe(1);await actor(owner);
 await denied(()=>db.query('select public.owner_set_customer_visit_cycle($1,$2,3,null)',[tenant,customer]),/invalida/);await actor(otherOwner);await denied(()=>db.query('select public.owner_set_customer_visit_cycle($1,$2,3,current_date)',[tenant,customer]),/Solo el jefe/);
});
it('reasigna solo plan, revoca acceso anterior y nueva invitacion requiere respuesta vigente',async()=>{
 const trip=await assigned(),firstReply=crypto.randomUUID();await actor(driver);await answer(trip,true,firstReply);await actor(owner);const request=crypto.randomUUID();const change=()=>db.query('select public.owner_change_trip_driver($1,$2,$3,$4,$5)',[tenant,request,trip,driver,owner]);await change();await change();
 await actor(driver);await denied(()=>db.query('select public.assistant_open_trip($1,$2)',[tenant,trip]),/acceso|aceptado/);await actor(owner);
 await db.query('select public.owner_change_trip_driver($1,$2,$3,$4,$5)',[tenant,crypto.randomUUID(),trip,owner,driver]);await actor(driver);const invitations=(await db.query('select public.assistant_trip_invitations() items')).rows[0].items;expect(invitations[0]).toMatchObject({state:'pending',generation:2});
 await denied(()=>db.query('select public.assistant_answer_trip_version($1,$2,true,$3,1)',[tenant,trip,crypto.randomUUID()]),/invitacion cambio/);
 await denied(()=>db.query('select public.assistant_answer_trip_version($1,$2,true,$3,2)',[tenant,trip,firstReply]),/reutilizada/);
 await db.query('select public.assistant_answer_trip_version($1,$2,true,$3,2)',[tenant,trip,crypto.randomUUID()]);expect((await db.query('select public.assistant_open_trip($1,$2) detail',[tenant,trip])).rows[0].detail.stops).toHaveLength(1);
});
it('otro chofer recibe invitacion pendiente y el anterior ya no la ve',async()=>{
 const trip=await assigned();await actor(driver);await answer(trip);await db.exec('reset role');await db.query('update public.licenses set driver_limit=3 where tenant_id=$1',[tenant]);await actor(owner);await link(tenant,second);
 await db.query('select public.owner_change_trip_driver($1,$2,$3,$4,$5)',[tenant,crypto.randomUUID(),trip,driver,second]);await actor(driver);expect((await db.query('select public.assistant_trip_invitations() items')).rows[0].items).toHaveLength(0);await actor(second);expect((await db.query('select public.assistant_trip_invitations() items')).rows[0].items[0]).toMatchObject({state:'pending',generation:2});await denied(()=>db.query('select public.assistant_open_trip($1,$2)',[tenant,trip]),/aceptado|acceso/);
});
it('cambio de chofer rechaza reparto cargado y jefe ajeno sin mover stock',async()=>{
 const v=await deliveryFixture();await actor(owner);await denied(()=>db.query('select public.owner_change_trip_driver($1,$2,$3,$4,$5)',[tenant,crypto.randomUUID(),v.trip,driver,owner]),/antes de cargar/);await actor(otherOwner);await denied(()=>db.query('select public.owner_change_trip_driver($1,$2,$3,$4,$5)',[tenant,crypto.randomUUID(),v.trip,driver,owner]),/Solo el jefe/);
});
it('extraordinaria con hora se reintenta sin duplicar, conserva stock y se oculta al cancelar',async()=>{
 const v=await deliveryFixture();await actor(owner);const id=crypto.randomUUID(),items=JSON.stringify([{product_id:v.product,quantity:2}]);
 const request=()=>db.query("select public.owner_request_extra_visit_at($1,$2,$3,current_date+1,$4,'18:30','Pedido por telefono')",[tenant,id,v.customer,items]);await request();await request();
 expect((await db.query('select requested_time from public.owner_extra_visit_agenda where id=$1',[id])).rows[0].requested_time).toBe('18:30:00');
 await denied(()=>db.query("select public.owner_request_extra_visit_at($1,$2,$3,current_date+1,$4,'08:00','Pedido por telefono')",[tenant,id,v.customer,items]),/otros datos/);
 await actor(otherOwner);expect((await db.query('select * from public.owner_extra_visit_agenda')).rows).toHaveLength(0);
 await actor(owner);await db.query("select public.owner_manage_extra_visit($1,$2,$3,'cancelled',null)",[tenant,crypto.randomUUID(),id]);expect((await db.query('select * from public.owner_extra_visit_agenda')).rows).toHaveLength(0);
});
it('aviso de las 20 incluye extraordinaria sin dia habitual, con hora y sin nombres',async()=>{
 const c=await planningFixture();await db.query('delete from public.customer_schedules where tenant_id=$1',[tenant]);const p=crypto.randomUUID();await db.query("select public.inventory_create_product($1,$2,'Agua',100,'unidad',true)",[tenant,p]);
 await db.query("select public.owner_request_extra_visit_at($1,$2,$3,current_date+1,$4,'08:30','Extra')",[tenant,crypto.randomUUID(),c,JSON.stringify([{product_id:p,quantity:2}])]);
 const jobs=await planningAt('20:00');expect(jobs).toHaveLength(1);expect(jobs[0]).toMatchObject({customer_count:1,extra_count:1,first_extra_time:'08:30'});expect(JSON.stringify(jobs)).not.toContain('Cliente A');
});
it('recordatorio de manana omite semana libre y vuelve a contar al pasar a semanal',async()=>{
 const customer=await planningFixture();await db.query('select public.owner_set_customer_visit_cycle($1,$2,2,current_date-6)',[tenant,customer]);expect(await planningAt('20:00')).toHaveLength(0);
 await actor(owner);await db.query('select public.owner_set_customer_visit_cycle($1,$2,1,null)',[tenant,customer]);const jobs=await planningAt('20:01');expect(jobs).toHaveLength(1);expect(jobs[0].customer_count).toBe(1);
});
it('semana por medio respeta lunes alternos sin modificar dias ni permitir otros jefes',async()=>{
 await actor(owner);const customer=(await db.query('select id from public.customers where tenant_id=$1',[tenant])).rows[0].id;
 await db.query('insert into public.customer_schedules values($1,$2,1)',[tenant,customer]);
 await db.query("select public.owner_set_customer_visit_cycle($1,$2,2,'2026-11-02')",[tenant,customer]);
 expect((await db.query('select every_weeks,anchor_date from public.customer_schedule_cycles where customer_id=$1',[customer])).rows[0].every_weeks).toBe(2);
 await db.exec('reset role');for(const [date,due] of [['2026-11-02',true],['2026-11-09',false],['2026-11-16',true],['2026-10-26',false]])expect((await db.query('select private.customer_visit_cycle_due($1,$2,$3) due',[tenant,customer,date])).rows[0].due).toBe(due);
 await actor(otherOwner);expect((await db.query('select * from public.customer_visit_cycles')).rows).toHaveLength(0);await denied(()=>db.query("select public.owner_set_customer_visit_cycle($1,$2,1,null)",[tenant,customer]),/Solo el jefe/);
 await actor(owner);await db.query('select public.owner_set_customer_visit_cycle($1,$2,1,null)',[tenant,customer]);expect((await db.query('select weekday from public.customer_schedules where customer_id=$1',[customer])).rows[0].weekday).toBe(1);
});
it('total propio se corrige sin quitar envases a clientes y el reintento no duplica',async()=>{
 await actor(owner);const customer=(await db.query('select id from public.customers where tenant_id=$1',[tenant])).rows[0].id,product=crypto.randomUUID();
 await db.query("select public.inventory_create_product($1,$2,'Bidon',100,'unidad',true)",[tenant,product]);
 await db.query("select public.inventory_record_stock($1,$2,'receive_empty',null,null,$3,'',current_date)",[tenant,crypto.randomUUID(),JSON.stringify([{product_id:product,quantity:600}])]);
 await db.query("select public.inventory_assign_existing_containers($1,$2,$3,$4,'depot_empty',current_date,'Conteo')",[tenant,crypto.randomUUID(),customer,JSON.stringify([{product_id:product,quantity:2}])]);
 const id=crypto.randomUUID(),args=[tenant,id,product,600,590];const adjust=()=>db.query("select public.inventory_set_owned_total($1,$2,$3,$4,$5,'depot_empty',current_date,'Cantidad inicial equivocada')",args);await adjust();await adjust();
 const stock=(await db.query('select * from public.inventory_owned_stock where product_id=$1',[product])).rows[0];expect([Number(stock.total_owned),Number(stock.depot_empty),Number(stock.in_customers)]).toEqual([590,588,2]);
 await denied(()=>db.query("select public.inventory_set_owned_total($1,$2,$3,600,580,'depot_empty',current_date,'Viejo')",[tenant,crypto.randomUUID(),product]),/inventario cambio/);
 await denied(()=>db.query("select public.inventory_set_owned_total($1,$2,$3,590,1,'depot_empty',current_date,'No alcanza')",[tenant,crypto.randomUUID(),product]),/insuficiente|disponible|suficientes/);
});
it('deudas sucesivas y pago a cuenta distribuyen saldo sin stock y con aislamiento',async()=>{
 await actor(owner);const customer=(await db.query('select id from public.customers where tenant_id=$1',[tenant])).rows[0].id;
 const first=crypto.randomUUID(),secondCharge=crypto.randomUUID(),clock='2026-11-07T15:16:17Z',zone='America/Argentina/Buenos_Aires';
 const charge=(id,amount)=>db.query("select public.owner_add_customer_charge($1,$2,$3,$4,current_date,'Saldo de libreta',null,null,1,$5,$6)",[tenant,id,customer,amount,clock,zone]);
 await charge(first,100);await charge(first,100);await charge(secondCharge,200);
 const request=crypto.randomUUID(),pay=()=>db.query("select public.owner_pay_customer_balance($1,$2,$3,150,'cash',current_date,'Abono',$4,$5) receipt",[tenant,request,customer,clock,zone]);expect((await pay()).rows[0].receipt).toMatchObject({paid:150,remaining:150});expect((await pay()).rows[0].receipt).toMatchObject({paid:150,remaining:150});
 expect((await db.query('select sum(balance)::text balance from public.customer_sale_balances where customer_id=$1',[customer])).rows[0].balance).toBe('150.00');expect((await db.query('select * from public.inventory_operations')).rows).toHaveLength(0);
 expect((await db.query("select * from public.customer_activity where record_type='charge'")).rows).toHaveLength(2);
 await denied(()=>db.query("select public.owner_pay_customer_balance($1,$2,$3,151,'cash',current_date,'',$4,$5)",[tenant,crypto.randomUUID(),customer,clock,zone]),/supera/);
 await actor(otherOwner);expect((await db.query('select * from public.customer_activity')).rows).toHaveLength(0);await denied(()=>charge(crypto.randomUUID(),1),/Solo el jefe/);
});
it('horario sin cierre significa fin de dia y se puede quitar',async()=>{
 await actor(owner);const customer=(await db.query('select id from public.customers where tenant_id=$1',[tenant])).rows[0].id;
 await db.query("select public.customer_set_visit_window($1,$2,'08:00',null)",[tenant,customer]);expect((await db.query('select end_time from public.customer_visit_windows where customer_id=$1',[customer])).rows[0].end_time).toBe('23:59:59');
 await db.query('select public.customer_set_visit_window($1,$2,null,null)',[tenant,customer]);expect((await db.query('select * from public.customer_visit_windows')).rows).toHaveLength(0);
});

it('promo habitual sugiere sus bidones y no crea venta, cobro ni envases',async()=>{
 const trip=await assigned();await actor(driver);await answer(trip);await actor(owner);const customer=(await db.query('select id from public.customers where tenant_id=$1',[tenant])).rows[0].id,product=crypto.randomUUID(),combo=crypto.randomUUID();
 await db.query("select public.inventory_create_product($1,$2,'Bidon 12',100,'unidad',true)",[tenant,product]);await db.query("select public.inventory_record_stock($1,$2,'receive',null,null,$3,'',current_date)",[tenant,crypto.randomUUID(),JSON.stringify([{product_id:product,quantity:10}])]);await db.query("select public.owner_save_sale_combo($1,$2,$3,0,'Dos de 12',150,$4,true)",[tenant,crypto.randomUUID(),combo,JSON.stringify([{product_id:product,quantity:2}])]);
 await db.query('insert into public.customer_combo_preferences values($1,$2,$3,1)',[tenant,customer,combo]);expect((await db.query('select quantity from public.customer_load_preferences where customer_id=$1 and product_id=$2',[customer,product])).rows[0].quantity).toBe(2);
 expect((await db.query('select * from public.sales')).rows).toHaveLength(0);expect((await db.query('select * from public.inventory_customer_containers')).rows).toHaveLength(0);
 await db.query('select public.promotion_set_permission($1,$2,$3,true)',[tenant,crypto.randomUUID(),driver]);await actor(driver);const options=(await db.query('select public.assistant_load_options($1,$2) result',[tenant,trip])).rows[0].result;expect(options.products.find(p=>p.id===product).suggested).toBe(2);
 await denied(()=>db.query('insert into public.customer_combo_preferences values($1,$2,$3,2)',[tenant,customer,combo]),/permission|row-level|duplic|Promo no disponible/);
 await actor(otherOwner);expect((await db.query('select * from public.customer_combo_preferences')).rows).toHaveLength(0);
});
it('planilla indica promo habitual y desactivarla conserva historial pero deja de sugerirla',async()=>{
 const v=await comboFixture();await actor(owner);await db.query('insert into public.customer_combo_preferences values($1,$2,$3,2)',[tenant,v.customer,v.combo]);await actor(driver);expect((await visitDetail(v)).combos[0].usual_quantity).toBe(2);
 await actor(owner);await db.query("select public.owner_save_sale_combo($1,$2,$3,1,'Dos',150,$4,false)",[tenant,crypto.randomUUID(),v.combo,v.comboItems]);expect((await db.query('select * from public.customer_load_preferences where customer_id=$1',[v.customer])).rows).toHaveLength(0);await denied(()=>db.query('update public.customer_combo_preferences set quantity=3 where customer_id=$1',[v.customer]),/Promo no disponible/);await db.query('delete from public.customer_combo_preferences where customer_id=$1',[v.customer]);
});


async function sheetCommand(action,args,{id=crypto.randomUUID(),at='2026-11-07T13:11:12.345Z',zone='America/Argentina/Buenos_Aires'}={}){return db.query('select public.owner_customer_sheet_command($1,$2,$3,$4,$5,$6) result',[tenant,id,action,JSON.stringify(args),at,zone]);}
it('reloj de dispositivo no reemplaza auditoria de servidor y reintento conserva la captura original',async()=>{
 const v=await comboFixture(),operation=crypto.randomUUID(),request=crypto.randomUUID();await actor(owner);const args={p_tenant:tenant,p_id:operation,p_customer:v.customer,p_product:v.product,p_expected:2,p_quantity:3,p_source:'depot_ready',p_date:'2026-11-07',p_note:'Conteo anterior'};
 await sheetCommand('inventory_correct_customer_containers',args,{id:request});await sheetCommand('inventory_correct_customer_containers',args,{id:request});
 const o=(await db.query('select * from public.inventory_operations where id=$1',[operation])).rows[0];expect(new Date(o.device_recorded_at).toISOString()).toBe('2026-11-07T13:11:12.345Z');expect(o.device_time_zone).toBe('America/Argentina/Buenos_Aires');expect(o.created_at).toBeTruthy();
 await denied(()=>sheetCommand('inventory_correct_customer_containers',args,{id:request,at:'2026-11-07T13:12:00Z'}),/otros datos/);
 await denied(()=>sheetCommand('owner_remove_customer',{p_tenant:tenant,p_customer:v.customer}),/Operacion no permitida/);await denied(()=>sheetCommand('inventory_correct_customer_containers',{...args,p_tenant:other}),/Empresa invalida/);
 await actor(driver);await denied(()=>sheetCommand('inventory_correct_customer_containers',args),/Solo el jefe/);
});
it('correccion de promo con varios articulos es atomica, sin venta ni duplicar patrimonio',async()=>{
 const v=await comboFixture();await actor(owner);const secondProduct=crypto.randomUUID();await db.query("select public.inventory_create_product($1,$2,'Otro bidon',120,'unidad',true)",[tenant,secondProduct]);await db.query("select public.inventory_record_stock($1,$2,'receive',null,null,$3,'',current_date)",[tenant,crypto.randomUUID(),JSON.stringify([{product_id:secondProduct,quantity:1}])]);
 await db.query("select public.owner_save_sale_combo($1,$2,$3,1,'Mixta',180,$4,true)",[tenant,crypto.randomUUID(),v.combo,JSON.stringify([{product_id:v.product,quantity:1},{product_id:secondProduct,quantity:1}])]);
 const args={p_tenant:tenant,p_id:crypto.randomUUID(),p_customer:v.customer,p_combo:v.combo,p_version:2,p_source:'depot_ready',p_date:'2026-11-07',p_note:'Libreta anterior',p_items:[{product_id:v.product,expected:2,quantity:4},{product_id:secondProduct,expected:0,quantity:2}]};
 await denied(()=>sheetCommand('inventory_correct_customer_combo',args),/suficientes/);expect((await db.query('select quantity from public.inventory_customer_containers where customer_id=$1 and product_id=$2',[v.customer,v.product])).rows[0].quantity).toBe(2);
 args.p_items[1].quantity=1;const request=crypto.randomUUID();await sheetCommand('inventory_correct_customer_combo',args,{id:request});await sheetCommand('inventory_correct_customer_combo',args,{id:request});
 expect((await db.query('select quantity from public.inventory_customer_containers where customer_id=$1 and product_id=$2',[v.customer,v.product])).rows[0].quantity).toBe(4);
 expect((await db.query('select * from public.sales')).rows).toHaveLength(0);expect((await db.query("select * from public.inventory_operations where note like 'Promo Mixta:%' and device_recorded_at is not null")).rows).toHaveLength(2);
});



it('jefe usa combo en reparto propio y aprueba saldo sin exigir permiso de chofer',async()=>{
 const v=await comboFixture(false);await db.exec('reset role');await db.query('update public.inventory_trips set driver_id=$1 where tenant_id=$2 and id=$3',[owner,tenant,v.trip]);await actor(owner);
 expect((await visitDetail(v)).combos[0].id).toBe(v.combo);expect(await deliverCombo(v)).toMatchObject({total:250,remaining:150,credit_status:'approved'});
});
it('combo gratuito conserva stock y no crea cobro o deuda ficticia',async()=>{
 const v=await comboFixture();await actor(owner);await db.query("select public.owner_save_sale_combo($1,$2,$3,1,'Gratis',0,$4,true)",[tenant,crypto.randomUUID(),v.combo,v.comboItems]);await actor(driver);
 const result=(await db.query("select public.assistant_deliver_with_combos($1,$2,$3,$4,1,$5,0,0,null,'',$6) result",[tenant,v.id,v.trip,v.customer,JSON.stringify([{product_id:v.product,quantity:2,returned:0}]),JSON.stringify([{id:v.combo,version:2,quantity:1}])])).rows[0].result;
 expect(result).toMatchObject({total:0,paid:0,remaining:0});await actor(owner);expect((await db.query('select * from public.payments')).rows).toHaveLength(0);expect((await db.query('select * from public.credit_requests')).rows).toHaveLength(0);expect((await db.query('select ready from public.inventory_truck_stock where trip_id=$1 and product_id=$2',[v.trip,v.product])).rows[0].ready).toBe(3);
});

async function comboFixture(allow=true){
 const v=await deliveryFixture(),combo=crypto.randomUUID();await actor(owner);
 const items=JSON.stringify([{product_id:v.product,quantity:2}]);
 await db.query("select public.owner_save_sale_combo($1,$2,$3,0,'Dos bidones',150,$4,true)",[tenant,crypto.randomUUID(),combo,items]);
 if(allow)await db.query('select public.promotion_set_permission($1,$2,$3,true)',[tenant,crypto.randomUUID(),driver]);
 await actor(driver);return {...v,combo,comboItems:items};
}
async function deliverCombo(v,{q=3,total=250,version=1,id=v.id,comboVersion=1,paid=100}={}){return (await db.query("select public.assistant_deliver_with_combos($1,$2,$3,$4,$5,$6,$7,$8,'cash','Combo de prueba',$9) result",[tenant,id,v.trip,v.customer,version,JSON.stringify([{product_id:v.product,quantity:q,returned:1}]),total,paid,JSON.stringify([{id:v.combo,version:comboVersion,quantity:1}])])).rows[0].result;}
it('combo mas suelto cobra precio pactado y mueve todos los envases una sola vez',async()=>{
 const v=await comboFixture();expect((await visitDetail(v)).combos[0]).toMatchObject({id:v.combo,available:2,price:150});
 const receipt=await deliverCombo(v);expect(receipt).toMatchObject({total:250,paid:100,remaining:150,credit_status:'pending'});expect(await deliverCombo(v)).toEqual(receipt);
 await actor(owner);const stock=(await db.query('select * from public.inventory_owned_stock where product_id=$1',[v.product])).rows[0];expect([Number(stock.truck_ready),Number(stock.in_customers)]).toEqual([2,4]);
 expect((await db.query('select quantity,unit_price from public.sale_items where sale_id=$1',[v.id])).rows[0]).toEqual({quantity:1,unit_price:'100.00'});
 expect((await db.query('select price,quantity from public.sale_combo_lines where sale_id=$1',[v.id])).rows[0]).toEqual({price:'150.00',quantity:1});
 await db.query("select public.owner_save_sale_combo($1,$2,$3,1,'Dos bidones nuevo',120,$4,false)",[tenant,crypto.randomUUID(),v.combo,v.comboItems]);
 await actor(driver);expect(await deliverCombo(v)).toEqual(receipt);expect((await visitDetail(v)).combos).toEqual([]);
});
it('combos sin permiso no se muestran ni se venden, tampoco por otra empresa',async()=>{
 const v=await comboFixture(false);expect((await visitDetail(v)).combos).toEqual([]);await denied(()=>deliverCombo(v),/habilitar promociones/);
 await actor(driver);await denied(()=>db.query("select public.owner_save_sale_combo($1,$2,$3,0,'No',1,$4,true)",[tenant,crypto.randomUUID(),crypto.randomUUID(),v.comboItems]),/Solo el jefe/);
 await actor(otherOwner);await denied(()=>db.query('select public.owner_sale_combos($1)',[tenant]),/Solo el jefe/);
});
it('precio o composicion cambiados obligan a actualizar; no deja entrega parcial',async()=>{
 const v=await comboFixture();await actor(owner);await db.query("select public.owner_save_sale_combo($1,$2,$3,1,'Dos',120,$4,true)",[tenant,crypto.randomUUID(),v.combo,v.comboItems]);await actor(driver);
 await denied(()=>deliverCombo(v),/combo cambio/);await denied(()=>deliverCombo(v,{comboVersion:2,total:250}),/precio cambio/);
 await denied(()=>deliverCombo(v,{comboVersion:2,q:1,total:120}),/no cubren/);
 expect((await visitDetail(v)).products[0]).toMatchObject({ready:5,held:2});
 expect((await deliverCombo(v,{comboVersion:2,total:220})).total).toBe(220);
});
it('stock compartido entre combos y sueltos se valida en total y sin duplicar al guardar combo',async()=>{
 const v=await comboFixture(),request=crypto.randomUUID();await actor(owner);const combo=crypto.randomUUID(),args=[tenant,request,combo,JSON.stringify([{product_id:v.product,quantity:4}])];
 const save=()=>db.query("select public.owner_save_sale_combo($1,$2,$3,0,'Cuatro',300,$4,true)",args);await save();await save();expect((await db.query('select public.owner_sale_combos($1) list',[tenant])).rows[0].list).toHaveLength(2);
 await actor(driver);await denied(()=>deliverCombo(v,{q:6,total:550}),/Stock insuficiente/);
 await db.exec('reset role');await db.query('update public.tenant_members set promotion_allowed=false where tenant_id=$1 and user_id=$2',[tenant,driver]);await actor(driver);await denied(()=>deliverCombo(v),/habilitar promociones/);
});


it('corrige conteo de bidones varias veces el mismo dia sin duplicar patrimonio ni ventas',async()=>{
 await actor(owner);const customer=(await db.query('select id from public.customers where tenant_id=$1',[tenant])).rows[0].id,product=crypto.randomUUID();
 await db.query("select public.catalog_create_item($1,$2,'Bidon',100,'unidad',true,'article')",[tenant,product]);
 await db.query("select public.inventory_record_stock($1,$2,'receive_empty',null,null,$3,'',current_date)",[tenant,crypto.randomUUID(),JSON.stringify([{product_id:product,quantity:600}])]);
 const change=(expected,quantity,id=crypto.randomUUID(),t=tenant)=>db.query("select public.inventory_correct_customer_containers($1,$2,$3,$4,$5,$6,'depot_empty',current_date,'Corregir conteo')",[t,id,customer,product,expected,quantity]);
 const first=crypto.randomUUID();await change(0,2,first);await change(0,2,first);
 await change(2,4);let stock=(await db.query('select * from public.inventory_owned_stock where product_id=$1',[product])).rows[0];expect([Number(stock.total_owned),Number(stock.depot_empty),Number(stock.in_customers)]).toEqual([600,596,4]);
 await denied(()=>change(2,5),/cantidad del cliente cambio/);await denied(()=>change(4,601),/suficientes/);
 await change(4,1);await change(1,0);await change(0,2,first);stock=(await db.query('select * from public.inventory_owned_stock where product_id=$1',[product])).rows[0];expect([Number(stock.total_owned),Number(stock.depot_empty),Number(stock.in_customers)]).toEqual([600,600,0]);
 await denied(()=>change(0,3,first),/otros datos/);expect((await db.query('select * from public.sales')).rows).toHaveLength(0);
 await actor(otherOwner);await denied(()=>change(0,1),/Solo el jefe/);await denied(()=>change(0,1,crypto.randomUUID(),other),/Cliente no disponible/);
});

async function serviceState(customer){return (await db.query('select public.owner_customer_service_state($1,$2) data',[tenant,customer])).rows[0].data;}
it('futura baja del chofer bloquea entregas, exige recuperar y conserva deuda tras baja/rehabilitacion',async()=>{
 const v=await deliveryFixture(),request=crypto.randomUUID();await actor(owner);await db.query("select public.commerce_open_customer_balance($1,$2,$3,100,current_date-1,'Libreta anterior')",[tenant,crypto.randomUUID(),v.customer]);await actor(driver);
 const args=[tenant,request,v.trip,v.customer,1,'Cliente deja el servicio'];const ask=()=>db.query('select public.assistant_request_customer_deactivation($1,$2,$3,$4,$5,$6) data',args);expect((await ask()).rows[0].data.id).toBe(request);await ask();
 await denied(()=>deliverVisit(v),/baja|recuperar/);await actor(owner);let state=await serviceState(v.customer);expect(state).toMatchObject({active:true,pending_recovery:true,held:2,can_approve:false});
 await denied(()=>db.query("select public.customer_review_deactivation($1,$2,true,'Recibido')",[tenant,request]),/recuperaci/);
 await actor(driver);await deliverVisit(v,{q:0,r:2,total:0,paid:0});await actor(owner);expect((await serviceState(v.customer)).can_approve).toBe(true);
 await db.query("select public.customer_review_deactivation($1,$2,true,'Todo recuperado')",[tenant,request]);state=await serviceState(v.customer);expect(state).toMatchObject({active:false,pending_recovery:false,held:0});
 expect(Number((await db.query('select sum(balance) balance from public.customer_sale_balances where customer_id=$1',[v.customer])).rows[0].balance)).toBe(100);
 const id=crypto.randomUUID(),activate=()=>db.query('select public.owner_reactivate_customer($1,$2,$3,$4)',[tenant,id,v.customer,request]);await activate();await activate();expect((await serviceState(v.customer)).active).toBe(true);
 await denied(()=>db.query('select public.owner_remove_customer($1,$2)',[tenant,v.customer]),/Primero retira/);
 const removed=(await db.query("insert into public.customers(tenant_id,name,address) values($1,'Cliente de papelera','Calle 1') returning id",[tenant])).rows[0].id;await db.query('select public.owner_remove_customer($1,$2)',[tenant,removed]);await denied(()=>db.query('select public.owner_reactivate_customer($1,$2,$3,null)',[tenant,crypto.randomUUID(),removed]),/papelera/);
});
it('solicitud requiere parada vigente y el jefe ve solo recuperaciones de su empresa',async()=>{
 const v=await deliveryFixture();await db.exec('reset role');await db.query('update public.route_stops set version=2 where trip_id=$1',[v.trip]);await actor(driver);
 await denied(()=>db.query("select public.assistant_request_customer_deactivation($1,$2,$3,$4,1,'Motivo')",[tenant,crypto.randomUUID(),v.trip,v.customer]),/parada cambio/);
 await db.query("select public.assistant_request_customer_deactivation($1,$2,$3,$4,2,'Motivo')",[tenant,crypto.randomUUID(),v.trip,v.customer]);
 await actor(otherOwner);await denied(()=>serviceState(v.customer),/Solo el jefe/);await denied(()=>db.query('select public.owner_recovery_inbox($1,0)',[tenant]),/Solo el jefe/);
 await actor(owner);expect((await db.query('select public.owner_recovery_inbox($1,0) data',[tenant])).rows[0].data.count).toBe(1);
});
it('equipo individualizado conserva serie y acuerdo; reintentar asignacion no revierte precio editado',async()=>{
 await actor(owner);const equipment=crypto.randomUUID(),request=crypto.randomUUID(),agreement=crypto.randomUUID(),customer=(await db.query('select id from public.customers where tenant_id=$1',[tenant])).rows[0].id;
 await db.query("select public.inventory_save_dispenser($1,$2,$3,'Frio calor','SERIE-PRUEBA','company','depot',null,null,null,0)",[tenant,crypto.randomUUID(),equipment]);
 const args=[tenant,request,agreement,customer,equipment,'Condiciones del jefe'];
 const assign=()=>db.query('select public.owner_assign_rental_agreement($1,$2,$3,$4,null,$5,1800,null,null,$6) id',args);
 expect((await assign()).rows[0].id).toBe(equipment);const panel=await rentalPanel({customer}),contract=panel.contracts[0];expect(contract).toMatchObject({source:'equipment',id:equipment,monthly:1800,terms:'Condiciones del jefe'});expect(contract.anchor).toBeTruthy();
 await db.query('select public.owner_edit_rental_agreement($1,$2,$3,$4,$5,$6,1800,$7,2000,$8)',[tenant,crypto.randomUUID(),customer,'equipment',equipment,contract.anchor,'Condiciones del jefe','Nuevo acuerdo']);await assign();
 expect((await db.query('select monthly,serial from public.dispensers where id=$1',[equipment])).rows[0]).toMatchObject({monthly:'2000.00',serial:'SERIE-PRUEBA'});
});
async function rentalPanel(v){return (await db.query('select public.owner_customer_rentals($1,$2) data',[tenant,v.customer])).rows[0].data;}
async function billRental(v,c,{id=crypto.randomUUID(),monthly=c.monthly,date}={}){return db.query('select public.owner_charge_rental_period($1,$2,$3,$4,null,$5,coalesce($6::date,current_date),$7,$8) id',[tenant,id,v.customer,c.id,c.next_period,date||null,c.anchor,monthly]);}
it('cuotas del cliente siguen fecha de entrega sin deriva de fin de mes y no se duplican',async()=>{
 const v=await dispenserContract();await db.exec('reset role');await db.query("update public.dispenser_assignments set occurred_on=date '2024-01-31' where id=$1",[v.assignment]);await actor(owner);
 let panel=await rentalPanel(v),contract=panel.contracts[0];expect(contract).toMatchObject({anchor:'2024-01-31',period_start:'2024-01-31',period_end:'2024-02-29',next_period:0});
 const id=crypto.randomUUID();await billRental(v,contract,{id});await billRental(v,contract,{id});await denied(()=>billRental(v,contract),/ya fue generada/);
 panel=await rentalPanel(v);expect(panel.contracts[0]).toMatchObject({next_period:1,period_start:'2024-02-29',period_end:'2024-03-31'});expect(panel.charges).toHaveLength(1);
 await actor(otherOwner);await denied(()=>rentalPanel(v),/Solo el jefe/);
});
it('jefe edita importe y condiciones con auditoria y no cambia cuotas anteriores',async()=>{
 const v=await dispenserContract(),contract=(await rentalPanel(v)).contracts[0];await billRental(v,contract);
 const id=crypto.randomUUID(),args=[tenant,id,v.customer,'assignment',v.assignment,contract.anchor,1000,'',1500,'Devolucion a convenir'];
 const edit=()=>db.query('select public.owner_edit_rental_agreement($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',args);await edit();await edit();
 const panel=await rentalPanel(v);expect(panel.contracts[0]).toMatchObject({monthly:1500,terms:'Devolucion a convenir'});expect(panel.charges[0].monthly).toBe(1000);
 await denied(()=>billRental(v,{...contract,next_period:1},{monthly:1000}),/alquiler cambio/);
 await denied(()=>db.query('select public.owner_edit_rental_agreement($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',[...args.slice(0,1),crypto.randomUUID(),...args.slice(2)]),/alquiler cambio/);
 expect((await db.query('select count(*) n from public.rental_agreement_changes')).rows[0].n).toBe(1);
});
it('asignar dispenser y acuerdo es atomico e idempotente aunque falle el registro de condiciones',async()=>{
 const v=await dispenserContract(),id=crypto.randomUUID(),agreement=crypto.randomUUID();
 const assign=(request=id,terms='Acuerdo libre del jefe')=>db.query("select public.owner_assign_rental_agreement($1,$2,$3,$4,$5,null,2500,current_date,null,$6) id",[tenant,request,agreement,v.customer,v.replacement,terms]);
 await assign();await assign();const panel=await rentalPanel(v);expect(panel.contracts.find(c=>c.id===id)).toMatchObject({monthly:2500,terms:'Acuerdo libre del jefe'});
 await db.query("select public.inventory_record_stock($1,$2,'receive',null,null,$3,'',current_date)",[tenant,crypto.randomUUID(),JSON.stringify([{product_id:v.replacement,quantity:1}])]);
 const failed=crypto.randomUUID();await denied(()=>assign(failed),/ID de acuerdo/);
 expect((await db.query('select * from public.dispenser_assignments where id=$1',[failed])).rows).toHaveLength(0);
 expect(Number((await db.query('select depot_ready from public.inventory_owned_stock where product_id=$1',[v.replacement])).rows[0].depot_ready)).toBe(1);
});
async function sharePosition(v,session,{lat=-34.6,lng=-58.4,accuracy=15,offset=0,customer=v.customer}={}){
 return (await db.query("select public.assistant_publish_trip_position($1,$2,$3,$4,$5,$6,now()+make_interval(secs=>$7),$8) result",[tenant,v.trip,session,lat,lng,accuracy,offset,customer])).rows[0].result;
}
it('ubicacion compartida requiere reparto activo aceptado, sesion explicita y permiso de empresa',async()=>{
 const v=await deliveryFixture(),session=crypto.randomUUID();
 await denied(()=>sharePosition(v,session),/no autorizada/);
 await db.query('select public.assistant_start_trip_sharing($1,$2,$3)',[tenant,v.trip,session]);
 expect(await sharePosition(v,session)).toMatchObject({updated:true});
 expect((await db.query('select * from public.driver_positions')).rows).toHaveLength(1);
 await actor(otherOwner);await denied(()=>db.query('select public.owner_live_trip_positions($1)',[tenant]),/Solo el jefe/);
 expect((await db.query('select * from public.driver_positions')).rows).toHaveLength(0);
 await actor(owner);const list=(await db.query('select public.owner_live_trip_positions($1) result',[tenant])).rows[0].result;
 expect(list.items).toHaveLength(1);expect(list.items[0]).toMatchObject({latitude:-34.6,longitude:-58.4,customer:'Cliente A'});
 await actor(driver);await db.query('select public.assistant_stop_trip_sharing($1,$2,$3)',[tenant,v.trip,session]);
 await denied(()=>sharePosition(v,session),/detenida/);
 await denied(()=>db.query('select public.assistant_start_trip_sharing($1,$2,$3)',[tenant,v.trip,session]),/ya termino/);
 await actor(owner);expect((await db.query('select public.owner_live_trip_positions($1) result',[tenant])).rows[0].result.items[0].latitude).toBeNull();
});
it('GPS descarta lecturas malas, fuera de orden o demasiado frecuentes y no afecta stock',async()=>{
 const v=await deliveryFixture(),session=crypto.randomUUID();await db.query('select public.assistant_start_trip_sharing($1,$2,$3)',[tenant,v.trip,session]);
 for(const values of [{accuracy:101},{lat:100},{offset:-31},{offset:6}])await denied(()=>sharePosition(v,session,values),/GPS impreciso/);
 expect(await sharePosition(v,session)).toMatchObject({updated:true});
 expect(await sharePosition(v,session,{offset:1})).toMatchObject({updated:false});
 expect(await sharePosition(v,session,{offset:-1})).toMatchObject({updated:false});
 await db.exec('reset role');await db.query("update public.driver_positions set updated_at=now()-interval '91 seconds' where trip_id=$1",[v.trip]);await actor(owner);
 expect((await db.query('select public.owner_live_trip_positions($1) result',[tenant])).rows[0].result.items[0].latitude).toBeNull();
 await actor(driver);expect(await sharePosition(v,session,{offset:1})).toMatchObject({updated:true});
 const stock=(await preview(v.trip)).rows[0].result.stock[0];expect(stock.ready).toBe(5);expect(stock.empties).toBe(0);
});
it('sesion vieja no detiene otra y revocacion oculta inmediatamente GPS y bloquea nuevos puntos',async()=>{
 const v=await deliveryFixture(),old=crypto.randomUUID(),current=crypto.randomUUID();
 await db.query('select public.assistant_start_trip_sharing($1,$2,$3)',[tenant,v.trip,old]);await sharePosition(v,old);
 await db.query('select public.assistant_start_trip_sharing($1,$2,$3)',[tenant,v.trip,current]);await sharePosition(v,current);
 await db.query('select public.assistant_stop_trip_sharing($1,$2,$3)',[tenant,v.trip,old]);expect((await db.query('select * from public.driver_positions')).rows).toHaveLength(1);
 await actor(owner);await db.query('select public.owner_revoke_trip_invitation($1,$2,$3)',[tenant,v.trip,crypto.randomUUID()]);
 expect((await db.query('select * from public.driver_positions')).rows).toHaveLength(0);
 expect((await db.query('select public.owner_live_trip_positions($1) result',[tenant])).rows[0].result.items).toHaveLength(0);
 await actor(driver);await denied(()=>sharePosition(v,current),/no autorizada/);
 await db.exec('reset role');await db.query("update public.trip_invitations set state='accepted',revoked_at=null,answered_at=now() where trip_id=$1",[v.trip]);await actor(driver);await denied(()=>sharePosition(v,current),/detenida/);
 await db.query('select public.assistant_stop_trip_sharing($1,$2,$3)',[tenant,v.trip,current]);
});
async function routeChangeFixture(){
 const trip=await assigned();await actor(driver);await answer(trip);
 await actor(owner);const customer=(await db.query('select id from public.customers where tenant_id=$1',[tenant])).rows[0].id;
 return {trip,customer};
}
it('cambios de jefe: genera datos/horario/retiro atomicos, lectura solo chofer aceptado',async()=>{
 const v=await routeChangeFixture();
 await db.query("update public.customers set phone='123' where id=$1",[v.customer]);
 await db.query("update public.customers set phone='123' where id=$1",[v.customer]);
 await db.query("select public.customer_set_visit_window($1,$2,time '08:00',time '18:30')",[tenant,v.customer]);
 await db.exec('reset role');await db.query('update public.route_stops set active=false where trip_id=$1',[v.trip]);await actor(owner);
 // Simulate the same authorized owner operation (the direct stop table is RPC-only).
 await db.query("update public.customers set phone='456' where id=$1",[v.customer]);
 await actor(driver);let result=(await db.query('select public.assistant_route_changes($1,$2) v',[tenant,v.trip])).rows[0].v;
 expect(result.items.map(e=>e.kind).sort()).toEqual(['customer_updated','stop_removed','visit_window_updated']);
 expect(result.push_enabled).toBe(false);
 await db.query('select public.assistant_read_route_changes($1,$2,$3)',[tenant,v.trip,result.items.map(e=>e.id)]);
 expect((await db.query('select public.assistant_route_changes($1,$2) v',[tenant,v.trip])).rows[0].v.unread).toBe(0);
 await actor(second);await denied(()=>db.query('select public.assistant_route_changes($1,$2)',[tenant,v.trip]),/no accesible/);
 await actor(owner);await db.query('select public.owner_revoke_trip_invitation($1,$2,$3)',[tenant,v.trip,crypto.randomUUID()]);await actor(driver);
 await denied(()=>db.query('select public.assistant_route_changes($1,$2)',[tenant,v.trip]),/no accesible/);
});
it('push de cambios exige opt-in y revalida permiso, lectura y finalizacion',async()=>{
 const v=await routeChangeFixture();await db.exec('reset role');
 await db.exec("update private.route_change_config set enabled=true;update private.web_push_config set enabled=true;");
 await db.query("insert into private.web_push_subscriptions(user_id,endpoint,p256dh,auth_key) values($1,'https://fcm.googleapis.com/fictional','fake','fake')",[driver]);
 await actor(owner);await db.query("update public.customers set phone='111' where id=$1",[v.customer]);
 await db.exec('reset role;set local role service_role');expect((await db.query('select public.push_claim_route_changes() v')).rows[0].v).toEqual([]);
 await actor(driver);await db.query('select public.assistant_set_route_change_push(true)');
 await actor(owner);await db.query("update public.customers set phone='222' where id=$1",[v.customer]);
 await db.exec('reset role;set local role service_role');const jobs=(await db.query('select public.push_claim_route_changes() v')).rows[0].v;expect(jobs.length).toBeGreaterThan(0);
 const j=jobs[0];expect((await db.query('select public.push_route_change_valid($1,$2) v',[j.id,j.claim_token])).rows[0].v).toBe(true);
 await actor(driver);await db.query('select public.assistant_set_route_change_push(false)');
 await db.exec('reset role;set local role service_role');expect((await db.query('select public.push_route_change_valid($1,$2) v',[j.id,j.claim_token])).rows[0].v).toBe(false);
 await actor(second);await denied(()=>db.query('select public.push_claim_route_changes()'),/permission denied/);
 await denied(()=>db.query('select * from private.route_change_events'),/permission denied/);
});
it('fecha historica: jefe guarda sin cambiar alta y no admite futuro ni otra empresa',async()=>{
 await actor(owner);
 const before=(await db.query('select id,created_at,customer_since from public.customers where tenant_id=$1',[tenant])).rows[0];
 expect(before.customer_since).toBeNull();
 await db.query("update public.customers set customer_since=date '2019-06-12' where id=$1",[before.id]);
 const after=(await db.query('select created_at,customer_since from public.customers where id=$1',[before.id])).rows[0];
 expect(after.created_at).toEqual(before.created_at);expect(String(after.customer_since)).toContain('2019');
 await denied(()=>db.query('update public.customers set customer_since=current_date+2 where id=$1',[before.id]),/customers_since_valid/);
 await actor(otherOwner);
 expect((await db.query("update public.customers set customer_since=date '2020-01-01' where id=$1 returning id",[before.id])).rows).toHaveLength(0);
 await actor(owner);
 await db.query('update public.customers set customer_since=null where id=$1',[before.id]);
 expect((await db.query('select customer_since from public.customers where id=$1',[before.id])).rows[0].customer_since).toBeNull();
});
const owner='00000000-0000-0000-0000-000000000001',otherOwner='00000000-0000-0000-0000-000000000002',driver='00000000-0000-0000-0000-000000000003',second='00000000-0000-0000-0000-000000000004',unconfirmed='00000000-0000-0000-0000-000000000005';
const tenant='10000000-0000-0000-0000-000000000001',other='10000000-0000-0000-0000-000000000002';
async function actor(id){await db.exec(`reset role; select set_config('request.jwt.claim.sub','${id}',true); set local role authenticated;`);}
async function link(t,u,active=true,request=crypto.randomUUID()){return db.query('select public.owner_set_assistant_link($1,$2,$3,$4) as id',[t,`HT-${u}`,active,request]);}
async function assigned(){
 await actor(owner);await link(tenant,driver);
 const customer=(await db.query('select id from public.customers where tenant_id=$1',[tenant])).rows[0].id;
 const trip=crypto.randomUUID();await db.query('select public.inventory_create_trip($1,$2,$3,$4,current_date,$5)',[tenant,trip,driver,'Ruta de prueba',[customer]]);return trip;
}
async function answer(trip,accept=true,request=crypto.randomUUID()){return db.query('select public.assistant_answer_trip_invitation($1,$2,$3,$4) as state',[tenant,trip,accept,request]);}
async function preview(trip){return db.query('select public.assistant_open_trip($1,$2) as result',[tenant,trip]);}
async function denied(action,pattern){await db.exec('savepoint denied');await expect(action()).rejects.toThrow(pattern);await db.exec('rollback to savepoint denied; release savepoint denied');}
async function extraVisit(customer){
 await actor(owner);const id=crypto.randomUUID(),product=crypto.randomUUID();
 await db.query("select public.inventory_create_product($1,$2,'Agua extra',100,'unidad',true)",[tenant,product]);
 const customerId=customer??(await db.query('select id from public.customers where tenant_id=$1 order by name limit 1',[tenant])).rows[0].id;
 const items=JSON.stringify([{product_id:product,quantity:2}]);
 await db.query("select public.owner_request_extra_visit($1,$2,$3,current_date,$4,'Llamo antes de la visita')",[tenant,id,customerId,items]);return {id,customer:customerId,items};
}
async function dispenserContract(){
 await actor(owner);const old=crypto.randomUUID(),replacement=crypto.randomUUID(),assignment=crypto.randomUUID(),customer=(await db.query('select id from public.customers where tenant_id=$1 order by name limit 1',[tenant])).rows[0].id;
 for(const product of [old,replacement]){
  await db.query("select public.catalog_create_item($1,$2,'Dispenser',0,'unidad',false,'dispenser')",[tenant,product]);
  await db.query("select public.inventory_record_stock($1,$2,'receive',null,null,$3,'',current_date-10)",[tenant,crypto.randomUUID(),JSON.stringify([{product_id:product,quantity:1}])]);
 }
 await db.query("select public.inventory_assign_dispenser_model($1,$2,$3,$4,'rental',1000,current_date-10,null)",[tenant,assignment,old,customer]);
 return {old,replacement,assignment,customer};
}
async function exchange(v,{id=crypto.randomUUID(),send=crypto.randomUUID(),state='good',trip=null}={}){
 await db.query("select public.inventory_exchange_dispenser($1,$2,$3,$4,$5,case when $8::uuid is not null then current_date else current_date-1 end,$6,$7,'Cambio de prueba',$8)",[tenant,id,send,v.assignment,v.replacement,state,state==='broken'?'customer':null,trip]);return {id,send};
}
beforeAll(async()=>{
 await db.exec("set timezone='America/Argentina/Buenos_Aires'");
 await db.exec(`create role anon; create role authenticated; create role service_role; create schema auth;
 create table auth.users(id uuid primary key,email text,raw_user_meta_data jsonb default '{}',email_confirmed_at timestamptz,deleted_at timestamptz,banned_until timestamptz);
 create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $$;
 create function auth.jwt() returns jsonb language sql stable as $$ select coalesce(nullif(current_setting('request.jwt.claims',true),''),'{}')::jsonb $$;
 create table auth.mfa_factors(id uuid primary key default gen_random_uuid(),user_id uuid references auth.users(id),factor_type text,status text);
 grant usage on schema auth,public to authenticated,anon;`);
 for(const file of (await readdir(new URL('../supabase/migrations/',import.meta.url))).filter(f=>f.endsWith('.sql')).sort())await db.exec(await readFile(new URL(`../supabase/migrations/${file}`,import.meta.url),'utf8'));
},30000);
afterAll(async()=>{await db.close();});
beforeEach(async()=>{
 await db.exec(`begin; insert into auth.users(id,email_confirmed_at) values('${owner}',now()),('${otherOwner}',now()),('${driver}',now()),('${second}',now()),('${unconfirmed}',null);
 insert into public.tenants(id,name) values('${tenant}','Empresa A'),('${other}','Empresa B');
 insert into public.licenses(tenant_id,kind,status,driver_limit) values('${tenant}','permanent','active',1),('${other}','permanent','active',1);
 insert into public.tenant_members(tenant_id,user_id,role) values('${tenant}','${owner}','owner'),('${other}','${otherOwner}','owner');
 insert into public.customers(tenant_id,name,address) values('${tenant}','Cliente A','Direccion A'),('${other}','Cliente B','Direccion B');`);
});
afterEach(async()=>{await db.exec('rollback; reset role;');});
it('MFA admin se exige solo tras verificar TOTP y conserva descubrimiento de rol en AAL1',async()=>{
 await platformAdmin();expect((await db.query('select public.admin_mfa_state() state')).rows[0].state).toEqual({enabled:false,allowed:true});
 await db.exec('reset role');await db.query("insert into auth.mfa_factors(user_id,factor_type,status) values($1,'totp','unverified')",[otherOwner]);await actor(otherOwner);
 expect((await db.query('select public.admin_mfa_state() state')).rows[0].state.allowed).toBe(true);
 await db.exec("reset role;update auth.mfa_factors set status='verified'");await actor(otherOwner);
 expect((await db.query('select public.is_platform_admin() admin')).rows[0].admin).toBe(true);
 expect((await db.query('select public.admin_mfa_state() state')).rows[0].state).toEqual({enabled:true,allowed:false});
 for(const sql of ['select public.admin_directory()','select public.admin_recycle_bin()','select public.admin_account_usage()','select public.admin_access_history()'])await denied(()=>db.query(sql),/denegado|superadministracion/);
 expect((await db.query("update public.licenses set status='suspended' where tenant_id=$1 returning tenant_id",[tenant])).rows).toHaveLength(0);
 await denied(()=>db.query('select * from auth.mfa_factors'),/permission denied/);
 await db.exec(`select set_config('request.jwt.claims','{"aal":"aal2"}',true)`);
 expect((await db.query('select public.admin_mfa_state() state')).rows[0].state).toEqual({enabled:true,allowed:true});
 expect((await db.query('select public.admin_directory() items')).rows[0].items).toHaveLength(2);
 expect((await db.query("update public.licenses set status='suspended' where tenant_id=$1 returning tenant_id",[tenant])).rows).toHaveLength(1);
});
it('AAL2 no concede rol admin a un jefe y MFA de jefe no cambia sus permisos comerciales',async()=>{
 await db.exec('reset role');await db.query("insert into auth.mfa_factors(user_id,factor_type,status) values($1,'totp','verified')",[owner]);await actor(owner);
 expect((await db.query('select count(*)::int n from public.customers where tenant_id=$1',[tenant])).rows[0].n).toBe(1);
 await db.exec(`select set_config('request.jwt.claims','{"aal":"aal2"}',true)`);
 expect((await db.query('select public.is_platform_admin() admin')).rows[0].admin).toBe(false);
 await denied(()=>db.query('select public.admin_mfa_state()'),/superadministracion/);
 await denied(()=>db.query('select public.admin_directory()'),/denegado/);
});
it('uso por cuenta solo admite superadmin y cuenta cada inventario una sola vez',async()=>{
 await actor(owner);const c=(await db.query('select id from public.customers where tenant_id=$1',[tenant])).rows[0].id,product=crypto.randomUUID();
 await db.query("select public.inventory_create_product($1,$2,'Bidon',100,'unidad',true)",[tenant,product]);
 await db.query("select public.inventory_record_stock($1,$2,'receive_empty',null,null,$3,'',current_date)",[tenant,crypto.randomUUID(),JSON.stringify([{product_id:product,quantity:10}])]);
 await db.query("select public.inventory_assign_existing_containers($1,$2,$3,$4,'depot_empty',current_date,'Conteo existente')",[tenant,crypto.randomUUID(),c,JSON.stringify([{product_id:product,quantity:2}])]);
 await denied(()=>db.query('select public.admin_account_usage()'),/Solo superadministracion/);
 await link(tenant,driver);await actor(driver);await denied(()=>db.query('select public.admin_account_usage()'),/Solo superadministracion/);
 await platformAdmin();const report=(await db.query('select public.admin_account_usage() result')).rows[0].result;
 const a=report.items.find(i=>i.tenant_id===tenant),b=report.items.find(i=>i.tenant_id===other);
 expect(a).toMatchObject({active_products:1,stock_total:10,depot_empty:8,truck:0,customers:2,trips_created:0});expect(b.stock_total).toBe(0);
 await denied(()=>db.query("select public.admin_account_usage(current_date,-1,'')"),/invalida/);
 expect(c).toBeTruthy();
});
it('recorridos creados y de servicio se distinguen por dia argentino incluyendo eliminados',async()=>{
 const trip=await assigned();await db.exec('reset role');await db.query("update public.inventory_trips set created_at='2026-10-28T02:59:59Z',service_date='2026-10-28' where id=$1",[trip]);await platformAdmin();
 const report=async date=>(await db.query("select public.admin_account_usage($1,0,'Empresa A') result",[date])).rows[0].result.items[0];
 expect(await report('2026-10-27')).toMatchObject({trips_created:1,trips_scheduled:0});expect(await report('2026-10-28')).toMatchObject({trips_created:0,trips_scheduled:1,trips_planned:1});
 await actor(owner);await db.query('select public.owner_remove_trip($1,$2)',[tenant,trip]);await platformAdmin();
 expect(await report('2026-10-27')).toMatchObject({trips_created:1,trips_created_removed:1});expect(await report('2026-10-28')).toMatchObject({trips_scheduled:0,trips_closed:0});
});
it('un jefe no puede borrar fisicamente clientes ni productos y conserva la via de papelera',async()=>{
 await actor(owner);const c=(await db.query('select id from public.customers where tenant_id=$1',[tenant])).rows[0].id;
 const product=crypto.randomUUID();await db.query("select public.inventory_create_product($1,$2,'Producto',100,'unidad',true)",[tenant,product]);
 await denied(()=>db.query('delete from public.customers where tenant_id=$1 and id=$2',[tenant,c]),/permission denied/);
 await denied(()=>db.query('delete from public.products where tenant_id=$1 and id=$2',[tenant,product]),/permission denied/);
 await db.query('select public.owner_remove_customer($1,$2)',[tenant,c]);
 expect((await db.query('select active,removed_at from public.customers where id=$1',[c])).rows[0]).toMatchObject({active:false,removed_at:expect.anything()});
});
async function platformAdmin(){await db.exec('reset role');await db.query('insert into public.platform_admins(user_id) values($1) on conflict do nothing',[otherOwner]);await actor(otherOwner);}
it('papelera privada: solo superadmin puede listar y recuperar un cliente, con reintento',async()=>{
 await actor(owner);const c=(await db.query('select id from public.customers where tenant_id=$1',[tenant])).rows[0].id;
 await db.query('select public.owner_remove_customer($1,$2)',[tenant,c]);
 await denied(()=>db.query('update public.customers set active=true where tenant_id=$1 and id=$2',[tenant,c]),/Solo superadministracion/);
 await denied(()=>db.query('select public.admin_recycle_bin()'),/Solo superadministracion/);
 await denied(()=>db.query('select * from private.recycle_bin'),/permission denied/);
 await platformAdmin();const items=(await db.query('select public.admin_recycle_bin() as result')).rows[0].result.items;
 expect(items).toHaveLength(1);expect(items[0].recoverable).toBe(true);expect(items[0].kind).toBe('customer');
 expect(new Date(items[0].expires_at)-new Date(items[0].deleted_at)).toBe(10*86400000);
 for(let i=0;i<2;i++)expect((await db.query('select public.admin_restore_removed($1) id',[items[0].id])).rows[0].id).toBe(c);
 expect((await db.query('select public.admin_recycle_bin() result')).rows[0].result.count).toBe(0);
 await actor(owner);expect((await db.query('select active,removed_at from public.customers where id=$1',[c])).rows[0]).toEqual({active:true,removed_at:null});
});
it('recuperar un plan devuelve paradas y exige nueva aceptacion sin cargar camion',async()=>{
 const trip=await assigned();await actor(driver);await answer(trip);await actor(owner);
 await db.query('select public.owner_remove_trip($1,$2)',[tenant,trip]);await platformAdmin();
 const item=(await db.query('select public.admin_recycle_bin() result')).rows[0].result.items[0];
 await db.query('select public.admin_restore_removed($1)',[item.id]);
 await db.exec('reset role');
 expect((await db.query('select status,started_at,removed_at from public.inventory_trips where id=$1',[trip])).rows[0]).toEqual({status:'planned',started_at:null,removed_at:null});
 expect((await db.query('select state from public.trip_invitations where trip_id=$1',[trip])).rows[0].state).toBe('pending');
 expect((await db.query('select active from public.route_stops where trip_id=$1',[trip])).rows[0].active).toBe(true);
 expect((await db.query('select count(*)::int n from public.inventory_operations where trip_id=$1',[trip])).rows[0].n).toBe(0);
});
it('el limite de diez dias impide recuperar y una eliminacion nueva no reutiliza el ID anterior',async()=>{
 await actor(owner);const c=(await db.query('select id from public.customers where tenant_id=$1',[tenant])).rows[0].id;
 await db.query('select public.owner_remove_customer($1,$2)',[tenant,c]);await platformAdmin();
 const first=(await db.query('select public.admin_recycle_bin() result')).rows[0].result.items[0];await db.query('select public.admin_restore_removed($1)',[first.id]);
 await actor(owner);await db.query('select public.owner_remove_customer($1,$2)',[tenant,c]);await platformAdmin();
 const second=(await db.query('select public.admin_recycle_bin() result')).rows[0].result.items[0];expect(second.id).not.toBe(first.id);
 await db.query('select public.admin_restore_removed($1)',[first.id]); // stale retry does not restore second deletion
 expect((await db.query('select public.admin_recycle_bin() result')).rows[0].result.count).toBe(1);
 await db.exec('reset role');await db.query("update private.recycle_bin set expires_at=now() where id=$1",[second.id]);await actor(otherOwner);
 await denied(()=>db.query('select public.admin_restore_removed($1)',[second.id]),/Vencio el plazo/);
 await db.exec('reset role;update private.recycle_bin_config set enabled=true;select private.purge_recycle_bin();');
 expect((await db.query("select count(*)::int n from private.recycle_bin where label<>'Eliminado' or payload is not null")).rows[0].n).toBe(0);
});
it('recuperar un recorrido finalizado conserva cierre y no reactiva clientes eliminados',async()=>{
 const trip=await assigned();await db.exec('reset role');await db.query("update public.inventory_trips set status='closed',started_at=now(),submitted_at=now(),closed_at=now() where id=$1",[trip]);await actor(owner);
 const c=(await db.query('select customer_id from public.route_stops where trip_id=$1',[trip])).rows[0].customer_id;
 await db.query('select public.owner_remove_trip($1,$2)',[tenant,trip]);await db.query('select public.owner_remove_customer($1,$2)',[tenant,c]);await platformAdmin();
 const items=(await db.query('select public.admin_recycle_bin() result')).rows[0].result.items;const trash=items.find(i=>i.kind==='trip');await db.query('select public.admin_restore_removed($1)',[trash.id]);
 await db.exec('reset role');expect((await db.query('select status,closed_at from public.inventory_trips where id=$1',[trip])).rows[0]).toMatchObject({status:'closed',closed_at:expect.anything()});expect((await db.query('select active from public.route_stops where trip_id=$1',[trip])).rows[0].active).toBe(false);
});
it('purga vencida destruye copia recuperable sin borrar el stock ni operaciones historicas',async()=>{
 const trip=await assigned();await actor(owner);
 const c=(await db.query('select customer_id from public.route_stops where trip_id=$1',[trip])).rows[0].customer_id;
 await db.query('select public.owner_remove_trip($1,$2)',[tenant,trip]);await db.query('select public.owner_remove_customer($1,$2)',[tenant,c]);
 await db.exec("reset role;update private.recycle_bin_config set enabled=true;update private.recycle_bin set expires_at=now();");
 expect((await db.query('select private.purge_recycle_bin() n')).rows[0].n).toBe(2);
 expect((await db.query('select state,payload,label from private.recycle_bin order by kind')).rows).toEqual([{state:'purged',payload:null,label:'Eliminado'},{state:'purged',payload:null,label:'Eliminado'}]);
 expect((await db.query('select name,address,phone from public.customers where id=$1',[c])).rows[0]).toEqual({name:'Cliente eliminado',address:'Eliminada',phone:''});
 expect((await db.query('select name from public.inventory_trips where id=$1',[trip])).rows[0].name).toBe('Recorrido eliminado');
 expect((await db.query('select count(*)::int n from public.inventory_trip_customers where trip_id=$1',[trip])).rows[0].n).toBe(1);
 expect((await db.query('select private.purge_recycle_bin() n')).rows[0].n).toBe(0);
 await platformAdmin();const id=(await db.exec('reset role;select id from private.recycle_bin limit 1'))[1].rows[0].id;await actor(otherOwner);await denied(()=>db.query('select public.admin_restore_removed($1)',[id]),/Vencio el plazo/);
});
it('purga no afecta registros antes de diez dias, nace apagada y no es invocable por jefe',async()=>{
 await actor(owner);const c=(await db.query('select id from public.customers where tenant_id=$1',[tenant])).rows[0].id;await db.query('select public.owner_remove_customer($1,$2)',[tenant,c]);
 await denied(()=>db.query('select private.purge_recycle_bin()'),/permission denied/);
 await db.exec('reset role');expect((await db.query('select private.purge_recycle_bin() n')).rows[0].n).toBe(0);
 await db.exec('update private.recycle_bin_config set enabled=true');expect((await db.query('select private.purge_recycle_bin() n')).rows[0].n).toBe(0);
 expect((await db.query('select payload is not null intact from private.recycle_bin')).rows[0].intact).toBe(true);
});
it('el jefe elimina un plan sin borrar clientes ni movimientos y el reintento es seguro',async()=>{
 const trip=await assigned();await actor(owner);
 await db.query('select public.owner_remove_trip($1,$2)',[tenant,trip]);
 await db.query('select public.owner_remove_trip($1,$2)',[tenant,trip]);
 expect((await db.query('select status,removed_at from public.inventory_trips where id=$1',[trip])).rows[0]).toMatchObject({status:'closed',removed_at:expect.anything()});
 await db.exec('reset role');
 expect((await db.query('select state from public.trip_invitations where trip_id=$1',[trip])).rows[0].state).toBe('revoked');
 expect((await db.query('select active from public.route_stops where trip_id=$1',[trip])).rows[0].active).toBe(false);
 expect((await db.query('select count(*)::int n from public.customers where tenant_id=$1',[tenant])).rows[0].n).toBe(1);
});
it('chofer y otro jefe no pueden eliminar recorridos ajenos',async()=>{
 const trip=await assigned();await actor(driver);
 await denied(()=>db.query('select public.owner_remove_trip($1,$2)',[tenant,trip]),/Solo el jefe/);
 await actor(otherOwner);await denied(()=>db.query('select public.owner_remove_trip($1,$2)',[tenant,trip]),/Solo el jefe/);
});
it('no elimina reparto cargado ni cliente de un reparto en marcha',async()=>{
 const trip=await assigned();await actor(driver);await answer(trip);await actor(owner);
 const product=crypto.randomUUID(),items=JSON.stringify([{product_id:product,quantity:2}]);
 await db.query("select public.inventory_create_product($1,$2,'Agua',100,'unidad',true)",[tenant,product]);
 await db.query("select public.inventory_post($1,$2,'receive',null,null,$3,'')",[tenant,crypto.randomUUID(),items]);
 await db.query("select public.inventory_post($1,$2,'load',$3,null,$4,'')",[tenant,crypto.randomUUID(),trip,items]);
 await denied(()=>db.query('select public.owner_remove_trip($1,$2)',[tenant,trip]),/Primero finaliza/);
 const c=(await db.query('select customer_id from public.route_stops where trip_id=$1',[trip])).rows[0].customer_id;
 await denied(()=>db.query('select public.owner_remove_customer($1,$2)',[tenant,c]),/reparto en curso/);
 expect((await db.query('select removed_at from public.inventory_trips where id=$1',[trip])).rows[0].removed_at).toBeNull();
});
it('eliminar cliente retira paradas futuras pero conserva su registro y es idempotente',async()=>{
 const trip=await assigned();await actor(owner);const c=(await db.query('select customer_id from public.route_stops where trip_id=$1',[trip])).rows[0].customer_id;
 for(let i=0;i<2;i++)await db.query('select public.owner_remove_customer($1,$2)',[tenant,c]);
 expect((await db.query('select active from public.customers where id=$1',[c])).rows[0].active).toBe(false);
 expect((await db.query('select active from public.route_stops where trip_id=$1',[trip])).rows[0].active).toBe(false);
});
it('eliminar cliente no evita recuperar dispenser y no permite acceso ajeno',async()=>{
 const v=await dispenserContract();
 await denied(()=>db.query('select public.owner_remove_customer($1,$2)',[tenant,v.customer]),/recuperar/);
 await actor(otherOwner);await denied(()=>db.query('select public.owner_remove_customer($1,$2)',[tenant,v.customer]),/Solo el jefe/);
});
it('confirma reintentos de plantilla y reparto aunque el cliente haya sido dado de baja despues',async()=>{
 await actor(owner);const c=(await db.query('select id from public.customers where tenant_id=$1',[tenant])).rows[0].id;
 const direct=crypto.randomUUID(),captured=crypto.randomUUID(),trip=crypto.randomUUID();
 await db.query("select public.owner_save_route_template($1,$2,'Semanal',$3)",[tenant,direct,[c]]);
 await db.query("select public.owner_create_ordered_trip($1,$2,$3,'Semanal',current_date,$4)",[tenant,trip,owner,[c]]);
 await db.query("select public.owner_template_from_trip($1,$2,$3,'Copia semanal')",[tenant,captured,trip]);
 await db.exec('reset role');await db.query('update public.customers set active=false,pending_recovery=true where id=$1',[c]);await actor(owner);
 expect((await db.query("select public.owner_save_route_template($1,$2,'Semanal',$3) as id",[tenant,direct,[c]])).rows[0].id).toBe(direct);
 expect((await db.query("select public.owner_template_from_trip($1,$2,$3,'Copia semanal') as id",[tenant,captured,trip])).rows[0].id).toBe(captured);
 expect((await db.query("select public.owner_create_ordered_trip($1,$2,$3,'Semanal',current_date,$4) as id",[tenant,trip,owner,[c]])).rows[0].id).toBe(trip);
 expect((await db.query('select * from public.inventory_operations')).rows).toHaveLength(0);
});
it('plantilla conserva orden, no crea ventas ni carga y niega otro jefe/chofer',async()=>{
 await actor(owner);const c=(await db.query('select id from public.customers where tenant_id=$1',[tenant])).rows[0].id;
 const secondCustomer=(await db.query("insert into public.customers(tenant_id,name,address) values($1,'Cliente C','Direccion C') returning id",[tenant])).rows[0].id;
 const id=crypto.randomUUID();await db.query("select public.owner_save_route_template($1,$2,'Lunes',$3)",[tenant,id,[secondCustomer,c]]);
 await db.query("select public.owner_save_route_template($1,$2,'Lunes',$3)",[tenant,id,[secondCustomer,c]]);
 expect((await db.query('select public.owner_route_templates($1) as value',[tenant])).rows[0].value[0].customers).toEqual([secondCustomer,c]);
 expect((await db.query('select * from public.inventory_operations')).rows).toHaveLength(0);
 await actor(otherOwner);await denied(()=>db.query('select public.owner_route_templates($1)',[tenant]),/Solo el jefe/);
 await actor(driver);expect((await db.query('select * from public.route_templates')).rows).toHaveLength(0);
});
it('nuevo reparto conserva orden elegido y reintento no reordena un reparto existente',async()=>{
 await actor(owner);const c=(await db.query('select id from public.customers where tenant_id=$1',[tenant])).rows[0].id;
 const c2=(await db.query("insert into public.customers(tenant_id,name,address) values($1,'Cliente C','Direccion C') returning id",[tenant])).rows[0].id;
 const trip=crypto.randomUUID(),ids=[c2,c];await db.query("select public.owner_create_ordered_trip($1,$2,$3,'Orden manual',current_date,$4)",[tenant,trip,owner,ids]);
 expect((await db.query('select customer_id from public.route_stops where trip_id=$1 order by position',[trip])).rows.map(r=>r.customer_id)).toEqual(ids);
 await db.exec('reset role');await db.query('update public.route_stops set position=position+10 where trip_id=$1',[trip]);await actor(owner);
 await db.query("select public.owner_create_ordered_trip($1,$2,$3,'Orden manual',current_date,$4)",[tenant,trip,owner,ids]);
 expect((await db.query('select min(position) as pos from public.route_stops where trip_id=$1',[trip])).rows[0].pos).toBe(11);
 await denied(()=>db.query("select public.owner_create_ordered_trip($1,$2,$3,'Orden manual',current_date,$4)",[tenant,trip,owner,[c,c2]]),/otro orden/);
 const template=crypto.randomUUID();await db.query("select public.owner_template_from_trip($1,$2,$3,'Repetir')",[tenant,template,trip]);
 expect((await db.query('select public.owner_route_templates($1) as value',[tenant])).rows[0].value[0].customers).toEqual(ids);
});
it('preserva identidad y vinculo con otro jefe al quitar de una lista',async()=>{
 await actor(owner);await link(tenant,driver);await actor(otherOwner);await link(other,driver);
 await actor(driver);expect((await db.query('select public.assistant_my_chiefs() as chiefs')).rows[0].chiefs).toHaveLength(2);
 expect((await db.query('select * from public.licenses')).rows).toHaveLength(0);
 expect((await db.query('select * from public.customers')).rows).toHaveLength(0);
 await actor(owner);await link(tenant,driver,false);await actor(driver);
 expect((await db.query('select public.assistant_my_chiefs() as chiefs')).rows[0].chiefs).toHaveLength(1);
 await db.exec('reset role');expect((await db.query('select * from auth.users where id=$1',[driver])).rows).toHaveLength(1);
});
it('reintento idempotente no duplica membresia ni auditoria',async()=>{
 await actor(owner);const request=crypto.randomUUID();await link(tenant,driver,true,request);await link(tenant,driver,true,request);
 expect((await db.query('select * from public.assistant_link_events')).rows).toHaveLength(1);
 const directory=(await db.query('select public.owner_assistant_directory($1) as d',[tenant])).rows[0].d;
 expect(directory.members).toHaveLength(1);expect(directory.license.limit).toBe(1);
});
it('el servidor impide superar cupo aunque se omita la interfaz',async()=>{
 await actor(owner);await link(tenant,driver);
 await expect(link(tenant,second)).rejects.toThrow(/limite de asistentes/);
});
it('soporta ilimitados sin cupo ficticio y bloquea bajar a un plan insuficiente',async()=>{
 await db.exec(`update public.licenses set driver_plan='unlimited' where tenant_id='${tenant}'`);
 await actor(owner);await link(tenant,driver);await link(tenant,second);
 expect((await db.query('select public.owner_assistant_directory($1) as d',[tenant])).rows[0].d.license.limit).toBe(null);
 await db.exec('reset role');await expect(db.exec(`update public.licenses set driver_plan='basic' where tenant_id='${tenant}'`)).rejects.toThrow(/limite es menor/);
});
it('rechaza cuenta sin confirmar y acceso de otra empresa',async()=>{
 await actor(driver);await db.exec('savepoint denied');await expect(link(tenant,second)).rejects.toThrow(/Acceso denegado/);await db.exec('rollback to savepoint denied');
 await actor(owner);await expect(link(tenant,unconfirmed)).rejects.toThrow(/cuenta verificada/);
});
it('no permite quitar mientras tiene reparto sin cerrar',async()=>{
 await actor(owner);await link(tenant,driver);await db.exec('reset role');
 await db.exec(`insert into public.inventory_trips(tenant_id,driver_id,name,service_date) values('${tenant}','${driver}','Reparto de prueba',current_date)`);
 await actor(owner);await expect(link(tenant,driver,false)).rejects.toThrow(/Cerra los repartos/);
});
it('bloquea acceso por asignacion antigua y conserva nombres de jefes',async()=>{
 await actor(owner);await link(tenant,driver);await db.exec('reset role');
 await db.exec(`insert into public.inventory_trips(tenant_id,driver_id,name,service_date) values('${tenant}','${driver}','Asignacion antigua',current_date)`);
 await actor(driver);
 expect((await db.query('select * from public.inventory_trips')).rows).toHaveLength(0);
 expect((await db.query('select * from public.customers')).rows).toHaveLength(0);
 expect((await db.query('select public.assistant_my_chiefs() as chiefs')).rows[0].chiefs).toHaveLength(1);
});
it('la invitacion pendiente solo expone remitente y nombre, no la cartera',async()=>{
 const trip=await assigned();await actor(driver);
 const invites=(await db.query('select public.assistant_trip_invitations() as items')).rows[0].items;
 expect(invites).toHaveLength(1);expect(invites[0].state).toBe('pending');expect(invites[0]).not.toHaveProperty('stops');expect(JSON.stringify(invites)).not.toContain('Direccion A');
 await denied(()=>preview(trip),/Reparto no aceptado/);
});
it('solo el destinatario puede responder y otro jefe no puede retirar',async()=>{
 const trip=await assigned();await actor(second);await denied(()=>answer(trip),/Invitacion no disponible/);
 await actor(otherOwner);await denied(()=>db.query('select public.owner_revoke_trip_invitation($1,$2,$3)',[tenant,trip,crypto.randomUUID()]),/Acceso denegado/);
});
it('aceptar habilita solo resumen asignado y no reabre operaciones antiguas',async()=>{
 const trip=await assigned();await actor(driver);const request=crypto.randomUUID();await answer(trip,true,request);await answer(trip,true,request);
 const result=(await preview(trip)).rows[0].result;expect(result.stops).toHaveLength(1);expect(result.stops[0].name).toBe('Cliente A');expect(JSON.stringify(result)).not.toContain('Cliente B');
 expect((await db.query('select * from public.customers')).rows).toHaveLength(0);
 await denied(()=>db.query('select public.route_manifest($1,$2)',[tenant,trip]),/Reparto no asignado/);
 await denied(()=>db.query('select public.route_publish_position($1,$2,0,0,1)',[tenant,trip]),/Solo el repartidor/);
 await actor(second);await denied(()=>preview(trip),/Reparto no aceptado/);
 await actor(owner);expect((await db.query("select * from public.trip_invitation_events where action='accepted'")).rows).toHaveLength(1);
});
it('rechazar no habilita clientes y permite quitar vinculo sin carga pendiente',async()=>{
 const trip=await assigned();await actor(driver);await answer(trip,false);await denied(()=>preview(trip),/Reparto no aceptado/);
 await actor(owner);await link(tenant,driver,false);
});
it('revocar retira acceso e impide restaurarlo con el reintento de aceptar',async()=>{
 const trip=await assigned();await actor(driver);const request=crypto.randomUUID();await answer(trip,true,request);
 await actor(owner);await db.query('select public.owner_revoke_trip_invitation($1,$2,$3)',[tenant,trip,crypto.randomUUID()]);
 await actor(driver);await denied(()=>preview(trip),/Reparto no aceptado/);expect((await answer(trip,true,request)).rows[0].state).toBe('revoked');
 await denied(()=>answer(trip,true),/respondida o revocada/);
});
it('cerrar reparto o suspender licencia retira acceso al resumen',async()=>{
 const trip=await assigned();await actor(driver);await answer(trip);
 await db.exec(`reset role; update public.licenses set status='suspended' where tenant_id='${tenant}'`);await actor(driver);await denied(()=>preview(trip),/Reparto no aceptado/);
 await db.exec(`reset role; update public.licenses set status='active' where tenant_id='${tenant}'; update public.inventory_trips set status='closed',started_at=now(),submitted_at=now(),closed_at=now() where id='${trip}'`);
 await actor(driver);await denied(()=>preview(trip),/Reparto no aceptado/);expect((await db.query('select public.assistant_trip_invitations() as items')).rows[0].items).toHaveLength(0);
});
it('el jefe no puede cargar un camion pendiente de aceptacion',async()=>{
 const trip=await assigned();await actor(owner);const product=crypto.randomUUID();
 await db.query("select public.inventory_create_product($1,$2,'Agua',100,'unidad',true)",[tenant,product]);
 const items=JSON.stringify([{product_id:product,quantity:2}]);
 await db.query("select public.inventory_post($1,$2,'receive',null,null,$3,'')",[tenant,crypto.randomUUID(),items]);
 await denied(()=>db.query("select public.inventory_post($1,$2,'load',$3,null,$4,'')",[tenant,crypto.randomUUID(),trip,items]),/debe aceptar/);
 await actor(driver);await answer(trip);await actor(owner);
 await db.query("select public.inventory_post($1,$2,'load',$3,null,$4,'')",[tenant,crypto.randomUUID(),trip,items]);
});
it('solicitud extraordinaria es idempotente y no registra stock ni venta',async()=>{
 const v=await extraVisit();await db.query("select public.owner_request_extra_visit($1,$2,$3,current_date,$4,'Llamo antes de la visita')",[tenant,v.id,v.customer,v.items]);
 expect((await db.query('select * from public.extra_visit_events')).rows).toHaveLength(1);
 expect((await db.query('select * from public.inventory_operations')).rows).toHaveLength(0);
 expect((await db.query('select * from public.sales')).rows).toHaveLength(0);
});
it('chofer y otro jefe no pueden leer o crear pedidos de la empresa',async()=>{
 const v=await extraVisit();await actor(driver);expect((await db.query('select * from public.extra_visit_requests')).rows).toHaveLength(0);
 await denied(()=>db.query("select public.owner_request_extra_visit($1,$2,$3,current_date,$4,'')",[tenant,crypto.randomUUID(),v.customer,v.items]),/Acceso denegado/);
 await actor(otherOwner);expect((await db.query('select * from public.extra_visit_requests')).rows).toHaveLength(0);
});
it('asignar pedido no duplica parada existente ni suma stock',async()=>{
 const trip=await assigned(),v=await extraVisit();const event=crypto.randomUUID();
 await db.query("select public.owner_manage_extra_visit($1,$2,$3,'assigned',$4)",[tenant,event,v.id,trip]);
 await db.query("select public.owner_manage_extra_visit($1,$2,$3,'assigned',$4)",[tenant,event,v.id,trip]);
 expect((await db.query('select * from public.route_stops where trip_id=$1',[trip])).rows).toHaveLength(1);
 expect((await db.query('select * from public.extra_visit_requests')).rows[0].state).toBe('assigned');
 expect((await db.query('select * from public.inventory_operations')).rows).toHaveLength(0);
});
it('agrega cliente nuevo al recorrido y cancelar preserva parada e historial',async()=>{
 const trip=await assigned(),customer=crypto.randomUUID();await db.exec('reset role');await db.query("insert into public.customers(id,tenant_id,name,address) values($1,$2,'Nuevo','Direccion nueva')",[customer,tenant]);
 const v=await extraVisit(customer);await db.query("select public.owner_manage_extra_visit($1,$2,$3,'assigned',$4)",[tenant,crypto.randomUUID(),v.id,trip]);
 expect((await db.query('select * from public.route_stops where trip_id=$1',[trip])).rows).toHaveLength(2);
 await db.query("select public.owner_manage_extra_visit($1,$2,$3,'cancelled',null)",[tenant,crypto.randomUUID(),v.id]);
 expect((await db.query('select * from public.route_stops where trip_id=$1',[trip])).rows).toHaveLength(2);
 expect((await db.query('select * from public.extra_visit_events')).rows).toHaveLength(3);
});
it('rechaza fecha distinta sin agregar paradas ni cambiar la solicitud',async()=>{
 const trip=await assigned(),v=await extraVisit();await db.exec('reset role');await db.query("update public.inventory_trips set service_date=current_date+1 where id=$1",[trip]);await actor(owner);
 await denied(()=>db.query("select public.owner_manage_extra_visit($1,$2,$3,'assigned',$4)",[tenant,crypto.randomUUID(),v.id,trip]),/fecha solicitada/);
 expect((await db.query('select * from public.extra_visit_requests')).rows[0].state).toBe('pending');
});
it('cambio mantiene contrato y alquiler, con reintento sin duplicados',async()=>{
 const v=await dispenserContract(),before=(await db.query('select * from public.dispenser_assignments')).rows[0];
 await db.query('select public.commerce_charge_rental($1,$2,$3,null,0,current_date-9)',[tenant,crypto.randomUUID(),v.assignment]);
 const ids=await exchange(v);await exchange(v,ids);
 const after=(await db.query('select * from public.dispenser_assignments')).rows[0];
 expect(after.id).toBe(before.id);expect(after.product_id).toBe(v.replacement);expect(after.monthly).toBe(before.monthly);expect(after.occurred_on).toEqual(before.occurred_on);expect(after.status).toBe('active');
 expect((await db.query('select * from public.dispenser_exchanges')).rows).toHaveLength(1);
 expect((await db.query('select * from public.inventory_owned_stock where product_id=$1',[v.old])).rows[0].depot_ready).toBe(1);
 await denied(()=>db.query('select public.commerce_charge_rental($1,$2,$3,null,0,current_date)',[tenant,crypto.randomUUID(),v.assignment]),/periodo|período/i);
});
it('no usa la unidad retirada como su propio reemplazo ni deja retiro parcial',async()=>{
 const v=await dispenserContract();const before=(await db.query('select count(*) as n from public.inventory_operations')).rows[0].n;
 await denied(()=>exchange({...v,replacement:v.old}),/No hay reemplazo/);
 expect((await db.query('select count(*) as n from public.inventory_operations')).rows[0].n).toBe(before);
 expect((await db.query('select * from public.dispenser_assignments')).rows[0].product_id).toBe(v.old);
});
it('retirado roto sale del inventario activo y conserva responsable e historial',async()=>{
 const v=await dispenserContract();await exchange(v,{state:'broken'});
 const history=(await db.query('select * from public.dispenser_exchanges')).rows[0];expect(history.involved_kind).toBe('customer');expect(history.involved_id).toBe(v.customer);
 const old=(await db.query('select * from public.inventory_owned_stock where product_id=$1',[v.old])).rows[0];expect(old.total_owned).toBe(0);expect(old.depot_ready).toBe(0);
 expect((await db.query('select * from public.dispenser_assignments')).rows[0].status).toBe('active');
});
it('cambio desde camion devuelve el anterior al camion, no al deposito',async()=>{
 const v=await dispenserContract(),trip=crypto.randomUUID();await db.query("select public.inventory_create_trip($1,$2,$3,'Camion',current_date,$4)",[tenant,trip,owner,[v.customer]]);
 await db.query("select public.inventory_post($1,$2,'load',$3,null,$4,'')",[tenant,crypto.randomUUID(),trip,JSON.stringify([{product_id:v.replacement,quantity:1}])]);
 await exchange(v,{trip});const old=(await db.query('select * from public.inventory_owned_stock where product_id=$1',[v.old])).rows[0];expect(old.depot_ready).toBe(0);expect(old.truck_ready).toBe(1);
});
it('no permite devolucion fechada antes del ultimo cambio',async()=>{
 const v=await dispenserContract();await exchange(v);
 await denied(()=>db.query('select public.inventory_return_dispenser_model($1,$2,$3,current_date-2)',[tenant,crypto.randomUUID(),v.assignment]),/fecha es anterior/);
});
it('otro jefe y chofer no pueden cambiar ni leer historial de dispenser',async()=>{
 const v=await dispenserContract();await exchange(v);await actor(driver);await denied(()=>exchange(v),/Solo el jefe/);expect((await db.query('select * from public.dispenser_exchanges')).rows).toHaveLength(0);
 await actor(otherOwner);await denied(()=>exchange(v),/Solo el jefe/);expect((await db.query('select * from public.dispenser_exchanges')).rows).toHaveLength(0);
});

async function costLoadFixture(){
 await actor(owner);const product=crypto.randomUUID(),trip=crypto.randomUUID(),id=crypto.randomUUID(),refill=crypto.randomUUID();
 const customer=(await db.query('select id from public.customers where tenant_id=$1 order by name limit 1',[tenant])).rows[0].id;
 await db.query("select public.inventory_create_product($1,$2,'Agua costo',100,'unidad',true)",[tenant,product]);
 await db.query("select public.inventory_record_stock($1,$2,'receive',null,null,$3,'',current_date)",[tenant,crypto.randomUUID(),JSON.stringify([{product_id:product,quantity:2}])]);
 await db.query("select public.inventory_record_stock($1,$2,'receive_empty',null,null,$3,'',current_date)",[tenant,crypto.randomUUID(),JSON.stringify([{product_id:product,quantity:10}])]);
 await db.query('insert into public.customer_product_preferences(tenant_id,customer_id,product_id,quantity) values($1,$2,$3,3)',[tenant,customer,product]);
 await db.query("select public.inventory_create_trip($1,$2,$3,'Carga costo',current_date,$4)",[tenant,trip,owner,[customer]]);
 await db.query('select public.owner_set_filling_costs($1,true,$2)',[tenant,JSON.stringify([{product_id:product,unit_cost:100}])]);
 return {product,trip,id,refill,customer};
}
async function confirmCostLoad(v,quantity=5,fill=true){return db.query("select public.inventory_confirm_load($1,$2,$3,$4,$5,current_date,$6,'Carga prueba')",[tenant,v.id,v.refill,v.trip,JSON.stringify([{product_id:v.product,quantity}]),fill]);}
it('costo historico cuenta solo faltante rellenado y conserva sugeridos extras y nombres',async()=>{
 const v=await costLoadFixture();await confirmCostLoad(v);
 let snapshot=(await db.query('select * from public.inventory_load_snapshots')).rows[0];
 expect(Number(snapshot.filling_total)).toBe(300);expect(snapshot.items[0]).toMatchObject({suggested:3,loaded:5,extra:2,missing:0,refilled:3,unit_cost:100,filling_cost:300,name:'Agua costo'});
 await db.query('select public.owner_set_filling_costs($1,false,$2)',[tenant,JSON.stringify([{product_id:v.product,unit_cost:900}])]);
 await db.query("update public.products set name='Otro nombre' where id=$1",[v.product]);
 await db.query('update public.customer_product_preferences set quantity=50 where product_id=$1',[v.product]);
 await confirmCostLoad(v);snapshot=(await db.query('select * from public.inventory_load_snapshots')).rows[0];
 expect(Number(snapshot.filling_total)).toBe(300);expect(snapshot.items[0].name).toBe('Agua costo');expect(snapshot.items[0].suggested).toBe(3);
 expect((await db.query('select * from public.inventory_load_snapshots')).rows).toHaveLength(1);
 await denied(()=>confirmCostLoad(v,6),/otros datos/);
});
it('carga de llenos no cobra llenado y registra faltantes de sugerencia',async()=>{
 const v=await costLoadFixture();await confirmCostLoad(v,2,false);
 const s=(await db.query('select * from public.inventory_load_snapshots')).rows[0];
 expect(Number(s.filling_total)).toBe(0);expect(s.items[0]).toMatchObject({suggested:3,loaded:2,missing:1,extra:0,refilled:0});
});
it('control desactivado no atribuye costos retroactivos y fallo no deja relleno ni snapshot',async()=>{
 const v=await costLoadFixture();const before=(await db.query('select count(*) n from public.inventory_operations')).rows[0].n;
 await denied(()=>confirmCostLoad(v,20),/suficientes/);
 expect((await db.query('select count(*) n from public.inventory_operations')).rows[0].n).toBe(before);
 expect((await db.query('select * from public.inventory_load_snapshots')).rows).toHaveLength(0);
 await db.query("select public.owner_set_filling_costs($1,false,'[]')",[tenant]);await confirmCostLoad(v);
 const s=(await db.query('select * from public.inventory_load_snapshots')).rows[0];expect(s.cost_enabled).toBe(false);expect(Number(s.filling_total)).toBe(0);expect(s.items[0].unit_cost).toBe(null);
});
it('snapshot usa pedido extraordinario en lugar del habitual',async()=>{
 const v=await costLoadFixture(),request=crypto.randomUUID();
 await db.query("select public.owner_request_extra_visit($1,$2,$3,current_date,$4,'')",[tenant,request,v.customer,JSON.stringify([{product_id:v.product,quantity:4}])]);
 await db.query("select public.owner_manage_extra_visit($1,$2,$3,'assigned',$4)",[tenant,crypto.randomUUID(),request,v.trip]);
 await confirmCostLoad(v);expect((await db.query('select items from public.inventory_load_snapshots')).rows[0].items[0]).toMatchObject({suggested:4,loaded:5,extra:1});
});
it('costos y snapshots solo jefe de la empresa sin escritura directa',async()=>{
 const v=await costLoadFixture();await confirmCostLoad(v);
 await actor(otherOwner);expect((await db.query('select * from public.inventory_load_snapshots')).rows).toHaveLength(0);expect((await db.query('select * from public.filling_cost_settings')).rows).toHaveLength(0);
 await denied(()=>db.query("select public.owner_set_filling_costs($1,true,'[]')",[tenant]),/Solo el jefe/);
 await actor(driver);await denied(()=>confirmCostLoad(v),/Solo el jefe/);
 await actor(owner);await denied(()=>db.query('update public.inventory_load_snapshots set filling_total=0'),/permission denied/);
 await denied(()=>db.query('select public.owner_set_filling_costs($1,true,$2)',[tenant,JSON.stringify([{product_id:v.product,unit_cost:-1}])]),/Costo o producto/);
});

it('apertura del chofer incluye solo stock de su camion aceptado sin deposito ni precios',async()=>{
 const trip=await assigned();await actor(driver);await answer(trip);await actor(owner);
 const product=crypto.randomUUID(),otherTrip=crypto.randomUUID();
 await db.query("select public.inventory_create_product($1,$2,'Agua camion',100,'unidad',true)",[tenant,product]);
 const line=q=>JSON.stringify([{product_id:product,quantity:q}]);
 await db.query("select public.inventory_post($1,$2,'receive',null,null,$3,'')",[tenant,crypto.randomUUID(),line(10)]);
 await db.query("select public.inventory_post($1,$2,'load',$3,null,$4,'')",[tenant,crypto.randomUUID(),trip,line(3)]);
 const customer=(await db.query('select id from public.customers where tenant_id=$1',[tenant])).rows[0].id;
 await db.query("select public.inventory_create_trip($1,$2,$3,'Otro camion',current_date,$4)",[tenant,otherTrip,owner,[customer]]);
 await db.query("select public.inventory_post($1,$2,'load',$3,null,$4,'')",[tenant,crypto.randomUUID(),otherTrip,line(2)]);
 await actor(driver);const result=(await preview(trip)).rows[0].result;
 expect(result.stock).toHaveLength(1);expect(result.stock[0]).toMatchObject({product_id:product,loaded:3,ready:3,empties:0});
 expect(result.stock[0]).not.toHaveProperty('depot_ready');expect(result.stock[0]).not.toHaveProperty('unit_price');
 expect((await db.query('select * from public.inventory_movements')).rows).toHaveLength(0);
 await denied(()=>preview(otherTrip),/Reparto no aceptado/);
});

async function deliveryFixture(){
 const trip=await assigned();await actor(driver);await answer(trip);await actor(owner);const product=crypto.randomUUID();
 const customer=(await db.query('select id from public.customers where tenant_id=$1',[tenant])).rows[0].id;
 await db.query("select public.inventory_create_product($1,$2,'Agua visita',100,'unidad',true)",[tenant,product]);
 await db.query("select public.inventory_record_stock($1,$2,'receive',null,null,$3,'',current_date)",[tenant,crypto.randomUUID(),JSON.stringify([{product_id:product,quantity:10}])]);
 await db.query("select public.inventory_record_stock($1,$2,'opening_customer',null,$3,$4,'',current_date)",[tenant,crypto.randomUUID(),customer,JSON.stringify([{product_id:product,quantity:2}])]);
 await db.query("select public.inventory_post($1,$2,'load',$3,null,$4,'')",[tenant,crypto.randomUUID(),trip,JSON.stringify([{product_id:product,quantity:5}])]);
 await actor(driver);return {trip,product,customer,id:crypto.randomUUID()};
}
async function visitDetail(v){return (await db.query('select public.assistant_customer_visit($1,$2,$3) as d',[tenant,v.trip,v.customer])).rows[0].d;}
async function deliverVisit(v,{q=2,r=1,paid=100,total=200,version=1,id=v.id,method=paid>0?'cash':null,items=null}={}){return (await db.query("select public.assistant_deliver($1,$2,$3,$4,$5,$6,$7,$8,$9,'Visita de prueba') as result",[tenant,id,v.trip,v.customer,version,items??JSON.stringify([{product_id:v.product,quantity:q,returned:r}]),total,paid,method])).rows[0].result;}
it('entrega parcial atomica actualiza envases camion cobro y aviso sin duplicar al reintentar',async()=>{
 const v=await deliveryFixture(),before=await visitDetail(v);expect(before.products[0]).toMatchObject({held:2,ready:5,price:100});
 const receipt=await deliverVisit(v);expect(receipt).toMatchObject({total:200,paid:100,remaining:100,credit_status:'pending',version:2});expect(await deliverVisit(v)).toEqual(receipt);
 const detail=await visitDetail(v);expect(detail.products[0]).toMatchObject({held:3,ready:3});expect(detail.balance).toBe(100);expect(detail.outcome).toBe('delivered');
 expect((await preview(v.trip)).rows[0].result.stock[0].empties).toBe(1);
 expect((await db.query('select * from public.sales')).rows).toHaveLength(0);
 await actor(owner);expect((await db.query('select * from public.payments')).rows).toHaveLength(1);expect((await db.query('select * from public.owner_notifications')).rows).toHaveLength(2);
 expect((await db.query('select public.owner_credit_inbox($1) as inbox',[tenant])).rows[0].inbox).toMatchObject({count:1,items:[{customer:'Cliente A',balance:100}]});
 await db.query("select public.commerce_review_credit($1,$2,false,'Cobrar pendiente')",[tenant,v.id]);
 await actor(driver);expect((await visitDetail(v)).balance).toBe(100);
 await denied(()=>deliverVisit(v,{id:crypto.randomUUID()}),/parada cambio/);
});
it('pago completo no pide credito y retorno sin entrega conserva el envase restante',async()=>{
 const v=await deliveryFixture();const result=await deliverVisit(v,{q:0,r:1,total:0,paid:0});expect(result).toMatchObject({total:0,remaining:0,credit_status:'paid'});
 expect((await visitDetail(v)).products[0].held).toBe(1);
 await actor(owner);expect((await db.query('select * from public.credit_requests')).rows).toHaveLength(0);expect((await db.query('select * from public.payments')).rows).toHaveLength(0);
});
it('total pagado en transferencia crea un pago y ningun pedido de deuda',async()=>{
 const v=await deliveryFixture();await deliverVisit(v,{paid:200,method:'transfer'});await actor(owner);
 expect((await db.query('select * from public.credit_requests')).rows).toHaveLength(0);expect((await db.query('select method,amount from public.payments')).rows[0]).toMatchObject({method:'transfer',amount:'200.00'});
});
it('rechazo por stock retorno excesivo version precio o sobrepago no deja movimientos parciales',async()=>{
 const v=await deliveryFixture();
 await denied(()=>deliverVisit(v,{q:6,total:600}),/Stock insuficiente/);
 await denied(()=>deliverVisit(v,{r:5}),/mas envases/);
 await denied(()=>deliverVisit(v,{version:99}),/parada cambio/);
 await denied(()=>deliverVisit(v,{total:201}),/precio cambio/);
 await denied(()=>deliverVisit(v,{paid:201}),/cobro supera/);
 await denied(()=>deliverVisit(v,{items:JSON.stringify([{product_id:v.product,quantity:1},{product_id:v.product,quantity:1}])}),/repetido/);
 await actor(owner);expect((await db.query("select * from public.inventory_operations where kind='delivery'")).rows).toHaveLength(0);expect((await db.query('select * from public.sales')).rows).toHaveLength(0);expect((await db.query('select * from public.owner_notifications')).rows).toHaveLength(0);
});
it('futura baja permite solo recuperar y no entrega de productos',async()=>{
 const v=await deliveryFixture();await actor(owner);await db.query('update public.customers set pending_recovery=true where tenant_id=$1 and id=$2',[tenant,v.customer]);await actor(driver);
 await denied(()=>deliverVisit(v),/futura baja/);await deliverVisit(v,{q:0,r:1,total:0,paid:0});expect((await visitDetail(v)).products[0].held).toBe(1);
});
it('revocacion bloqueo o destinatario distinto impiden planilla y escritura incluso reintento',async()=>{
 const v=await deliveryFixture();await actor(second);await denied(()=>deliverVisit(v),/Reparto no aceptado/);await denied(()=>visitDetail(v),/Reparto no aceptado/);
 await actor(driver);await deliverVisit(v);await actor(owner);await db.query('select public.owner_revoke_trip_invitation($1,$2,$3)',[tenant,v.trip,crypto.randomUUID()]);await actor(driver);await denied(()=>deliverVisit(v),/Reparto no aceptado/);
 await denied(()=>db.query('select public.owner_credit_inbox($1)',[tenant]),/Solo el jefe/);
 await actor(otherOwner);await denied(()=>db.query('select public.owner_credit_inbox($1)',[tenant]),/Solo el jefe/);
});
it('idempotencia rechaza cambiar el cobro o la entrega de una operacion confirmada',async()=>{
 const v=await deliveryFixture();await deliverVisit(v);await denied(()=>deliverVisit(v,{paid:200}),/otros datos/);await denied(()=>deliverVisit(v,{q:1,total:100}),/otros datos/);
});

async function recordAssistantVisit(v,{id=crypto.randomUUID(),version=1,outcome='absent',followup='later_today',offset=0}={}){
 return (await db.query("select public.assistant_record_visit($1,$2,$3,$4,$5,$6,$7,case when $7::text is null then null else (now() at time zone 'America/Argentina/Buenos_Aires')::date+$8::integer end,'Visita pendiente') as result",[tenant,id,v.trip,v.customer,version,outcome,followup,offset])).rows[0].result;
}
async function collectAssistantDebt(v,{id=crypto.randomUUID(),sale=v.id,expected=100,amount=40,method='cash'}={}){return (await db.query("select public.assistant_collect_debt($1,$2,$3,$4,$5,$6,$7,$8,'Cobro anterior') as result",[tenant,id,v.trip,v.customer,sale,expected,amount,method])).rows[0].result;}
async function customerDebts(v){return (await db.query('select public.assistant_customer_debts($1,$2,$3) as result',[tenant,v.trip,v.customer])).rows[0].result;}
it('ausencia mas tarde se conserva sin stock ni cargo y permite atender despues con version actualizada',async()=>{
 const v=await deliveryFixture(),id=crypto.randomUUID();const receipt=await recordAssistantVisit(v,{id});expect(receipt).toMatchObject({id,version:2,outcome:'absent'});expect(await recordAssistantVisit(v,{id})).toEqual(receipt);
 const trip=(await preview(v.trip)).rows[0].result;expect(trip.stops[0]).toMatchObject({outcome:'absent',followup:'later_today'});expect(trip.stock[0].ready).toBe(5);
 await denied(()=>recordAssistantVisit(v,{version:1}),/parada cambio/);
 await deliverVisit(v,{version:2});expect((await preview(v.trip)).rows[0].result.stops[0]).toMatchObject({outcome:'delivered',followup:null,next_date:null});
});
it('otro dia requiere fecha futura y no compro cierra sin mover stock ni crear venta',async()=>{
 const v=await deliveryFixture();await denied(()=>recordAssistantVisit(v,{followup:'date',offset:0}),/otro dia futuro/);
 await recordAssistantVisit(v,{followup:'date',offset:7});expect((await preview(v.trip)).rows[0].result.stops[0].followup).toBe('date');
 await recordAssistantVisit(v,{version:2,outcome:'no_purchase',followup:null});await denied(()=>recordAssistantVisit(v,{version:3}),/parada cambio/);
 await actor(owner);expect((await db.query("select * from public.inventory_operations where kind='delivery'")).rows).toHaveLength(0);expect((await db.query('select * from public.sales')).rows).toHaveLength(0);
});
it('cobro anterior parcial es idempotente y no genera venta ni movimiento de stock',async()=>{
 const v=await deliveryFixture();await deliverVisit(v);const before=(await preview(v.trip)).rows[0].result.stock[0];const payment=crypto.randomUUID();
 const list=await customerDebts(v);expect(list).toMatchObject({count:1,balance:100,items:[{id:v.id,balance:100}]});
 const result=await collectAssistantDebt(v,{id:payment});expect(result).toMatchObject({id:payment,amount:40,remaining:60});expect(await collectAssistantDebt(v,{id:payment})).toEqual(result);
 expect((await preview(v.trip)).rows[0].result.stock[0]).toEqual(before);expect((await customerDebts(v)).balance).toBe(60);
 await actor(owner);expect((await db.query('select * from public.sales')).rows).toHaveLength(1);expect((await db.query('select * from public.payments')).rows).toHaveLength(2);
 expect((await db.query('select trip_id from public.payments where id=$1',[payment])).rows[0].trip_id).toBe(v.trip);
});
it('saldo cambiado y sobrepago se rechazan sin duplicar cobros; pago completo resuelve credito pendiente',async()=>{
 const v=await deliveryFixture();await deliverVisit(v);await collectAssistantDebt(v);
 await denied(()=>collectAssistantDebt(v,{expected:100}),/saldo cambio/);await denied(()=>collectAssistantDebt(v,{expected:60,amount:61}),/supera el saldo/);
 await collectAssistantDebt(v,{expected:60,amount:60,method:'transfer'});expect((await customerDebts(v)).count).toBe(0);
 await actor(owner);expect((await db.query('select status from public.credit_requests')).rows[0].status).toBe('settled');
});
it('deuda rechazada sigue cobrable y no convierte el pago en nueva venta',async()=>{
 const v=await deliveryFixture();await deliverVisit(v);await actor(owner);await db.query("select public.commerce_review_credit($1,$2,false,'Cobrar')",[tenant,v.id]);await actor(driver);
 expect((await customerDebts(v)).items[0].credit_status).toBe('rejected');await collectAssistantDebt(v,{amount:100});expect((await customerDebts(v)).balance).toBe(0);
});
it('cobra apertura anterior de cliente asignado incluso en futura baja sin entregar productos',async()=>{
 const v=await deliveryFixture(),sale=crypto.randomUUID();await actor(owner);await db.query("select public.commerce_open_customer_balance($1,$2,$3,250,current_date-1,'Anterior al sistema')",[tenant,sale,v.customer]);
 await db.query('update public.customers set pending_recovery=true where tenant_id=$1 and id=$2',[tenant,v.customer]);await actor(driver);
 expect((await customerDebts(v)).items[0]).toMatchObject({kind:'opening',balance:250});await collectAssistantDebt(v,{sale,expected:250,amount:250});
 expect((await preview(v.trip)).rows[0].result.stock[0].ready).toBe(5);expect((await customerDebts(v)).count).toBe(0);
});
it('revocacion y otra cuenta bloquean visitas cargos y cobros incluso reintentos',async()=>{
 const v=await deliveryFixture(),visit=crypto.randomUUID();await recordAssistantVisit(v,{id:visit});await actor(second);
 await denied(()=>recordAssistantVisit(v),/Reparto no aceptado/);await denied(()=>customerDebts(v),/Reparto no aceptado/);await denied(()=>collectAssistantDebt(v),/Reparto no aceptado/);
 await actor(owner);await db.query('select public.owner_revoke_trip_invitation($1,$2,$3)',[tenant,v.trip,crypto.randomUUID()]);await actor(driver);await denied(()=>recordAssistantVisit(v,{id:visit}),/Reparto no aceptado/);
});
it('cobro no permite cargo de otro cliente y reintento no admite otro importe',async()=>{
 const v=await deliveryFixture();await deliverVisit(v);const id=crypto.randomUUID();await collectAssistantDebt(v,{id});await denied(()=>collectAssistantDebt(v,{id,amount:50}),/otros datos/);
 await denied(()=>collectAssistantDebt(v,{sale:crypto.randomUUID()}),/Cargo no accesible/);
});

async function pendingOwnerFixture(){const v=await deliveryFixture();await recordAssistantVisit(v);await actor(owner);const target=crypto.randomUUID();await db.query("select public.inventory_create_trip($1,$2,$3,'Ruta destino',current_date,$4)",[tenant,target,owner,[v.customer]]);return {...v,target,command:crypto.randomUUID(),sourceEvent:crypto.randomUUID(),targetEvent:crypto.randomUUID()};}
async function manageFollowup(v,{action='assign',target=v.target,note='Reprogramado',version=2}={}){return (await db.query('select public.owner_manage_followup($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) as result',[tenant,v.command,v.sourceEvent,v.targetEvent,v.trip,v.customer,version,action,target,note])).rows[0].result;}
it('bandeja traslada pendiente sin duplicar parada ni cambiar inventario y reintento es estable',async()=>{
 const v=await pendingOwnerFixture();expect((await db.query('select public.owner_followup_inbox($1) as inbox',[tenant])).rows[0].inbox.count).toBe(1);
 const before=(await db.query('select count(*) n from public.inventory_operations')).rows[0].n;const result=await manageFollowup(v);expect(await manageFollowup(v)).toEqual(result);
 expect((await db.query('select public.owner_followup_inbox($1) as inbox',[tenant])).rows[0].inbox.count).toBe(0);
 const source=(await db.query('select active,outcome,next_date,version from public.route_stops where tenant_id=$1 and trip_id=$2',[tenant,v.trip])).rows[0];expect(source).toMatchObject({active:false,outcome:'absent',version:3});expect(source.next_date).toBeTruthy();
 expect((await db.query('select * from public.route_stops where trip_id=$1',[v.target])).rows).toHaveLength(1);expect((await db.query('select count(*) n from public.inventory_operations')).rows[0].n).toBe(before);
 await denied(()=>manageFollowup(v,{note:'Otra nota'}),/otros datos/);
});
it('bandeja acepta origen cerrado y exige motivo al resolver conservando la ausencia',async()=>{
 const v=await pendingOwnerFixture();await db.exec(`reset role; update public.inventory_trips set status='closed',submitted_at=now(),closed_at=now() where id='${v.trip}'`);await actor(owner);
 expect((await db.query('select public.owner_followup_inbox($1) as inbox',[tenant])).rows[0].inbox.items[0].trip_status).toBe('closed');
 await denied(()=>manageFollowup(v,{action:'resolve',target:null,note:''}),/motivo invalido/);await manageFollowup(v,{action:'resolve',target:null,note:'Ya fue atendido'});
 expect((await db.query("select * from public.route_events where trip_id=$1 and action='absent'",[v.trip])).rows).toHaveLength(1);
});
it('destino temprano o ya resuelto revierte traslado y mantiene origen pendiente',async()=>{
 const v=await pendingOwnerFixture();await db.exec('reset role');await db.query('update public.inventory_trips set service_date=current_date-1 where id=$1',[v.target]);await actor(owner);await denied(()=>manageFollowup(v),/otro reparto abierto/);
 await db.exec('reset role');await db.query('update public.inventory_trips set service_date=current_date where id=$1',[v.target]);await db.exec(`reset role; update public.route_stops set outcome='no_purchase' where trip_id='${v.target}'`);await actor(owner);await denied(()=>manageFollowup(v),/otro resultado/);
 expect((await db.query('select active from public.route_stops where trip_id=$1',[v.trip])).rows[0].active).toBe(true);expect((await db.query('select * from public.followup_resolutions')).rows).toHaveLength(0);
});
it('solo jefe de la empresa lee y resuelve pendientes',async()=>{
 const v=await pendingOwnerFixture();await actor(driver);await denied(()=>db.query('select public.owner_followup_inbox($1)',[tenant]),/Solo el jefe/);await denied(()=>manageFollowup(v),/Solo el jefe/);await actor(otherOwner);await denied(()=>manageFollowup(v),/Solo el jefe/);expect((await db.query('select * from public.followup_resolutions')).rows).toHaveLength(0);
});

async function customerProposalFixture(){const v=await deliveryFixture();const request=crypto.randomUUID();await db.query("select public.assistant_propose_customer($1,$2,$3,'Nuevo cliente','Direccion nueva','111','Localidad',-34.6,-58.4)",[tenant,request,v.trip]);return {...v,request,decision:crypto.randomUUID(),event:crypto.randomUUID()};}
async function reviewCustomer(v,{approve=true,trip=v.trip,note='',event=v.event}={}){return db.query('select public.owner_review_customer_proposal($1,$2,$3,$4,$5,$6,$7)',[tenant,v.decision,v.request,event,approve,trip,note]);}
it('solicitud no crea cliente ni stock hasta aprobar y reintentos no duplican',async()=>{
 const v=await customerProposalFixture();await db.query("select public.assistant_propose_customer($1,$2,$3,'Nuevo cliente','Direccion nueva','111','Localidad',-34.6,-58.4)",[tenant,v.request,v.trip]);
 expect((await db.query('select public.customer_proposal_inbox($1,$2) as inbox',[tenant,v.trip])).rows[0].inbox.count).toBe(1);await actor(owner);
 expect((await db.query('select * from public.customers where id=$1',[v.request])).rows).toHaveLength(0);const before=(await db.query('select count(*) n from public.inventory_operations')).rows[0].n;
 await reviewCustomer(v);await reviewCustomer(v);
 expect((await db.query('select * from public.customers where id=$1',[v.request])).rows).toHaveLength(1);expect((await db.query('select * from public.route_stops where customer_id=$1',[v.request])).rows).toHaveLength(1);expect((await db.query('select count(*) n from public.inventory_operations')).rows[0].n).toBe(before);
 await actor(driver);expect((await preview(v.trip)).rows[0].result.stops.some(s=>s.id===v.request)).toBe(true);await actor(owner);await denied(()=>reviewCustomer(v,{event:crypto.randomUUID()}),/ya resuelta/);
});
it('rechazo requiere motivo y no crea cliente ni parada',async()=>{
 const v=await customerProposalFixture();await actor(owner);await denied(()=>reviewCustomer(v,{approve:false,trip:null}),/motivo invalido/);await reviewCustomer(v,{approve:false,trip:null,note:'Ya es cliente'});await reviewCustomer(v,{approve:false,trip:null,note:'Ya es cliente'});
 expect((await db.query('select * from public.customers where id=$1',[v.request])).rows).toHaveLength(0);await actor(driver);expect((await db.query('select public.customer_proposal_inbox($1,$2) as inbox',[tenant,v.trip])).rows[0].inbox.items[0]).toMatchObject({status:'rejected',decision_note:'Ya es cliente'});
});
it('destino cerrado o cliente duplicado rechaza aprobacion sin alta parcial',async()=>{
 const v=await customerProposalFixture();await db.exec(`reset role; update public.inventory_trips set status='closed',submitted_at=now(),closed_at=now() where id='${v.trip}'`);await actor(owner);await denied(()=>reviewCustomer(v),/reparto preparado/);expect((await db.query('select * from public.customers where id=$1',[v.request])).rows).toHaveLength(0);
 const otherTrip=crypto.randomUUID();await db.query("select public.inventory_create_trip($1,$2,$3,'Otro reparto',current_date,$4)",[tenant,otherTrip,owner,[v.customer]]);await db.query("insert into public.customers(tenant_id,name,address) values($1,'Nuevo cliente','Direccion nueva')",[tenant]);await denied(()=>reviewCustomer(v,{trip:otherTrip}),/Ya existe un cliente/);
 expect((await db.query('select status from public.customer_proposals where id=$1',[v.request])).rows[0].status).toBe('pending');
});
it('sin recorrido aceptado ni jefe propio no se puede crear leer o aprobar solicitudes',async()=>{
 const v=await customerProposalFixture();await actor(second);await denied(()=>db.query('select public.customer_proposal_inbox($1,$2)',[tenant,v.trip]),/no accesibles/);await actor(otherOwner);await denied(()=>reviewCustomer(v),/Solo el jefe/);await actor(driver);await denied(()=>reviewCustomer(v),/Solo el jefe/);
 await actor(owner);await db.query('select public.owner_revoke_trip_invitation($1,$2,$3)',[tenant,v.trip,crypto.randomUUID()]);await actor(driver);await denied(()=>db.query("select public.assistant_propose_customer($1,$2,$3,'X','Y','','')",[tenant,crypto.randomUUID(),v.trip]),/Reparto no aceptado/);
});
it('coordenadas incompletas y solicitud pendiente repetida se rechazan',async()=>{
 const v=await customerProposalFixture();await denied(()=>db.query("select public.assistant_propose_customer($1,$2,$3,'Otro','Otro','','',1,null)",[tenant,crypto.randomUUID(),v.trip]),/Coordenadas invalidas/);await denied(()=>db.query("select public.assistant_propose_customer($1,$2,$3,'Nuevo cliente','Direccion nueva','','')",[tenant,crypto.randomUUID(),v.trip]),/Ya enviaste/);
});

it('jefe abre y atiende reparto propio sin invitacion y deuda se aprueba sin autoaviso',async()=>{
 const v=await costLoadFixture();await confirmCostLoad(v);const visit={...v,id:crypto.randomUUID()};
 expect((await db.query('select public.owner_my_trips($1) as trips',[tenant])).rows[0].trips[0].id).toBe(v.trip);expect((await db.query('select public.owner_trip_invitations($1) as items',[tenant])).rows[0].items).toHaveLength(0);
 expect((await preview(v.trip)).rows[0].result.trip.status).toBe('active');expect((await visitDetail(v)).customer.id).toBe(v.customer);
 const receipt=await deliverVisit(visit,{r:0});expect(receipt.credit_status).toBe('approved');expect(await deliverVisit(visit,{r:0})).toEqual(receipt);
 expect((await db.query('select status,decided_by from public.credit_requests')).rows[0]).toMatchObject({status:'approved',decided_by:owner});expect((await db.query('select * from public.owner_notifications')).rows).toHaveLength(0);
 await collectAssistantDebt(visit,{amount:100});expect((await customerDebts(visit)).balance).toBe(0);
});
it('jefe registra ausencia en ruta propia y no abre operacion de una ruta ajena',async()=>{
 const own=await costLoadFixture();await confirmCostLoad(own);await recordAssistantVisit(own);expect((await preview(own.trip)).rows[0].result.stops[0].outcome).toBe('absent');
 const driverTrip=await assigned();await actor(owner);await denied(()=>preview(driverTrip),/Reparto no aceptado/);
});
it('suspender licencia o cerrar ruta propia retira acceso operativo del jefe',async()=>{
 const v=await costLoadFixture();await confirmCostLoad(v);await db.exec(`reset role; update public.licenses set status='suspended' where tenant_id='${tenant}'`);await actor(owner);await denied(()=>visitDetail(v),/Reparto no aceptado/);
 await db.exec(`reset role; update public.licenses set status='active' where tenant_id='${tenant}'; update public.inventory_trips set status='closed',submitted_at=now(),closed_at=now() where id='${v.trip}'`);await actor(owner);await denied(()=>preview(v.trip),/Reparto no aceptado/);expect((await db.query('select public.owner_my_trips($1) as trips',[tenant])).rows[0].trips).toHaveLength(0);
});

async function ownerCloseQuote(v){return (await db.query('select public.owner_preview_trip_close($1,$2) as result',[tenant,v.trip])).rows[0].result;}
async function finishOwner(v,quote,{id=crypto.randomUUID(),cash=quote.cash,transfer=quote.transfer,stock=quote.stock.map(p=>({product_id:p.product_id,ready:p.ready,empties:p.empties}))}={}){return (await db.query("select public.owner_finish_self_trip($1,$2,$3,$4,$5,$6,$7,'Conteo revisado') as result",[tenant,id,v.trip,JSON.stringify(quote),cash,transfer,JSON.stringify(stock)])).rows[0].result;}
it('cierre propio devuelve stock y permite siguiente carga sin duplicar caja ni historial',async()=>{
 const v=await costLoadFixture();await confirmCostLoad(v);const opening=crypto.randomUUID();
 await db.query("select public.commerce_open_customer_balance($1,$2,$3,50,current_date-1,'Saldo anterior')",[tenant,opening,v.customer]);await collectAssistantDebt({...v,id:opening},{expected:50,amount:50});
 const visit={...v,id:crypto.randomUUID()};await deliverVisit(visit,{r:0});await collectAssistantDebt(visit,{amount:100,method:'transfer'});
 await db.query('select public.route_publish_position($1,$2,1,1,5)',[tenant,v.trip]);const quote=await ownerCloseQuote(v);expect(quote).toMatchObject({cash:150,transfer:100,sales:200,pending_visits:0});
 const id=crypto.randomUUID(),receipt=await finishOwner(v,quote,{id});expect(receipt.trip.status).toBe('closed');expect(await finishOwner(v,quote,{id})).toEqual(receipt);
 expect((await db.query("select * from public.inventory_operations where kind='close'")).rows).toHaveLength(1);expect((await db.query('select * from public.payments')).rows).toHaveLength(3);// Closed or legacy positions are not exposed as current tracking.
 expect((await db.query('select * from public.driver_positions')).rows).toHaveLength(0);
 const stock=(await db.query('select * from public.inventory_owned_stock where product_id=$1',[v.product])).rows[0];expect(Number(stock.depot_ready)).toBe(3);expect(Number(stock.truck_ready)).toBe(0);
 await db.query("update public.products set name='Nuevo nombre' where id=$1",[v.product]);expect((await db.query('select public.owner_self_close_history($1) as history',[tenant])).rows[0].history[0].stock[0].name).toBe('Agua costo');
 const next=crypto.randomUUID();await db.query("select public.inventory_create_trip($1,$2,$3,'Otra salida',current_date,$4)",[tenant,next,owner,[v.customer]]);await db.query("select public.inventory_post($1,$2,'load',$3,null,$4,'')",[tenant,crypto.randomUUID(),next,JSON.stringify([{product_id:v.product,quantity:1}])]);
});
it('cierre exige resultado de paradas y conserva ausencias en bandeja global tras cerrar',async()=>{
 const v=await costLoadFixture();await confirmCostLoad(v);const quote=await ownerCloseQuote(v);await denied(()=>finishOwner(v,quote),/clientes sin resultado/);
 expect((await db.query('select status from public.inventory_trips where id=$1',[v.trip])).rows[0].status).toBe('active');await recordAssistantVisit(v);await finishOwner(v,await ownerCloseQuote(v));expect((await db.query('select public.owner_followup_inbox($1) as inbox',[tenant])).rows[0].inbox.count).toBe(1);
});
it('diferencias y resumen obsoleto no dejan rendicion parcial',async()=>{
 const v=await costLoadFixture();await confirmCostLoad(v);await recordAssistantVisit(v,{outcome:'no_purchase',followup:null});const quote=await ownerCloseQuote(v);
 await denied(()=>finishOwner(v,quote,{cash:1}),/conteo no coincide/);await denied(()=>finishOwner(v,quote,{stock:[{product_id:v.product,ready:4,empties:0}]}),/conteo no coincide/);
 const opening=crypto.randomUUID();await db.query("select public.commerce_open_customer_balance($1,$2,$3,50,current_date-1,'Saldo anterior')",[tenant,opening,v.customer]);await collectAssistantDebt({...v,id:opening},{expected:50,amount:50});await denied(()=>finishOwner(v,quote),/reparto cambio/);
 expect((await db.query('select * from public.trip_closures')).rows).toHaveLength(0);expect((await db.query('select status from public.inventory_trips where id=$1',[v.trip])).rows[0].status).toBe('active');
});
it('solo titular asignado cierra su ruta y puede recuperar estado submitted antiguo',async()=>{
 const v=await costLoadFixture();await confirmCostLoad(v);await recordAssistantVisit(v,{outcome:'no_purchase',followup:null});const quote=await ownerCloseQuote(v);
 await actor(otherOwner);await denied(()=>finishOwner(v,quote),/Solo el jefe asignado/);await actor(driver);await denied(()=>ownerCloseQuote(v),/Solo el jefe asignado/);await actor(owner);
 await db.query('select public.inventory_submit_trip($1,$2)',[tenant,v.trip]);await finishOwner(v,await ownerCloseQuote(v));await denied(()=>db.query("insert into public.owner_trip_close_snapshots(tenant_id,id,trip_id,actor_id,request,snapshot) values($1,$2,$3,$4,'{}','{}')",[tenant,crypto.randomUUID(),v.trip,owner]),/permission denied/);
});

it('alta de jefe verificado crea empresa propia con prueba basica de treinta dias una sola vez',async()=>{
 await actor(driver);const status=(await db.query('select public.owner_signup_status() as status')).rows[0].status;expect(status).toMatchObject({state:'new',mode:'trial',days:30,driver_limit:1});
 const tenantId=(await db.query("select public.owner_create_workspace('Empresa nueva') as id")).rows[0].id;expect((await db.query("select public.owner_create_workspace('Otro nombre') as id")).rows[0].id).toBe(tenantId);
 expect((await db.query('select public.owner_signup_status() as status')).rows[0].status).toMatchObject({state:'ready',tenant_id:tenantId});
 const license=(await db.query("select kind,status,driver_plan,driver_limit,expires_at>now()+interval '29 days' and expires_at<=now()+interval '30 days' as correct_days from public.licenses where tenant_id=$1",[tenantId])).rows[0];expect(license).toMatchObject({kind:'monthly',status:'active',driver_plan:'basic',driver_limit:1,correct_days:true});
 expect((await db.query('select public.is_platform_admin() as admin')).rows[0].admin).toBe(false);
 await db.exec('reset role');expect((await db.query('select * from public.owner_registrations')).rows).toHaveLength(1);expect((await db.query('select kind,status from public.licenses where tenant_id=$1',[tenant])).rows[0]).toMatchObject({kind:'permanent',status:'active'});
});
it('metadatos no pueden elegir rol administrativo licencia permanente ni empresa ajena',async()=>{
 await db.query('update auth.users set raw_user_meta_data=$1 where id=$2',[JSON.stringify({signup_kind:'owner',role:'admin',tenant_id:tenant,license:'permanent',driver_limit:99}),driver]);await actor(driver);const target=(await db.query("select public.owner_create_workspace('Empresa propia') as id")).rows[0].id;expect(target).not.toBe(tenant);expect((await db.query('select kind,driver_limit from public.licenses where tenant_id=$1',[target])).rows[0]).toMatchObject({kind:'monthly',driver_limit:1});expect((await db.query('select * from public.tenant_members where tenant_id=$1',[tenant])).rows).toHaveLength(0);expect((await db.query('update public.owner_signup_policy set trial_days=90')).affectedRows).toBe(0);await db.exec('reset role');expect((await db.query('select trial_days from public.owner_signup_policy')).rows[0].trial_days).toBe(30);
});
it('no confirma empresa con correo sin verificar y no renueva prueba vencida al repetir',async()=>{
 await actor(unconfirmed);await denied(()=>db.query("select public.owner_create_workspace('Sin verificar')"),/Confirma tu correo/);await actor(second);const target=(await db.query("select public.owner_create_workspace('Empresa de prueba') as id")).rows[0].id;
 await db.exec('reset role');await db.query("update public.licenses set expires_at=now()-interval '1 day' where tenant_id=$1",[target]);await actor(second);await db.query("select public.owner_create_workspace('Nueva prueba')");await db.exec('reset role');expect((await db.query('select expires_at<now() as expired from public.licenses where tenant_id=$1',[target])).rows[0].expired).toBe(true);expect((await db.query('select count(*) n from public.owner_registrations where user_id=$1',[second])).rows[0].n).toBe(1);
});
it('registro administrativo existente se reutiliza sin alterar su licencia ni crear otra empresa',async()=>{
 await actor(owner);expect((await db.query("select public.owner_create_workspace('Empresa duplicada') as id")).rows[0].id).toBe(tenant);expect((await db.query('select public.owner_signup_status() as status')).rows[0].status.state).toBe('ready');await db.exec('reset role');expect((await db.query('select * from public.owner_registrations')).rows).toHaveLength(0);
});
it('modo aprobacion conserva espera y reconoce activacion sin restaurar una cuenta dada de baja',async()=>{
 await db.exec('update public.owner_signup_policy set auto_trial=false');await actor(driver);const target=(await db.query("select public.owner_create_workspace('Empresa en espera') as id")).rows[0].id;expect((await db.query('select public.owner_signup_status() as status')).rows[0].status.state).toBe('waiting');await db.exec('reset role');await db.query("update public.licenses set status='active' where tenant_id=$1",[target]);await actor(driver);expect((await db.query('select public.owner_signup_status() as status')).rows[0].status.state).toBe('ready');await db.exec('reset role');await db.query('update public.tenant_members set active=false where tenant_id=$1 and user_id=$2',[target,driver]);await actor(driver);expect((await db.query('select public.owner_signup_status() as status')).rows[0].status.state).toBe('blocked');expect((await db.query("select public.owner_create_workspace('Otra') as id")).rows[0].id).toBe(target);
});

async function initialLoadFixture(){
 const trip=await assigned();await actor(owner);const product=crypto.randomUUID(),equipment=crypto.randomUUID();
 await db.query("select public.inventory_create_product($1,$2,'Agua para carga',100,'unidad',true)",[tenant,product]);
 await db.query("select public.catalog_create_item($1,$2,'Dispenser basico',0,'unidad',false,'dispenser')",[tenant,equipment]);
 await db.query("select public.inventory_record_stock($1,$2,'receive',null,null,$3,'',current_date)",[tenant,crypto.randomUUID(),JSON.stringify([{product_id:product,quantity:2},{product_id:equipment,quantity:1}])]);
 await db.query("select public.inventory_record_stock($1,$2,'receive_empty',null,null,$3,'',current_date)",[tenant,crypto.randomUUID(),JSON.stringify([{product_id:product,quantity:10}])]);
 await db.query('select public.owner_set_filling_costs($1,true,$2)',[tenant,JSON.stringify([{product_id:product,unit_cost:5.25}])]);
 await db.exec('reset role');const customer=(await db.query('select id from public.customers where tenant_id=$1',[tenant])).rows[0].id;await db.query('insert into public.customer_product_preferences values($1,$2,$3,3)',[tenant,customer,product]);
 await actor(driver);await answer(trip);const date=(await db.query("select (now() at time zone 'America/Argentina/Buenos_Aires')::date::text d")).rows[0].d;
 return {trip,product,equipment,date,id:crypto.randomUUID(),refill:crypto.randomUUID()};
}
async function confirmAssistantLoad(v,items=[{product_id:v.product,quantity:4}],fill=true){return db.query("select public.assistant_confirm_load($1,$2,$3,$4,$5,$6,$7,'Carga revisada') as id",[tenant,v.id,v.refill,v.trip,JSON.stringify(items),v.date,fill]);}
it('chofer aceptado carga una vez, rellena solo faltantes y conserva costo historico privado',async()=>{
 const v=await initialLoadFixture();const options=(await db.query('select public.assistant_load_options($1,$2) as data',[tenant,v.trip])).rows[0].data;
 expect(options.products.find(p=>p.id===v.product)).toMatchObject({ready:2,empties:10,suggested:3});expect(JSON.stringify(options)).not.toContain('unit_cost');expect(JSON.stringify(options)).not.toContain('price');
 await confirmAssistantLoad(v);await confirmAssistantLoad(v);await denied(()=>confirmAssistantLoad(v,[{product_id:v.product,quantity:5}]),/ID de carga/);await denied(()=>confirmAssistantLoad({...v,id:crypto.randomUUID(),refill:crypto.randomUUID()}),/Carga ya confirmada/);
 const open=(await preview(v.trip)).rows[0].result;expect(open.trip.status).toBe('active');expect(open.stock.find(p=>p.product_id===v.product)).toMatchObject({loaded:4,ready:4,empties:0});
 expect((await db.query('select * from public.inventory_load_snapshots')).rows).toHaveLength(0);
 await db.exec('reset role');const history=(await db.query('select * from public.inventory_load_snapshots where trip_id=$1',[v.trip])).rows[0];expect(Number(history.filling_total)).toBe(10.5);expect(history.items.find(p=>p.product_id===v.product)).toMatchObject({loaded:4,suggested:3,extra:1,refilled:2,unit_cost:5.25});
 expect((await db.query("select count(*)::int n from public.inventory_operations where trip_id=$1 and kind='load'",[v.trip])).rows[0].n).toBe(1);expect((await db.query('select sum(depot_ready)::int ready,sum(depot_empty)::int empties from public.inventory_movements where tenant_id=$1 and product_id=$2',[tenant,v.product])).rows[0]).toMatchObject({ready:0,empties:8});
});
it('carga requiere aceptacion y bloquea revocacion, licencia vencida, otro usuario y anonimos',async()=>{
 const v=await initialLoadFixture();await actor(second);await denied(()=>confirmAssistantLoad(v),/no aceptado/);await actor(owner);await denied(()=>confirmAssistantLoad(v),/no aceptado/);
 await db.exec('reset role');await db.query("update public.trip_invitations set state='pending' where trip_id=$1",[v.trip]);await actor(driver);await denied(()=>confirmAssistantLoad(v),/no aceptado/);await denied(()=>db.query('select public.assistant_load_options($1,$2)',[tenant,v.trip]),/no disponible/);
 await db.exec('reset role');await db.query("update public.trip_invitations set state='accepted' where trip_id=$1",[v.trip]);await db.query("update public.licenses set status='suspended' where tenant_id=$1",[tenant]);await actor(driver);await denied(()=>confirmAssistantLoad(v),/no aceptado/);
 await db.exec('reset role;set local role anon');await denied(()=>confirmAssistantLoad(v),/permission denied/);
});
it('stock insuficiente, duplicados, productos ajenos y parametros inventados no dejan carga parcial',async()=>{
 const v=await initialLoadFixture();
 for(const items of [[{product_id:v.product,quantity:4},{product_id:v.equipment,quantity:2}],[{product_id:v.product,quantity:1000}],[{product_id:v.product,quantity:1},{product_id:v.product,quantity:1}],[{product_id:crypto.randomUUID(),quantity:1}],[{product_id:v.product,quantity:1,unit_cost:0}],[{product_id:v.product,quantity:1.5}]])await denied(()=>confirmAssistantLoad(v,items),/Stock insuficiente|repetido|habilitado|invalida/);
 await denied(()=>confirmAssistantLoad(v,undefined,false),/Stock insuficiente/);await denied(()=>confirmAssistantLoad({...v,date:'2099-01-01'}),/fecha de hoy/);
 await db.exec('reset role');expect((await db.query('select * from public.inventory_load_snapshots where trip_id=$1',[v.trip])).rows).toHaveLength(0);expect((await db.query('select status from public.inventory_trips where id=$1',[v.trip])).rows[0].status).toBe('planned');expect((await db.query("select * from public.inventory_operations where kind='refill'",[])).rows).toHaveLength(0);
});
it('carga sin rellenado usa llenos, y no permite segunda salida antes de aprobar la anterior',async()=>{
 const v=await initialLoadFixture();await confirmAssistantLoad(v,[{product_id:v.product,quantity:1},{product_id:v.equipment,quantity:1}],false);
 const trip2=await assigned();await actor(driver);await answer(trip2);await denied(()=>confirmAssistantLoad({...v,trip:trip2,id:crypto.randomUUID(),refill:crypto.randomUUID()},[{product_id:v.product,quantity:1}],false),/reparto anterior/);
 await actor(owner);await denied(()=>db.query("select public.inventory_confirm_load($1,$2,$3,$4,$5,$6,false,'')",[tenant,crypto.randomUUID(),crypto.randomUUID(),v.trip,JSON.stringify([{product_id:v.product,quantity:1}]),v.date]),/Carga ya confirmada/);
 await db.exec('reset role');expect(Number((await db.query('select filling_total from public.inventory_load_snapshots where trip_id=$1',[v.trip])).rows[0].filling_total)).toBe(0);
});

async function assistantCloseQuote(v){return (await db.query('select public.assistant_preview_close($1,$2) as q',[tenant,v.trip])).rows[0].q;}
async function submitAssistantClose(v,q,{id=v.closeId??crypto.randomUUID(),cash=q.cash,transfer=q.transfer,stock=q.stock.map(p=>({product_id:p.product_id,ready:p.ready,empties:p.empties})),note='Conteo revisado'}={}){
 return (await db.query('select public.assistant_submit_close($1,$2,$3,$4,$5,$6,$7,$8) as result',[tenant,id,v.trip,JSON.stringify(q),cash,transfer,JSON.stringify(stock),note])).rows[0].result;
}
async function reviewAssistantClose(id,approve=true,note='Recibido y revisado'){return db.query('select public.trip_review_close($1,$2,$3,$4) as result',[tenant,id,approve,note]);}
it('rendicion del chofer no devuelve stock hasta aprobar; reintentos no duplican cierre ni aviso',async()=>{
 const v={...await deliveryFixture(),closeId:crypto.randomUUID()};await deliverVisit(v);const q=await assistantCloseQuote(v);expect(q).toMatchObject({cash:100,transfer:0,sales:200,pending_visits:0});await submitAssistantClose(v,q);await submitAssistantClose(v,q);
 expect((await preview(v.trip)).rows[0].result).toMatchObject({trip:{status:'submitted'},stock:[{ready:3,empties:1}]});await denied(()=>deliverVisit({...v,id:crypto.randomUUID()}),/no activo|activo/);
 await actor(owner);expect((await db.query("select * from public.owner_notifications where kind='trip_closure'")).rows).toHaveLength(1);await reviewAssistantClose(v.closeId);await reviewAssistantClose(v.closeId);expect((await db.query("select * from public.inventory_operations where trip_id=$1 and kind='close'",[v.trip])).rows).toHaveLength(1);
 const history=(await db.query('select public.owner_assistant_close_inbox($1) as h',[tenant])).rows[0].h;expect(history[0]).toMatchObject({closure_state:'approved',trip:{status:'closed'},declared_cash:100});expect(history[0].stock[0].ready).toBe(3);
 await actor(driver);expect(await submitAssistantClose(v,q)).toEqual({id:v.closeId});await denied(()=>preview(v.trip),/acceso finalizado/);await denied(()=>db.query('select public.assistant_close_state($1,$2)',[tenant,v.trip]),/Acceso al reparto finalizado/);
});
it('diferencias se declaran con nota pero no se aprueban; observar permite corregir con nuevo ID',async()=>{
 const v={...await deliveryFixture(),closeId:crypto.randomUUID()};await deliverVisit(v);const q=await assistantCloseQuote(v);await denied(()=>submitAssistantClose(v,q,{cash:0,note:''}),/observacion/);await submitAssistantClose(v,q,{cash:0,note:'Falta revisar efectivo'});
 await actor(owner);await denied(()=>reviewAssistantClose(v.closeId),/Hay diferencias/);expect((await db.query('select status from public.trip_closures where id=$1',[v.closeId])).rows[0].status).toBe('submitted');await denied(()=>reviewAssistantClose(v.closeId,false,''),/observacion/);await reviewAssistantClose(v.closeId,false,'Recontar caja');await reviewAssistantClose(v.closeId,false,'Recontar caja');
 await actor(driver);expect((await db.query('select public.assistant_close_state($1,$2) as s',[tenant,v.trip])).rows[0].s).toMatchObject({closure_state:'observed',decision_note:'Recontar caja'});const next={...v,closeId:crypto.randomUUID()};await submitAssistantClose(next,await assistantCloseQuote(v));await actor(owner);await reviewAssistantClose(next.closeId);expect((await db.query("select * from public.inventory_operations where kind='close' and trip_id=$1",[v.trip])).rows).toHaveLength(1);
});
it('resumen obsoleto y paradas pendientes bloquean la presentacion sin efectos parciales',async()=>{
 const v={...await deliveryFixture(),closeId:crypto.randomUUID()};const pending=await assistantCloseQuote(v);await denied(()=>submitAssistantClose(v,pending),/clientes sin resultado/);await deliverVisit(v);const q=await assistantCloseQuote(v);await db.exec('reset role');await db.query('update public.route_stops set version=version+1 where trip_id=$1',[v.trip]);await actor(driver);await denied(()=>submitAssistantClose(v,q),/reparto cambio/);await actor(owner);expect((await db.query('select * from public.assistant_trip_close_snapshots')).rows).toHaveLength(0);expect((await db.query('select * from public.trip_closures')).rows).toHaveLength(0);
});
it('cambios posteriores a la presentacion impiden aprobar y preservan el historial presentado',async()=>{
 const v={...await deliveryFixture(),closeId:crypto.randomUUID()};await deliverVisit(v);await submitAssistantClose(v,await assistantCloseQuote(v));await actor(owner);await db.query("update public.products set name='Nombre editado' where id=$1",[v.product]);await denied(()=>reviewAssistantClose(v.closeId),/reparto cambio/);const h=(await db.query('select public.owner_assistant_close_inbox($1) as h',[tenant])).rows[0].h[0];expect(h.stock[0].name).toBe('Agua visita');expect(h.closure_state).toBe('submitted');expect((await db.query("select * from public.inventory_operations where kind='close'",[])).rows).toHaveLength(0);
});
it('preview compartido elimina costos privados y rechaza otros actores y permisos generales',async()=>{
 const v=await initialLoadFixture();await confirmAssistantLoad(v);const q=await assistantCloseQuote(v);expect(JSON.stringify(q)).not.toContain('unit_cost');expect(JSON.stringify(q)).not.toContain('filling_cost');expect(q.initial_load[0]).toMatchObject({loaded:4});await actor(second);await denied(()=>assistantCloseQuote(v),/Solo el asistente/);await denied(()=>submitAssistantClose(v,q),/no aceptado/);await actor(driver);await denied(()=>db.query('select public.owner_assistant_close_inbox($1)',[tenant]),/Solo el jefe/);await actor(otherOwner);await denied(()=>reviewAssistantClose(crypto.randomUUID()),/Solo el jefe/);await db.exec('reset role;set local role anon');await denied(()=>assistantCloseQuote(v),/permission denied/);
});

async function approvedAssistantReceipt(){const v={...await deliveryFixture(),closeId:crypto.randomUUID()};await deliverVisit(v);await submitAssistantClose(v,await assistantCloseQuote(v));await actor(owner);await reviewAssistantClose(v.closeId);return v;}
it('eliminar y purgar reparto realizado deja identicos cobros ventas stock y comprobante',async()=>{
 const v=await approvedAssistantReceipt();
 const before=(await db.query("select (select count(*) from public.sales) sales,(select count(*) from public.payments) payments,(select jsonb_agg(to_jsonb(x) order by x.product_id) from public.inventory_owned_stock x) stock,(select snapshot from public.assistant_trip_close_snapshots where id=$1) receipt",[v.closeId])).rows;
 await db.query('select public.owner_remove_trip($1,$2)',[tenant,v.trip]);
 await db.exec("reset role;update private.recycle_bin_config set enabled=true;update private.recycle_bin set expires_at=now();");await db.query('select private.purge_recycle_bin()');await actor(owner);
 const after=(await db.query("select (select count(*) from public.sales) sales,(select count(*) from public.payments) payments,(select jsonb_agg(to_jsonb(x) order by x.product_id) from public.inventory_owned_stock x) stock,(select snapshot from public.assistant_trip_close_snapshots where id=$1) receipt",[v.closeId])).rows;
 expect(after).toEqual(before);
});
it('comprobante aprobado ofrece copia completa al jefe y proyeccion minima al propio chofer',async()=>{
 const v=await approvedAssistantReceipt();const ownerReceipt=(await db.query('select public.trip_close_receipt($1,$2) as r',[tenant,v.closeId])).rows[0].r;expect(ownerReceipt).toMatchObject({role:'owner',receipt:{id:v.closeId,sales:200,declared_transfer:0,declared_cash:100}});
 await actor(driver);const r=(await db.query('select public.trip_close_receipt($1,$2) as r',[tenant,v.closeId])).rows[0].r;expect(r).toMatchObject({role:'driver',receipt:{id:v.closeId,declared_cash:100,closure_state:'approved'}});for(const key of ['sales','transfer','declared_transfer','cash','revision','request','unit_cost'])expect(r.receipt).not.toHaveProperty(key);expect((await db.query('select public.assistant_close_receipts() as h')).rows[0].h).toHaveLength(1);await denied(()=>preview(v.trip),/acceso finalizado/);
 await actor(second);expect((await db.query('select public.assistant_close_receipts() as h')).rows[0].h).toHaveLength(0);await denied(()=>db.query('select public.trip_close_receipt($1,$2)',[tenant,v.closeId]),/no disponible/);await actor(otherOwner);await denied(()=>db.query('select public.trip_close_receipt($1,$2)',[tenant,v.closeId]),/no disponible/);
});
it('historial propio persiste sin vinculo o licencia y no concede acceso a la empresa',async()=>{
 const v=await approvedAssistantReceipt();await link(tenant,driver,false);await db.exec('reset role');await db.query("update public.licenses set status='suspended' where tenant_id=$1",[tenant]);await actor(driver);expect((await db.query('select public.assistant_close_receipts() as h')).rows[0].h[0].id).toBe(v.closeId);expect((await db.query('select * from public.customers')).rows).toHaveLength(0);expect((await db.query('select * from public.assistant_trip_close_snapshots')).rows).toHaveLength(0);await denied(()=>preview(v.trip),/acceso finalizado/);
 await actor(owner);await denied(()=>db.query('select public.trip_close_receipt($1,$2)',[tenant,v.closeId]),/no disponible/);
});
it('ni presentacion ni observacion generan comprobante aprobado; anonimos y no confirmados no acceden',async()=>{
 const v={...await deliveryFixture(),closeId:crypto.randomUUID()};await deliverVisit(v);await submitAssistantClose(v,await assistantCloseQuote(v));expect((await db.query('select public.assistant_close_receipts() as h')).rows[0].h).toHaveLength(0);await denied(()=>db.query('select public.trip_close_receipt($1,$2)',[tenant,v.closeId]),/no disponible/);await actor(owner);await reviewAssistantClose(v.closeId,false,'Revisar conteo');await actor(driver);expect((await db.query('select public.assistant_close_receipts() as h')).rows[0].h).toHaveLength(0);await actor(unconfirmed);await denied(()=>db.query('select public.assistant_close_receipts()'),/Cuenta no verificada/);await db.exec('reset role;set local role anon');await denied(()=>db.query('select public.assistant_close_receipts()'),/permission denied/);
});
it('comprobante guarda nombres del cierre aunque cambien empresa catalogo y perfil despues',async()=>{
 const v=await approvedAssistantReceipt();await db.query("update public.products set name='Nombre nuevo' where id=$1",[v.product]);await db.exec('reset role');await db.query("update public.tenants set name='Empresa renombrada' where id=$1",[tenant]);await actor(driver);const h=(await db.query('select public.assistant_close_receipts() as h')).rows[0].h[0];expect(h.company).toBe('Empresa A');expect(h.stock[0].name).toBe('Agua visita');expect(h.initial_load[0].name).toBe('Agua visita');
});

async function equipmentTripFixture(asAssistant=false,state='good'){
 const v=await dispenserContract();let trip;
 if(asAssistant){trip=await assigned();await actor(driver);await answer(trip);await actor(owner);}
 else{trip=crypto.randomUUID();await db.query("select public.inventory_create_trip($1,$2,$3,'Equipos',current_date,$4)",[tenant,trip,owner,[v.customer]]);}
 await db.query("select public.inventory_post($1,$2,'load',$3,null,$4,'')",[tenant,crypto.randomUUID(),trip,JSON.stringify([{product_id:v.replacement,quantity:1}])]);
 const ids=await exchange(v,{trip,state});return {...v,trip,...ids};
}
it('detalle de cambios no duplica retorno y asignacion de reemplazo; queda congelado en cierre propio',async()=>{
 const v=await equipmentTripFixture();await db.query("select public.inventory_assign_dispenser_model($1,$2,$3,$4,'loan',0,current_date,$5)",[tenant,crypto.randomUUID(),v.old,v.customer,v.trip]);await recordAssistantVisit(v);const q=await ownerCloseQuote(v);expect(q.equipment_detail.models).toHaveLength(2);expect(q.equipment_detail.models.map(e=>e.kind).sort()).toEqual(['assigned','exchanged']);expect(q.equipment_detail.models.find(e=>e.kind==='exchanged')).toMatchObject({state:'good',quantity:1});
 const receipt=await finishOwner(v,q);await db.query("update public.products set name='Modelo renombrado' where tenant_id=$1 and id=$2",[tenant,v.old]);const h=(await db.query('select public.owner_self_close_history($1) as h',[tenant])).rows[0].h[0];expect(h.equipment_detail).toEqual(receipt.equipment_detail);expect(JSON.stringify(h.equipment_detail)).not.toContain('Modelo renombrado');
});
it('retirado roto figura en detalle pero no se acredita como unidad disponible del camion',async()=>{
 const v=await equipmentTripFixture(false,'broken');const q=await ownerCloseQuote(v);expect(q.equipment_detail.models).toHaveLength(1);expect(q.equipment_detail.models[0]).toMatchObject({kind:'exchanged',state:'broken'});expect(q.stock.find(p=>p.product_id===v.old)).toBeUndefined();
});
it('equipo por serie muestra carga y regreso vinculados sin inventar un cambio',async()=>{
 const v=await costLoadFixture();await confirmCostLoad(v);const asset=crypto.randomUUID();
 await db.query("select public.inventory_save_dispenser($1,$2,$3,'Equipo identificado','EQ-TEST','company','truck',null,$4,null,0)",[tenant,crypto.randomUUID(),asset,v.trip]);const before=await ownerCloseQuote(v);expect(before.equipment_count).toBe(1);expect(before.equipment_detail.serialized[0]).toMatchObject({kind:'loaded',serial:'EQ-TEST'});
 await db.query("select public.inventory_save_dispenser($1,$2,$3,'Equipo identificado','EQ-TEST','company','depot',null,null,null,0)",[tenant,crypto.randomUUID(),asset]);await recordAssistantVisit(v);const q=await ownerCloseQuote(v);expect(q.equipment_count).toBe(0);expect(q.equipment_detail.serialized.map(e=>e.kind).sort()).toEqual(['loaded','returned']);await finishOwner(v,q);
});
it('comprobante del chofer comparte detalle sin cliente alquiler responsable ni costos',async()=>{
 const v=await equipmentTripFixture(true);await actor(driver);await recordAssistantVisit(v);const q=await assistantCloseQuote(v);expect(q.equipment_detail.models).toHaveLength(1);const closeId=crypto.randomUUID();await submitAssistantClose({...v,closeId},q);await actor(owner);await reviewAssistantClose(closeId);await actor(driver);const r=(await db.query('select public.trip_close_receipt($1,$2) as r',[tenant,closeId])).rows[0].r.receipt;expect(r.equipment_detail).toEqual(q.equipment_detail);const detail=JSON.stringify(r.equipment_detail);for(const field of ['customer_id','monthly','involved_id','unit_cost',v.customer])expect(detail).not.toContain(field);await denied(()=>db.query('select private.trip_equipment_close_detail($1,$2)',[tenant,v.trip]),/permission denied/);
});
it('rendicion antigua sin detalle se aprueba sin reconstruir movimientos nuevos',async()=>{
 const v={...await deliveryFixture(),closeId:crypto.randomUUID()};await deliverVisit(v);await submitAssistantClose(v,await assistantCloseQuote(v));await db.exec('reset role');await db.query("update public.assistant_trip_close_snapshots set request=jsonb_set(request,'{expected}',(request->'expected')-'equipment_detail'),snapshot=snapshot-'equipment_detail' where tenant_id=$1 and id=$2",[tenant,v.closeId]);await actor(owner);await reviewAssistantClose(v.closeId);const h=(await db.query('select public.owner_assistant_close_inbox($1) as h',[tenant])).rows[0].h[0];expect(h.closure_state).toBe('approved');expect(h).not.toHaveProperty('equipment_detail');
});

async function windowFixture(){const v=await deliveryFixture();await actor(owner);await db.query("select public.customer_set_visit_window($1,$2,'16:00','17:00')",[tenant,v.customer]);await db.exec('reset role');await db.exec("update private.web_push_config set enabled=true,public_key=repeat('A',87)");await actor(driver);await db.query('select public.push_subscribe($1::jsonb)',[JSON.stringify({endpoint:'https://fcm.googleapis.com/fcm/send/ficticio',keys:{p256dh:'A'.repeat(87),auth:'B'.repeat(22)}})]);return v;}
async function claimAt(time){await db.exec('reset role');return (await db.query("select public.push_claim_visit_notifications(20,(current_date+$1::time) at time zone 'America/Argentina/Buenos_Aires') as jobs",[time])).rows[0].jobs;}
it('horario se muestra en ruta aceptada y chofer no puede editar horarios',async()=>{
 const v=await windowFixture();const route=(await preview(v.trip)).rows[0].result;expect(route.stops[0]).toMatchObject({visit_start:'16:00',visit_end:'17:00',reminder_dismissed:false});await denied(()=>db.query("select public.customer_set_visit_window($1,$2,'18:00','19:00')",[tenant,v.customer]),/Solo el jefe/);await actor(owner);await denied(()=>db.query("select public.customer_set_visit_window($1,$2,'17:00','16:00')",[tenant,v.customer]),/horario/);
});
it('cron genera aviso a las 15, luego 15:30 sin duplicar por minuto y solo para destinatario',async()=>{
 await windowFixture();expect(await claimAt('14:59')).toHaveLength(0);const first=await claimAt('15:00');expect(first).toHaveLength(1);expect(first[0].user_id).toBe(driver);expect(await claimAt('15:01')).toHaveLength(0);await db.query("select public.push_finish_job($1,$2,'sent')",[first[0].id,first[0].claim_token]);expect(await claimAt('15:10')).toHaveLength(0);expect(await claimAt('15:30')).toHaveLength(1);
});
it('no llegue detiene siguientes avisos sin crear entrega o cambiar estado de visita',async()=>{
 const v=await windowFixture();await db.query('select public.route_dismiss_time_reminder($1,$2,$3)',[tenant,v.trip,v.customer]);await db.query('select public.route_dismiss_time_reminder($1,$2,$3)',[tenant,v.trip,v.customer]);expect(await claimAt('15:30')).toHaveLength(0);await actor(driver);const route=(await preview(v.trip)).rows[0].result;expect(route.stops[0]).toMatchObject({reminder_dismissed:true,outcome:'pending'});expect((await db.query('select * from public.sales')).rows).toHaveLength(0);
});
it('entrega detiene avisos, endpoints internos no accesibles por usuario',async()=>{
 const v=await windowFixture();await deliverVisit(v);expect(await claimAt('15:00')).toHaveLength(0);await actor(driver);await denied(()=>db.query('select public.push_claim_visit_notifications()'),/permission denied/);await denied(()=>db.query('select * from private.web_push_subscriptions'),/permission denied/);
});
it('revocacion impide avisos aunque dispositivo siga suscripto',async()=>{
 const v=await windowFixture();await actor(owner);await db.query('select public.owner_revoke_trip_invitation($1,$2,$3)',[tenant,v.trip,crypto.randomUUID()]);expect(await claimAt('15:00')).toHaveLength(0);
});
it('suscripcion rechaza destinos arbitrarios y otro usuario no puede apropiarse del celular',async()=>{
 await windowFixture();await actor(second);await denied(()=>db.query('select public.push_subscribe($1::jsonb)',[JSON.stringify({endpoint:'https://fcm.googleapis.com/fcm/send/ficticio',keys:{p256dh:'A'.repeat(87),auth:'B'.repeat(22)}})]),/otra cuenta/);await denied(()=>db.query('select public.push_subscribe($1::jsonb)',[JSON.stringify({endpoint:'https://127.0.0.1/privado',keys:{p256dh:'A'.repeat(87),auth:'B'.repeat(22)}})]),/no valida/);
});

it('licencia suspendida impide avisos aunque dispositivo siga suscripto',async()=>{
 await windowFixture();await db.exec('reset role');await db.query("update public.licenses set status='suspended' where tenant_id=$1",[tenant]);expect(await claimAt('15:00')).toHaveLength(0);
});

async function planningFixture(enable=true){
 await db.exec('reset role');await db.exec("update private.planning_push_config set enabled=true; update private.web_push_config set enabled=true,public_key=repeat('A',87)");await actor(owner);
 const customer=(await db.query('select id from public.customers where tenant_id=$1',[tenant])).rows[0].id;
 await db.query('insert into public.customer_schedules values($1,$2,extract(isodow from current_date+1))',[tenant,customer]);
 await db.query('select public.push_subscribe($1::jsonb)',[JSON.stringify({endpoint:'https://fcm.googleapis.com/fcm/send/owner-fictional',keys:{p256dh:'A'.repeat(87),auth:'B'.repeat(22)}})]);
 if(enable)await db.query('select public.owner_set_planning_reminder($1,true)',[tenant]);
 return customer;
}
async function planningAt(time){await db.exec('reset role');return (await db.query("select public.push_claim_planning_notifications(20,(current_date+$1::time) at time zone 'America/Argentina/Buenos_Aires') as jobs",[time])).rows[0].jobs;}
it('aviso de las 20 exige preferencia explicita y no se duplica al minuto siguiente',async()=>{
 await planningFixture(false);expect(await planningAt('20:00')).toHaveLength(0);await actor(owner);await db.query('select public.owner_set_planning_reminder($1,true)',[tenant]);
 expect(await planningAt('19:59')).toHaveLength(0);const jobs=await planningAt('20:00');expect(jobs).toHaveLength(1);expect(jobs[0]).toMatchObject({user_id:owner,tenant_id:tenant,customer_count:1,has_route:false});expect(JSON.stringify(jobs)).not.toContain('Cliente A');
 expect(await planningAt('20:01')).toHaveLength(0);await db.query("select public.push_finish_planning_job($1,$2,'sent')",[jobs[0].id,jobs[0].claim_token]);expect(await planningAt('20:10')).toHaveLength(0);expect(await planningAt('21:00')).toHaveLength(0);
});
it('aviso de las 20 indica reparto de manana ya preparado sin crear otro',async()=>{
 const c=await planningFixture();await db.query("select public.owner_create_ordered_trip($1,$2,$3,'Manana',current_date+1,$4)",[tenant,crypto.randomUUID(),owner,[c]]);const jobs=await planningAt('20:00');expect(jobs[0].has_route).toBe(true);expect((await db.query('select * from public.inventory_operations')).rows).toHaveLength(0);
});
it('preferencia desactivada y licencia suspendida invalidan un envio reclamado',async()=>{
 await planningFixture();const [job]=await planningAt('20:00');await actor(owner);await db.query('select public.owner_set_planning_reminder($1,false)',[tenant]);await db.exec('reset role');
 expect((await db.query("select public.push_planning_job_still_valid($1,$2,(current_date+time '20:01') at time zone 'America/Argentina/Buenos_Aires') as valid",[job.id,job.claim_token])).rows[0].valid).toBe(false);
 await actor(owner);await db.query('select public.owner_set_planning_reminder($1,true)',[tenant]);await db.exec('reset role');await db.query("update public.licenses set status='suspended' where tenant_id=$1",[tenant]);expect(await planningAt('20:03')).toHaveLength(0);
});
it('sin clientes habilitados no manda aviso y chofer no ve preferencias del jefe',async()=>{
 const c=await planningFixture();await db.exec('reset role');await db.query('update public.customers set pending_recovery=true where id=$1',[c]);expect(await planningAt('20:00')).toHaveLength(0);
 await actor(driver);await denied(()=>db.query('select public.owner_planning_reminder_settings($1)',[tenant]),/Solo el jefe/);await denied(()=>db.query('select public.push_claim_planning_notifications()'),/permission denied/);await denied(()=>db.query('select * from private.planning_push_preferences'),/permission denied/);
});
it('claim viejo no desactiva dispositivo despues de otro reclamo y reintentos son limitados',async()=>{
 await planningFixture();const [first]=await planningAt('20:00');const [next]=await planningAt('20:03');expect(next.id).toBe(first.id);expect(next.claim_token).not.toBe(first.claim_token);
 await db.query("select public.push_finish_planning_job($1,$2,'gone')",[first.id,first.claim_token]);expect((await db.query('select active from private.web_push_subscriptions')).rows[0].active).toBe(true);
 expect(await planningAt('20:06')).toHaveLength(1);expect(await planningAt('20:09')).toHaveLength(0);
});

it('conteo de llenos y vacios es atomico, idempotente y exclusivo del jefe',async()=>{
 await actor(owner);const customer=(await db.query('select id from public.customers where tenant_id=$1',[tenant])).rows[0].id,product=crypto.randomUUID();
 await db.query("select public.inventory_create_product($1,$2,'Bidon conteo',100,'unidad',true)",[tenant,product]);
 await db.query("select public.inventory_record_stock($1,$2,'receive_empty',null,null,$3,'',current_date)",[tenant,crypto.randomUUID(),JSON.stringify([{product_id:product,quantity:600}])]);
 await db.query("select public.inventory_assign_existing_containers($1,$2,$3,$4,'depot_empty',current_date,'Conteo')",[tenant,crypto.randomUUID(),customer,JSON.stringify([{product_id:product,quantity:2}])]);
 const id=crypto.randomUUID(),count=(actorId=id,er=0,ee=598,r=500,e=98)=>db.query("select public.inventory_set_depot_counts($1,$2,$3,$4,$5,$6,$7,current_date,'Conteo fisico')",[tenant,actorId,product,er,ee,r,e]);
 await count();await count();let stock=(await db.query('select * from public.inventory_owned_stock where product_id=$1',[product])).rows[0];expect([Number(stock.depot_ready),Number(stock.depot_empty),Number(stock.in_customers),Number(stock.total_owned)]).toEqual([500,98,2,600]);
 await denied(()=>count(id,0,598,501,97),/otros datos/);await denied(()=>count(crypto.randomUUID(),0,598,480,110),/cambi/);
 await count(crypto.randomUUID(),500,98,480,110);stock=(await db.query('select * from public.inventory_owned_stock where product_id=$1',[product])).rows[0];expect([Number(stock.depot_ready),Number(stock.depot_empty),Number(stock.in_customers),Number(stock.total_owned)]).toEqual([480,110,2,592]);
 await actor(driver);await denied(()=>count(crypto.randomUUID(),480,110,1,1),/Solo el jefe/);await actor(otherOwner);await denied(()=>count(crypto.randomUUID(),480,110,1,1),/Solo el jefe/);
 await actor(owner);await denied(()=>count(crypto.randomUUID(),480,110,-1,1),/cantidades/);
});

it('reprogramacion guarda hora, conserva reintento y limita acceso al recorrido',async()=>{
 const v=await deliveryFixture(),id=crypto.randomUUID();
 const call=(hour='18:30')=>db.query("select public.assistant_record_visit_at($1,$2,$3,$4,1,'absent','later_today',(now() at time zone 'America/Argentina/Buenos_Aires')::date,'',$5::time) result",[tenant,id,v.trip,v.customer,hour]);
 await call();await call();expect((await db.query('select public.assistant_open_trip($1,$2) d',[tenant,v.trip])).rows[0].d.stops[0]).toMatchObject({next_time:'18:30',followup:'later_today'});
 await denied(()=>call('19:00'),/otros datos/);
 await actor(owner);expect((await db.query('select public.owner_followup_inbox($1) d',[tenant])).rows[0].d.items[0].next_time).toBe('18:30');
 await actor(otherOwner);await denied(()=>call(),/acceso|aceptado/);
});
it('reprogramacion exige hora y no permite datos horarios en no compro',async()=>{
 const v=await deliveryFixture();
 await denied(()=>db.query("select public.assistant_record_visit_at($1,$2,$3,$4,1,'absent','later_today',(now() at time zone 'America/Argentina/Buenos_Aires')::date,'',null)",[tenant,crypto.randomUUID(),v.trip,v.customer]),/hora/);
 await denied(()=>db.query("select public.assistant_record_visit_at($1,$2,$3,$4,1,'no_purchase',null,null,'','17:00')",[tenant,crypto.randomUUID(),v.trip,v.customer]),/reprograma/);
});

it('contactos adicionales llegan a la planilla autorizada y la promo permite condiciones vacias',async()=>{
 const v=await deliveryFixture();await actor(owner);await db.query("update public.customers set phone6='666',phone6_name='Contacto seis' where tenant_id=$1 and id=$2",[tenant,v.customer]);await actor(driver);expect((await visitDetail(v)).customer).toMatchObject({phone6:'666',phone6_name:'Contacto seis'});
 await actor(owner);const id=crypto.randomUUID();const offer=()=>db.query("select public.promotion_offer($1,$2,null,'Persona prueba','Calle 100','','',(now() at time zone 'America/Argentina/Buenos_Aires')::date,(now() at time zone 'America/Argentina/Buenos_Aires')::date,$3) id",[tenant,id,JSON.stringify([{product_id:v.product,quantity:1}])]);expect((await offer()).rows[0].id).toBe(id);await offer();
});

it('cantidad de dispenser es atomica, idempotente y genera acuerdo por unidad',async()=>{
 const v=await dispenserContract();await db.query("select public.inventory_record_stock($1,$2,'receive',null,null,$3,'',current_date)",[tenant,crypto.randomUUID(),JSON.stringify([{product_id:v.replacement,quantity:3}])]);const id=crypto.randomUUID(),args=[tenant,id,v.customer,v.replacement,2,'rental',2000,'Condiciones'];
 const assign=()=>db.query("select public.owner_assign_dispenser_quantity($1,$2,$3,$4,$5,$6,$7,current_date,null,$8) id",args);await assign();await assign();
 const held=(await db.query("select count(*) n from public.dispenser_assignments where tenant_id=$1 and product_id=$2 and status='active'",[tenant,v.replacement])).rows[0].n;expect(Number(held)).toBe(2);expect(Number((await db.query('select depot_ready from public.inventory_owned_stock where tenant_id=$1 and product_id=$2',[tenant,v.replacement])).rows[0].depot_ready)).toBe(2);
 const before=(await db.query('select count(*) n from public.dispenser_assignments where tenant_id=$1',[tenant])).rows[0].n;
 await denied(()=>db.query("select public.owner_assign_dispenser_quantity($1,$2,$3,$4,3,'loan',0,current_date,null,'')",[tenant,crypto.randomUUID(),v.customer,v.replacement]),/disponibles/);expect((await db.query('select count(*) n from public.dispenser_assignments where tenant_id=$1',[tenant])).rows[0].n).toBe(before);
 await actor(otherOwner);await denied(assign,/Solo el jefe/);
});
it('jefe corrige deuda manual con historial, pagos conservados y rechazo de saldo cambiado',async()=>{
 await actor(owner);const customer=(await db.query('select id from public.customers where tenant_id=$1',[tenant])).rows[0].id,id=crypto.randomUUID(),clock=new Date().toISOString(),zone='America/Argentina/Buenos_Aires';
 await db.query("select public.owner_add_customer_charge($1,$2,$3,100,current_date,'Deuda anterior',null,null,1,$4,$5)",[tenant,id,customer,clock,zone]);await db.query("select public.commerce_record_payment($1,$2,$3,20,'cash',current_date,null,'')",[tenant,crypto.randomUUID(),id]);
 const fix=crypto.randomUUID(),correct=()=>db.query("select public.owner_correct_customer_charge($1,$2,$3,$4,100,20,70,'',$5,$6)",[tenant,fix,customer,id,clock,zone]);await correct();await correct();const balance=(await db.query('select total,paid,balance from public.customer_sale_balances where tenant_id=$1 and id=$2',[tenant,id])).rows[0];expect([Number(balance.total),Number(balance.paid),Number(balance.balance)]).toEqual([70,20,50]);
 await denied(()=>db.query("select public.owner_correct_customer_charge($1,$2,$3,$4,70,20,10,'',$5,$6)",[tenant,crypto.randomUUID(),customer,id,clock,zone]),/menor/);await denied(()=>db.query("select public.owner_correct_customer_charge($1,$2,$3,$4,100,20,80,'',$5,$6)",[tenant,crypto.randomUUID(),customer,id,clock,zone]),/cambiaron/);await actor(otherOwner);await denied(correct,/Solo el jefe/);
});

it('jefe asignado registra no compro por RPC con hora opcional y puede cerrar sin ventas ficticias',async()=>{
 const v=await costLoadFixture();await confirmCostLoad(v);const id=crypto.randomUUID();
 await db.query("select public.assistant_record_visit_at($1,$2,$3,$4,1,'no_purchase',null,null,'',null)",[tenant,id,v.trip,v.customer]);expect((await ownerCloseQuote(v)).pending_visits).toBe(0);await finishOwner(v,await ownerCloseQuote(v));expect((await db.query('select count(*) n from public.sales where tenant_id=$1 and trip_id=$2',[tenant,v.trip])).rows[0].n).toBe(0);
 await actor(otherOwner);await denied(()=>db.query("select public.assistant_record_visit_at($1,$2,$3,$4,1,'no_purchase',null,null,'',null)",[tenant,crypto.randomUUID(),v.trip,v.customer]),/acceso|aceptado/);
});

it('cierre confirmado conserva sin visitar, no crea ventas y revierte cambios si el conteo falla',async()=>{
 const v=await costLoadFixture();await confirmCostLoad(v);const quote=await ownerCloseQuote(v),id=crypto.randomUUID(),stock=quote.stock.map(p=>({product_id:p.product_id,ready:p.ready,empties:p.empties}));
 const close=(confirmed,counted=stock,request=id)=>db.query("select public.owner_finish_self_trip_with_states($1,$2,$3,$4,$5,$6,$7,'', $8) r",[tenant,request,v.trip,JSON.stringify(quote),quote.cash,quote.transfer,JSON.stringify(counted),confirmed]);
 await denied(()=>close(false),/Confirma/);await denied(()=>close(true,[]),/conteo|coincide/);expect((await db.query('select active,closed_unvisited from public.route_stops where tenant_id=$1 and trip_id=$2',[tenant,v.trip])).rows[0]).toMatchObject({active:true,closed_unvisited:false});const result=(await close(true)).rows[0].r;expect(result.trip.status).toBe('closed');expect(result.visit_states[0]).toMatchObject({outcome:'pending',closed_unvisited:true});expect((await close(true)).rows[0].r.id).toBe(id);expect(Number((await db.query('select count(*) n from public.sales where tenant_id=$1 and trip_id=$2',[tenant,v.trip])).rows[0].n)).toBe(0);
});
it('chofer presenta pendientes confirmados y jefe aprueba conservando estado en comprobante',async()=>{
 const v=await deliveryFixture();const quote=(await db.query('select public.assistant_preview_close($1,$2) q',[tenant,v.trip])).rows[0].q,id=crypto.randomUUID(),stock=quote.stock.map(p=>({product_id:p.product_id,ready:p.ready,empties:p.empties}));await db.query("select public.assistant_submit_close_with_states($1,$2,$3,$4,$5,$6,$7,'',true)",[tenant,id,v.trip,JSON.stringify(quote),quote.cash,quote.transfer,JSON.stringify(stock)]);await actor(owner);await db.query("select public.trip_review_close($1,$2,true,'')",[tenant,id]);const receipt=(await db.query('select public.trip_close_receipt($1,$2) r',[tenant,id])).rows[0].r;expect(receipt.receipt.visit_states[0].closed_unvisited).toBe(true);
});

it('Superior carga varios repartos del mismo chofer con stock separado; Basico mantiene bloqueo',async()=>{
 const v=await costLoadFixture();await confirmCostLoad(v);await actor(owner);const c=v.customer||((await db.query('select id from public.customers where tenant_id=$1',[tenant])).rows[0].id),next=crypto.randomUUID();await db.query("select public.inventory_create_trip($1,$2,$3,'Segundo',current_date,$4)",[tenant,next,owner,[c]]);const items=JSON.stringify([{product_id:v.product,quantity:1}]);await denied(()=>db.query("select public.inventory_post($1,$2,'load',$3,null,$4,'')",[tenant,crypto.randomUUID(),next,items]),/anterior/);
 await db.exec('reset role');await db.query("update public.licenses set driver_plan='unlimited' where tenant_id=$1",[tenant]);await actor(owner);await db.query("select public.inventory_owner_stock($1,$2,'refill',null,$3,'')",[tenant,crypto.randomUUID(),items]);await db.query("select public.inventory_post($1,$2,'load',$3,null,$4,'')",[tenant,crypto.randomUUID(),next,items]);expect((await db.query("select count(*)::integer n from public.inventory_trips where tenant_id=$1 and status='active'",[tenant])).rows[0].n).toBe(2);
});
it('admin rellena solo vacios disponibles sin sumar patrimonio y reintenta sin duplicar',async()=>{
 const v=await costLoadFixture();await platformAdmin();const data=(await db.query('select public.admin_company_operations($1) d',[tenant])).rows[0].d,p=data.products.find(p=>p.id===v.product),id=crypto.randomUUID();const call=()=>db.query("select public.admin_refill_stock($1,$2,$3,1,$4,$5,'Soporte') r",[tenant,id,v.product,p.ready,p.empties]);await call();await call();expect((await db.query('select public.admin_company_operations($1) d',[tenant])).rows[0].d.products.find(p=>p.id===v.product)).toMatchObject({ready:Number(p.ready)+1,empties:Number(p.empties)-1});await denied(()=>db.query("select public.admin_refill_stock($1,$2,$3,100000,$4,$5,'')",[tenant,crypto.randomUUID(),v.product,Number(p.ready)+1,Number(p.empties)-1]),/vacios/);await actor(owner);await denied(()=>db.query('select public.admin_company_operations($1)',[tenant]),/superadministracion/);
});
it('admin cierra reparto de jefe con conteo confirmado, conserva ventas y actor real',async()=>{
 const v=await costLoadFixture();await confirmCostLoad(v);await platformAdmin();const q=(await db.query('select public.admin_preview_trip_close($1,$2) q',[tenant,v.trip])).rows[0].q,id=crypto.randomUUID();await denied(()=>db.query("select public.admin_finish_trip($1,$2,$3,$4,$5,$6,'[]',true,'')",[tenant,id,v.trip,q,q.cash,q.transfer]),/conteo/);const call=()=>db.query("select public.admin_finish_trip($1,$2,$3,$4,$5,$6,$7,true,'Cierre de soporte') r",[tenant,id,v.trip,q,q.cash,q.transfer,JSON.stringify(q.stock.map(p=>({product_id:p.product_id,ready:p.ready,empties:p.empties})))]);await call();await call();await db.exec('reset role');expect((await db.query('select status from public.inventory_trips where id=$1',[v.trip])).rows[0].status).toBe('closed');expect((await db.query("select actor_id from public.inventory_operations where id=$1",[id])).rows[0].actor_id).toBe(otherOwner);expect((await db.query('select count(*)::integer n from public.sales where trip_id=$1',[v.trip])).rows[0].n).toBe(0);await actor(owner);expect((await db.query('select public.owner_self_close_history($1) h',[tenant])).rows[0].h[0].closed_by_admin).toBe(otherOwner);
});
it('admin aprueba cierre presentado de chofer con recibo y sin segundo regreso',async()=>{
 const v=await deliveryFixture();await actor(driver);await db.query("select public.assistant_record_visit($1,$2,$3,$4,1,'no_purchase',null,null,'')",[tenant,crypto.randomUUID(),v.trip,v.customer]);const q=(await db.query('select public.assistant_preview_close($1,$2) q',[tenant,v.trip])).rows[0].q,closeId=crypto.randomUUID();await db.query("select public.assistant_submit_close($1,$2,$3,$4,$5,$6,$7,'')",[tenant,closeId,v.trip,q,q.cash,q.transfer,JSON.stringify(q.stock.map(p=>({product_id:p.product_id,ready:p.ready,empties:p.empties})))]);await platformAdmin();const preview=(await db.query('select public.admin_preview_trip_close($1,$2) q',[tenant,v.trip])).rows[0].q;await db.query("select public.admin_finish_trip($1,$2,$3,$4,$5,$6,$7,true,'')",[tenant,crypto.randomUUID(),v.trip,preview,preview.cash,preview.transfer,JSON.stringify(preview.stock.map(p=>({product_id:p.product_id,ready:p.ready,empties:p.empties})))]);await actor(driver);expect((await db.query('select public.trip_close_receipt($1,$2) r',[tenant,closeId])).rows[0].r.receipt.closure_state).toBe('approved');
});

it('Superior permite dos cargas aceptadas del chofer y bloquea bajar plan hasta cerrar',async()=>{const v=await deliveryFixture();await db.exec('reset role');await db.query("update public.licenses set driver_plan='unlimited' where tenant_id=$1",[tenant]);await actor(owner);const trip=crypto.randomUUID();await db.query("select public.inventory_create_trip($1,$2,$3,'Segundo del chofer',current_date,$4)",[tenant,trip,driver,[v.customer]]);await actor(driver);await answer(trip);await db.query("select public.assistant_confirm_load($1,$2,$3,$4,$5,current_date,false,'')",[tenant,crypto.randomUUID(),crypto.randomUUID(),trip,JSON.stringify([{product_id:v.product,quantity:1}])]);await platformAdmin();await denied(()=>db.query("update public.licenses set driver_plan='basic' where tenant_id=$1",[tenant]),/repartos abiertos/);});

async function setQuotaPlan(plan){await db.exec('reset role');await db.query('update public.licenses set driver_plan=$1 where tenant_id=$2',[plan,tenant]);await actor(owner);}
async function quotaProduct(name='Agua',family='article'){const id=crypto.randomUUID();await db.query("select public.catalog_create_item($1,$2,$3,100,'unidad',$4,$5)",[tenant,id,name,family==='article',family]);return id;}
async function quotaTrip(name='Plan'){const id=crypto.randomUUID(),c=(await db.query('select id from public.customers where tenant_id=$1 order by id limit 1',[tenant])).rows[0].id;await db.query('select public.inventory_create_trip($1,$2,$3,$4,current_date,$5)',[tenant,id,owner,name,[c]]);return id;}
async function quotaLoad(trip,product){await db.query("select public.inventory_post($1,$2,'load',$3,null,$4,'')",[tenant,crypto.randomUUID(),trip,JSON.stringify([{product_id:product,quantity:1}])]);}
it('Basico admite tres productos y tres dispenser sin limitar 1200 unidades por modelo',async()=>{
 await setQuotaPlan('basic');const products=[];for(let i=0;i<3;i++)products.push(await quotaProduct('Agua '+i));const dispensers=[];for(let i=0;i<3;i++)dispensers.push(await quotaProduct('Equipo '+i,'dispenser'));
 await db.query("select public.inventory_record_stock($1,$2,'receive_empty',null,null,$3,'',current_date)",[tenant,crypto.randomUUID(),JSON.stringify([{product_id:products[0],quantity:1200}])]);const u=(await db.query('select public.owner_license_usage($1) u',[tenant])).rows[0].u;expect(u.limits).toMatchObject({articles:3,dispensers:3});expect(u.usage).toMatchObject({articles:3,dispensers:3});await denied(()=>quotaProduct('Cuarto'),/modelos de productos/);await denied(()=>quotaProduct('Cuarto equipo','dispenser'),/modelos de dispenser/);
 await db.query('update public.products set active=false where tenant_id=$1 and id=$2',[tenant,products[2]]);await quotaProduct('Reemplazo');await denied(()=>db.query('update public.products set active=true where tenant_id=$1 and id=$2',[tenant,products[2]]),/modelos de productos/);await db.query('update public.products set price=200 where tenant_id=$1 and id=$2',[tenant,products[0]]);
});
it('Basico limita a cien clientes activos, edicion no ocupa otro lugar y baja libera cupo',async()=>{
 await setQuotaPlan('basic');await db.query("insert into public.customers(tenant_id,name,address) select $1,'Cliente ficticio '||n,'Calle ficticia' from generate_series(1,99) n",[tenant]);await denied(()=>db.query("insert into public.customers(tenant_id,name,address) values($1,'Fuera de cupo','Calle')",[tenant]),/clientes activos/);const c=(await db.query('select id from public.customers where tenant_id=$1 order by id limit 1',[tenant])).rows[0].id;await db.query("update public.customers set name='Nombre corregido' where id=$1",[c]);await db.query('update public.customers set active=false where id=$1',[c]);await db.query("insert into public.customers(tenant_id,name,address) values($1,'Nuevo','Calle')",[tenant]);await denied(()=>db.query('update public.customers set active=true where id=$1',[c]),/clientes activos/);
});
it('Basico permite cinco preparados y solo un activo por empresa; cerrar libera el cupo',async()=>{
 await setQuotaPlan('basic');const product=await quotaProduct();await db.query("select public.inventory_record_stock($1,$2,'receive',null,null,$3,'',current_date)",[tenant,crypto.randomUUID(),JSON.stringify([{product_id:product,quantity:10}])]);const trips=[];for(let i=0;i<5;i++)trips.push(await quotaTrip('Dia '+i));await denied(()=>quotaTrip('Sexto'),/preparados/);await quotaLoad(trips[0],product);await quotaTrip('Lugar liberado en planificacion');await denied(()=>quotaLoad(trips[1],product),/activos o pendientes de cierre/);
 await db.query('select public.inventory_submit_trip($1,$2)',[tenant,trips[0]]);await denied(()=>quotaLoad(trips[1],product),/activos o pendientes de cierre/);await platformAdmin();const q=(await db.query('select public.admin_preview_trip_close($1,$2) q',[tenant,trips[0]])).rows[0].q;await db.query("select public.admin_finish_trip($1,$2,$3,$4,$5,$6,$7,true,'')",[tenant,crypto.randomUUID(),trips[0],q,q.cash,q.transfer,JSON.stringify(q.stock.map(p=>({product_id:p.product_id,ready:p.ready,empties:p.empties})))]);await actor(owner);await quotaLoad(trips[1],product);const u=(await db.query('select public.owner_license_usage($1) u',[tenant])).rows[0].u;expect(u.usage.active_trips).toBe(1);expect(u.usage.planned_trips).toBe(4);
});
it('Intermedio permite quince preparados y tres activos totales aunque sean del mismo jefe',async()=>{
 await setQuotaPlan('intermediate');const product=await quotaProduct();await db.query("select public.inventory_record_stock($1,$2,'receive',null,null,$3,'',current_date)",[tenant,crypto.randomUUID(),JSON.stringify([{product_id:product,quantity:20}])]);const trips=[];for(let i=0;i<15;i++)trips.push(await quotaTrip('Dia '+i));await denied(()=>quotaTrip('Decimosexto'),/preparados/);for(let i=0;i<3;i++)await quotaLoad(trips[i],product);await denied(()=>quotaLoad(trips[3],product),/activos o pendientes de cierre/);const u=(await db.query('select public.owner_license_usage($1) u',[tenant])).rows[0].u;expect(u.limits).toMatchObject({clients:300,drivers:4,articles:6,dispensers:6,promotions:6,active_trips:3,planned_trips:15});expect(u.usage).toMatchObject({active_trips:3,planned_trips:12});
});
it('Intermedio habilita cuatro choferes y rechaza el quinto conservando la cuenta independiente',async()=>{
 await setQuotaPlan('intermediate');await db.exec('reset role');const ids=Array.from({length:5},()=>crypto.randomUUID());for(const id of ids)await db.query('insert into auth.users(id,email_confirmed_at) values($1,now())',[id]);for(const id of ids.slice(0,4))await db.query("insert into public.tenant_members(tenant_id,user_id,role) values($1,$2,'driver')",[tenant,id]);await denied(()=>db.query("insert into public.tenant_members(tenant_id,user_id,role) values($1,$2,'driver')",[tenant,ids[4]]),/limite/);expect((await db.query('select driver_limit from public.licenses where tenant_id=$1',[tenant])).rows[0].driver_limit).toBe(4);expect((await db.query('select count(*)::integer n from auth.users where id=$1',[ids[4]])).rows[0].n).toBe(1);
});
it('Promos reutilizables ocupan dos lugares en Basico y desactivar una libera lugar sin borrar historia',async()=>{
 await setQuotaPlan('basic');const product=await quotaProduct(),items=JSON.stringify([{product_id:product,quantity:2}]),ids=[];const save=(id,version,active)=>db.query("select public.owner_save_sale_combo($1,$2,$3,$4,'Promo ficticia',100,$5,$6)",[tenant,crypto.randomUUID(),id,version,items,active]);for(let i=0;i<2;i++){const id=crypto.randomUUID();ids.push(id);await save(id,0,true);}await denied(()=>save(crypto.randomUUID(),0,true),/promociones activas/);await save(ids[0],1,false);await save(crypto.randomUUID(),0,true);await denied(()=>save(ids[0],2,true),/promociones activas/);expect((await db.query('select public.owner_license_usage($1) u',[tenant])).rows[0].u.usage.promotions).toBe(2);
});
it('Cupos no bloquean edicion de registros heredados pero no permiten crecer ni bajar de plan',async()=>{
 await actor(owner);const products=[];for(let i=0;i<4;i++)products.push(await quotaProduct('Agua '+i));await platformAdmin();await denied(()=>db.query("update public.licenses set driver_plan='basic' where tenant_id=$1",[tenant]),/modelos de productos/);await db.exec('reset role');await db.query("update public.licenses set driver_plan='intermediate' where tenant_id=$1",[tenant]);await actor(owner);await db.query('update public.products set price=200 where id=$1',[products[0]]);await actor(driver);await denied(()=>db.query('select public.owner_license_usage($1)',[tenant]),/titular|superadministracion/);await db.exec('reset role');expect((await db.query("select has_function_privilege('anon','public.owner_license_usage(uuid)','execute') allowed")).rows[0].allowed).toBe(false);
});

it('Cupo activo Basico es de la empresa y rechaza carga de otro chofer sin mover deposito',async()=>{
 const v=await deliveryFixture();await setQuotaPlan('basic');const next=await quotaTrip('Del jefe'),before=(await db.query('select ready from public.inventory_depot_stock where tenant_id=$1 and product_id=$2',[tenant,v.product])).rows[0].ready;await denied(()=>quotaLoad(next,v.product),/activos o pendientes de cierre/);expect((await db.query('select ready from public.inventory_depot_stock where tenant_id=$1 and product_id=$2',[tenant,v.product])).rows[0].ready).toBe(before);expect((await db.query('select public.owner_license_usage($1) u',[tenant])).rows[0].u.usage).toMatchObject({active_trips:1,planned_trips:1});
});

it('superadmin asigna licencia inexistente, renueva con saldo esperado y conserva auditoria idempotente',async()=>{
 await platformAdmin();await db.exec('reset role');const t=crypto.randomUUID();await db.query("insert into public.tenants(id,name) values($1,'Empresa ficticia sin licencia')",[t]);await actor(otherOwner);const id=crypto.randomUUID(),values={kind:'monthly',status:'active',expires_at:'2099-01-31T23:59:59-03:00',driver_plan:'basic',driver_limit:1};const assign=()=>db.query("select public.admin_set_license($1,$2,null,$3,'Solicitud del titular') r",[t,id,values]);const result=(await assign()).rows[0].r;await assign();expect(result.license).toMatchObject({driver_plan:'basic',driver_limit:1});await denied(()=>db.query("select public.admin_set_license($1,$2,null,$3,'')",[t,crypto.randomUUID(),values]),/licencia cambio/);const renewed=(await db.query("select public.admin_set_license($1,$2,$3,$4,'Renovacion') r",[t,crypto.randomUUID(),result.license,{...values,driver_plan:'intermediate',driver_limit:4}])).rows[0].r;expect(renewed.license.driver_limit).toBe(4);await db.exec('reset role');expect((await db.query('select count(*)::integer n from public.license_events where tenant_id=$1',[t])).rows[0].n).toBe(2);
});
it('superadmin rechaza licencia activa vencida y usuario comun no puede asignar ni corregir stock',async()=>{
 await actor(owner);await denied(()=>db.query("select public.admin_set_license($1,$2,null,'{}','')",[tenant,crypto.randomUUID()]),/superadministracion/);await denied(()=>db.query("select public.admin_set_depot_counts($1,$2,$3,0,0,1,0,current_date,'')",[tenant,crypto.randomUUID(),crypto.randomUUID()]),/superadministracion/);await platformAdmin();const current=(await db.query('select public.admin_directory() d')).rows[0].d.find(t=>t.id===tenant).license;await denied(()=>db.query("select public.admin_set_license($1,$2,$3,$4,'')",[tenant,crypto.randomUUID(),current,{kind:'monthly',status:'active',expires_at:'2020-01-01T00:00:00Z',driver_plan:'basic',driver_limit:1}]),/vencimiento futuro/);await db.exec('reset role');expect((await db.query("select has_function_privilege('anon','public.admin_set_license(uuid,uuid,jsonb,jsonb,text)','execute') allowed")).rows[0].allowed).toBe(false);
});
it('correccion admin de deposito conserva camion y cliente, rechaza saldo cambiado y no duplica',async()=>{
 const v=await deliveryFixture();await platformAdmin();const before=(await db.query('select public.admin_company_operations($1) d',[tenant])).rows[0].d.products.find(p=>p.id===v.product),id=crypto.randomUUID();const call=()=>db.query("select public.admin_set_depot_counts($1,$2,$3,$4,$5,7,2,current_date,'Conteo de ejemplo') r",[tenant,id,v.product,before.ready,before.empties]);expect((await call()).rows[0].r.total_difference).toBe(4);await call();await denied(()=>db.query("select public.admin_set_depot_counts($1,$2,$3,$4,$5,8,2,current_date,'')",[tenant,crypto.randomUUID(),v.product,before.ready,before.empties]),/deposito cambio/);await db.exec('reset role');const stock=(await db.query('select sum(truck_ready)::integer truck,sum(customer_held)::integer held,sum(depot_ready)::integer ready,sum(depot_empty)::integer empty from public.inventory_movements where tenant_id=$1 and product_id=$2',[tenant,v.product])).rows[0];expect(stock).toMatchObject({truck:5,held:2,ready:7,empty:2});expect((await db.query('select count(*)::integer n from public.sales where tenant_id=$1',[tenant])).rows[0].n).toBe(0);
});
it('admin corrige modelos de dispenser y no permite vacios ni nuevas unidades en modelo archivado',async()=>{
 await actor(owner);const p=await quotaProduct('Equipo de soporte','dispenser');await db.query("select public.inventory_record_stock($1,$2,'receive',null,null,$3,'',current_date)",[tenant,crypto.randomUUID(),JSON.stringify([{product_id:p,quantity:3}])]);await platformAdmin();await denied(()=>db.query("select public.admin_set_depot_counts($1,$2,$3,3,0,3,1,current_date,'')",[tenant,crypto.randomUUID(),p]),/Estado no disponible/);const result=(await db.query("select public.admin_set_depot_counts($1,$2,$3,3,0,1,0,current_date,'Error de alta') r",[tenant,crypto.randomUUID(),p])).rows[0].r;expect(result.after).toEqual({ready:1,empties:0});await db.exec('reset role');expect((await db.query('select actor_id from public.inventory_operations where id=$1',[result.operations[0]])).rows[0].actor_id).toBe(otherOwner);
});
it('admin corrige bidones del cliente por transferencia sin cambiar patrimonio, deuda ni ventas',async()=>{
 const v=await deliveryFixture();await platformAdmin();const id=crypto.randomUUID(),args=[tenant,id,v.customer,v.product];const call=()=>db.query("select public.admin_correct_customer_stock($1,$2,$3,$4,2,3,'depot_ready',current_date,'') r",args);await call();await call();await db.exec('reset role');const m=(await db.query('select sum(customer_held)::integer held,sum(depot_ready)::integer ready,sum(truck_ready)::integer truck,sum(customer_held+depot_ready+depot_empty+truck_ready+truck_empty)::integer total from public.inventory_movements where tenant_id=$1 and product_id=$2',[tenant,v.product])).rows[0];expect(m).toMatchObject({held:3,ready:4,truck:5,total:12});expect((await db.query('select actor_id from public.inventory_operations where id=$1',[id])).rows[0].actor_id).toBe(otherOwner);await actor(driver);await denied(()=>db.query("select public.admin_customer_support($1,'',0)",[tenant]),/superadministracion/);
});
it('soporte consulta clientes paginados y saldos reales sin exponer otra empresa',async()=>{
 const v=await deliveryFixture();await actor(owner);const charge=crypto.randomUUID();await db.query("select public.commerce_open_customer_balance($1,$2,$3,100,current_date,'Saldo ficticio')",[tenant,charge,v.customer]);await db.query("select public.commerce_record_payment($1,$2,$3,40,'cash',current_date,null,'')",[tenant,crypto.randomUUID(),charge]);await platformAdmin();const result=(await db.query("select public.admin_customer_support($1,'Cliente A',0) d",[tenant])).rows[0].d;expect(result.count).toBe(1);expect(result.items[0].balance).toBe(60);expect(result.items[0].held.find(p=>p.product_id===v.product).quantity).toBe(2);expect((await db.query("select public.admin_customer_support($1,'Cliente B',0) d",[tenant])).rows[0].d.items).toEqual([]);
});

it('MFA del superadmin se mantiene al asignar licencias y modificar stock',async()=>{
 await platformAdmin();await db.exec('reset role');await db.query("insert into auth.mfa_factors(user_id,factor_type,status) values($1,'totp','verified')",[otherOwner]);await actor(otherOwner);await denied(()=>db.query("select public.admin_set_license($1,$2,null,'{}','')",[tenant,crypto.randomUUID()]),/superadministracion/);await denied(()=>db.query('select public.admin_customer_support($1)',[tenant]),/superadministracion/);await denied(()=>db.query("select public.admin_set_depot_counts($1,$2,$3,0,0,1,0,current_date,'')",[tenant,crypto.randomUUID(),crypto.randomUUID()]),/superadministracion/);
});

// Income regressions run against the in-memory PGlite `db` above, never Supabase.
it('ingresos no cuentan asignaciones gratuitas ni precio de catalogo como cobros',async()=>{
 await platformAdmin();const result=(await db.query("select public.admin_license_income('2020-01-01') d")).rows[0].d;expect(result.total).toBe(0);expect(result.purchases).toBe(0);expect(result.payments).toEqual([]);
});
it('ingresos mensuales distinguen renovaciones, conservan importe y no duplican reintento',async()=>{
 await platformAdmin();const id=crypto.randomUUID(),record=()=>db.query("select public.admin_record_license_payment($1,$2,'basic',1000,'purchase','transfer','2020-01-31','Ficticio') r",[id,tenant]);await record();await record();await db.query("select public.admin_record_license_payment($1,$2,'basic',100.25,'renewal','cash','2020-01-31','')",[crypto.randomUUID(),tenant]);await db.query("select public.admin_record_license_payment($1,$2,'intermediate',2000,'purchase','cash','2020-02-01','')",[crypto.randomUUID(),other]);const jan=(await db.query("select public.admin_license_income('2020-01-01') d")).rows[0].d;expect(jan).toMatchObject({total:1100.25,purchases:1,renewals:1,paying_companies:1,count:2});expect(jan.payments.find(p=>p.id===id)).toMatchObject({amount:1000,plan:'basic'});expect((await db.query("select public.admin_license_income('2020-02-01') d")).rows[0].d.total).toBe(2000);await denied(()=>db.query("select public.admin_record_license_payment($1,$2,'basic',2000,'purchase','transfer','2020-01-31','Ficticio')",[id,tenant]),/usado con otros datos/);
});
it('anular y restaurar un cobro conserva historial y licencia y controla version',async()=>{
 await platformAdmin();const before=(await db.query('select public.admin_directory() d')).rows[0].d.find(t=>t.id===tenant).license,payment=crypto.randomUUID(),command=crypto.randomUUID();await db.query("select public.admin_record_license_payment($1,$2,'unlimited',5000,'purchase','cash','2020-01-01','')",[payment,tenant]);const cancel=()=>db.query('select public.admin_set_license_payment_void($1,$2,1,true) r',[command,payment]);await cancel();await cancel();let data=(await db.query("select public.admin_license_income('2020-01-01') d")).rows[0].d;expect(data).toMatchObject({total:0,purchases:0,count:1});expect(data.payments[0]).toMatchObject({voided:true,version:2});await denied(()=>db.query('select public.admin_set_license_payment_void($1,$2,1,false)',[crypto.randomUUID(),payment]),/cobro cambio/);await db.query('select public.admin_set_license_payment_void($1,$2,2,false)',[crypto.randomUUID(),payment]);expect((await db.query("select public.admin_license_income('2020-01-01') d")).rows[0].d.total).toBe(5000);expect((await db.query('select public.admin_directory() d')).rows[0].d.find(t=>t.id===tenant).license).toEqual(before);await actor(owner);await denied(()=>db.query("select public.admin_license_income('2020-01-01')"),/superadministracion/);await db.exec('reset role');expect((await db.query("select has_function_privilege('anon','public.admin_license_income(date,integer)','execute') allowed")).rows[0].allowed).toBe(false);
});

it('papelera filtra antes de paginar y protege acceso privado',async()=>{
 await db.exec('reset role');
 await db.query("insert into private.recycle_bin(tenant_id,kind,entity_id,label,payload) select $1,'customer',gen_random_uuid(),'Registro '||n,jsonb_build_object('row',jsonb_build_object('address',case when n=1 then 'Calle Especial 8771' else 'Otra calle' end)) from generate_series(1,55) n",[tenant]);
 await actor(driver);await denied(()=>db.query('select public.admin_search_recycle_bin()'),/superadministracion/i);
 await platformAdmin();const data=(await db.query("select public.admin_search_recycle_bin(0,$1,'customer','especial 8771',null,null,'available') d",[tenant])).rows[0].d;
 expect(data.count).toBe(1);expect(data.total).toBe(55);expect(data.items[0].address).toBe('Calle Especial 8771');expect(data.items[0].payload).toBeUndefined();
 expect((await db.query('select public.admin_search_recycle_bin(50) d')).rows[0].d.items).toHaveLength(5);
 expect((await db.query("select public.admin_search_recycle_bin(0,null,'trip') d")).rows[0].d.count).toBe(0);
});

async function returnEquipmentFixture(){const v=await deliveryFixture();await actor(owner);const model=crypto.randomUUID(),a=crypto.randomUUID(),b=crypto.randomUUID(),serial=crypto.randomUUID();await db.query("select public.catalog_create_item($1,$2,'Dispenser retorno',0,'unidad',false,'dispenser')",[tenant,model]);await db.query("select public.inventory_record_stock($1,$2,'receive',null,null,$3,'',current_date)",[tenant,crypto.randomUUID(),JSON.stringify([{product_id:model,quantity:3}])]);for(const id of [a,b])await db.query("select public.inventory_assign_dispenser_model($1,$2,$3,$4,'loan',0,current_date,null)",[tenant,id,model,v.customer]);await db.query("select public.inventory_save_dispenser($1,$2,$3,'Equipo serie','TEST-RETORNO','company','customer',$4,null,'loan',0)",[tenant,crypto.randomUUID(),serial,v.customer]);await actor(driver);return {...v,model,a,b,serial};}
async function returnEquipment(v,assignments=[v.a],equipment=[],id=crypto.randomUUID(),version=1){return (await db.query("select public.assistant_return_dispensers($1,$2,$3,$4,$5,$6,$7,'') d",[tenant,id,v.trip,v.customer,version,assignments,equipment])).rows[0].d;}
it('devolucion parcial de dispenser conserva total y registra camion autor y cierre sin duplicar',async()=>{
 const v=await returnEquipmentFixture();const options=(await db.query('select public.assistant_dispenser_returns($1,$2,$3) d',[tenant,v.trip,v.customer])).rows[0].d;expect(options.models).toHaveLength(2);expect(options.equipment).toHaveLength(1);
 const id=crypto.randomUUID(),result=await returnEquipment(v,[v.a],[v.serial],id);expect(result).toMatchObject({id,quantity:2,version:2});expect(await returnEquipment(v,[v.a],[v.serial],id)).toEqual(result);
 await actor(owner);const stock=(await db.query('select * from public.inventory_owned_stock where tenant_id=$1 and product_id=$2',[tenant,v.model])).rows[0];expect(Number(stock.total_owned)).toBe(3);expect(Number(stock.in_customers)).toBe(1);expect(Number(stock.truck_ready)).toBe(1);
 expect((await db.query('select status from public.dispenser_assignments where id=$1',[v.b])).rows[0].status).toBe('active');expect((await db.query('select location,trip_id,customer_id from public.dispensers where id=$1',[v.serial])).rows[0]).toMatchObject({location:'truck',trip_id:v.trip,customer_id:null});
 expect((await db.query('select actor_id from public.inventory_operations where id=$1',[id])).rows[0].actor_id).toBe(driver);expect((await db.query('select count(*)::int n from public.sales where tenant_id=$1',[tenant])).rows[0].n).toBe(0);
 await db.exec('reset role');const close=(await db.query('select private.trip_equipment_close_detail($1,$2) d',[tenant,v.trip])).rows[0].d;expect(close.models.some(x=>x.kind==='returned'&&x.quantity===1)).toBe(true);expect(close.serialized).toHaveLength(1);expect(close.serialized[0].kind).toBe('returned');
});
it('retiro despues de entregar permite solo equipos pendientes y rechaza version o acceso ajeno',async()=>{
 const v=await returnEquipmentFixture();await deliverVisit(v);expect((await visitDetail(v)).outcome).toBe('delivered');await denied(()=>returnEquipment(v,[v.a],[],crypto.randomUUID(),1),/planilla cambio/i);
 await returnEquipment(v,[v.a],[],crypto.randomUUID(),2);await denied(()=>returnEquipment(v,[v.a],[],crypto.randomUUID(),3),/ya devuelto|no asignado/i);
 await actor(otherOwner);await denied(()=>returnEquipment(v,[v.b],[],crypto.randomUUID(),3),/acceso|aceptado/i);await denied(()=>db.query('select public.assistant_dispenser_returns($1,$2,$3)',[tenant,v.trip,v.customer]),/aceptado|activo/i);
});
it('ningun retiro parcial queda registrado si se mezcla equipo ajeno y diagnostica eliminacion bloqueada',async()=>{
 const v=await returnEquipmentFixture();await denied(()=>returnEquipment(v,[v.a],[crypto.randomUUID()]),/no asignado|ya devuelto/i);await actor(owner);const status=(await db.query('select public.owner_customer_removal_status($1,$2) d',[tenant,v.customer])).rows[0].d;expect(status.can_remove).toBe(false);expect(status.trips).toHaveLength(1);expect(status.equipment).toBe(3);
 await actor(driver);const options=(await db.query('select public.assistant_dispenser_returns($1,$2,$3) d',[tenant,v.trip,v.customer])).rows[0].d;expect(options.models).toHaveLength(2);expect(options.equipment).toHaveLength(1);
});

it('jefe retira dispenser en su reparto propio sin invitacion de chofer',async()=>{
 const v=await costLoadFixture();await confirmCostLoad(v);const model=crypto.randomUUID(),assignment=crypto.randomUUID();await db.query("select public.catalog_create_item($1,$2,'Dispenser del jefe',0,'unidad',false,'dispenser')",[tenant,model]);await db.query("select public.inventory_record_stock($1,$2,'receive',null,null,$3,'',current_date)",[tenant,crypto.randomUUID(),JSON.stringify([{product_id:model,quantity:1}])]);await db.query("select public.inventory_assign_dispenser_model($1,$2,$3,$4,'loan',0,current_date,null)",[tenant,assignment,model,v.customer]);expect((await returnEquipment(v,[assignment])).quantity).toBe(1);
});

async function emptyReturnFixture(){const v=await returnEquipmentFixture();await deliverVisit(v,{q:0,r:2,paid:0,total:0});const result=await returnEquipment(v,[v.a,v.b],[v.serial],crypto.randomUUID(),2);return {...v,returnId:result.id};}
async function zeroState(v){return (await db.query('select public.return_deactivation_state($1,$2,$3,$4) d',[tenant,v.customer,v.returnId,v.trip])).rows[0].d;}
async function zeroConfirm(v,id=crypto.randomUUID()){return (await db.query('select public.confirm_return_deactivation($1,$2,$3,$4,$5) d',[tenant,id,v.customer,v.returnId,v.trip])).rows[0].d;}
it('baja sugerida exige devolver todo y saldo cero y jefe confirma sin borrar historia',async()=>{
 const v=await emptyReturnFixture();await actor(owner);expect((await zeroState(v)).eligible).toBe(true);const id=crypto.randomUUID(),result=await zeroConfirm(v,id);expect(result.status).toBe('approved');expect(await zeroConfirm(v,id)).toEqual(result);const c=(await db.query('select active,removed_at from public.customers where tenant_id=$1 and id=$2',[tenant,v.customer])).rows[0];expect(c).toEqual({active:false,removed_at:null});expect((await db.query('select status,require_zero_debt from public.customer_deactivations where tenant_id=$1',[tenant])).rows[0]).toMatchObject({status:'approved',require_zero_debt:true});
});
it('chofer solo solicita y si aparece deuda el jefe no puede aprobar esa baja sugerida',async()=>{
 const v=await emptyReturnFixture();expect((await zeroState(v)).eligible).toBe(true);const r=await zeroConfirm(v);expect(r.status).toBe('pending');await actor(owner);await db.query("select public.owner_add_customer_charge($1,$2,$3,100,current_date,'Deuda nueva',null,null,1,now(),'UTC')",[tenant,crypto.randomUUID(),v.customer]);const state=(await db.query('select public.owner_customer_service_state($1,$2) d',[tenant,v.customer])).rows[0].d;expect(state.can_approve).toBe(false);expect(state.debt).toBe(100);expect(state.requires_zero_debt).toBe(true);await denied(()=>db.query("select public.customer_review_deactivation($1,$2,true,'')",[tenant,r.id]),/deuda pendiente/i);expect((await db.query('select active from public.customers where id=$1',[v.customer])).rows[0].active).toBe(true);
});
it('no ofrece baja con productos o deuda ni confirma si el saldo cambia despues de mostrar aviso',async()=>{
 const partial=await returnEquipmentFixture();const returned=await returnEquipment(partial);expect((await zeroState({...partial,returnId:returned.id})).eligible).toBe(false);
});
it('revalida saldo de baja sugerida y no acepta operaciones ajenas o inexistentes',async()=>{
 const v=await emptyReturnFixture();await actor(owner);expect((await zeroState(v)).eligible).toBe(true);await db.query("select public.owner_add_customer_charge($1,$2,$3,50,current_date,'Pendiente',null,null,1,now(),'UTC')",[tenant,crypto.randomUUID(),v.customer]);expect((await zeroState(v)).eligible).toBe(false);await denied(()=>zeroConfirm(v),/ficha cambio/i);await denied(()=>zeroState({...v,returnId:crypto.randomUUID()}),/devolucion registrada/i);await actor(otherOwner);await denied(()=>zeroState(v),/fuera de tu reparto/i);
});

async function closeReminderFixture(){const v=await deliveryFixture();await db.exec('reset role');await db.exec('update private.web_push_config set enabled=true; update private.trip_close_push_config set enabled=true;');await db.query("insert into private.web_push_subscriptions(user_id,endpoint,p256dh,auth_key) values($1,'https://fcm.googleapis.com/fictional-close','fake','fake')",[driver]);return v;}
async function closeClaims(day,hour){await db.exec('reset role');return (await db.query("select public.push_claim_trip_close_notifications(20,((current_date+$1::integer)+$2::time) at time zone 'America/Argentina/Buenos_Aires') d",[day,hour])).rows[0].d;}
it('cierre pendiente avisa 23 y 08 siguientes sin duplicar y nunca de madrugada',async()=>{
 await closeReminderFixture();expect(await closeClaims(0,'22:59')).toHaveLength(0);const first=await closeClaims(0,'23:00');expect(first).toHaveLength(1);await db.query("select public.push_finish_trip_close_job($1,$2,'sent')",[first[0].id,first[0].claim_token]);expect(await closeClaims(0,'23:05')).toHaveLength(0);
 for(const hour of ['00:00','03:00','07:59','09:00','21:00','22:00','23:00'])expect(await closeClaims(1,hour)).toHaveLength(0);const morning=await closeClaims(1,'08:00');expect(morning).toHaveLength(1);expect(morning[0].id).not.toBe(first[0].id);expect(await closeClaims(1,'12:00')).toHaveLength(1);
});
it('deja de avisar al cerrar y no conserva permiso para usuario removido o sin suscripcion',async()=>{
 const v=await closeReminderFixture();const [job]=await closeClaims(0,'23:00');await db.query("update public.inventory_trips set status='closed',submitted_at=now(),closed_at=now() where id=$1",[v.trip]);expect((await db.query("select public.push_trip_close_job_still_valid($1,$2,(current_date+time '23:01') at time zone 'America/Argentina/Buenos_Aires') valid",[job.id,job.claim_token])).rows[0].valid).toBe(false);expect(await closeClaims(1,'08:00')).toHaveLength(0);
});
it('rendicion enviada avisa al jefe y no al chofer; colas solo accesibles por servidor',async()=>{
 const v=await closeReminderFixture();await db.query("insert into private.web_push_subscriptions(user_id,endpoint,p256dh,auth_key) values($1,'https://fcm.googleapis.com/owner-close','fake','fake')",[owner]);await db.query("update public.inventory_trips set status='submitted',submitted_at=now() where id=$1",[v.trip]);const jobs=await closeClaims(0,'23:00');expect(jobs).toHaveLength(1);expect(jobs[0].user_id).toBe(owner);await actor(owner);await denied(()=>db.query('select public.push_claim_trip_close_notifications()'),/permission denied/);await denied(()=>db.query('select * from private.trip_close_push_jobs'),/permission denied/);
});
