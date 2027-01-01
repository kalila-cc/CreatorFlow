// Apply rustc path remapping to the whole release build, including dependencies.
import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const [command, ...args] = process.argv.slice(2);
const env = { ...process.env };
if (!["cargo", "tauri"].includes(command)) throw new Error("Expected cargo or tauri");
// Without the production protocol Tauri embeds the absolute dev-server config
// directory even with --release. Headless builds need no frontend assets.
if (command === "cargo" && (!args.includes("--bin") || args.includes("creatorflow"))) {
  args.push("--features", "tauri/custom-protocol");
}
if (command === "cargo" || args.includes("build")) {
  const paths = new Map();
  function remap(path, alias) {
    if (!path) return;
    const absolute = resolve(path);
    for (const prefix of [absolute, existsSync(absolute) && realpathSync.native(absolute)]) {
      if (!prefix) continue;
      paths.set(prefix, alias);
      paths.set(prefix.replaceAll("\\", "/"), alias);
    }
  }
  remap(homedir(), "/home/build");
  remap(tmpdir(), "/tmp");
  remap(env.CARGO_HOME || join(homedir(), ".cargo"), "/cargo");
  remap(env.RUSTUP_HOME || join(homedir(), ".rustup"), "/rustup");
  remap(root, "/creatorflow");
  remap(env.CARGO_TARGET_DIR, "/target");
  const target = args.indexOf("--target");
  const targetFlags = target < 0 ? "" :
    env["CARGO_TARGET_" + args[target + 1].toUpperCase().replaceAll("-", "_") + "_RUSTFLAGS"];
  const flags = env.CARGO_ENCODED_RUSTFLAGS?.split("\x1f")
    ?? (env.RUSTFLAGS ?? targetFlags ?? "").split(/\s+/).filter(Boolean);
  // rustc uses the last matching prefix. Encoded flags preserve spaces in paths.
  for (const [from, to] of [...paths].sort(([a], [b]) => a.length - b.length)) {
    flags.push("--remap-path-prefix=" + from + "=" + to);
  }
  env.CARGO_ENCODED_RUSTFLAGS = flags.join("\x1f");
}
const [exe, ...params] = command === "cargo"
  ? ["cargo", "build", "--release", "--manifest-path", join(root, "apps/desktop/src-tauri/Cargo.toml"), ...args]
  : [process.execPath, join(root, "apps/desktop/node_modules/@tauri-apps/cli/tauri.js"), ...args];
const child = spawnSync(exe, params, { env, stdio: "inherit" });
if (child.error) throw child.error;
process.exitCode = child.status ?? 1;
