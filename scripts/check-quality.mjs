// Quality gate for dsh-openspec: runs in CI (and locally) to verify the
// things unit tests do not cover on their own:
//
//   1. The bundled OpenSpec skills are complete and well-formed: 12 expected
//      bundles, each SKILL.md parses, frontmatter `name` matches the bundle
//      directory, description is non-empty.
//   2. Ship-critical config files are valid: plugin package.json shape,
//      cordis.patch.yml (the dsh bundle patch), GitHub issue templates.
//   3. Plugin sources pass a syntax check (`node --check`).
//
// Exit code 1 on any failure. No dsh runtime required.
//
// Usage: node scripts/check-quality.mjs

import { execFileSync } from "node:child_process";
import { readFile, readdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PLUGIN = join(ROOT, "plugins/dsh-openspec");

// Resolve `yaml` from the plugin's own node_modules (present after
// `npm ci`/`npm install` inside plugins/dsh-openspec), so this script has no
// dependency on a repository-root node_modules.
const requireFromPlugin = createRequire(join(PLUGIN, "lib/core.js"));
const { parse: parseYaml } = requireFromPlugin("yaml");

const { parseSkillFile } = await import("../plugins/dsh-openspec/lib/core.js");

const EXPECTED_SKILLS = [
  "openspec-apply-change",
  "openspec-archive-change",
  "openspec-bulk-archive-change",
  "openspec-continue-change",
  "openspec-explore",
  "openspec-ff-change",
  "openspec-new-change",
  "openspec-onboard",
  "openspec-propose",
  "openspec-sync-specs",
  "openspec-update-change",
  "openspec-verify-change"
];

const failures = [];
const ok = (message) => console.log(`  ✓ ${message}`);
const fail = (message) => {
  failures.push(message);
  console.error(`  ✖ ${message}`);
};

/** Read a JSON file and return the parsed value (or undefined on error). */
async function readJson(path) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    fail(`cannot parse ${path}: ${error.message}`);
    return undefined;
  }
}

/** Read a YAML file and return the parsed value (or undefined on error). */
async function readYaml(path) {
  try {
    return parseYaml(await readFile(path, "utf8"));
  } catch (error) {
    fail(`cannot parse ${path}: ${error.message}`);
    return undefined;
  }
}

// --- 1. Bundled skills -----------------------------------------------------
console.log("Bundled OpenSpec skills");
const skillsDir = join(PLUGIN, "skills");
let skillDirs = [];
try {
  skillDirs = (await readdir(skillsDir, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
} catch (error) {
  fail(`cannot read ${skillsDir}: ${error.message}`);
}
for (const expected of EXPECTED_SKILLS) {
  if (!skillDirs.includes(expected)) fail(`missing skill bundle: ${expected}`);
}
for (const extra of skillDirs) {
  if (!EXPECTED_SKILLS.includes(extra)) fail(`unexpected skill bundle: ${extra}`);
}
for (const skillName of skillDirs) {
  const skillPath = join(skillsDir, skillName, "SKILL.md");
  let text;
  try {
    text = await readFile(skillPath, "utf8");
  } catch (error) {
    fail(`missing ${skillPath}`);
    continue;
  }
  const parsed = parseSkillFile(text);
  if (!parsed) {
    fail(`${skillPath}: not a valid skill (frontmatter/name/description)`);
    continue;
  }
  if (parsed.name !== skillName) {
    fail(`${skillPath}: frontmatter name "${parsed.name}" != bundle dir "${skillName}"`);
  }
  if (parsed.description.trim().length < 10) {
    fail(`${skillPath}: description too short (${parsed.description.length} chars)`);
  }
}
if (failures.length === 0) ok(`${skillDirs.length}/${EXPECTED_SKILLS.length} skills valid`);

// --- 2. Ship-critical configs ----------------------------------------------
console.log("Plugin package.json");
const pkg = await readJson(join(PLUGIN, "package.json"));
if (pkg) {
  for (const [field, expected] of [
    ["name", "dsh-openspec"],
    ["main", "lib/index.js"],
    ["type", "module"]
  ]) {
    if (pkg[field] !== expected) fail(`package.json ${field} = ${JSON.stringify(pkg[field])}, expected ${JSON.stringify(expected)}`);
  }
  if (!pkg.version || !/^\d+\.\d+\.\d+$/.test(pkg.version)) fail(`package.json version invalid: ${pkg.version}`);
  for (const file of ["lib", "skills", "cordis.patch.yml"]) {
    if (!Array.isArray(pkg.files) || !pkg.files.includes(file)) fail(`package.json files missing ${file}`);
  }
  if (pkg.dsh?.bundle?.patch !== "./cordis.patch.yml") fail(`package.json dsh.bundle.patch invalid`);
  if (!/^MIT$/.test(pkg.license ?? "")) fail(`package.json license not MIT`);
  // npm Trusted Publishing (OIDC) provenance requires repository.url to match
  // the GitHub repository the workflow runs in.
  if (pkg.repository?.url !== "git+https://github.com/anzihenry/dsh-openspec.git") {
    fail(`package.json repository.url invalid: ${JSON.stringify(pkg.repository?.url)}`);
  }
  if (failures.length === 0) ok(`name/main/files/dsh.bundle/license/repository valid (v${pkg.version})`);
}

console.log("cordis.patch.yml (dsh bundle patch)");
const patch = await readYaml(join(PLUGIN, "cordis.patch.yml"));
if (patch) {
  const insert = Array.isArray(patch) ? patch.find((entry) => entry?.insert) : undefined;
  const row = insert?.insert?.find((entry) => entry?.id === "openspec");
  if (!row || row.name !== "dsh-openspec") {
    fail("cordis.patch.yml must insert { id: openspec, name: dsh-openspec }");
  } else {
    ok("inserts { id: openspec, name: dsh-openspec }");
  }
}

console.log("GitHub templates");
for (const file of [
  ".github/ISSUE_TEMPLATE/bug_report.yml",
  ".github/ISSUE_TEMPLATE/feature_request.yml"
]) {
  const doc = await readYaml(join(ROOT, file));
  if (doc && Array.isArray(doc.body) && doc.body.length > 0) ok(`${file} valid`);
  else fail(`${file} invalid or empty`);
}
const prTemplate = join(ROOT, ".github/pull_request_template.md");
try {
  const text = await readFile(prTemplate, "utf8");
  if (text.trim().length > 0) ok(".github/pull_request_template.md present");
} catch {
  fail(".github/pull_request_template.md missing");
}

// --- 3. Syntax check -------------------------------------------------------
console.log("Plugin source syntax (node --check)");
for (const file of ["lib/core.js", "lib/index.js", "test/core.test.mjs"]) {
  try {
    execFileSync(process.execPath, ["--check", join(PLUGIN, file)], { stdio: "pipe" });
    ok(`${file} syntax OK`);
  } catch (error) {
    fail(`${file} syntax error: ${error.stderr?.toString().trim() ?? error.message}`);
  }
}

// --- Summary ---------------------------------------------------------------
console.log("");
if (failures.length > 0) {
  console.error(`Quality gate FAILED: ${failures.length} problem(s)`);
  process.exitCode = 1;
} else {
  console.log("Quality gate passed.");
}
