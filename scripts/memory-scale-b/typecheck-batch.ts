// Root NodeNext modules are checked as targets, with imports, declarations
// and ambient augmentations included in each batch. No tsbuildinfo or emit.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const configPath = resolve(root, "tsconfig.json");
const [choice, width = "16", extra] = process.argv.slice(2);
if (extra || !/^(?:list|[1-9]\d*)$/.test(choice ?? "") || !/^(?:[1-9]|1\d|2[0-5])$/.test(width))
  throw Error("Use list or a 1-based batch number, then an optional width from 1 to 25.");
const free = Math.floor(process.availableMemory() / 2 ** 20);
if (choice !== "list" && free < 1840) {
  console.error("Batch deferred. Available memory (MiB)", free);
  process.exit(75);
}
const ts = (await import("typescript")).default;
const host = {
  getCurrentDirectory: () => root,
  getCanonicalFileName: (s: string) => s,
  getNewLine: () => "\n",
};
const config = ts.getParsedCommandLineOfConfigFile(
  configPath,
  {},
  {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic(d) {
      throw Error(ts.formatDiagnostics([d], host));
    },
  },
);
if (!config) throw Error("Could not parse root tsconfig.");
if (config.errors.length) throw Error(ts.formatDiagnostics(config.errors, host));
if (!config.options.noEmit || config.options.declaration || config.projectReferences?.length)
  throw Error("Use the normal compiler for builds with emit, declaration output or references.");
const files = config.fileNames.slice().sort();
const total = Math.ceil(files.length / Number(width));
if (choice === "list") {
  console.log(
    JSON.stringify({ version: ts.version, files: files.length, width: Number(width), total }),
  );
  process.exit(0);
}
const index = Number(choice);
if (index > total) throw Error("Batch exceeds the source file count.");
const start = (index - 1) * Number(width);
const targets = files.slice(start, start + Number(width));
const roots = new Set(targets);
const identity = createHash("sha256").update(ts.version).update(readFileSync(configPath));
for (const name of files) {
  const source = readFileSync(name, "utf8");
  identity
    .update(relative(root, name).split(sep).join("/"))
    .update("\0")
    .update(source)
    .update("\0");
  if (/\.d\.[cm]?ts$/u.test(name) || /\bdeclare\s+(?:global|module)\b/u.test(source))
    roots.add(name);
}
const program = ts.createProgram({ rootNames: [...roots], options: config.options });
const issues = [...program.getOptionsDiagnostics(), ...program.getGlobalDiagnostics()];
for (const name of targets) {
  const file = program.getSourceFile(name);
  if (!file) throw Error("Missing source in program");
  issues.push(...program.getSyntacticDiagnostics(file), ...program.getSemanticDiagnostics(file));
}
console.log(
  JSON.stringify({
    index,
    total,
    start,
    targets: targets.length,
    files: files.length,
    version: ts.version,
    source: identity.digest("hex"),
    errors: issues.length,
    peakMiB: Math.ceil(process.resourceUsage().maxRSS / 1024),
  }),
);
if (issues.length) {
  console.error(ts.formatDiagnostics(issues.slice(0, 10), host));
  process.exitCode = 1;
}
