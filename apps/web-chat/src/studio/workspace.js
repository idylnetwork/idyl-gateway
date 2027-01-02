// Shared by the signed-in Web and Desktop sections.
import {memberService} from './member.js';
import {h,div,span,button,btn,icon,pill} from './widgets.js';
import {workspace,example,inspect} from './projects.js';
import {makeProject,clipFor,compile,publishable} from './core.js';
import {planStudio} from './policy.js';
import {updateCount} from './library.js';
import {workbench} from './sequence.js';
import {inspector,resume,exportMenu} from './create.js';
import {OPEN_IN_PROJECT,openNote,isOrder,orderOpen} from './orders.js';
import {alone} from './turns.js';

let current;
export function closeStudio(){return current?.close();}
/** The Studio on the screen, for what comes into its project from outside (desk.js). */
export const shownStudio=()=>current?.alive()?current:null;
export async function openStudio({owner,mount,gateway,picture=null,outside=null,draft=null,modelView='simple',setModelView,simulated=false}){
  if(!owner)return;
  closeStudio();
  const s=current=new Studio({owner,mount,gateway,picture,outside});
  Object.assign(s,{modelView,setModelView,simulated});
  try{await s.open(draft);}
  catch(e){if(s.alive())s.error(e);}
}
const cleanName=s=>s.trim().slice(0,90);

