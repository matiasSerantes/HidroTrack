import {useEffect} from 'react';

// Delegate so lazy screens, dynamically added contacts and demo share the same behaviour.
// Select rather than clear: focusing or cancelling must never change a saved value.
export function useFieldEntry() {
 useEffect(()=>{
  let entered:HTMLInputElement|HTMLTextAreaElement|null=null;
  const eligible=(target:EventTarget|null):target is HTMLInputElement|HTMLTextAreaElement=>
   (target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement && ['text','search','email','tel','url','number'].includes(target.type))
   && !target.disabled && !target.readOnly && !target.closest('[data-preserve-selection]');
  const select=(field:HTMLInputElement|HTMLTextAreaElement)=>{if(field.value)field.select();};
  const focus=(event:FocusEvent)=>{entered=eligible(event.target)?event.target:null;if(entered)select(entered);};
  // The click completing the first tap can otherwise collapse the focus selection.
  // Subsequent taps remain free to position the cursor or select part of the value.
  const click=(event:MouseEvent)=>{if(entered===event.target&&entered){select(entered);entered=null;}};
  const blur=()=>{entered=null;};
  const edit=()=>{entered=null;};
  document.addEventListener('focusin',focus);
  document.addEventListener('click',click);
  document.addEventListener('focusout',blur);
  document.addEventListener('keydown',edit);
  document.addEventListener('beforeinput',edit);
  return()=>{document.removeEventListener('focusin',focus);document.removeEventListener('click',click);document.removeEventListener('focusout',blur);document.removeEventListener('keydown',edit);document.removeEventListener('beforeinput',edit);};
 },[]);
}
