import { afterEach,describe,expect,it,vi } from "vitest";
import { replacementControl, selectReplacement, displayedName } from "../src/content/bilibili-replace";
import {captureBilibiliPicker} from "../src/shared/bilibili-picker";
const capture=async(nonce:string)=>captureBilibiliPicker(nonce);
const row = '<div class="file-item"><span>orig.mp4</span><button type="button">更换视频</button></div>';
const upload = '<input type="file" accept="video/mp4">';
const file = new File(["next"],"rev.mp4",{type:"video/mp4"});
afterEach(()=>{vi.unstubAllGlobals();document.body.innerHTML="";});
describe("Bilibili single-part review replacement",()=>{
  it("can bind an ephemeral chooser and restores the native method before file dispatch",async()=>{
    document.body.innerHTML=row+upload;
    const old=HTMLInputElement.prototype.click;
    const changed=vi.fn();
    document.querySelector("button")!.onclick=()=>{
      const picker=document.createElement("input");
      picker.type="file";
      picker.accept=".mp4";
      Object.defineProperty(picker,"files",{writable:true,value:[]});
      picker.onchange=()=>changed(picker.files?.[0],HTMLInputElement.prototype.click===old);
      queueMicrotask(()=>picker.dispatchEvent(new MouseEvent("click")));
    };
    vi.stubGlobal("DataTransfer",class{files: File[]=[];items={add:(f:File)=>this.files.push(f)};});
    expect(replacementControl(document).report).toEqual({ available: true });
    expect(await selectReplacement(document,file,()=>true,capture)).toEqual({ ok: true });
    expect(changed).toHaveBeenCalledWith(file,true);
    expect(document.querySelectorAll('input')).toHaveLength(1);
    expect(HTMLInputElement.prototype.click).toBe(old);
  });
  it("rejects generic file pickers, multi-part rows, hidden and ambiguous buttons",async()=>{
    for (const html of [upload,row+row,row.replace("更换视频","添加分P"),row.replace("button type","button hidden type"),
      row.replace("</div>","<button>替换视频</button></div>")]) {
      document.body.innerHTML=html;
      expect(replacementControl(document).report).toEqual({ available: false });
      expect(await selectReplacement(document,file,()=>true,capture)).toEqual({ ok: false, error: "replacementUnavailable" });
    }
  });
  it("does not dispatch when the action has no picker or when original source changed",async()=>{
    document.body.innerHTML=row+upload;
    const picker=vi.fn();
    document.querySelector("input")!.onchange=picker;
    expect(await selectReplacement(document,file,()=>true,capture)).toEqual({ ok: false, error: "pickerNotRouted" });
    document.querySelector("button")!.onclick=()=>document.querySelector("input")!.click();
    expect(await selectReplacement(document,file,()=>false,capture)).toEqual({ ok: false, error: "replacementUnavailable" });
    const valid = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
    expect(await selectReplacement(document,file,valid,capture)).toEqual({ ok: false, error: "pickerChanged" });
    expect(picker).not.toHaveBeenCalled();
  });
  it("only assigns the picker requested by that row, not an add-part input",async()=>{
    document.body.innerHTML=upload+row+upload+'<button id="post">投稿</button>';
    const inputs=document.querySelectorAll("input");
    const changed=vi.fn(),forbidden=vi.fn();
    inputs[0].onchange=forbidden;
    document.getElementById("post")!.onclick=forbidden;
    inputs[1].onchange=changed;
    Object.defineProperty(inputs[1],"files",{writable:true,value:[]});
    vi.stubGlobal("DataTransfer",class{files: File[]=[];items={add:(f:File)=>this.files.push(f)};});
    document.querySelector("button")!.onclick=()=>inputs[1].click();
    expect(await selectReplacement(document,file,()=>true,capture)).toEqual({ ok: true });
    expect(changed).toHaveBeenCalledOnce();
    expect(inputs[1].files?.[0]).toBe(file);
    expect(forbidden).not.toHaveBeenCalled();
    expect(displayedName(document.querySelector(".file-item")!,"rev.mp4")).toBe(false);
    expect(displayedName(document.querySelector(".file-item")!,"orig.mp4")).toBe(true);
  });
});
