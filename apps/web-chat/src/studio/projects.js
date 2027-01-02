import {makeProject,forOwner,checkRevision,uid,clipFor} from './core.js';
import {source} from './render-plan.js';

// One atomic revision contains the edit and its Blobs. The browser keeps Blob data out of the JS heap.
export async function workspace(owner){
  const key=id=>forOwner(owner,id);
  const open=indexedDB.open('idyl-studio-1',1);
  open.onupgradeneeded=()=>open.result.createObjectStore('records');
  const db=await new Promise((resolve,reject)=>{
    open.onsuccess=()=>resolve(open.result);
    open.onerror=()=>reject(open.error);
  });
  const index=key('index');
  async function read(id) {
    const get=db.transaction('records').objectStore('records').get(key(id));
    return new Promise((resolve,reject)=>{get.onsuccess=()=>resolve(get.result);get.onerror=()=>reject(get.error);});
  }
  function save(project,remove=false) {
    const copy=structuredClone(project), id=key(copy.id);
    return new Promise((resolve,reject)=>{
      const tx=db.transaction('records','readwrite'), store=tx.objectStore('records');
      let failure;
      tx.oncomplete=()=>resolve(copy.revision);
      tx.onabort=()=>reject(failure??Error('Could not save the project. Check available space.'));
      const req=store.get(index);
      req.onsuccess=()=>{
        try{
          const list=req.result??[], previous=list.find(row=>row.id===copy.id);
          checkRevision(previous?.revision??0,copy.revision);
          const remaining=list.filter(row=>row.id!==copy.id);
          if(remove)store.delete(id);
          else{
            copy.revision++;
            copy.updated=Date.now();
            store.put(copy,id);
            remaining.unshift({id:copy.id,name:copy.name,count:copy.assets.length,updated:copy.updated,revision:copy.revision});
          }
          store.put(remaining,index);
        }catch(error){failure=error;tx.abort();}
      };
    });
  }
  return {list:async()=>await read('index')??[],read,save,close:()=>db.close()};
}

export function asset(blob,kind,name,extras={}){
  source(blob,kind);
  return {id:uid(),blob,kind,name:name.trim().slice(0,180)||'Untitled',privacy:'local',...extras};
}
export async function inspect(blob,kind,name,extras={}){
  const item=asset(blob,kind,name,extras);
  const el=kind==='image'?new Image():document.createElement(kind);
  const url=URL.createObjectURL(blob);
  let timer;
  try{
    await new Promise((ok,no)=>{
      const bad=()=>no(Error('Cannot read '+name+'. Choose a supported file.'));
      timer=setTimeout(bad,20000);
      el.onerror=bad;
      if(kind==='image')el.onload=ok;
      else {el.preload='metadata';el.onloadedmetadata=ok;}
      el.src=url;
    });
    if(kind!=='image'){
      if(!Number.isFinite(el.duration)||el.duration<.1||el.duration>86400)throw Error('Choose a file with a known duration.');
      item.seconds=Math.floor(el.duration*100)/100;
    }
    if(kind!=='audio'){
      item.width=el.naturalWidth||el.videoWidth;item.height=el.naturalHeight||el.videoHeight;
      if(!item.width||item.width*item.height>(kind==='video'?16777216:48000000))throw Error('Choose a smaller file.');
    }
    return item;
  }finally{
    clearTimeout(timer);el.onerror=null;el.removeAttribute('src');URL.revokeObjectURL(url);
  }
}

// Environmental noise effects, generated offline. No recordings, song material or voice impersonation.
export function ambience(effect,seconds){
  const rate=24000, count=rate*seconds;
  const file=new ArrayBuffer(44+count*2),v=new DataView(file);
  const write=(offset,s)=>Array.from(s).forEach((ch,i)=>v.setUint8(offset+i,ch.charCodeAt(0)));
  const int=(offset,value)=>v.setUint32(offset,value,true);
  write(0,'RIFF');int(4,file.byteLength-8);write(8,'WAVEfmt ');int(16,16);int(20,65537);
  int(24,rate);int(28,rate*2);int(32,1048578);write(36,'data');int(40,count*2);
  let low=0,mid=0,drops=0,rumble=0;
  for(let i=0;i<count;i++){
    const t=i/rate,white=Math.random()*2-1;
    low=.972*low+white*.028;
    mid=.79*mid+.21*white;
    rumble=.993*rumble+.007*white;
    drops=Math.random()<.0009?1:drops*.997;
    const drift=(.56+.23*Math.sin(t*1.65)+.11*Math.sin(t*2.32));
    const sound=effect==='Rain'?mid*.26+white*(.08+drops*.31):
      effect==='Surf'?(.24+.76*Math.sin(t*.62)**4)*(mid*.41+low*.8+rumble*1.3):
      (rumble*2.7+low*.85+white*.022)*drift;
    v.setInt16(44+i*2,Math.tanh(sound)*25000*Math.min(1,t*3,(seconds-t)*3),true);
  }
  return asset(new Blob([file],{type:'audio/wav'}),'audio',effect,{seconds,recipe:{effect,seconds}});
}

async function sampleFrame(file,cell,name) {
  const img=new Image();
  img.src=new URL('./'+file+'.webp',import.meta.url).href;
  await img.decode();
  const canvas=document.createElement('canvas'), n=cell===null?1:2;
  const w=canvas.width=Math.floor(img.naturalWidth/n),h=canvas.height=Math.floor(img.naturalHeight/n);
  canvas.getContext('2d').drawImage(img,cell%2*w,Math.floor(cell/2)*h,w,h,0,0,w,h);
  const jpeg=await new Promise(ok=>canvas.toBlob(ok,'image/jpeg',.95));
  return asset(jpeg,'image',name,{width:w,height:h,sample:true});
}
export async function example(){
  const p=makeProject('Solar Drift');
  const welcome=await sampleFrame('eclipse',null,'The eclipse');
  p.assets=[welcome,...await Promise.all(['The crossing','Footsteps','The traveler','Last light'].map((n,i)=>sampleFrame('scenes',i,n)))];
  p.clips=p.assets.map((a,i)=>clipFor(a,[4,3,2,3,4][i],['in','right','still','in','out'][i]));
  const wind=ambience('Wind',16);
  p.assets.push(wind);p.sound={asset:wind.id,start:0,volume:.58};
  p.sample=true;
  return p;
}