class Studio {
  constructor({owner,mount,gateway,picture,outside}){
    this.owner=owner;this.service=memberService(gateway);this.picture=picture;this.outside=outside;
    this.place={owner,shown:shownStudio};
    this.tasks=new Set();this.history=[];this.future=[];this.urls=new Map();this.writes=Promise.resolve();
    this.kind='video';this.index=0;this.position=0;this.mode='cut';this.prompt={};this.models={};
    this.root=h('div',{class:'idyl-studio st-embedded',role:'region','aria-label':'IDYL Studio'});
    this.shell=div('st-shell');this.flash=div('st-flash');this.flash.setAttribute('role','status');
    this.file=h('input',{type:'file',multiple:true,hidden:true,accept:'image/*,video/*,audio/*',onchange:e=>{
      const files=Array.from(e.target.files);e.target.value='';this.import(files);
    }});
    this.root.append(this.shell,this.flash,this.file);mount.replaceChildren(this.root);
    this.root.onkeydown=e=>{
      if(/INPUT|SELECT|TEXTAREA/.test(e.target.tagName)||this.popup||!this.p)return;
      if(e.key==='Escape'&&this.expanded)this.expand();
      if(e.code==='Space'&&e.target.tagName!=='BUTTON'){e.preventDefault();this.player?.toggle();}
      if((e.metaKey||e.ctrlKey)&&e.key.toLowerCase()==='z'){e.preventDefault();this.undo(e.shiftKey);}
    };
    this.root.ondragover=e=>{if(e.dataTransfer.types.includes('Files'))e.preventDefault();};
    this.root.ondrop=e=>{e.preventDefault();if(!this.popup&&e.dataTransfer.files.length)this.import([...e.dataTransfer.files]);};
  }
  alive=()=>current===this && this.root.isConnected;
  invoke=fn=>(...args)=>{try{Promise.resolve(fn(...args)).catch(e=>this.error(e));}catch(e){this.error(e);}};
  info=(text)=>{if(!this.alive())return;this.flash.textContent=text;clearTimeout(this.notice);this.notice=setTimeout(()=>this.flash.textContent='',4800);};
  error=e=>{if(this.alive()&&e?.name!=='AbortError')this.info(e?.message||'Studio could not finish this action.');};
  ticket=()=>({owner:this.owner,project:this.p.id,revision:this.version,aborted:!this.alive()});
  valid=t=>publishable(t,this.ticket());
  async canExport(ticket){
    const p=this.p;
    await this.writes;
    if(!this.valid(ticket)||this.p!==p)return false;
    const latest=(await this.db.list()).find(row=>row.id===p.id);
    return this.valid(ticket)&&this.p===p&&latest?.revision===p.revision;
  }
  get active(){return this.p.clips[this.index];}
  item=id=>this.p.assets.find(a=>a.id===id);
  get source(){return this.item(this.selected??this.active?.asset);}
  get length(){return this.p.clips.reduce((n,c)=>n+c.duration,0);}
  start=i=>this.p.clips.slice(0,i).reduce((n,c)=>n+c.duration,0);
  pause=()=>{this.player?.pause();this.popup?.querySelectorAll('video,audio').forEach(m=>m.pause());};
  async open(draft){
    this.db=await workspace(this.owner);
    if(!this.alive()){this.db.close();return;}
    let why;
    this.catalog=[];
    const catalog=this.service.catalog().catch(e=>{why=e;return [];}).then(list=>{this.catalog=list;});
    // The projects are on this computer: they open without the list too, if it takes long.
    await Promise.race([catalog,new Promise(ok=>setTimeout(ok,1500))]);
    if(!this.alive())return;
    await alone(async()=>{
      const list=await this.db.list();
      const latest=this.ownerKey();
      const id=list.find(p=>p.id===latest)?.id??list[0]?.id;
      const p=id?await this.db.read(id):await example();
      if(this.alive())await this.switch(p);
    });
    if(draft&&this.alive()){
      const data=planStudio(draft);
      this.showDraft(data);
    }
    const had=this.catalog;
    await catalog;
    if(!this.alive())return;
    if(this.catalog!==had)this.refreshSide();
    if(why)this.error(why);
  }
  showDraft(data){
    this.modal('Studio draft',div('st-stack',pill(data.kind+' · '+data.ratio+' · '+data.duration+'s'),
      h('p',{class:'st-copytext'},data.prompt),span('This draft has not been submitted.','st-muted'),
      btn('Save draft',this.invoke(async()=>{
        const p=makeProject('Agent draft');p.drafts[data.kind]=data;p.ratio=data.ratio;
        this.dismiss();await alone(()=>this.switch(p));this.kind=data.kind;
        this.render();
      }),'add','st-primary','Save as new project')));
  }
  ownerKey(value){
    try{const k='idyl.studio.last.'+this.owner;if(value)localStorage.setItem(k,value);return localStorage.getItem(k);}catch{return null;}
  }
  async switch(p){
    await this.writes.catch(()=>{});
    if(!this.alive())return;
    this.clear();
    if(this.expanded)this.expand();
    this.p=p;this.version=0;this.index=0;this.position=0;this.selected=null;this.mode='cut';this.models={};
    if(p.jobs.length)this.mode='library';
    this.settings={};this.frames=null;this.previous={};this.kind=Object.keys(p.drafts).at(-1)??'video';
    this.prompt=Object.fromEntries(Object.entries(p.drafts).map(([k,d])=>[k,d.prompt]));
    this.history=[];this.future=[];this.badSave=false;
    if(!p.revision)await this.save();
    if(!this.alive())return;
    this.ownerKey(p.id);resume(this);this.render();
  }
  save(){
    const p=this.p,snap=structuredClone(p),version=this.version;
    this.setSaved('Saving…');
    const op=this.writes.catch(()=>{}).then(async()=>{
      snap.revision=p.revision;
      p.revision=await this.db.save(snap);
      if(this.p===p && version===this.version){this.badSave=false;this.setSaved('Saved');}
    });
    this.writes=op;
    op.catch(e=>{this.badSave=true;this.setSaved('Unsaved');this.error(e);});
    return op;
  }
  setSaved(text){
    this.saved=text;
    this.shell.querySelector('.st-save')?.replaceChildren(icon(text==='Saved'?'check':'clock',14),text);
  }
  checkpoint(){
    const {clips,sound,ratio}=this.p;return structuredClone({clips,sound,ratio});
  }
  undo(redo=false){
    const take=redo?this.future:this.history,other=redo?this.history:this.future;
    if(!take.length)return;
    other.push(this.checkpoint());Object.assign(this.p,take.pop());this.index=Math.min(this.index,Math.max(this.p.clips.length-1,0));
    this.change(()=>{},false);
  }
  change(fn,remember=true){
    const state=this.checkpoint(),previousIndex=this.index;
    try{
      fn();
      if(this.p.clips.length)compile(this.p);
      if(this.p.clips.length>60||this.length>120.001)throw Error('A sequence can contain up to 60 clips and two minutes.');
    }catch(e){Object.assign(this.p,state);this.index=previousIndex;this.error(e);return;}
    if(remember){this.history.push(state);if(this.history.length>40)this.history.shift();this.future=[];}
    this.version++;this.position=this.start(this.index);
    this.save();this.render();
  }
  url(a){
    if(!this.urls.has(a.id))this.urls.set(a.id,URL.createObjectURL(a.blob));return this.urls.get(a.id);
  }
  media=id=>{
    const a=this.item(id);
    const node=h(a.kind==='image'?'img':a.kind,{src:this.url(a),alt:a.name,draggable:'false',playsinline:true,preload:'metadata'});
    if(a.kind==='video')node.muted=true;
    return node;
  };
  thumb=a=>a?.kind==='audio'?icon('audio',22):a?this.media(a.id):icon('image');
  add(a,append=true){
    if(!this.p.assets.includes(a))this.p.assets.push(a);
    this.mode='cut';
    this.change(()=>{
      if(a.kind==='audio')this.p.sound={asset:a.id,start:0,volume:.8};
      else if(append){
        this.index=this.p.clips.length;this.p.clips.push(clipFor(a));this.selected=null;
      }else this.selected=a.id;
    });
  }
  async import(files){
    if(!this.p||!files.length)return;
    const ticket=this.ticket();
    try{
      if(files.length>30)throw Error('Import up to 30 files at once.');
      const imports=[];
      for(const file of files){
        const kind=file.type.split('/')[0];
        if(!['image','audio','video'].includes(kind))throw Error('Choose images, audio or video.');
        imports.push(await inspect(file,kind,file.name));
      }
      if(!this.valid(ticket))return;
      this.mode='cut';
      this.change(()=>{
        this.p.assets.push(...imports);
        let duration=this.length;
        for(const a of imports){
          if(a.kind==='audio'){this.p.sound={asset:a.id,start:0,volume:.8};continue;}
          const clip=clipFor(a);
          if(this.p.clips.length>=60||duration+clip.duration>120.001)continue;
          this.index=this.p.clips.length;this.p.clips.push(clip);duration+=clip.duration;this.selected=null;
        }
      });
      this.info('Imported '+imports.length+(imports.length===1?' file':' files'));
    }catch(e){this.error(e);}
  }
  choose=i=>{this.selected=null;this.index=i;this.position=this.start(i);this.render();};
  expand=()=>{this.expanded=!this.expanded;this.shell.classList.toggle('st-expanded',this.expanded);};
  clear(){
    this.gallery?.dispose();this.gallery=null;
    this.player?.dispose();this.player=null;
    this.task?.abort();for(const task of this.tasks)task.abort();this.tasks.clear();this.dismiss();
    this.urls.forEach(url=>URL.revokeObjectURL(url));this.urls.clear();
  }
  close(){
    if(current===this)current=null;
    this.clear();this.root.remove();clearTimeout(this.notice);
    return alone(()=>this.writes.catch(()=>{}).then(()=>this.db?.close())); // a Studio that is opened at once reads what was still being written (ST19)
  }
  dismiss=()=>{if(this.popup){this.popup.close();this.popup.remove();this.popup=null;}};
  modal(title,content,cancel=this.dismiss){
    this.pause();this.dismiss();
    const dialog=h('dialog',{class:'st-dialog','aria-label':title},
      div('st-modalhead',h('h2',{},title),btn('Close',cancel,'close')),content);
    this.popup=dialog;this.root.append(dialog);
    dialog.oncancel=e=>{e.preventDefault();cancel();};
    dialog.showModal();return dialog;
  }
  projectName(rename=false){
    const name=h('input',{type:'text',maxlength:90,placeholder:'Project name',value:rename?this.p.name:''});
    const submit=this.invoke(async()=>{
      if(!name.value.trim()){name.focus();return;}
      this.dismiss();
      if(rename)this.change(()=>{this.p.name=cleanName(name.value);},false);
      else await alone(()=>this.switch(makeProject(cleanName(name.value))));
    });
    name.onkeydown=e=>{if(e.key==='Enter')submit();};
    const label=rename?'Rename':'Create project';
    this.modal(rename?'Rename project':'New project',div('st-stack',name,btn(label,submit,'check','st-primary',label)));name.select();
  }
  async projects(){
    const list=await this.db.list();if(!this.alive())return;
    this.modal('Projects',div('st-stack',
      ...list.map(row=>btn(row.name,this.invoke(async()=>{this.dismiss();await alone(async()=>this.switch(await this.db.read(row.id)));}),row.id===this.p.id?'check':'folder','st-option',row.name)),
      div('st-line',btn('Rename project',()=>this.projectName(true),'edit','st-soft','Rename'),btn('Delete project',()=>{
        const p=this.p,open=p.jobs.some(j=>isOrder(j)&&openNote(j))||this.service.known().orders.some(o=>o.project===p.id&&orderOpen(o));
        this.modal('Delete project?',div('st-stack',h('p',{},'Remove “'+p.name+'” and its local media from this profile?'),
          open&&h('p',{class:'st-warning'},OPEN_IN_PROJECT),
          btn('Delete permanently',this.invoke(()=>alone(async()=>{
            // S23: its orders are forgotten first. What comes for them later finds no project to go into.
            if(!this.alive()||this.p!==p)return;
            await this.service.order('forget',{project:p.id});
            await this.writes;await this.db.save(p,true);
            const first=(await this.db.list())[0];this.dismiss();
            await this.switch(first?await this.db.read(first.id):makeProject('Untitled'));
          })),'remove','st-danger','Delete permanently')));
      },'remove','st-soft','Delete')),
      btn('New project',()=>this.projectName(),'add','st-primary','New project')));
  }
  render(){
    if(!this.alive())return;
    this.gallery?.dispose();this.gallery=null;
    this.player?.dispose();this.player=null;
    const title=button('Projects',this.invoke(()=>this.projects()),icon('folder'),span(this.p.name),icon('down',15));
    title.className='st-project';
    const header=h('header',{class:'st-header'},
      div('st-brand',span('Studio','st-wordmark')),div('st-divider'),title,
      this.p.sample&&span('Sample','st-example'),
      div('st-space'),div('st-save',icon('check',14),this.saved),
      btn('Import media',()=>this.file.click(),'import','st-soft st-import','Import'),
      btn('Export',this.invoke(()=>exportMenu(this)),'export','st-primary st-export','Export'));
    this.side=div('st-inspector');
    this.main=div('st-main');
    this.shell.replaceChildren(header,this.side,this.main);
    this.refreshSide();
    workbench(this);
  }
  orderChanged(submitted=false){
    if(!this.alive())return;
    if(submitted&&this.mode!=='library'){
      if(this.expanded)this.expand();
      this.mode='library';this.render();
    }else{
      updateCount(this);this.gallery?.sync();
      if(submitted&&!this.side.querySelector('textarea:focus'))this.refreshSide();
    }
    if(submitted){
      this.gallery.grid.scrollTop=0;
      this.shell.scrollTop=0;
    }
  }
  refreshSide(){
    const top=this.side.scrollTop;
    this.side.replaceChildren(inspector(this));this.side.scrollTop=top;
  }
}
