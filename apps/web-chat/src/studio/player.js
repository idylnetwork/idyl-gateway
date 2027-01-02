import {h,div,span,btn,icon,time,range} from './widgets.js';
import {lookFilter} from './render.js';

export function player({clips,sound,media,ratio,position,selected,select,selectAt,fullscreen,muted,setMute}){
  const total=clips.reduce((s,c)=>s+c.duration,0);
  let index=-1, mark=performance.now(), base=position, active=false, frame;
  const stage=div('st-stage'), viewport=div('st-viewport',stage);
  const [w,hgt]=ratio.split(':').map(Number);
  function resize(){
    const width=Math.min(viewport.clientWidth,viewport.clientHeight*w/hgt);
    stage.style.width=width+'px';stage.style.height=width*hgt/w+'px';
  }
  const resizeObserver=new ResizeObserver(resize);resizeObserver.observe(viewport);
  const soundEl=sound?media(sound.asset):null;
  const current=span(time(position),'st-time'),slider=range('Playhead',0,total,position,.01,n=>{pause();show(n,true);});
  const play=btn('Play',toggle,'play','st-play');
  const volume=btn(muted?'Unmute':'Mute',()=>{muted=!muted;setMute(muted);updateMute();},muted?'mute':'volume');
  const controls=div('st-controls',btn('Previous clip',()=>select(Math.max(0,index-1)),'prev'),play,
    btn('Next clip',()=>select(Math.min(clips.length-1,index+1)),'next'),
    current,slider,span(time(total),'st-time st-total'),volume,btn('Expand preview',fullscreen,'expand'));
  let el;
  function updateMute(){
    for(const m of [el,soundEl])if(m)m.muted=muted;
    volume.replaceChildren(icon(muted?'mute':'volume'));volume.title=muted?'Unmute':'Mute';
    volume.setAttribute('aria-label',volume.title);
  }
  function align(m,seconds,vol,force){
    if(!m || m.tagName==='IMG')return;
    m.muted=muted;m.volume=vol;
    if(seconds>=m.duration){m.pause();return;}
    if(force||Math.abs(m.currentTime-seconds)>.28)m.currentTime=seconds;
    if(active && m.paused)m.play().catch(()=>{});
  }
  function show(seconds,force=false) {
    position=Math.min(total,Math.max(0,seconds));
    let i=0,from=0;
    while(i<clips.length-1 && position>=from+clips[i].duration)from+=clips[i++].duration;
    const c=clips[i], local=position-from;
    if(!c)return;
    const changed=index!==i;
    if(changed){
      el?.pause?.();index=i;
      el=media(c.asset);
      el.style.filter=lookFilter(c.look);
      stage.replaceChildren(el);
    }
    const t=local/c.duration;
    const zoom=1+(c.motion==='in'?t:c.motion==='out'?1-t:0)*.14;
    const pan=c.motion==='left'||c.motion==='right';
    el.style.transform=pan?'scale(1.14) translateX('+((.5-t)*(c.motion==='left'?1:-1)*12)+'%)':'scale('+zoom+')';
    align(el,c.start+local,c.volume,force||changed);
    if(sound)align(soundEl,sound.start+position,sound.volume,force);
    current.textContent=time(position);
    slider.value=position;
    slider.style.setProperty('--played',(position/total*100)+'%');
    selectAt(index,position,active);
  }
  function progress(){
    if(!active)return;
    show(base+(performance.now()-mark)/1000);
    if(position>=total)pause();else frame=requestAnimationFrame(progress);
  }
  function pause(){
    active=false;cancelAnimationFrame(frame);el?.pause?.();soundEl?.pause();
    play.replaceChildren(icon('play'));play.setAttribute('aria-label','Play');play.title='Play';
  }
  function toggle(){
    if(active){pause();return;}
    if(!clips.length)return;
    if(position>=total)position=0;
    active=true;mark=performance.now();base=position;
    play.replaceChildren(icon('pause'));play.setAttribute('aria-label','Pause');play.title='Pause';
    show(position,true);frame=requestAnimationFrame(progress);
  }
  function dispose(){pause();resizeObserver.disconnect();for(const m of [el,soundEl])if(m){m.removeAttribute('src');m.load?.();}}
  if(clips.length)show(position,true);
  else stage.replaceChildren(h('div',{class:'st-empty'},icon('video',38),span('Choose a starting frame')));
  return {viewport,controls,toggle,dispose,pause,get playing(){return active;},seek:n=>{pause();show(n,true);}};
}
