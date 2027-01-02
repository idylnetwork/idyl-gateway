import * as timeline from './engine.generated.js';
export {describeStudio, planStudio} from './policy.js';

export const uid = () => crypto.randomUUID();
export const makeProject = name => ({id:uid(),name,revision:0,assets:[],clips:[],sound:null,jobs:[],ratio:'16:9',drafts:{},updated:Date.now()});
export function forOwner(owner,id) {
  if(typeof owner!=='string'||!owner||typeof id!=='string'||!id)throw Error('An active Studio profile is required.');
  return JSON.stringify([owner,id]);
}
export function checkRevision(current,expected) {
  if(current!==expected)throw Error('This project changed in another window. Reopen it to see the latest version.');
}
export const publishable=(t,now)=> !now.aborted && t.owner===now.owner && t.project===now.project && t.revision===now.revision;

export function transition(state,event){
  // A picture's. What a video's order is, the app's book says (orders.js).
  const transitions={new:{save:'reserved'},reserved:{accepted:'pending',lost:'unknown',file:'ready',reject:'failed'},
    pending:{accepted:'pending',lost:'unknown',file:'ready',reject:'failed'},unknown:{review:'reviewed',accepted:'pending',reject:'failed',file:'ready',lost:'unknown'}};
  const next=transitions[state]?.[event];
  if(!next)throw Error('This order already exists.');
  return next;
}
export function externalInput(model,input,ref,lastFrame) {
  if(!model?.available || input.confirmed!==true || !input.id || !input.prompt?.trim())throw Error('Review your generation settings.');
  if(lastFrame && (!ref||!model.frames))throw Error('Choose a first frame and a model that supports both frames.');
  if(ref && ((!model.reference&&!model.frames) || [ref,lastFrame].some(a=>a&&a.kind!=='image')))throw Error('This model does not take this picture.');
  // S2: the yes of this window, for this order alone.
  const body={id:input.id,model:model.id,prompt:input.prompt.trim(),max_price:input.max_price,open_yes:true};
  for(const [field,choices] of [['ratio',model.ratios],['duration',model.durations]]) {
    if(!choices?.length)continue;
    if(!choices.includes(input[field]))throw Error('Choose a supported '+field+'.');
    body[field]=input[field];
  }
  if(ref)body.reference=ref.url;
  if(lastFrame)body.lastFrame=lastFrame.url;
  return body;
}

// Materialize the edit with BeatDesign. IDs point to the project's own immutable Blobs.
// Never persist a signed link or an object URL. Sound cannot lengthen the picture track.
export function compile(p){
  let doc=timeline.createTimelineDocument({projectId:p.id,name:p.name});
  for(const item of [...p.clips,...(p.sound?[p.sound]:[])]) {
    const media=p.assets.find(a=>a.id===item.asset);
    if(!media)throw Error('Missing media in this project.');
    const audio=media.kind==='audio', start=item.start||0;
    const duration=audio?Math.min(doc.duration,media.seconds-start):item.duration;
    if(duration<.04)throw Error('This clip is too short.');
    const id=audio?'audio-'+media.id:item.id;
    doc=timeline.addSourceClip(doc,{assetId:media.id,sourceUrl:'idyl-asset:'+media.id,clipId:id,name:media.name,sourceType:media.kind,
      sourceDuration:media.kind==='image'?duration:media.seconds,...(audio?{audioRole:'source'}:{})});
    doc=timeline.trimTimelineClip(doc,id,start,start+duration);
    const clip=timeline.findTimelineClip(doc,id);
    if(!clip || Math.abs(clip.duration-duration)>.02)throw Error('Trim is longer than the source.');
    if(audio)doc=timeline.updateTimelineAudioClip(doc,id,{volume:item.volume});
    else clip.volume=item.volume;
  }
  return timeline.normalizeTimelineDocument(doc,p.id);
}
export function split(p,clipId,seconds) {
  const doc=compile(p), clip=timeline.findTimelineClip(doc,clipId), right=uid();
  if(!clip || seconds<.15 || clip.duration-seconds<.15)throw Error('Leave room on both sides of the cut.');
  const next=timeline.splitTimelineClip(doc,clipId,clip.inPoint+seconds,right);
  const tail=timeline.findTimelineClip(next,right);
  if(!tail)throw Error('Select a different cut point.');
  const i=p.clips.findIndex(c=>c.id===clipId), original=p.clips[i], media=p.assets.find(a=>a.id===original.asset);
  p.clips.splice(i,1,{...original,duration:timeline.findTimelineClip(next,clipId).duration},
    {...original,id:right,start:media.kind==='image'?0:tail.inPoint,duration:tail.duration});
}
export function clipFor(asset,duration=4,motion='still',look='natural'){
  if(asset.kind==='audio')throw Error('Add sound to the audio track.');
  return {id:uid(),asset:asset.id,start:0,duration:asset.kind==='video'?Math.min(asset.seconds,120):duration,motion,look,volume:1};
}
