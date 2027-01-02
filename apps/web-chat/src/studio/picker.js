import {h,div,span,button,btn,icon,select} from './widgets.js';
import {money,videoQuality,modelGroup,pickerRows} from './member.js';
import {elo,ranked} from './benchmarks.js';
import {framesFor,leftOut} from './frames.js';

const unit={second:'s',output:'image'};
const name=m=>m.name.replace(/ Unrestricted$/,'');
const label=m=>m.id==='private'?'Private':m.tier==='unrestricted'?'Unrestricted':'Standard';
const access=m=>m.supports_nsfw===true&&h('span',{class:'st-age',title:'Provider classification. Content policies still apply.'},'18+');
function choose(s,model,list){
  const video=s.kind==='video';
  const fromFrame=video&&Boolean(framesFor(s,model).first);
  const mode=video?(fromFrame?'Image to video':'Text to video'):s.kind==='image'?'Text to image':'Audio';
  let quality=videoQuality(model),pair=false;
  const available=list.filter(m=>m.id!=='draft'&&(m.id!=='private'||m.available));
  const qualities=['480p','720p','1080p','4K'].filter(q=>available.some(m=>videoQuality(m)===q));
  const rows=div('st-models');
  const source=span('Artificial Analysis v2.1 · '+mode+' · Base model Elo','st-elo-source');
  source.title='30 Dec 2026 · Higher is better. '+(video?'Video with audio. ':'')+'A dash means no matching rating. Variants share the base model rating.';
  const views=div('st-view-switch',...['Simple','Pro'].map(title=>button(title,()=>{
    s.modelView=title.toLowerCase();s.setModelView?.(s.modelView);draw();
  },title)));
  const pairBtn=btn('First + last',()=>{pair=!pair;draw();},'swap','','First + last');
  function option(m){
    const selected=m.id===model.id;
    const exact=money(m.price_unit);
    const amount=m.price_unit>=10000&&m.price_unit%1000?'≈$'+(m.price_unit/1e6).toFixed(3):exact;
    const rate=m.available?amount+' / '+unit[m.price_basis]:'Unavailable';
    const score=elo(m,fromFrame);
    const b=button(m.name,()=>{
      if(s.kind!==m.kind||!m.available)return;
      s.models[m.kind]=m.id;s.dismiss();leftOut(s,m);s.refreshSide();s.side.querySelector('.st-picker').focus({preventScroll:true});
    },span(selected?icon('check',15):null,'st-option-check'),span(name(m),'st-title'),access(m),
      m.frames&&h('span',{class:'st-frame-mark',title:'First and last frames'},icon('swap',14)),
      div('st-space'),videoQuality(m)&&!quality&&span(videoQuality(m),'st-muted'),
      s.modelView==='pro'&&s.kind!=='audio'&&h('span',{class:'st-rating',title:score?source.title:'No matching benchmark'},score??'—'),
      h('span',{class:'st-cost',title:rate.replace(amount,exact)},rate));
    b.className='st-offer'+(selected?' is-on':'');b.disabled=!m.available;
    b.setAttribute('aria-pressed',String(selected));
    b.setAttribute('aria-description',[label(m),m.supports_nsfw===true?'18+':'',videoQuality(m),rate.replace(amount,exact),
      s.modelView==='pro'&&score?'Base model Elo '+score:'',m.frames?'First and last frames':''].filter(Boolean).join(', '));
    return b;
  }
  function draw(){
    for(const b of views.children)b.setAttribute('aria-pressed',String(s.modelView===b.textContent.toLowerCase()));
    pairBtn.setAttribute('aria-pressed',String(pair));
    source.hidden=s.modelView!=='pro'||s.kind==='audio';
    const matches=pickerRows(available.filter(m=>(!pair||m.frames)&&(!quality||videoQuality(m)===quality)),model);
    rows.replaceChildren();
    for(const tier of ['Unrestricted','Standard','Private']){
      const group=ranked(matches.filter(m=>label(m)===tier),fromFrame);
      if(!group.length)continue;
      const heading=div('st-model-heading',span(tier,'st-family-name'),span(String(group.length),'st-group-count'),div('st-space'),
        !source.hidden&&span('Elo','st-elo-head'),span('Price','st-price-head'));
      rows.append(h('section',{'aria-label':tier},heading,...group.map(option)));
    }
    if(!matches.length)rows.append(span('No models match these settings.','st-model-empty'));
    rows.scrollTop=0;
  }
  const filters=div('st-filters',views,div('st-space'),
    video&&available.some(m=>m.frames)&&pairBtn,
    qualities.length&&quality?select('Model resolution',qualities,quality,v=>{quality=v;draw();}):null);
  const note=s.simulated?'Test gateway. Use sample inputs only.':'The provider can read and keep your prompts, your images and the results. IDYL does not record them.';
  const privacy=available.some(m=>m.min_grade==='open')&&div('st-privacy',icon('globe',15),span('External models · Not private. '+note));
  const panel=div('st-model-panel',filters,rows,source,privacy);
  draw();
  const dialog=s.modal(({video:'Video',image:'Image',audio:'Audio'})[s.kind]+' models',panel);
  dialog.classList.add('st-model-dialog');
  dialog.onkeydown=e=>{
    if(!['ArrowDown','ArrowUp','Home','End'].includes(e.key)||e.target.tagName==='SELECT')return;
    const options=[...rows.querySelectorAll('button:enabled')];
    if(!options.length)return;
    e.preventDefault();
    const i=options.indexOf(document.activeElement);
    const next=e.key==='Home'?0:e.key==='End'?options.length-1:i<0?0:i+(e.key==='ArrowDown'?1:-1);
    options[Math.max(0,Math.min(options.length-1,next))].focus();
  };
}
export function modelPicker(s,model,list){
  const draft=model.id==='draft';
  // S17: there are models, and none of them takes an order now.
  const sold=list.filter(m=>m.id!=='draft'),closed=draft&&sold.length>0&&!sold.some(m=>m.available);
  const text=closed?(s.kind==='video'?'Videos are':'Images are')+' not available now':draft?'On device':label(model);
  const picker=button('Choose a model',()=>choose(s,model,list),div('st-glyph',icon(draft?'edit':model.id==='private'?'lock':s.kind,18)),
    div('st-option-text',span(name(model)),div('st-line',span(text,'st-muted'),access(model))),icon('down',16));
  picker.className='st-picker';return picker;
}
