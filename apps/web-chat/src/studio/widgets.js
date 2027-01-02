import { h, mark } from '../dom.js';
export {h,mark};
const paths={
  image:'M3 4h18v16H3z M3 16l5-5 5 5 3-3 5 5 M16 8a1.3 1.3 0 1 1 0 .01',
  video:'M3 5h13v14H3z M16 10l5-3v10l-5-3z',
  audio:'M3 10v4m4-8v12m5-15v18m5-14v10m4-8v6',
  play:'M6 3l14 9-14 9Z',pause:'M7 4h3v16H7zM14 4h3v16h-3z',
  next:'M6 5l10 7-10 7z M19 5v14',prev:'M18 5 8 12l10 7z M5 5v14',
  cog:'M4 6h8m5 0h3M4 12h3m5 0h8M4 18h9m5 0h2 M15 4a2 2 0 1 1-.01 0 M9 10a2 2 0 1 1-.01 0 M15 16a2 2 0 1 1-.01 0',
  add:'M12 4v16M4 12h16',down:'M6 9l6 6 6-6',back:'M19 12H5m7-7-7 7 7 7',
  swap:'M3 8h17l-4-4M21 16H4l4 4',
  left:'M14 6l-6 6 6 6',right:'M10 6l6 6-6 6',close:'M6 6l12 12M18 6 6 18',
  folder:'M3 5h7l2 3h9v12H3Z',edit:'M4 20l1-5L16 4l4 4L9 19zM14 6l4 4',
  undo:'M8 6 3 11l5 5M4 11h11a5 5 0 0 1 5 5v2',redo:'M16 6l5 5-5 5m4-5H9a5 5 0 0 0-5 5v2',
  export:'M12 3v12m-5-7 5-5 5 5M4 14v6h16v-6',import:'M12 15V3m-5 7 5 5 5-5M4 14v6h16v-6',
  check:'M4 13l5 5L20 6',expand:'M4 9V4h5m6 0h5v5m0 6v5h-5m-6 0H4v-5',
  copy:'M4 15V4h11m-6 5h11v11H9Z',remove:'M3 6h18M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7',
  split:'M8 9 20 20 M8 15 20 4 M3 6a3 3 0 1 0 6 0 3 3 0 0 0-6 0M3 18a3 3 0 1 0 6 0 3 3 0 0 0-6 0',
  spark:'M10 3l2 6 6 2-6 2-2 7-2-7-6-2 6-2Z M19 3v5m-2.5-2.5h5',
  library:'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',
  cut:'M3 5h7v8H3zM14 5h7v8h-7zM3 18h18',
  volume:'M4 9h4l5-5v16l-5-5H4z M16 9q3 3 0 6 M19 6q6 6 0 12',mute:'M4 9h4l5-5v16l-5-5H4zM16 10l5 5m0-5-5 5',
  lock:'M5 10h14v10H5z M8 10V7a4 4 0 0 1 8 0v3 M12 14v2',globe:'M3 12a9 9 0 1 1 18 0 9 9 0 1 1-18 0M3 12h18M12 3q-8 9 0 18 8-9 0-18',
  clock:'M3 12a9 9 0 1 1 18 0 9 9 0 1 1-18 0M12 7v5l3 2',
  fit:'M3 5h18v14H3zM7 11V9h3m4 6h3v-2',
  retry:'M4 9a8 8 0 1 1 0 7 M4 4v6h6',
  still:'M4 5h16v14H4zM10 12h4m-2-2v4',
  in:'M3 3l6 6M4 9h5V4m12-1-6 6m5 0h-5V4M3 21l6-6m0 5v-5H4m17 6-6-6m5 0h-5v5',
  out:'M9 9 3 3m0 5V3h5m7 6 6-6m-5 0h5v5M9 15l-6 6m0-5v5h5m7-6 6 6m-5 0h5v-5',
  panleft:'M4 12h16M9 7l-5 5 5 5',panright:'M4 12h16m-5-5 5 5-5 5'
};
export function icon(name,size=17){
  const el=document.createElementNS('http://www.w3.org/2000/svg','svg');
  for(const [k,v] of Object.entries({viewBox:'0 0 24 24',width:size,height:size,fill:['play','pause'].includes(name)?'currentColor':'none',stroke:'currentColor','stroke-width':1.65,'stroke-linecap':'round','stroke-linejoin':'round','aria-hidden':'true'}))el.setAttribute(k,v);
  const path=document.createElementNS(el.namespaceURI,'path');path.setAttribute('d',paths[name]);el.append(path);return el;
}
export const div=(cls,...kids)=>h('div',{class:cls},...kids);
export const span=(text,cls='')=>h('span',{class:cls},text);
export const button=(label,fn,...kids)=>h('button',{type:'button',title:label,'aria-label':label,onclick:fn},...(kids.length?kids:[label]));
export const btn=(label,fn,ico,cls='',txt='')=>{
  const b=button(label,fn,ico&&icon(ico),txt&&span(txt));
  b.className=cls;return b;
};
export const row=(label,ctrl)=>h('label',{class:'st-row'},span(label),ctrl);
export const pill=(label,ico)=>h('span',{class:'st-pill'},ico&&icon(ico,13),label);
export const pad=n=>String(n).padStart(2,'0');
export const time=t=>pad(Math.floor(t/60))+':'+pad(Math.floor(t%60));
export function select(label,items,selected,fn){
  const menu=h('select',{'aria-label':label,onchange:e=>fn(e.target.value)},items.map(x=>{
    const [id,text]=Array.isArray(x)?x:[x,x];return h('option',{value:id,selected:String(id)===String(selected)},text);
  }));
  return div('st-select',menu,icon('down',14));
}
export function range(label,min,max,val,step,fn){
  const input=h('input',{type:'range','aria-label':label,min,max,step,value:val});
  input.oninput=()=>fn(+input.value);return input;
}
export const looks={natural:'Original',cinema:'Cinema',warm:'Amber',cool:'Cool',mono:'Mono'};
export const moves={still:'Static',in:'Push in',out:'Pull out',left:'Pan left',right:'Pan right'};
