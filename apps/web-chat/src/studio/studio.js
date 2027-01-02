// The signed-in shells must be usable even when the optional editor has not been built.
// Invalidate a pending import on sign-out before it can display the previous account.
let module, request=0, warning;
export function closeStudio(){
  request++;
  warning?.remove();
  return module?.closeStudio();
}
export async function openStudio(options){
  if(!options?.owner||!options.mount)return;
  const token=++request;
  try{
    module??=await import('./workspace.js');
  }catch{
    if(token!==request)return;
    const dialog=warning=document.createElement('dialog');
    dialog.textContent='Studio could not load. Please reopen Studio.';
    const close=document.createElement('button');
    close.textContent='Close';close.onclick=()=>dialog.close();
    dialog.onclose=()=>dialog.remove();dialog.append(close);
    document.body.append(dialog);dialog.showModal();
    return;
  }
  if(token===request)return module.openStudio(options);
}
/** What came of the orders goes into its project, also while Studio is not on the screen (desk.js). */
export async function openDesk(options){
  const {desk}=await import('./desk.js');
  return desk({...options,shown:()=>module?.shownStudio?.()??null});
}
