// @vitest-environment jsdom
import React,{useState} from 'react';
import {it,expect,afterEach} from 'vitest';
import {render,screen,fireEvent,cleanup} from '@testing-library/react';
import {useFieldEntry} from '../src/lib/useFieldEntry';
afterEach(cleanup);
function Form(){useFieldEntry();const [value,setValue]=useState('600'),[extra,setExtra]=useState(false);return <><input aria-label="Importe" inputMode="decimal" value={value} onChange={e=>setValue(e.target.value)}/><input aria-label="Cantidad" type="number" defaultValue="0" min="0" max="20"/><input aria-label="Nombre" defaultValue="Nombre existente"/><textarea aria-label="Nota" defaultValue="Nota existente"/><input aria-label="Ejemplo" placeholder="Ejemplo sin guardar"/><input aria-label="Clave" type="password" defaultValue="privada"/><input aria-label="Fecha" type="date" defaultValue="2026-11-30"/><input aria-label="Lectura" readOnly defaultValue="No editar"/><button onClick={()=>setExtra(true)}>Otro telefono</button>{extra&&<input aria-label="Telefono" type="tel" defaultValue="123456"/>}</>}
it('selecciona el valor sin borrarlo, permite reemplazar y conserva el cursor en segundo toque',()=>{
 render(<Form/>);const field=screen.getByLabelText('Importe');fireEvent.focusIn(field);expect([field.selectionStart,field.selectionEnd]).toEqual([0,3]);fireEvent.click(field);expect(field.value).toBe('600');field.setSelectionRange(1,1);fireEvent.click(field);expect(field.selectionStart).toBe(1);fireEvent.change(field,{target:{value:'25'}});fireEvent.blur(field);expect(field.value).toBe('25');fireEvent.focusIn(field);expect([field.selectionStart,field.selectionEnd]).toEqual([0,2]);
});
it('selecciona texto y notas sin perderlos al salir, deja los ejemplos vacios',()=>{
 render(<Form/>);for(const name of ['Nombre','Nota']){const f=screen.getByLabelText(name),before=f.value;fireEvent.focusIn(f);expect(f.selectionEnd-f.selectionStart).toBe(before.length);fireEvent.focusOut(f);expect(f.value).toBe(before);}const example=screen.getByLabelText('Ejemplo');fireEvent.focusIn(example);expect(example.value).toBe('');expect(example.placeholder).toBe('Ejemplo sin guardar');
});
it('incluye formularios dinamicos y mantiene validaciones numericas y campos especiales',()=>{
 render(<Form/>);fireEvent.click(screen.getByRole('button',{name:'Otro telefono'}));const phone=screen.getByLabelText('Telefono');fireEvent.focusIn(phone);expect(phone.selectionEnd).toBe(6);const qty=screen.getByLabelText('Cantidad');fireEvent.focusIn(qty);fireEvent.click(qty);expect(qty.type).toBe('number');expect(qty.value).toBe('0');fireEvent.change(qty,{target:{value:'21'}});expect(qty.checkValidity()).toBe(false);for(const name of ['Clave','Fecha','Lectura']){const f=screen.getByLabelText(name),value=f.value;if(name!=='Fecha')f.setSelectionRange(2,2);fireEvent.focusIn(f);fireEvent.click(f);expect(f.value).toBe(value);if(name!=='Fecha')expect(f.selectionEnd).toBe(2);}
});
it('desmontar elimina el comportamiento delegado',()=>{
 const view=render(<Form/>);view.unmount();const field=document.createElement('input');field.value='Texto';document.body.append(field);field.setSelectionRange(2,2);fireEvent.focusIn(field);expect(field.selectionStart).toBe(2);field.remove();
});
