import {h,span,div,btn,pill} from './widgets.js';
import {uid,externalInput,transition,compile,clipFor} from './core.js';
import {inspect} from './projects.js';
import {money,total,videoQuality} from './member.js';
import {PictureDeclined} from './gateway-picture.js';
import {NAMES,UNREADABLE,WARNING,isOrder,openNote,said} from './orders.js';
import {into} from './desk.js';
import {framesFor,prepareFrame} from './frames.js';
import {renderImage,renderCut} from './render.js';
import {formatFor} from './library.js';
import {saveFile} from './sequence.js';

function progress(s,name,operation,done){
  const ticket=s.ticket();
  const abort=new AbortController();
  s.task=abort;
  const bar=h('progress',{max:1,value:0});
  const stop=()=>{abort.abort();s.dismiss();};
  s.modal(name,div('st-stack',bar,btn('Cancel export',stop,'close','st-soft','Cancel')),stop);
  operation(abort.signal,value=>{bar.value=value;}).then(async result=>{
    if(abort.signal.aborted||!s.alive())return;
    const current=await s.canExport(ticket);
    if(abort.signal.aborted||!s.alive())return;
    s.dismiss();
    if(current)done(result);
    else s.info('The edit changed. Start a new export.');
  }).catch(e=>{
    if(!abort.signal.aborted){s.dismiss();s.error(e);}
  }).finally(()=>{if(s.task===abort)s.task=null;});
}

export async function exportMenu(s){
  if(!await s.canExport(s.ticket()))return s.info('The edit changed. Reopen this project.');
  if(!s.p.clips.length&&s.p.sound){
    const track=s.item(s.p.sound.asset);
    return s.modal('Export audio',div('st-stack',h('strong',{},track.name),btn('Download original',()=>saveFile(track.blob,track.name),'export','st-primary','Download original')));
  }
  if(!s.p.clips.length){s.info('Add a shot to export a video.');return;}
  const doc=compile(s.p);
  const clips=doc.tracks[0].clips.map((clip,i)=>{
    const a=s.item(clip.assetId);
    return {...s.p.clips[i],blob:a.blob,kind:a.kind,start:clip.inPoint,duration:clip.duration,volume:clip.volume};
  });
  const sound=doc.tracks[2].clips[0];
  const audio=sound?{start:sound.inPoint,volume:sound.volume,blob:s.item(sound.assetId).blob}:undefined;
  const ratio=s.p.ratio;
  const exportVideo=()=>progress(s,'Exporting video',(signal,onProgress)=>renderCut({signal,onProgress,clips,audio,ratio}),
    result=>{saveFile(result,s.p.name);s.info('Exported · '+result.type.split(';')[0]);});
  const saveEdit=()=>saveFile(new Blob([JSON.stringify(doc,null,2)],{type:'application/json'}),s.p.name+' edit');
  s.modal('Export',div('st-stack',
    h('strong',{},s.p.name),span(ratio+' · '+clips.length+' shots · '+doc.duration+'s'+(audio?' · Mixed audio':''),'st-muted'),
    span('Plays through once on this device. Keep Studio open until the file is ready.','st-muted'),
    btn('Export video',exportVideo,'export','st-primary','Export video'),
    audio&&btn('Download soundtrack',()=>saveFile(audio.blob,s.item(sound.assetId).name),'audio','st-soft','Download soundtrack'),
    btn('Save edit list',saveEdit,'cut','st-soft','Save edit list (.json)'),
    btn('Download selected source',()=>saveFile(s.source.blob,s.source.name),'import','st-soft','Download selected source')));
}

