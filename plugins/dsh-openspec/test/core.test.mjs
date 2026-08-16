// Unit tests for dsh-openspec's pure core (no DeepSeek Harness runtime needed).
// Run with: node --test test/  (or: npm test inside plugins/dsh-openspec)
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  BUNDLED_SKILL_RANK,
  INSTALL_HINT,
  OpenSpecSkillProvider,
  SKILL_NAME,
  cliResult,
  parseSkillFile,
  resolveCwd,
  runOpenspec,
  tryParseJson
} from "../lib/core.js";

const BUNDLED_SKILLS = fileURLToPath(new URL("../skills/", import.meta.url));

const VALID_SKILL = `---
name: openspec-propose
description: Propose a new change with all artifacts generated in one step.
whenToUse: The user wants a complete proposal.
metadata:
  author: openspec
  version: "1.0"
---

# Body

Plan only. No code edits.
`;

test("SKILL_NAME grammar mirrors dsh-skill", () => {
  assert.ok(SKILL_NAME.test("openspec-propose"));
  assert.ok(SKILL_NAME.test("a1-b2"));
  assert.ok(!SKILL_NAME.test("Propose"));
  assert.ok(!SKILL_NAME.test("openspec_propose"));
  assert.ok(!SKILL_NAME.test("-leading"));
  assert.ok(!SKILL_NAME.test("trailing-"));
});

