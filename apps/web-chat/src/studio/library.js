// One tile per order. Keep its place when another render finishes first.
import {makingPicture} from '../picture-motion.js';
import {div,span,icon,btn,button,time} from './widgets.js';
import {NAMES,UNREADABLE,isOrder,runs,said} from './orders.js';

// A paid video that this computer cannot show is here: nothing of it runs any more, and its tile says so and has the button to save it.
const unreadable=j=>j.state==='coming'&&j.error===UNREADABLE;
const running=j=>runs(j)&&!unreadable(j);
const visible=j=>runs(j)||['unknown','in_doubt'].includes(j.state)||(['failed','gone'].includes(j.state)&&!j.hidden);
const doing={reserved:'Sending…',sending:'Sending…',pending:'Generating…',coming:'Fetching…'};
const over={coming:NAMES.coming,failed:'Generation failed',gone:'File no longer available',in_doubt:'Not certain yet'};
const ratios=['1:1','16:9','9:16','4:5','5:4','3:2','2:3','4:3','3:4','21:9','9:21'];
const parse=str=>{const [w,h]=String(str).split(/[:x×]/).map(Number);return w/h;};

export function formatFor(m,params,ref){
  if(m.kind==='audio')return {};
  const aspect=ref?ref.width/ref.height:parse(params.size||params.ratio);
  return aspect>0&&Number.isFinite(aspect)?{aspect}:{};
}
function ratioName(aspect){
  const match=ratios.find(r=>Math.abs(parse(r)/aspect-1)<.014);
  return match||Number(aspect.toFixed(2))+':1';
}
export function updateCount(s){
  const total=s.p.jobs.filter(running).length;
  const count=s.main.querySelector('.st-queue-count');
  if(count){count.hidden=!total;count.textContent=total?String(total):'';}
}
export function gallery(s,{open,download,history,orderAction}){
  const list=div('st-gallery');
  const entries=new Map();
  const empty=div('st-empty',icon('library',28),span('Your library is empty'),
    btn('Import files',()=>s.file.click(),'add','st-soft','Import media'));
  const grid=div('st-gallery-scroll',list,empty);
  function tile(job,a){
    const item=a||job;
    const box=div('st-tile');
    const aspect=a?.width/a?.height||job?.aspect;
    const seconds=a?.seconds||job?.duration;
    const label=[aspect&&ratioName(aspect),seconds&&Number(seconds.toFixed(1))+'s'].filter(Boolean).join(' · ');
    box.style.setProperty('--shape',Math.min(2.5,Math.max(.45,aspect||1.6)));
    const badges=div('st-tile-meta',div('st-tile-type',icon(item.kind,14),label));
    const title=span(item.name,'st-tile-name');
    title.title=item.name;
    let motion,elapsed;
    const foot=div('st-line st-tile-foot',title);
    if(a){
      const preview=button('Open '+a.name,()=>open(s,a),s.thumb(a),badges);
      preview.className='st-tile-media st-original';
      if(a.kind==='video')preview.append(div('st-watch',icon('play',18)));
      if(a.kind==='audio')preview.classList.add('st-audio-art');
      foot.append(download(s,a.blob,a.name));
      box.append(preview);
    }else{
      const stage=div('st-tile-media st-process',badges);
      const busy=running(job);
      box.dataset.state=job.state;
      if(busy){
        motion=makingPicture(stage,{already:Math.max(0,(Date.now()-job.started)/1000)||0});
        elapsed=span('','st-elapsed');
        const status=div('st-generating',span(doing[job.state]),elapsed);
        status.setAttribute('role','status');
        stage.append(status);
      }else{
        const unknown=['unknown','in_doubt'].includes(job.state);
        const message=over[job.state]??(isOrder(job)?'Order not known':'Status unknown');
        const problem=div('st-issue',span(message),span((isOrder(job)?said(job):job.error)||'Check generation history.','st-muted'));
        problem.setAttribute('role','status');
        stage.append(problem);
        const action=orderAction(s,job);
        if(action)problem.append(action);
        if(!unknown&&!unreadable(job))badges.append(btn('Dismiss failed generation',()=>{
          job.hidden=true;sync();s.save().catch(s.error);
        },'close'));
      }
      foot.append(btn('View order',()=>history(s,job),'clock'));
      box.append(stage);
    }
    box.append(foot);
    return {box,job,a,motion,elapsed,state:job?.state,error:job?.error};
  }
  function tick(){
    for(const {job,elapsed} of entries.values())if(elapsed&&job.started)
      elapsed.textContent=time(Math.max(0,(Date.now()-job.started)/1000));
  }
  let timer;
  function sync(){
    const assets=new Map(s.p.assets.map(a=>[a.id,a]));
    const rows=[];
    for(const j of s.p.jobs){
      const a=assets.get(j.id);
      if(a||visible(j))rows.push([j,a]);
      assets.delete(j.id);
    }
    for(const a of [...assets.values()].reverse())rows.push([null,a]);
    const keep=new Set(rows.map(([j,a])=>(a||j).id));
    for(const [key,old] of entries)if(!keep.has(key)){
      old.motion?.destroy();old.box.remove();entries.delete(key);
    }
    rows.forEach(([j,a],i)=>{
      const key=(a||j).id,old=entries.get(key);
      if(old&&old.state===j?.state&&old.error===j?.error&&old.a===a)return;
      const next=tile(j,a);
      if(old){old.motion?.destroy();old.box.replaceWith(next.box);}
      else list.insertBefore(next.box,list.children[i]||null);
      entries.set(key,next);
    });
    empty.hidden=!!rows.length;
    clearInterval(timer);
    if(s.p.jobs.some(running)){tick();timer=setInterval(tick,1000);}
  }
  sync();
  return {grid,sync,dispose(){
    clearInterval(timer);
    for(const item of entries.values())item.motion?.destroy();
    entries.clear();
  }};
}
