// Measure the track itself. Retain only the small envelope after the decoder finishes.
export function peaks(audio,offset,length,count){
  const samples=Array.from({length:audio.numberOfChannels},(_,i)=>audio.getChannelData(i));
  const data=new Float32Array(count);
  const from=i=>Math.round((offset+i*length/count)*audio.sampleRate);
  for(let i=0;i<count;i++){
    const end=Math.min(from(i+1),samples[0].length);
    for(const values of samples)for(let j=from(i);j<end;j++)data[i]=Math.max(data[i],Math.abs(values[j]));
  }
  return data;
}
const cache=new WeakMap();
export async function envelope(a,start,length){
  if(!globalThis.OfflineAudioContext||a.blob.size>32*1024**2||a.seconds>150)return;
  const key=start+'-'+length;
  if(cache.get(a.blob)?.key!==key){
    const value=a.blob.arrayBuffer().then(buffer=>new OfflineAudioContext(1,1,16000).decodeAudioData(buffer))
      .then(audio=>peaks(audio,start,length,350)).catch(()=>null);
    cache.set(a.blob,{key,value});
  }
  return cache.get(a.blob).value;
}
