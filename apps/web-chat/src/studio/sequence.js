import {envelope} from './audio-peaks.js';
import {useFrame} from './frames.js';
import {h,div,span,button,btn,icon,pad,range,select,row} from './widgets.js';
import {player} from './player.js';
import {gallery,updateCount} from './library.js';
import {orders,orderAction} from './generation.js';
import {split} from './core.js';

function wave(a,track,length){
  const canvas=h('canvas',{width:1400,height:50,'aria-hidden':true});
  const ctx=canvas.getContext('2d');
  ctx.fillStyle='#74bdb1';
  ctx.fillRect(0,24,1400,1);
  envelope(a,track.start,length||a.seconds-track.start).then(samples=>{
    if(!samples||!canvas.isConnected)return;
    const peak=Math.max(.01,...samples);
    samples.forEach((sample,i)=>{
      const level=sample/peak*track.volume*24;
      ctx.fillRect(i*4,25-level,2,2*level);
    });
  });
  return canvas;
}
export function mix(s){
  const track=s.p.sound;
  if(!track){s.kind='audio';s.refreshSide();return;}
  const a=s.item(track.asset),audio=s.media(a.id);
  audio.controls=true;
  const level=range('Volume',0,100,Math.round(track.volume*100),1,n=>{audio.volume=n/100;value.textContent=n+'%';});
  const value=span(level.value+'%');
  const trim=h('input',{type:'number','aria-label':'Audio start',min:0,max:a.seconds-.1,step:.1,value:track.start});
  audio.volume=track.volume;
  s.modal('Audio track',div('st-stack',span(a.name),audio,row('Volume',div('st-line',level,value)),row('Start in file (s)',trim),
    div('st-line',btn('Remove audio',()=>{s.dismiss();s.change(()=>s.p.sound=null);},'remove','st-soft','Remove'),
      btn('Save mix',()=>{s.dismiss();s.change(()=>{track.start=Math.max(0,Math.min(a.seconds-.1,+trim.value));track.volume=+level.value/100;});},'check','st-primary','Save mix'))));
}