export function localTake(s){
  const a=s.source;
  if(!a)return s.file.click();
  const c=s.selected?clipFor(a):s.active;
  if(!c)return;
  const still=s.kind==='image';
  if(still&&a.kind!=='image'){s.info('Choose an image in the library.');return;}
  const ratio=s.p.ratio;
  progress(s,still?'Saving image':'Creating clip',async(signal,onProgress)=>{
    const blob=still?await renderImage({blob:a.blob,ratio,look:c.look,signal}):
      await renderCut({clips:[{...c,blob:a.blob,kind:a.kind}],ratio,signal,onProgress});
    return inspect(blob,still?'image':'video',a.name+' · Take '+(s.p.assets.length+1),{privacy:a.privacy});
  },take=>{
    s.p.assets.push(take);s.mode='library';s.change(()=>{},false);s.info('Take saved to Library');
  });
}
// S11, S24: the orders that this project knows as open are the app's to ask about. It asks for the ones that it does not know, and never sends one again.
export function resume(s){
  const p=s.p,known=new Set(s.service.known().orders.map(o=>o.id));
  const lost=p.jobs.filter(j=>isOrder(j)&&openNote(j)&&!known.has(j.id));
  if(lost.length)s.service.order('adopt',{orders:lost.map(j=>({id:j.id,project:p.id,model:j.model,name:j.name,at:j.started}))}).catch(s.error);
  // A picture is asked for once and comes at once; what was under way when the app closed is not repeated.
  const cut=p.jobs.filter(j=>!isOrder(j)&&['reserved','pending'].includes(j.state)&&!drawing.has(j.id));
  for(const j of cut){j.state='unknown';j.error='Check account activity for this request. It will not be repeated.';}
  if(cut.length)s.save().catch(()=>{});
}
function review(s,job){
  const project=s.p;
  s.modal('Review order',div('st-stack',span(job.name),span(job.id,'st-mono'),
    span('Check IDYL account activity for the outcome and any charge. Marking this reviewed stops tracking. It does not send, cancel or refund a request.'),
    div('st-line',btn('Cancel',s.dismiss,'close','st-soft','Cancel'),
      btn('I checked activity',s.invoke(async()=>{
        if(!s.alive()||s.p!==project||job.state!=='unknown')return;
        job.state=transition(job.state,'review');
        s.dismiss();s.orderChanged();await s.save();
      }),'check','st-primary','I checked activity'))));
}
// A retry is a new purchase. Re-check the live offer before showing the
// ordinary confirmation. Never infer missing settings from the current editor.
async function retry(s,job){
  const project=s.p;
  if(job.state!=='failed'||!job.retryable||job.retried||!job.settings||!project.jobs.includes(job))return;
  s.dismiss();
  const {first,last,...params}=job.settings;
  const ref=s.item(first),end=s.item(last);
  if((first&&!ref)||(last&&!end))return s.info('A frame was removed. Choose the frames again.');
  const previous=s.popup;
  let model;
  if(job.model==='private'){
    if(s.picture?.model===job.name&&s.picture.sizes.includes(params.size))
      model={id:'private',kind:'image',name:job.name};
  }else{
    const offers=await s.service.catalog();
    model=offers.find(m=>m.id===job.model&&m.kind===job.kind&&m.available);
  }
  if(!s.alive()||s.p!==project||s.popup!==previous||job.state!=='failed'||job.retried)return;
  if(!model)return s.info('This model or size is unavailable. Choose another in Studio.');
  if(model.id!=='private'){
    for(const [key,options] of [['ratio',model.ratios],['duration',model.durations],['size',model.sizes]]){
      if(options?.length?!options.includes(params[key]):params[key]!=null)
        return s.info('This model’s options changed. Review your settings first.');
    }
  }
  return confirmOrder(s,model,{...params,prompt:job.prompt},ref,end,job);
}
export function orderAction(s,j){
  if(j.state==='failed'&&j.retryable&&j.settings&&!j.retried)
    return btn('Retry generation',s.invoke(()=>retry(s,j)),'retry','st-soft','Retry');
  if(!isOrder(j))return j.state==='unknown'&&btn('Review order',()=>review(s,j),'check','st-soft','Review order');
  if(j.state==='coming'&&j.error===UNREADABLE)return btn('Save video',s.invoke(async()=>{
    const file=await s.service.order('file',{id:j.id});
    if(file)saveFile(new Blob([file.bytes],{type:file.mime}),j.name+'.mp4');
  }),'export','st-soft','Save video');
  if(j.state==='unknown')return btn('I checked my charges',s.invoke(()=>s.service.order('close',{id:j.id})),'check','st-soft','I checked my charges');
  if(['in_doubt','coming'].includes(j.state))return ask(s,j);
}
/** S21, S24: only the question is asked again. */
function ask(s,j){
  return btn('Check status',s.invoke(async()=>{
    const before=j.state;
    await s.service.order('check',{id:j.id});
    if(s.alive()&&s.p.jobs.includes(j)&&j.state===before)s.info(said(j)??'No news yet.');
  }),'retry','st-soft','Check status');
}
export function orders(s,only){
  s.modal('Generation history',div('st-stack',...(only?[only]:s.p.jobs).map(j=>{
    const order=isOrder(j),what=order?said(j):j.error;
    return div('st-stack st-record',
      div('st-line',span(j.name),pill((order&&NAMES[j.state])||j.state)),span(j.prompt,'st-copytext'),span(j.id,'st-mono'),
      j.charge!=null&&span('IDYL balance · '+money(j.charge)),
      what&&span(what,'st-muted'),
      div('st-line',orderAction(s,j),order&&j.state==='unknown'&&ask(s,j)),
      j.state==='ready'&&btn('Open library',()=>{s.dismiss();s.mode='library';s.render();},'library','st-soft','Open library'));
  })));
}

