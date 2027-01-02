// Shared with the Desktop main process. Studio never lends an operator credential to a model.
export function describeStudio({enabled=false, price, model, sizes=[]}={}) {
  return {
    image: enabled && Number.isSafeInteger(price) && price>0
      ? {action:'create_image',model,sizes,unitMicro:price,budget:'IDYL gateway checks account balance and the current task cap.'}
      : {action:'draft'},
    video:{action:'draft'}, audio:{action:'draft'},
    local:['import','crop','color','animate','trim','sequence','mix','export'],
    payment:'A draft spends nothing. No automatic video or audio purchases.'
  };
}
export const RATIOS=['16:9','9:16','1:1','4:5','3:2'];
export function planStudio({kind,prompt,ratio='16:9',duration=5}={}) {
  if(!['image','video','audio'].includes(kind) || typeof prompt!=='string' || !prompt.trim() || prompt.length>4000 ||
     !RATIOS.includes(ratio) || !Number.isSafeInteger(duration) || duration<1 || duration>120)throw new Error('Invalid Studio draft');
  return {kind,prompt:prompt.trim(),duration,ratio};
}
