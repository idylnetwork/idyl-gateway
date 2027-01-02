// Internal Beta snapshot, checked 2026-12-30. Artificial Analysis v2.1,
// Overall with audio for video. These measure base models, not host policies.
// https://artificialanalysis.ai/video/leaderboard/text-to-video
// https://artificialanalysis.ai/video/leaderboard/image-to-video
// https://artificialanalysis.ai/image/leaderboard/text-to-image
import {videoQuality} from './member.js';

const video=new Map([
  ['seedance-2.6',[1236,1217]],
  ['happywan',[1195,1184]],
  ['wan-3.0',[1169,1107]],
  ['seedance-2.5',[1152,1158]],
  ['seedance-2-0',[1135,1139]],
  ['seedance-2.5-flash',[1118,1127]],
]);
const image=new Map([['seedream-5.5',1134],['seedream-5.0-pro',1105]]);
export function elo(m,fromFrame){
  const id=m.id.replace(/\.(?:480p|720p|1080p|4k)$/,'').replace(/-unrestricted$/,'');
  if(m.kind==='image')return image.get(id)??null;
  if(m.kind!=='video'||(fromFrame&&!m.reference&&!m.frames))return null;
  if(id==='seedance-2.5-flash'&&videoQuality(m)!=='720p')return null;
  return video.get(id)?.[fromFrame?1:0]??null;
}
export function ranked(models,fromFrame){
  return [...models].sort((a,b)=>(elo(b,fromFrame)??-1)-(elo(a,fromFrame)??-1)||a.name.localeCompare(b.name));
}