/** S2: the window of this one order. What it shows is what goes out, the pictures too: they are made ready before it opens (S15). */
export async function confirmOrder(s,m,params,ref,lastFrame,previous=null){
  let prompt=params.prompt.trim();
  if(!prompt)return s.info('Enter a prompt first.');
  if(ref&&m.referenceToken&&!prompt.includes(m.referenceToken))prompt=m.referenceToken+' '+prompt;
  if(prompt.length>(m.maxPrompt??4000))return s.info('Shorten the prompt to '+(m.maxPrompt??4000).toLocaleString('en-US')+' characters.');
  const own=m.id==='private',video=m.kind==='video',project=s.p;
  if(own&&(s.picture.pending||project.jobs.some(j=>j.model==='private'&&['reserved','pending'].includes(j.state))))
    return s.info('Wait for the current picture to finish.');
  if(lastFrame&&!ref)return s.info('Choose a first frame too.');
  const open=s.popup;
  const [first,last]=await Promise.all([ref,lastFrame].map(a=>a&&prepareFrame(a)));
  if(!s.alive()||s.p!==project||s.popup!==open)return;
  const price=own?s.picture.price:total(m,params.duration);
  const warned=m.tier==='unrestricted'&&!s.service.known().warned;
  const job={id:uid(),model:m.id,name:[m.name,videoQuality(m)].filter(Boolean).join(' · '),kind:m.kind,prompt,state:'new'};
  let confirmed=false;
  const send=s.invoke(async()=>{
    if(confirmed||project!==s.p||!s.alive())return;
    confirmed=true;
    const payload=video&&externalInput(m,{...params,prompt,id:job.id,confirmed:true,max_price:price},first,last);
    s.dismiss();
    if(previous){
      if(previous.state!=='failed'||previous.retried||!project.jobs.includes(previous))return;
      previous.retried=job.id;
      previous.hidden=true;
    }
    job.state=transition(job.state,'save');
    const {ratio,size,duration}=params;
    job.settings={ratio,size,duration,first:ref?.id,last:lastFrame?.id};
    Object.assign(job,formatFor(m,params,first),{started:Date.now(),duration});
    project.jobs.unshift(job);
    s.orderChanged(true);
    try{await s.save();}
    catch{
      Object.assign(job,{state:'failed',retryable:true,error:'This project could not be saved. Nothing was ordered.'});
      return s.orderChanged();
    }
    if(!video)return draw(s,project,job,m,{prompt,size:params.size,price,warned});
    // From here on it is ordered, also when Studio is closed or another project is opened meanwhile. What it refuses was never sent.
    try{await s.service.order('place',{about:{project:project.id,name:job.name,warned},payload});}
    catch(e){
      s.error(e);
      await into(s.place,project.id,p=>{
        const j=p.jobs.find(x=>x.id===job.id);
        if(j?.state==='reserved')Object.assign(j,{state:'failed',retryable:true,error:e.message});
      });
    }
  });
  const still=(label,a,from)=>a&&div('st-order-frame',h('img',{src:a.url,alt:from.name}),div('st-option-text',span(label),span(from.name,'st-muted')));
  const details=[params.size,videoQuality(m),ref?null:params.ratio,duration(params)].filter(Boolean).join(' · ');
  s.modal(previous?'Retry generation?':own?'Generate an image?':'Review generation',div('st-stack',
    previous&&span('Confirming places a new order.'),
    div('st-line',pill(own?'Private':'Not private',own?'lock':'globe'),span(m.name)),
    first&&div('st-order-frames',still('First Frame',first,ref),still('Last Frame',last,lastFrame)),
    video&&!previous&&framesFor(s,m).left&&span(framesFor(s,m).left,'st-muted'),
    h('p',{class:'st-copytext'},prompt),details&&span(details),
    h('strong',{},'Maximum '+money(price)+' from your IDYL balance.'),
    warned?span(WARNING,'st-warning'):!own&&span('The provider can read and keep your prompt'+(first?', your images':'')+' and the result. Your chat history stays out of this request.','st-muted'),
    [ref,lastFrame].some(a=>a?.privacy==='private')&&span('This includes the image that the private model made.','st-muted'),
    div('st-line',btn('Cancel',s.dismiss,'close','st-soft','Cancel'),btn('Confirm generation',send,'spark','st-primary','Generate'))));
}
const duration=p=>p.duration&&p.duration+'s';