function viewer(s,a){
  const m=s.media(a.id);if(a.kind!=='image'){m.controls=true;m.muted=false;}
  const add=a.kind==='audio'?'Use as soundtrack':'Add to sequence';
  s.modal(a.name,div('st-stack',div('st-fileview',m),
    span([a.kind,a.width?a.width+' × '+a.height:'',a.seconds?a.seconds+' s':'',a.privacy==='external'?'Not private':a.privacy==='private'?'Private source':'On device'].filter(Boolean).join('  ·  '),'st-muted'),

    a.kind==='image'&&div('st-line',
      btn('Use as first frame',()=>useFrame(s,a,'first'),'prev','st-soft','First Frame'),
      btn('Use as last frame',()=>useFrame(s,a,'last'),'next','st-soft','Last Frame')),
    div('st-line',
      btn(add,()=>{s.dismiss();s.add(a);},'add','st-primary',add),
      a.prompt&&btn('Reuse prompt',()=>{s.dismiss();s.prompt[a.kind]=a.prompt;s.kind=a.kind;s.models[a.kind]=a.model;s.render();},'retry'),
      download(s,a.blob,a.name,'Download')),
    a.prompt&&h('details',{},h('summary',{},'Prompt'),h('p',{class:'st-copytext'},a.prompt)),
    !s.p.clips.some(c=>c.asset===a.id)&&s.p.sound?.asset!==a.id&&
      !Object.values(s.p.drafts).some(d=>[d.first,d.last,d.reference].includes(a.id))&&btn('Delete asset',()=>{
      s.modal('Delete from library?',div('st-stack',span(a.name),btn('Delete permanently',()=>{
        s.dismiss();s.history=[];s.future=[];
        s.change(()=>{s.p.assets=s.p.assets.filter(b=>b.id!==a.id);if(s.selected===a.id)s.selected=null;},false);
        URL.revokeObjectURL(s.urls.get(a.id));s.urls.delete(a.id);
      },'remove','st-danger','Delete permanently')));
    },'remove','st-subtle','Delete from library'))).classList.add('st-viewer');
}
export function download(s,blob,name,label=''){
  return btn('Download original',()=>saveFile(blob,name),'import','st-soft',label);
}
export function saveFile(blob,name){
  const ext=(blob.type.split(';')[0].split('/')[1]||'bin').replace('mpeg','mp3').replace('jpeg','jpg');
  const url=URL.createObjectURL(blob);
  const a=h('a',{download:name.replace(/\.(png|jpe?g|webp|gif|mp4|webm|mov|mp3|m4a|ogg|wav|flac)$/i,'').replace(/[^\p{L}\p{N} ·._-]/gu,'_')+'.'+ext,href:url});
  document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),20000);
}
export function workbench(s){
  const tabs=div('st-switch st-views',...['library','cut'].map((id,i)=>{
    const label=['Library','Sequence'][i];
    const b=btn(label,()=>{if(s.mode!==id){s.mode=id;s.render();}},id,id===s.mode?'is-on':'',label);
    b.setAttribute('aria-pressed',String(id===s.mode));
    if(!i)b.append(span('','st-queue-count'));
    return b;
  }));
  const bar=div('st-hud',tabs,div('st-space'));
  s.main.append(bar);updateCount(s);
  if(s.mode==='library'){
    s.main.classList.add('st-browse');
    const size=range('Thumbnail size',145,360,s.tileHeight??217,1,n=>{
      s.tileHeight=n;s.main.style.setProperty('--tile-height',n+'px');
    });
    s.main.style.setProperty('--tile-height',size.value+'px');
    bar.append(div('st-zoom',icon('image',14),size,icon('image',20)));
    s.gallery=gallery(s,{open:viewer,download,history:orders,orderAction});
    s.main.append(s.gallery.grid);
    return;
  }
  const undo=btn('Undo',()=>s.undo(),'undo'),redo=btn('Redo',()=>s.undo(true),'redo');
  undo.disabled=!s.history.length;redo.disabled=!s.future.length;
  const slots=div('st-clips');
  function move(i,j){
    if(i<0||i>=s.p.clips.length||j<0||j>=s.p.clips.length||i===j)return;
    s.change(()=>{s.p.clips.splice(j,0,s.p.clips.splice(i,1)[0]);s.index=j;s.selected=null;});
  }
  const duplicate=()=>s.change(()=>{
    s.p.clips.splice(s.index+1,0,{...s.active,id:crypto.randomUUID()});s.index++;
  });
  const remove=()=>s.change(()=>{
    s.p.clips.splice(s.index,1);s.selected=null;s.index=Math.min(s.index,Math.max(0,s.p.clips.length-1));
  });
  const tools=div('st-line st-edits',undo,redo,div('st-divider'),
    ...(s.active&&s.mode==='cut'?[btn('Move clip left',()=>move(s.index,s.index-1),'left'),
      btn('Move clip right',()=>move(s.index,s.index+1),'right'),
      btn('Split at playhead',()=>s.change(()=>split(s.p,s.active.id,s.position-s.start(s.index))),'split'),
      btn('Duplicate clip',duplicate,'copy'),btn('Remove clip',remove,'remove')]:[]));
  const heading=span(s.active?s.item(s.active.asset).name:'Preview','st-shot');
  const resolution=select('Canvas ratio',['16:9','9:16','1:1','4:5','3:2','21:9','4:3','3:4'],s.p.ratio,r=>s.change(()=>s.p.ratio=r));
  const meta=div('st-meta',icon('fit',16),resolution,btn('Expand preview',s.expand,'expand'));
  const number=span('','st-count');
  const selectAt=(i,pos,playing)=>{
    const changed=s.index!==i;
    s.index=i;s.position=pos;
    const c=s.active;
    if(!c)return;
    number.textContent='SCENE '+pad(i+1);
    heading.textContent=s.item(c.asset).name;
    [...slots.children].forEach((el,j)=>el.classList.toggle('is-active',j===i));
    if(changed&&!s.selected&&!s.side.querySelector('textarea'))s.refreshSide();
  };
  let drag;
  s.p.clips.forEach((c,i)=>{
    const a=s.item(c.asset);
    const b=button('Scene '+(i+1)+' · '+a.name,()=>s.choose(i),s.thumb(a),span(pad(i+1),'st-num'),span(+c.duration.toFixed(2)+'s','st-dur'));
    b.className='st-clip';b.draggable=true;
    b.ondragstart=e=>{drag=i;e.dataTransfer.setData('text/plain',String(i));};
    b.ondragover=e=>e.preventDefault();b.ondrop=e=>{if(drag!==undefined){e.preventDefault();move(drag,i);drag=undefined;}};
    b.ondragend=()=>drag=undefined;
    slots.append(b);
  });
  slots.append(btn('Add media',()=>s.file.click(),'add','st-add'));
  const sound=s.p.sound;
  const track=sound?button('Edit sound mix',()=>mix(s),icon('audio'),span(s.item(sound.asset).name),wave(s.item(sound.asset),sound,s.length),icon('cog',14)):
    btn('Add audio',()=>{s.kind='audio';s.refreshSide();},'audio','st-addsound','Add audio');
  if(sound)track.className='st-sound';
  s.player=player({clips:s.p.clips,sound,media:s.media,ratio:s.p.ratio,position:s.position,select:s.choose,
    selectAt,fullscreen:s.expand,muted:s.muted,setMute:mute=>s.muted=mute});
  const preview=s.active?s.player.viewport:div('st-start',icon('video',34),h('strong',{},'Start your sequence'),
    btn('Import a file',()=>s.file.click(),'import','st-soft','Import media'),btn('Choose from library',()=>{s.mode='library';s.render();},'library','st-soft','Library'));
  bar.append(meta);
  s.main.append(preview,
    s.active?s.player.controls:div('st-controls'),div('st-bottom',
      div('st-bottomhead',number,heading,div('st-space'),tools),
      div('st-tracks',slots,track)));
  if(s.active)slots.children[s.index]?.scrollIntoView({inline:'nearest',block:'nearest'});
}
