import {h,span,div,button,btn,icon,row,select,looks,moves,pill} from './widgets.js';
import {frames,framesFor,frameState,leftOut} from './frames.js';
import {ambience} from './projects.js';
import {lookFilter} from './render.js';
import {mix} from './sequence.js';
import {confirmOrder,localTake,orders} from './generation.js';
export {orders,resume,exportMenu} from './generation.js';

const types={image:'Image',video:'Video',audio:'Audio'};
import {modelPicker} from './picker.js';
import {money,total,videoQuality,modelGroup} from './member.js';

function modelList(s){
  const models=s.catalog.filter(m=>m.kind===s.kind);
  if(s.kind==='image')models.unshift({id:'private',name:s.picture?.model??'FLUX.2 klein',kind:'image',
    available:!!s.picture,price_unit:s.picture?.price,price_basis:'output'});
  models.push({id:'draft',kind:s.kind,name:'Draft',available:true,frames:s.kind==='video'});
  return models;
}
function sourcePicker(s){
  const a=s.source;
  const b=button('Choose source',()=>s.modal('Source media',div('st-stack',
    div('st-library',...s.p.assets.filter(v=>v.kind==='image'||(v.kind==='video'&&s.kind==='video')).map(v=>{
      const card=button('Choose '+v.name,()=>{
        s.dismiss();
        const i=s.p.clips.findIndex(c=>c.asset===v.id);
        if(i>=0)s.choose(i);else s.add(v);
      },s.thumb(v),span(v.name));
      card.className='st-card';return card;
    })),btn('Import source',()=>{s.dismiss();s.file.click();},'import','st-soft','Import media'))),
    a?[s.thumb(a),div('st-option-text',span(a.name),span(a.width?a.width+' × '+a.height:types[a.kind],'st-muted')),icon('down',15)]:
      [icon('add'),span('Choose a source')]);
  b.className='st-source';
  return b;
}
function controls(s){
  const a=s.source,c=s.active;
  if(s.kind==='audio'){
    s.effect??='Wind';s.soundSeconds??=Math.max(2,Math.ceil(s.length)||8);
    return [div('st-settings-body',h('h3',{},'Atmosphere'),div('st-effect',...['Wind','Rain','Surf'].map(name=>{
      const b=btn(name,()=>{s.effect=name;s.refreshSide();},'audio',s.effect===name?'is-on':'',name);return b;
    })),row('Length',select('Sound length',[...new Set([s.soundSeconds,3,5,10,15,30,60,120])].sort((a,b)=>a-b).map(n=>[n,n+' s']),s.soundSeconds,n=>s.soundSeconds=+n)),
    s.p.sound&&btn('Audio settings',()=>mix(s),'cog','st-soft','Adjust track'),
    btn('Import audio',()=>s.file.click(),'import','st-soft','Import audio')),
    btn('Create sound',()=>s.add(ambience(s.effect,s.soundSeconds)),'audio','st-primary','Create sound')];
  }
  const still=s.kind==='image';
  const body=div('st-settings-body',h('h3',{},still?'Source image':'Start frame'),sourcePicker(s));
  if(!a||!c||(still&&a.kind!=='image'))return [body,btn('Choose media',()=>s.file.click(),'import','st-primary','Import media')];
  if(s.selected && s.selected!==c.asset){
    return [body,btn('Add to sequence',()=>s.add(a),'add','st-primary','Add to sequence')];
  }
  if(!still){
    body.append(h('h3',{},'Camera movement'),div('st-moves',...Object.entries(moves).map(([id,label])=>
      btn(label,()=>s.change(()=>c.motion=id),id==='left'||id==='right'?'pan'+id:id,c.motion===id?'is-on':'',label))));
  }
  body.append(h('h3',{},'Look'),div('st-looks',...Object.entries(looks).map(([id,label])=>{
    const sample=s.thumb(a);sample.style.filter=lookFilter(id);
    const b=button(label,()=>s.change(()=>c.look=id),sample,span(label));if(c.look===id)b.className='is-on';return b;
  })));
  if(!still){
    const input=(caption,v,min,max,change)=>row(caption,h('input',{type:'number','aria-label':caption,min,max,step:.1,value:+v.toFixed(2),
      onchange:e=>s.change(()=>change(Math.max(min,Math.min(max,+e.target.value))))}));
    if(a.kind==='video'){
      body.append(input('Trim in (s)',c.start,0,a.seconds-.1,n=>{c.start=n;c.duration=Math.min(c.duration,a.seconds-n);}),
        input('Volume (%)',100*c.volume,0,100,n=>c.volume=n/100));
    }
    body.append(input('Duration (s)',c.duration,.1,Math.min(120,a.seconds?a.seconds-c.start:120),v=>c.duration=v));
  }else body.append(row('Crop',select('Crop ratio',['16:9','9:16','1:1','4:5','3:2','21:9','4:3','3:4'],s.p.ratio,r=>s.change(()=>s.p.ratio=r))));
  const label=still?'Save image':'Create clip';
  return [body,btn(label,()=>localTake(s),'spark','st-primary',label)];
}
function generate(s,m){
  const k=s.kind,own=m.id==='private',draft=m.id==='draft';
  const input=h('textarea',{'aria-label':'Prompt',placeholder:k==='image'?'Describe an image…':'Describe a shot and its movement…',rows:5,maxlength:m.maxPrompt??4000});
  const state=s.settings[k+':'+modelGroup(m)]??={...s.p.drafts[k]};
  input.value=s.prompt[k]??state.prompt??'';
  input.oninput=()=>{s.prompt[k]=input.value;};
  const fields={},video=k==='video';
  const {first,last}=video?framesFor(s,m):{};
  const body=div('st-settings-body',video?frames(s,m):null,input);
  function field(label,prop,list,value){
    if(!list?.length)return;
    fields[prop]=list.includes(value)?value:list[0];
    body.append(row(label,select(label,list,fields[prop],v=>state[prop]=fields[prop]=prop==='duration'?+v:v)));
  }
  const quality=videoQuality(m);
  if(quality){
    const choices=s.catalog.filter(x=>x.available&&modelGroup(x)===modelGroup(m))
      .sort((a,b)=>parseInt(videoQuality(a).replace('4K','2160'))-parseInt(videoQuality(b).replace('4K','2160')));
    body.append(row('Resolution',select('Resolution',choices.map(x=>[x.id,videoQuality(x)]),m.id,id=>{
      s.models[k]=id;leftOut(s,s.catalog.find(x=>x.id===id));s.refreshSide();
    })));
  }
  if(first&&!draft){
    body.append(div('st-row',span('Aspect ratio'),pill('From first frame')));
    if(m.ratios)fields.ratio=m.ratios.includes(state.ratio)?state.ratio:m.ratios[0];
  }else field('Aspect ratio','ratio',m.ratios??(draft?['16:9','9:16','1:1','4:5','3:2']:null),state.ratio||s.p.ratio);
  field('Duration (s)','duration',m.durations??(draft&&k!=='image'?[...new Set([state.duration,5,4,6,8,10,15,30].filter(Boolean))]:null),state.duration);
  field('Size','size',own?s.picture.sizes:m.sizes,state.size);
  const save=()=>{
    if(!input.value.trim()&&!first&&!last)return s.info('Enter a prompt first.');
    s.p.drafts[k]={...fields,kind:k,model:m.id,prompt:input.value,
      ...(video?frameState(s):{})};
    s.save().then(()=>s.info('Draft saved in this project.')).catch(s.error);
  };
  if(!draft)body.append(btn('Save draft',save,'edit','st-subtle','Save draft'));
  const label=draft?'Save draft':'Generate '+k;
  const order=()=>confirmOrder(s,m,{...fields,prompt:input.value},first,last);
  const action=btn(label,draft?save:s.invoke(order),draft?'edit':'spark','st-primary',label);
  if(quality||m.price_basis==='output'){
    const price=span('');
    const update=()=>{price.textContent=' · '+money(total(m,fields.duration));};
    update();action.append(price);body.addEventListener('change',update);
  }
  return [body,action];
}
export function inspector(s){
  const tabs=div('st-types',...Object.entries(types).map(([k,name])=>
    btn(name,()=>{s.kind=k;s.refreshSide();},k,s.kind===k?'is-on':'',name)));
  const list=modelList(s),kind=s.kind,saved=s.p.drafts[kind];
  const available=list.filter(m=>m.available);
  const generation=available.find(m=>m.frames)??available[0];
  const chosen=s.models[kind]??saved?.model;
  const edit=chosen==='local';
  const model=available.find(m=>m.id===chosen)??(chosen&&!edit?list.at(-1):generation);
  if(!edit)s.previous[kind]=model.id;
  const toggle=div('st-switch st-tools',
    btn('Generate',()=>{s.models[kind]=s.previous[kind]??generation.id;s.refreshSide();},'spark',edit?'':'is-on','Generate'),
    btn('Edit',()=>{s.models[kind]='local';s.refreshSide();},'cog',edit?'is-on':'','Edit'));
  const [body,action]=edit?controls(s):generate(s,model);
  const jobs=s.p.jobs.length;
  return div('st-body',tabs,toggle,edit?null:modelPicker(s,model,list),body,
    div('st-create',jobs&&jobs>0?btn('Generation history',()=>orders(s),'clock','st-history','History'):null,action));
}
