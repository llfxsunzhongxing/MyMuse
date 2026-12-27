// Validate the actual directory produced by EAS build:inspect --stage archive.
// No dependency installation, network, account or device access.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("../", import.meta.url));
const directory = process.argv[2];
if (process.argv.length !== 3 || !directory) throw Error("Supply the unpacked archive directory");
const root = resolve(directory);
const expected = new Set([
  ".npmrc",
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "tsconfig.json",
  "patches/metro@0.83.3.patch",
  "apps/worker/package.json",
  ...[
    "app.config.js",
    "app.json",
    "App.tsx",
    "eas.json",
    "index.js",
    "metro.config.js",
    "package.json",
    "tsconfig.json",
    "usb-loopback.js",
  ].map((name) => "apps/mobile/" + name),
]);
const source = execFileSync(
  "git",
  ["ls-files", "-z", "--", "apps/mobile/src", "packages/domain/src"],
  {
    cwd: repo,
    encoding: "utf8",
  },
);
for (const file of source.split("\0").filter(Boolean)) {
  if (!/^(apps\/mobile|packages\/domain)\/src\/(?:[\w-]+\/)*[\w.-]+\.tsx?$/.test(file))
    throw Error("Review non-TypeScript entry in the source tree");
  expected.add(file);
}
if (
  !expected.has("apps/mobile/src/memory-lookup.tsx") ||
  ![...expected].some((name) => name.startsWith("packages/domain/src/"))
)
  throw Error("Stage mobile and shared sources before checking the archive");

const digest = createHash("sha256");
const seen = new Set();
let bytes = 0;
function scan(base) {
  const dir = join(root, base);
  if (!lstatSync(dir).isDirectory()) throw Error("Expected a regular directory");
  for (const name of readdirSync(dir).sort()) {
    const rel = base + name;
    const file = join(root, rel);
    const stat = lstatSync(file);
    if (stat.isDirectory() && [...expected].some((entry) => entry.startsWith(rel + "/"))) {
      scan(rel + "/");
      continue;
    }
    if (!stat.isFile() || !expected.has(rel) || seen.has(rel))
      throw Error("Unapproved archive entry");
    const original = join(repo, rel);
    if (!lstatSync(original).isFile() || stat.size > 8 * 1024 * 1024)
      throw Error("Unsafe input type or size");
    const data = readFileSync(file);
    if (!data.equals(readFileSync(original)))
      throw Error("Archive differs from working file: " + rel);
    if (
      rel === ".npmrc" &&
      data
        .toString()
        .split(/\r?\n/)
        .filter(Boolean)
        .some((line) => !/^(auto-install-peers|strict-peer-dependencies)=false$/.test(line))
    )
      throw Error("Review npm settings before upload");
    bytes += data.length;
    digest.update(rel).update("\0").update(String(data.length)).update("\0").update(data);
    seen.add(rel);
  }
}
scan("");
if (seen.size !== expected.size) throw Error("Missing files: " + (expected.size - seen.size));
console.log(JSON.stringify({ files: seen.size, bytes, sha256: digest.digest("hex") }));
