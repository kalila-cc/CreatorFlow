// Used exclusively by test-managed-upgrades.mjs. Never serves a real upload.
import { createServer } from "node:http";
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const dir = process.argv[2];
const fixture = createServer((req, res) => {
  const path = req.url;
  if (/^\/tab\/\d+$/.test(path)) writeFileSync(join(dir, "tab"), path.slice(5));
  if (path === "/submit") appendFileSync(join(dir, "submitted"), "!");
  if (path === "/replace") appendFileSync(join(dir, "replaced"), "!");
  if (path !== "/platform/upload/video/frame") return res.writeHead(204).end();
  appendFileSync(join(dir, "opens"), "!");
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  res.end(`<!DOCTYPE html><title>Local review fixture</title>
    <div class="file-item"><span class="file-name">demo.mp4</span>
      <span class="upload-status-intro">已上传 100% 上传完成</span>
      <label for="replace">更换视频</label><input id="replace" type="file" accept="video/mp4" hidden>
    </div>
    <input id="source" type="file" accept="video/*">
    <div class="cover-slot" style="width:80px;height:50px">封面</div>
    <div class="video-title"><input class="input-val" placeholder="请输入稿件标题" value="手动改过"></div>
    <textarea placeholder="填写更全面的简介">改过的简介</textarea>
    <div class="tag-input-wrp"><div class="tag-pre-wrp"></div><input class="input-val"></div>
    <button onclick="fetch('/submit')">立即投稿</button>
    <script>
      const transfer = new DataTransfer();
      transfer.items.add(new File(["abc"], "demo.mp4", {type:"video/mp4"}));
      document.getElementById("source").files = transfer.files;
      document.getElementById("replace").onchange = event => {
        const file = event.target.files[0];
        if (!file) return;
        fetch("/replace");
        document.querySelector(".file-name").textContent = file.name;
        const status = document.querySelector(".upload-status-intro");
        status.textContent = "已上传 35% 12MB/s";
        // Bilibili discards both local file objects once the transfer is accepted.
        document.getElementById("source").value = "";
        event.target.value = "";
        setTimeout(() => { status.textContent = "已上传 100% 上传完成"; }, file.name === "take_v2.mp4" ? 4500 : 500);
      };
      const input = document.querySelector(".tag-input-wrp input");
      input.onkeydown = event => {
        if (event.key !== "Enter" || !input.value) return;
        const chip = document.createElement("div");
        chip.className = "label-item-v2-container";
        chip.textContent = input.value;
        document.querySelector(".tag-pre-wrp").append(chip);
        input.value = "";
      };
    </script>`);
});
fixture.listen(0, "127.0.0.1", () => writeFileSync(join(dir, "port"), String(fixture.address().port)));