test("parseSkillFile parses frontmatter, metadata and body", () => {
  const parsed = parseSkillFile(VALID_SKILL);
  assert.ok(parsed);
  assert.equal(parsed.name, "openspec-propose");
  assert.equal(parsed.description, "Propose a new change with all artifacts generated in one step.");
  assert.equal(parsed.whenToUse, "The user wants a complete proposal.");
  assert.deepEqual(parsed.invocation, { modelInvocable: true, userInvocable: true });
  assert.equal(parsed.metadata.author, "openspec");
  assert.match(parsed.content, /^# Body/);
  assert.ok(!parsed.content.includes("---"));
});

test("parseSkillFile rejects malformed skills", () => {
  assert.equal(parseSkillFile("no frontmatter here"), null);
  assert.equal(parseSkillFile("---\nnot yaml: [\n---\nbody"), null);
  assert.equal(parseSkillFile("---\ndescription: missing name\n---\nbody"), null);
  assert.equal(parseSkillFile("---\nname: Bad-Name\ndescription: x\n---\nbody"), null);
  assert.equal(parseSkillFile("---\nname: ok-name\n---\nbody"), null); // missing description
  // invalid invocation value fails closed
  assert.equal(parseSkillFile("---\nname: ok-name\ndescription: x\ndisable-model-invocation: maybe\n---\nbody"), null);
});

test("parseSkillFile honors invocation policy fields", () => {
  const parsed = parseSkillFile(
    "---\nname: ok-name\ndescription: x\ndisable-model-invocation: true\nuser-invocable: \"off\"\n---\nbody"
  );
  assert.deepEqual(parsed.invocation, { modelInvocable: false, userInvocable: false });
});

test("provider lists the 12 bundled openspec skills with bundled rank", async () => {
  const provider = new OpenSpecSkillProvider({ skillsDir: BUNDLED_SKILLS });
  const result = await provider.list();
  const candidates = Array.isArray(result) ? result : result.candidates;
  assert.equal(candidates.length, 12);
  const names = candidates.map((c) => c.name);
  const expected = [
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
  assert.deepEqual(names, expected); // sorted
  for (const c of candidates) {
    assert.ok(SKILL_NAME.test(c.name));
    assert.equal(typeof c.description, "string");
    assert.equal(c.source, "bundled");
    assert.equal(c.provider, "openspec");
    assert.equal(c.rank, BUNDLED_SKILL_RANK);
    assert.equal(c.locator, c.path);
    assert.ok(c.path.endsWith(`/${c.name}/SKILL.md`));
  }
});

test("provider.get returns the full body and rejects stale names", async () => {
  const provider = new OpenSpecSkillProvider({ skillsDir: BUNDLED_SKILLS });
  const result = await provider.list();
  const candidates = Array.isArray(result) ? result : result.candidates;
  const propose = candidates.find((c) => c.name === "openspec-propose");
  const definition = await provider.get(propose);
  assert.equal(definition.name, "openspec-propose");
  assert.equal(definition.provider, "openspec");
  assert.match(definition.content, /Propose a new change/);
  // Stale selection: locator now parses to a different name
  assert.equal(await provider.get({ ...propose, name: "openspec-explore" }), undefined);
});

test("provider tolerates a missing skills dir (incomplete, not throwing)", async () => {
  const provider = new OpenSpecSkillProvider({ skillsDir: join(tmpdir(), "no-such-dir-xyz") });
  const result = await provider.list();
  assert.deepEqual(result, { candidates: [], complete: false });
});

test("runOpenspec returns ENOENT-structured errors for missing binaries", async () => {
  const out = await runOpenspec("definitely-not-a-real-openspec-binary-xyz", []);
  assert.ok(out.error);
  assert.equal(out.error.code, "ENOENT");
  const result = cliResult(out, "status");
  assert.equal(result.exitCode, null);
  assert.equal(result.hint, INSTALL_HINT);
});

test("runOpenspec captures version output when the CLI is installed", async (t) => {
  const out = await runOpenspec("openspec", ["--version"], {});
  if (out.error) {
    t.skip("openspec CLI not installed on this machine");
    return;
  }
  assert.equal(out.exitCode, 0);
  assert.match(out.stdout.trim(), /^\d+\.\d+\.\d+/);
});

test("openspec context --json is graceful without a root and parses", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-openspec-test-"));
  const out = await runOpenspec("openspec", ["context", "--json"], { cwd: dir });
  if (out.error) {
    t.skip("openspec CLI not installed on this machine");
    return;
  }
  // The CLI reports no_openspec_root with exit code 1 — that is its normal
  // non-root behavior, and the JSON payload is still fully parseable.
  assert.equal(out.exitCode, 1);
  const json = tryParseJson(out.stdout);
  assert.ok(json);
  assert.equal(json.root, null);
  assert.ok(Array.isArray(json.status));
  assert.equal(json.status[0].code, "no_openspec_root");
  const result = cliResult(out, "context");
  assert.ok(result.json && result.json.root === null);
});

test("tryParseJson only parses JSON-shaped output", () => {
  assert.deepEqual(tryParseJson('{"a": 1}'), { a: 1 });
  assert.deepEqual(tryParseJson("[1, 2]"), [1, 2]);
  assert.equal(tryParseJson("some plain text"), undefined);
  assert.equal(tryParseJson(""), undefined);
  assert.equal(tryParseJson('{"a": broken'), undefined);
});

test("resolveCwd prefers session cwd and handles absolute/relative requests", () => {
  const session = "/repo/workspace";
  assert.equal(resolveCwd(session, undefined), "/repo/workspace");
  assert.equal(resolveCwd(session, ""), "/repo/workspace");
  assert.equal(resolveCwd(session, "/abs/path"), "/abs/path");
  assert.equal(resolveCwd(session, "sub/dir"), "/repo/workspace/sub/dir");
  assert.equal(resolveCwd(undefined, undefined), process.cwd());
});

test("provider round-trip on a hand-written flat .md skill", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-openspec-flat-"));
  const file = join(dir, "flat-skill.md");
  await writeFile(
    file,
    "---\nname: flat-skill\ndescription: A flat skill file.\n---\n\nFlat body.\n",
    "utf8"
  );
  const provider = new OpenSpecSkillProvider({ skillsDir: dir });
  const result = await provider.list();
  const candidates = Array.isArray(result) ? result : result.candidates;
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].name, "flat-skill");
  const definition = await provider.get(candidates[0]);
  assert.match(definition.content, /Flat body/);
});