/** The pictures on their way, in whichever project and also while Studio is closed. */
const drawing=new Set();
/**
 * A picture is no order: it comes in one answer, and nobody can ask for it later (ST1, S20). The private one is dropped when the person leaves its project.
 * One of a model outside is paid, so it still goes into its project then.
 */
async function draw(s,project,job,m,{prompt,size,price,warned}){
  const own=m.id==='private',scope=new AbortController(),{signal}=scope;
  const still=()=>!own||(s.alive()&&s.p===project&&!signal.aborted);
  if(!still())return;
  const put=fn=>into({...s.place,still},project.id,p=>{const j=p.jobs.find(x=>x.id===job.id);if(j)fn(p,j);});
  if(own)s.tasks.add(scope);
  drawing.add(job.id);
  job.state=transition(job.state,'accepted');s.orderChanged();
  try{
    if(warned)s.service.order('warned',{}).catch(()=>{});
    const result=await (own?s.picture.generate({prompt,size,signal}):s.outside({model:m.id,prompt,size,price}));
    if(!still())return;
    if(own&&result.verified!==true)throw Error('A verified receipt was not available.');
    const a=await inspect(result.blob,'image',m.name,{privacy:own?'private':'external',...(own?{verified:true}:{}),prompt,model:m.id,receiptId:result.receiptId});
    await put((p,j)=>{
      p.assets.push({...a,id:j.id});j.state=transition(j.state,'file');j.charge=result.charge;
    });
  }catch(e){
    if(!still())return;
    s.error(e);
    await put((_,j)=>{
      if(j.state!=='ready'){
        const declined=e instanceof PictureDeclined;
        j.state=transition(j.state,declined?'reject':'lost');
        j.retryable=declined&&!e.charge;
        if(e.charge)j.charge=e.charge;
      }
      j.error=e.message;
    }).catch(()=>{});
  }finally{s.tasks.delete(scope);drawing.delete(job.id);}
}
