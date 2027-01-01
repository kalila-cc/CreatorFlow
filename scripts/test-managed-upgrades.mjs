// Node 22.13+, two trusted server builds, agent-browser, a built extension and Chrome for Testing.
// All mutations target disposable fixtures.
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { appendFileSync, cpSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";

const inputs = process.argv.slice(2).map(arg => resolve(arg));
assert.equal(inputs.length, 3, "usage: node scripts/test-managed-upgrades.mjs SERVER OTHER_SERVER CHROME_FOR_TESTING");
const [server, other, chrome] = inputs;
const temp = mkdtempSync(join(tmpdir(), "cf-upgrades-"));
const home = join(temp, "managed install");
const ext = join(temp, "dist");
const dbPath = join(temp, "test.db");
const listener = createServer();
await new Promise(resolve => listener.listen(0, "127.0.0.1", resolve));
const port = listener.address().port;
await new Promise(resolve => listener.close(resolve));
const base = "http://127.0.0.1:" + port;
const win = process.platform === "win32";
const legacyServer = process.env.CF_TEST_LEGACY_SERVER;
const reviewTest = !!process.env.CF_TEST_RECONNECT;
const env = { ...process.env, CREATORFLOW_PORT: String(port), CREATORFLOW_HOST: "127.0.0.1",
  CREATORFLOW_DB_PATH: dbPath, CREATORFLOW_NO_SEED: "1", CREATORFLOW_MEDIA_DIR: join(temp, "media") };
const children = [];
const session = "cf-upgrade-" + process.pid;
const agent = process.env.CF_TEST_AGENT_BROWSER || "agent-browser";
const ab = (...args) => {
  const ps = agent.toLowerCase().endsWith(".ps1");
  return execFileSync(ps ? "pwsh" : agent, [...(ps ? ["-NoProfile", "-File", agent] : []),
    "--session", session, ...args], { windowsHide: true, encoding: "utf8", timeout: 12000 });
};
let connected = false;
function enableTestDeveloperMode() {
  // --load-extension alone can leave Chrome in a state that disables the extension on reload.
  const debug = readFileSync(join(temp, "test-profile", "DevToolsActivePort"), "utf8").split(/\s+/)[0];
  assert.match(debug, /^\d+$/);
  const ui = (...args) => ab("--cdp", debug, ...args);
  ui("open", "chrome://extensions/");
  connected = true;
  const snapshot = () => ui("snapshot", "-i", "-c");
  const toggle = snapshot().split("\n").find(line => line.includes('switch "Developer mode"'));
  assert(toggle, "expected the Developer mode switch in this disposable English test profile");
  if (toggle.includes("checked=false")) ui("click", "@" + toggle.match(/ref=(e\d+)/)[1]);
  assert(snapshot().includes("Load unpacked"), "Developer mode is required for unpacked reloads");
  return ui;
}
function extensionIdentity(ui) {
  const screen = ui("snapshot", "-c");
  const ids = [...screen.matchAll(/ID: ([a-p]{32})/g)];
  assert.equal(ids.length, 1, "expected one installed extension");
  return ids[0][1];
}
const launch = (exe, args) => {
  const child = spawn(exe, args, { env, stdio: "inherit", windowsHide: true, detached: !win });
  children.push(child);
  return child;
};
function stopFixture(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (win) execFileSync("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true });
  else process.kill(-child.pid, "SIGTERM");
}
const stage = (exe, action = "--stage") => JSON.parse(execFileSync(exe,
  [action, home, ext], { env, windowsHide: true, encoding: "utf8" }));
async function rpc(name, args = {}, headers = {}) {
  return fetch(base + "/mcp", {
    method: "POST", headers: { "Content-Type": "application/json", ...headers },
    signal: AbortSignal.timeout(35000),
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
}
async function call(name, args, expectError = false) {
  const reply = await (await rpc(name, args)).json();
  assert.equal(reply.result?.isError, expectError, JSON.stringify(reply));
  return reply.result.structuredContent;
}
async function waitUntil(predicate) {
  const deadline = Date.now() + 45000;
  let last;
  while (Date.now() < deadline) {
    try {
      last = await call("check_updates");
      if (predicate(last)) return;
    } catch (err) { last = String(err); }
    await delay(250);
  }
  throw Error("Timeout: " + JSON.stringify(last));
}
async function fixtureValue(key) {
  const path = join(temp, key);
  for (let n = 0; n < 100; n++) {
    if (existsSync(path) && /^\d+$/.test(readFileSync(path, "utf8"))) return Number(readFileSync(path, "utf8"));
    await delay(100);
  }
  throw Error("Missing fixture " + key);
}
try {
  cpSync("apps/extension/dist", ext, { recursive: true });
  // Route this copy only to the ephemeral server. Never pair with the user's service.
  const worker = join(ext, "background.js");
  const code = readFileSync(worker, "utf8");
  assert(code.includes("http://127.0.0.1:28650"));
  writeFileSync(worker, code.replaceAll("http://127.0.0.1:28650", base));
  let fixtureUrl;
  if (reviewTest) {
    launch(process.execPath, [resolve("scripts/review-fixture.mjs"), temp]);
    const host = "127.0.0.1:" + await fixtureValue("port");
    fixtureUrl = "http://" + host + "/platform/upload/video/frame";
    // Substitute the exact localhost origin only in the disposable bundle.
    // Do not add it to content_scripts: reconnect must actually inject a receiver.
    for (const path of [worker, join(ext, "content.js")]) {
      writeFileSync(path, readFileSync(path, "utf8")
        .replaceAll("https://member.bilibili.com", "http://" + host)
        .replaceAll(String.raw`member\.bilibili\.com`, host.replaceAll(".", "\\.")));
    }
    appendFileSync(worker, `\nchrome.tabs.onUpdated.addListener((id,change,tab)=>{
      if(tab.url===${JSON.stringify(fixtureUrl)} && change.status==="complete")
        fetch(new URL("/tab/"+id,tab.url));
    });\n`);
  }
  let initial = stage(legacyServer || server, "--init");
  let launcher;
  const suffix = win ? ".exe" : "";
  let launcherPath = join(home, "creatorflow-launcher" + suffix);
  const startServer = (args = ["--managed", home]) => { launcher = launch(launcherPath, args); };
  const legacyJobs = ["old-a","old-b","old-c"];
  let originalRows;
  if (legacyServer) {
    startServer();
    await waitUntil(info => info.managed);
    const original = new DatabaseSync(dbPath);
    const insert = original.prepare("INSERT INTO publish_jobs (id,account_id,work_id,work_title,platform,status,created_at,updated_at,tab_id) " +
      "VALUES (?,'acc-default',?,'example','bilibili','ready_to_publish','now','now',?)");
    legacyJobs.forEach((id,i) => insert.run(id,id,i+1));
    originalRows = original.prepare("SELECT * FROM publish_jobs ORDER BY id").all();
    original.close();
    const old = initial;
    initial = stage(server);
    await call("update_server", {sha256:initial.server.sha256}, true);
    launcherPath = join(home, "servers",initial.server.sha256,"creatorflow-server" + suffix);
    assert.deepEqual((await call("check_updates")).active,old);
    stopFixture(launcher);
    await delay(800);
  }
  const chromeDir = join(home, "Chrome");
  launch(chrome, ["--headless=new", "--lang=en-US", "--remote-debugging-port=0",
    "--no-first-run", "--disable-sync", "--disable-background-networking",
    "--user-data-dir=" + join(temp, "test-profile"), "--load-extension=" + chromeDir, "about:blank"]);
  // Exercise offline startup in the disposable profile before starting the service.
  await delay(2000);
  const ui = enableTestDeveloperMode();
  const originalId = extensionIdentity(ui);
  if (legacyServer) {
    startServer(["--start-updated", home, initial.server.sha256, "acc-default", ...legacyJobs]);
  } else {
    startServer();
  }
  await waitUntil(info => info.extensionConnected);
  if (legacyServer) {
    const migrated = await call("verify_installation");
    assert.deepEqual(migrated.active,initial);
    assert.equal(migrated.verified,true);
    assert.equal(migrated.restartSupported,true);
    const args = {expectedInstanceId:migrated.instanceId,preserveReviewJobs:legacyJobs};
    await call("restart_server", {...args,preserveReviewJobs:legacyJobs.slice(1)}, true);
    assert.equal((await call("restart_server",args)).status, "restart_requested");
    await waitUntil(info => info.instanceId !== migrated.instanceId && info.extensionConnected);
    const after = new DatabaseSync(dbPath);
    assert.deepEqual(after.prepare("SELECT * FROM publish_jobs ORDER BY id").all(),originalRows);
    const remove = after.prepare("DELETE FROM publish_jobs WHERE id=?");
    legacyJobs.forEach(id => remove.run(id));
    after.close();
    console.log("PASS legacy server migration and restart with three unchanged idle review jobs");
  }
  assert.equal((await rpc("reload_extension", {}, { Origin: "http://localhost" })).status, 403);
  await call("update_server", { path: other }, true);
  const manifest = JSON.parse(readFileSync(join(chromeDir, "manifest.json"), "utf8"));
  assert.equal(manifest.version_name, undefined);
  const card = ui("snapshot", "-c");
  assert(card.includes('heading "' + manifest.name + '"'));
  assert(!card.includes(" CF."), "build metadata must not appear on the extension card");
  assert(!card.includes('button "Errors"'), "offline startup logged a Chrome error");
  console.log("PASS browser launched before service, clean card and automatic connection");
  assert.equal((await call("verify_installation")).verified, true);
  console.log("PASS isolated Chrome connection and verified builds");

  const db = new DatabaseSync(dbPath);
  db.exec("INSERT INTO publish_jobs (id, account_id, work_id, work_title, platform, status, created_at, updated_at, tab_id) " +
    "VALUES ('held','acc-default','test','title','bilibili','ready_to_publish','now','now',123)");
  assert.equal((await call("check_updates")).blockingJob.status, "ready_to_publish");
  await call("reload_extension", {}, true);
  await call("update_server", { sha256: initial.server.sha256 }, true);
  const instance = (await call("check_updates")).instanceId;
  assert.ok(instance);
  const restart = { expectedInstanceId: instance, preserveReviewJobs: ["held"] };
  assert.equal((await rpc("restart_server", restart, { Origin: "http://localhost" })).status, 403);
  await call("restart_server", {}, true);
  await call("restart_server", {expectedInstanceId:instance}, true);
  await call("restart_server", {...restart, path:other}, true);
  const pinned = { sha256: initial.extension.sha256, preserveReviewJobs: ["held"] };
  await call("update_extension", {sha256: pinned.sha256}, true);
  await call("update_extension", {...pinned, preserveReviewJobs:["other"]}, true);
  const serverPin = {sha256:initial.server.sha256, preserveReviewJobs:["held"]};
  assert.equal((await call("update_server",serverPin)).status,"unchanged");
  for (const ids of [[], ["wrong"], ["held","held"], ["held","more"]]) {
    await call("update_server", {...serverPin, preserveReviewJobs:ids}, true);
    await call("restart_server", {...restart, preserveReviewJobs:ids}, true);
  }
  for (const status of ["queued","launching","uploading","waiting_parse","filling","publishing","needs_attention"]) {
    db.prepare("UPDATE publish_jobs SET status=? WHERE id='held'").run(status);
    await call("update_server", serverPin, true);
    await call("restart_server", restart, true);
    await call("update_extension", pinned, true);
  }
  db.exec("UPDATE publish_jobs SET status='ready_to_publish' WHERE id='held'");
  assert.equal((await call("update_extension", pinned)).status, "unchanged");
  db.exec("UPDATE publish_jobs SET status='published' WHERE id='held'");
  db.close();
  console.log("PASS review protection and invalid-request rejection");

  assert.equal((await call("reload_extension")).status, "reconnected");
  appendFileSync(worker, "\n// same version, different build\n");
  const next = stage(other);
  assert.notEqual(next.server.sha256, initial.server.sha256, "supply two different server builds");
  assert.notEqual(next.extension.sha256, initial.extension.sha256);
  await call("update_extension", { sha256: initial.extension.sha256 }, true);
  const update = { sha256: next.extension.sha256 };
  const stored = join(home, "extensions", next.extension.sha256, "background.js");
  appendFileSync(stored, "// corrupted after staging");
  await call("update_extension", update, true);
  assert.equal((await call("check_updates")).active.extension.sha256, initial.extension.sha256);
  writeFileSync(stored, readFileSync(worker));
  const held = new DatabaseSync(dbPath);
  held.exec("UPDATE publish_jobs SET status='ready_to_publish' WHERE id='held'");
  const reconnect = () => call("bilibili_inspect_form", {jobId:"held",reconnect:true});
  if (fixtureUrl) {
    ui("open", fixtureUrl);
    const tabId = await fixtureValue("tab");
    const localPath = join(temp, "demo.mp4");
    writeFileSync(localPath, "abc");
    const common = {title:"Original", video:{fileName:"demo.mp4",localPath,sizeBytes:3}};
    held.prepare("INSERT INTO works (id,account_id,status,title,common_json,platforms_json,publish_states_json,created_at,updated_at) VALUES ('test','acc-default','ready','Original',?,'{}','{}','now','now')").run(JSON.stringify(common));
    held.prepare("UPDATE publish_jobs SET tab_id=? WHERE id='held'").run(tabId);
    await call("bilibili_inspect_form", {jobId:"held"}, true);
    const before = await reconnect();
    assert.equal(before.sourceMatch, "content");
    assert.equal(before.form.title, "手动改过");
  }
  await call("update_extension", update, true);
  assert.equal((await call("update_extension", {...update, preserveReviewJobs:["held"]})).status, "reconnected");
  assert.equal(held.prepare("SELECT status FROM publish_jobs WHERE id='held'").get().status, "ready_to_publish");
  if (fixtureUrl) {
    await call("bilibili_refill_form",{jobId:"held",fields:["title"]},true);
    const state = await reconnect();
    assert.equal(state.reconnected, true);
    assert.equal(state.form.title, "手动改过");
    const overrides = { title:"临时标题", description:"临时简介", tags:["临时标签"] };
    // Same path, name and size, but the source bytes have changed since reconnect.
    writeFileSync(join(temp,"demo.mp4"), "xyz");
    const mismatch = await call("bilibili_refill_form", {jobId:"held",fields:Object.keys(overrides),overrides},true);
    assert.equal(mismatch.code,"videoMismatch");
    assert.equal((await call("bilibili_inspect_form",{jobId:"held"})).form.title,"手动改过");
    writeFileSync(join(temp,"demo.mp4"), "abc");
    const common = () => JSON.parse(held.prepare("SELECT common_json FROM works WHERE id='test'").get().common_json);
    function relocate(name) {
      const work = common();
      const destination = join(temp, name);
      cpSync(work.video.localPath, destination);
      work.video.localPath = destination;
      held.prepare("UPDATE works SET common_json=? WHERE id='test'").run(JSON.stringify(work));
    }
    relocate("moved-original.mp4");
    const applied = await call("bilibili_refill_form", {jobId:"held",fields:Object.keys(overrides),overrides});
    assert.equal(applied.fillReport.successCount, 3, JSON.stringify(applied.fillReport.steps));
    const read = await call("bilibili_inspect_form", {jobId:"held"});
    for (const [name,value] of Object.entries(overrides)) assert.deepEqual(read.form[name], value);
    assert.equal(held.prepare("SELECT title FROM works WHERE id='test'").get().title,"Original");
    assert.equal(readFileSync(join(temp,"opens"),"utf8"), "!");
    assert(!existsSync(join(temp,"submitted")));
    console.log("PASS verified source, extension restart, reconnect, temporary overrides, no navigation or submission");
    for (const take of [2, 3]) {
      relocate("relocated-" + take + ".mp4");
      const old = await reconnect();
      assert.equal(old.sourceMatch, take === 2 ? "content" : "document");
      assert.deepEqual(old.form.replacement, { available: true });
      const localPath = join(temp, "take_v" + take + ".mp4");
      const bytes = Buffer.alloc(64, take);
      bytes.write("ftyp", 4);
      writeFileSync(localPath, bytes);
      const args = { jobId: "held", localPath };
      let result = await call("bilibili_replace_video", args);
      if (take === 2) assert.equal(result.status, "uploading");
      for (let poll = 0; poll < 6 && result.status === "uploading"; poll++) {
        result = await call("bilibili_replace_video", { ...args, verifyOnly: true });
      }
      assert.equal(result.status, "replaced");
      assert.equal(result.sourceMatch, "document");
      assert.deepEqual(readFileSync(common().video.localPath), bytes);
      assert.equal(readFileSync(join(temp, "replaced"), "utf8"), "!".repeat(take - 1));
      assert.equal((await reconnect()).form.title, overrides.title);
    }
    assert.equal(readFileSync(join(temp, "opens"), "utf8"), "!");
    assert(!existsSync(join(temp, "submitted")));
    console.log("PASS relocated originals, two replacements after File release, no duplicate uploads or submission");
  }
  const originalJob = held.prepare("SELECT * FROM publish_jobs WHERE id='held'").get();
  held.close();
  assert.equal((await call("update_extension", {...update, preserveReviewJobs:["held"]})).status, "unchanged");
  if (!fixtureUrl) assert.equal(extensionIdentity(ui), originalId);
  assert.equal((await call("verify_installation")).verified, true);
  console.log("PASS real Chrome reload, same-version upgrade and idempotence");

  const beforeRestart = await call("verify_installation");
  assert.equal(beforeRestart.restartSupported, true);
  assert.equal(beforeRestart.instanceId, instance);
  const accepted = await call("restart_server", restart);
  assert.equal(accepted.status, "restart_requested");
  assert.equal(accepted.previousInstanceId, instance);
  await waitUntil(info => info.instanceId && info.instanceId !== instance && info.extensionConnected);
  const afterRestart = await call("verify_installation");
  assert.equal(afterRestart.verified, true);
  assert.deepEqual(afterRestart.active, beforeRestart.active);
  assert.deepEqual(afterRestart.staged, beforeRestart.staged);
  assert.deepEqual(afterRestart.lastServerUpdate, beforeRestart.lastServerUpdate);
  assert.equal(afterRestart.matchesStaged.server, false);
  await call("restart_server", restart, true);
  if (fixtureUrl) {
    assert.equal((await call("bilibili_inspect_form", {jobId:"held"})).form.title, "临时标题");
    assert.equal(readFileSync(join(temp,"opens"),"utf8"), "!");
    assert(!existsSync(join(temp,"submitted")));
  }
  console.log("PASS graceful restart of current build, stale request rejection, staged build untouched");

  const request = { sha256: next.server.sha256, preserveReviewJobs:["held"] };
  // Simulate a candidate reporting a different version from the local release metadata.
  const file = join(home, "staged.json");
  writeFileSync(file, JSON.stringify({ ...next, server: { ...next.server, version: "mismatch" } }));
  assert.equal((await call("update_server", request)).status, "restart_requested");
  await waitUntil(info => info.lastServerUpdate?.status === "rolled_back" &&
    info.active.server.sha256 === initial.server.sha256 && info.extensionConnected);
  const restored = new DatabaseSync(dbPath, { readOnly: true });
  assert.deepEqual(restored.prepare("SELECT * FROM publish_jobs WHERE id='held'").get(), originalJob);
  restored.close();
  console.log("PASS failed candidate, automatic server and SQLite recovery");

  stage(other);
  assert.equal((await call("update_server", request)).status, "restart_requested");
  await waitUntil(info => info.active.server.sha256 === next.server.sha256 && info.extensionConnected);
  const verified = await call("verify_installation");
  assert.equal(verified.verified, true);
  assert.deepEqual(verified.matchesStaged, { server: true, extension: true });
  const finalDb = new DatabaseSync(dbPath, {readOnly:true});
  assert.deepEqual(finalDb.prepare("SELECT * FROM publish_jobs WHERE id='held'").get(), originalJob);
  finalDb.close();
  if (fixtureUrl) {
    assert.equal((await call("bilibili_inspect_form", {jobId:"held"})).form.title, "临时标题");
    assert.equal(readFileSync(join(temp,"opens"),"utf8"), "!");
    assert(!existsSync(join(temp,"submitted")));
  }
  console.log("PASS real server upgrade, reconnect and final verification");
  if (reviewTest) {
    const staged = stage(server);
    const args = ["--start-updated",home,staged.server.sha256,"acc-default","held"];
    const refuse = input => assert.throws(() => execFileSync(server,input,{
      env, stdio:"pipe", windowsHide:true, timeout:4000,
    }), err => err.status === 1);
    refuse(args); // cannot compete with a live installation
    assert.equal((await call("check_updates")).instanceId,verified.instanceId);
    refuse(["--managed",home]);
    stopFixture(launcher);
    await delay(800);
    refuse([...args.slice(0,4),"unknown"]);
    refuse([...args.slice(0,3),"other","held"]);
    const changed = new DatabaseSync(dbPath);
    changed.exec("UPDATE publish_jobs SET status='uploading' WHERE id='held'");
    refuse(args);
    changed.exec("UPDATE publish_jobs SET status='ready_to_publish' WHERE id='held'");
    changed.close();
    // Staging a build alone must not apply it on an ordinary managed start.
    startServer();
    await waitUntil(info => info.extensionConnected);
    const unchanged = await call("verify_installation");
    assert.equal(unchanged.active.server.sha256, next.server.sha256);
    assert.equal(unchanged.staged.server.sha256, staged.server.sha256);
    assert.equal(unchanged.restartSupported, true);
    console.log("PASS managed startup leaves the staged build untouched");
    stopFixture(launcher);
    await delay(800);
    launch(server,args);
    await waitUntil(info => info.active.server.sha256 === staged.server.sha256 && info.extensionConnected);
    assert.equal((await call("verify_installation")).verified,true);
    assert.equal((await call("bilibili_inspect_form", {jobId:"held"})).form.title,"临时标题");
    const offline = new DatabaseSync(dbPath,{readOnly:true});
    assert.deepEqual(offline.prepare("SELECT * FROM publish_jobs WHERE id='held'").get(),originalJob);
    offline.close();
    assert.equal(readFileSync(join(temp,"opens"),"utf8"),"!");
    assert(!existsSync(join(temp,"submitted")));
    console.log("PASS stopped-install migration, busy refusal and preservation of the review and the original tab");
  }
} finally {
  if (connected) {
    try { ab("close"); } catch { /* Browser may already have exited. */ }
    await delay(250);
  }
  for (const child of children.reverse()) {
    if (child.exitCode !== null || child.signalCode !== null || !child.pid) continue;
    const exited = once(child, "exit");
    stopFixture(child);
    await Promise.race([exited, delay(5000, undefined, { ref: false })]);
  }
  // Windows can hold Chrome profile and SQLite files briefly after process exit.
  await rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
}
