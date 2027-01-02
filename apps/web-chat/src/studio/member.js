// The models of Studio and the account's orders. The renderer knows IDYL's offers only; the shell's main process asks the gateway.
import {REFUSED} from './orders.js';

export const money = micros => '$'+(micros/1e6).toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:6});
/** The most that it can cost: a video its seconds, a picture what the list says. */
export function total(m,duration){
  const price=m.price_basis==='second'?m.price_unit*duration:m.price_most??m.price_unit;
  if(!Number.isSafeInteger(price)||price<=0)throw Error('Reopen Studio to check this price.');
  return price;
}
/** gateway: { catalog, orders, order } of the shell (renderer/pilot/studio.js). */
export function memberService(gateway) {
  return {
    async catalog(){
      const {models,code}=await gateway.catalog();
      if(code)throw Error(REFUSED[code]??'Studio could not load its models.');
      return models.filter(m=>m.min_grade==='open'&&!['private','draft','local'].includes(m.id));
    },
    /** What the app knows now: { warned, orders }. */
    known:()=>gateway.orders()??{warned:false,orders:[]},
    order:(act,a)=>gateway.order(act,a),
  };
}

// The order names one exact offer. The picker shows a model's resolutions as one.
export const videoQuality = m => m.kind==='video'&&m.resolution?m.resolution.replace(/^4k$/,'4K'):null;
export const modelGroup = m => videoQuality(m)?m.tier+':'+m.name:m.id;
export function pickerRows(models, current) {
  const unique = new Map();
  for (const m of models) {
    const key = modelGroup(m);
    if (!unique.has(key) || current.id===m.id || !unique.get(key).available) unique.set(key,m);
  }
  return [...unique.values()];
}
