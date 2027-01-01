// Chrome serializes this self-contained function into the active document.
// The site can create a detached input. It won't bubble a click to document.
// Include the action's render microtasks, abort on unrelated user interaction.
// No files, paths, credentials, executable strings or custom selectors cross here.
export async function captureBilibiliPicker(nonce: string) {
  if (!/^[a-f0-9-]{36}$/.test(nonce)) return "invalid";
  const target=document.querySelector<HTMLElement>('[data-cf-replace-button="'+nonce+'"]');
  const rows=Array.from(document.querySelectorAll(".file-item,.upload-file-item,.video-upload-item"))
    .filter(r=>!r.parentElement?.closest(".file-item,.upload-file-item,.video-upload-item"));
  if (!target || rows.length!==1 || !rows[0].contains(target) ||
      ![target.title,target.textContent,target.getAttribute("aria-label")].some(s=>/^(更换视频|替换视频|重新上传)$/.test(s?.trim() ?? "")) ||
      target.closest('a[href],button[type="submit"],[disabled],[aria-disabled=true]') ||
      target.closest("button:not([type=button])")?.closest("form")) return "invalid";
  const found=new Set<HTMLInputElement>();
  const prototype=HTMLInputElement.prototype;
  const saved=new Map<string,PropertyDescriptor|undefined>();
  let interrupted=false;
  const cancel=(event:Event)=>{if(event.isTrusted) interrupted=true;};
  const start=performance.now();
  const active=()=>!interrupted && performance.now()-start<800;
  function intercept(e: Event) {
    if (active() && !e.isTrusted && e.target instanceof HTMLInputElement && e.target.type==="file") {
      e.preventDefault(); e.stopImmediatePropagation(); found.add(e.target);
    }
  }
  try {
    window.addEventListener("click",intercept,true);
    window.addEventListener("pointerdown",cancel,true);
    window.addEventListener("keydown",cancel,true);
    for(const key of ["click","showPicker","dispatchEvent"] as const) {
      const original=prototype[key];
      if(typeof original!=="function") continue;
      const desc=Object.getOwnPropertyDescriptor(prototype,key);
      if(desc && !desc.configurable) continue;
      saved.set(key,desc);
      Object.defineProperty(prototype,key,{configurable:true,writable:true,value:function(this:HTMLInputElement,...args:unknown[]) {
        if(this.type!=="file" || !active() || (key==="dispatchEvent" && (args[0] as Event)?.type!=="click")) return Reflect.apply(original,this,args);
        found.add(this);
        return false;
      }});
    }
    target.click();
    if(!found.size) {
      await Promise.resolve();
      await Promise.resolve();
      if(!found.size) await new Promise<void>(resolve=>{
        // A single task is sufficient to flush pending framework updates.
        if(typeof MessageChannel==="undefined") return resolve();
        const c=new MessageChannel();
        c.port1.onmessage=()=>{c.port1.close();c.port2.close();resolve();};
        c.port2.postMessage(0);
      });
    }
  } finally {
    window.removeEventListener("click",intercept,true);
    window.removeEventListener("pointerdown",cancel,true);
    window.removeEventListener("keydown",cancel,true);
    for(const [key,desc] of saved) {
      if(desc) Object.defineProperty(prototype,key,desc);
      else Reflect.deleteProperty(prototype,key);
    }
  }
  if(!active()) return "interrupted";
  if(found.size!==1) return found.size ? "ambiguous":"noEvent";
  const input=Array.from(found)[0];
  if(input.disabled || /image/i.test(input.accept) || (input.accept && !/video|\.mp4/i.test(input.accept))) return "other";
  const detached=!input.isConnected;
  input.setAttribute("data-cf-replace-input",nonce);
  if(detached) {
    input.hidden=true;
    document.body.appendChild(input);
  }
  return detached ? "detached" : "linked";
}
