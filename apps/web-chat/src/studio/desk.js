// What came of the orders goes into the projects that they were ordered in, once, also while Studio is not on the screen (S11, S24, ST19).
// The app's main process sends, asks and fetches (studio-orders.js); here its word is written into the projects, and then it may forget the order.
import {workspace,inspect} from './projects.js';
import {makeProject} from './core.js';
import {noteOf,openNote,orderOpen,said,UNREADABLE} from './orders.js';
import {alone} from './turns.js';

const AGAIN=60000;

/**
 * A change to one project, wherever it is now: in the open Studio or only on the disk. fn(project) may be async; what it throws is thrown here.
 * `shown`: () => the open Studio or null. `name`: of the project that takes its place if it is not there any more; without one nothing is done then.
 */
export function into({owner,shown,still=()=>true},id,fn,name=null){
  return alone(async()=>{
    if(!still())return;
    const s=shown();
    if(s?.owner===owner&&s.p?.id===id){
      await fn(s.p);
      s.orderChanged();
      return s.save();
    }
    const db=await workspace(owner);
    try{
      const p=await db.read(id)??(name&&makeProject(name));
      if(!p)return;
      await fn(p);
      if(still())await db.save(p);
    }finally{db.close();}
  });
}

/** gateway: { orders, order } of the shell. still: this person is signed in and Studio is on. */
export function desk({owner,gateway,shown,still}){
  let busy=false,more=false,timer;
  const later=new Map(); // id → not before: the disk was full, or the file is fetched again
  const broken=new Set(); // a video that cannot be read here: not before the next start

  /** The open Studio shows at once what is known of its orders. What is open needs no place on the disk: the app knows it. */
  function show(list){
    const s=shown();
    if(s?.owner!==owner||!s.p)return;
    let changed=false;
    for(const o of list){
      const j=s.p.jobs.find(x=>x.id===o.id);
      if(!j||!openNote(j))continue;
      const now=noteOf(o);
      if(broken.has(o.id))now.error=UNREADABLE;
      if(Object.entries(now).every(([k,v])=>j[k]===v))continue;
      Object.assign(j,now);changed=true;
      if(['failed','gone','in_doubt'].includes(j.state))s.info(said(j)??'This video was not made.');
    }
    if(changed)s.orderChanged();
  }
  async function settle(o){
    const here=o.file==='here';
    await into({owner,shown,still},o.project,async p=>{
      const j=p.jobs.find(x=>x.id===o.id);
      if(here&&!p.assets.some(a=>a.id===o.id)){
        const file=await gateway.order('file',{id:o.id});
        if(!file)throw Error('It is fetched again.');
        const blob=new Blob([file.bytes],{type:file.mime});
        const a=await inspect(blob,'video',o.name,{privacy:'external',prompt:j?.prompt,model:o.model}).catch(e=>{broken.add(o.id);throw e;});
        p.assets.push({...a,id:o.id});
        if(shown()?.p===p)shown().info(o.name+' is in your library.');
      }
      if(j)Object.assign(j,noteOf(o),here?{state:'ready'}:{});
    },here?o.name:null);
    if(still())await gateway.order('done',{ids:[o.id]});
  }
  async function sync(){
    if(busy){more=true;return;}
    busy=true;
    try{
      do{
        more=false;
        const list=still()?gateway.orders()?.orders??[]:[];
        show(list);
        for(const o of list){
          if(!still())return;
          if(orderOpen(o)||broken.has(o.id)||later.get(o.id)>Date.now())continue;
          try{await settle(o);}
          catch{
            later.set(o.id,Date.now()+AGAIN);
            clearTimeout(timer);timer=setTimeout(sync,AGAIN+1000);
            show([o]);
          }
        }
      }while(more);
    }finally{busy=false;}
  }
  return {sync,stop:()=>clearTimeout(timer)};
}
