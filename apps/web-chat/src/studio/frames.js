import {prepareSight} from '../sight-prepare.js';
import {h,div,span,button,btn,icon} from './widgets.js';
import {inspect} from './projects.js';

const LIMIT=2*1024**2;
const dataUrl=blob=>new Promise((ok,no)=>{const r=new FileReader();r.onload=()=>ok(r.result);r.onerror=()=>no(Error('This picture can’t be read.'));r.readAsDataURL(blob);});
/** S15: what goes out of a picture is what is seen, without place, time and camera data, and at most 2 MB: `url`. The file in the project stays as it is. */
export async function prepareFrame(a){
  let {type,width,height,bytes}=await prepareSight(a.blob);
  while(bytes.length>LIMIT){
    const bitmap=await createImageBitmap(new Blob([bytes],{type}));
    const canvas=document.createElement('canvas');
    width=canvas.width=Math.max(1,Math.round(width*.8));height=canvas.height=Math.max(1,Math.round(height*.8));
    canvas.getContext('2d').drawImage(bitmap,0,0,width,height);bitmap.close();
    type='image/jpeg';
    bytes=new Uint8Array(await (await new Promise(ok=>canvas.toBlob(ok,type,.85))).arrayBuffer());
  }
  return {kind:a.kind,width,height,url:await dataUrl(new Blob([bytes],{type}))};
}
/** The project's frames. They stay when a model takes none. Never preselect a picture for a paid order. */
export function frameState(s) {
  if(s.frames)return s.frames;
  const d=s.p.drafts.video;
  return s.frames={first:d?.first??d?.reference,last:d?.last};
}
/** Which of them this model takes, and what is said of those that it leaves out. */
export function framesFor(s,m){
  const {first,last}=frameState(s);
  const a={first:m.reference||m.frames?s.item(first):undefined,last:m.frames?s.item(last):undefined};
  const out=[!a.first&&s.item(first),!a.last&&s.item(last)].filter(Boolean);
  const left=out.length?(m.reference||m.frames?'This model takes a first frame only.':'This model takes no frames.')+' '+
    (out.length>1?'Your frames stay in the project and are':'Your '+(a.first||!s.item(first)?'last frame':'first frame')+' stays in the project and is')+' not sent.':null;
  return {...a,left};
}
/** The person has changed to a model that does not take all of their frames: it is said, and they stay in the project. */
export function leftOut(s,m){
  const {left}=m?.kind==='video'&&m.id!=='draft'?framesFor(s,m):{};
  if(left)s.info(left);
}
export function useFrame(s,a,slot){
  s.dismiss();s.kind='video';s.mode='cut';
  const fits=m=>m.available&&(m.frames||(slot==='first'&&m.reference));
  const chosen=(s.models.video==='local'?s.previous.video:s.models.video)??s.p.drafts.video?.model;
  const model=s.catalog.find(m=>fits(m)&&(!chosen||m.id===chosen));
  if(chosen&&chosen!=='draft'&&!model){
    s.render();
    return s.info(slot==='first'?'Choose a video model that takes a first frame.':'Choose a video model with First + last support to use this frame.');
  }
  s.models.video=model?.id??'draft';
  frameState(s)[slot]=a.id;s.render();
}
function slot(s,pair,prop,label){
  const asset=s.item(pair[prop]);
  const set=a=>{pair[prop]=a?.id;s.dismiss();s.refreshSide();};
  const upload=s.invoke(async file=>{
    if(!file)return;
    const p=s.p;
    if(!['image/png','image/jpeg','image/webp'].includes(file.type))throw Error('Choose a JPEG, PNG or WebP image.');
    const a=await inspect(file,'image',file.name);
    if(!s.alive()||p!==s.p)return;
    p.assets.push(a);set(a);s.save();s.render();
  });
  const pick=()=>{
    const input=h('input',{type:'file',accept:'image/png,image/jpeg,image/webp',hidden:true,onchange:e=>upload(e.target.files[0])});
    const images=s.p.assets.filter(a=>a.kind==='image');
    s.modal(label,div('st-stack',input,btn('Upload image',()=>input.click(),'import','st-soft','Upload image'),
      images.length>0&&div('st-library',...images.map(a=>{
        const b=button('Choose '+a.name,()=>set(a),s.thumb(a),span(a.name),a.id===asset?.id&&icon('check'));
        b.className='st-card';return b;
      }))));
  };
  const b=button(label,pick,asset?s.thumb(asset):icon('add',20),span(label));
  b.className='st-frame'+(asset?' has-image':'');
  b.ondrop=e=>{e.preventDefault();e.stopPropagation();upload(e.dataTransfer.files[0]);};
  return div('st-slot',b,asset&&btn('Remove '+label,()=>set(null),'close','st-clear-frame'));
}
/** The slots that this model has: both, the first alone, or none. */
export function frames(s,m){
  const pair=frameState(s);
  if(!m.frames)return m.reference?div('st-frames',slot(s,pair,'first','First Frame')):null;
  const swap=btn('Swap frames',()=>{
    [pair.first,pair.last]=[pair.last,pair.first];s.refreshSide();
  },'swap','st-swap');
  swap.disabled=!pair.first&&!pair.last;
  return div('st-frames',slot(s,pair,'first','First Frame'),swap,slot(s,pair,'last','Last Frame'));
}
