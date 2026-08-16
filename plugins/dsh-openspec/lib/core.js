// dsh-openspec core: pure OpenSpec integration logic.
//
// This module has NO DeepSeek Harness imports on purpose: everything here is
// plain Node.js (plus the `yaml` package for frontmatter), so it can be unit
// tested in isolation and reused by any Cordis plugin entry. The Cordis
// wiring (skill registry provider registration, native tool registration)
// lives in ./index.js and imports this module.
//
// - `OpenSpecSkillProvider` discovers the bundled OpenSpec SDD workflow
//   skills (12 SKILL.md bundles such as openspec-propose,
//   openspec-apply-change, openspec-verify-change, openspec-archive-change)
//   and loads their bodies on demand. It satisfies the `ctx.skills`
//   provider contract (list / get, kebab-case names, invocation policy,
//   rank, locator round-trip).
// - `runOpenspec` spawns the `openspec` CLI and returns a structured result
//   (exit code, stdout, stderr, timeout/abort flags), with best-effort JSON
//   parsing for the `--json` subcommands.

import { spawn } from "node:child_process";
import { readFile, readdir } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";

/** Same kebab-case grammar as `@deepseek-ai/dsh-skill`'s `isSkillName`. */
export const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** Default provider rank: standard precedence for packaged/bundled skill roots. */
export const BUNDLED_SKILL_RANK = 600;

/** Human hint shown when the openspec CLI binary cannot be spawned. */
export const INSTALL_HINT = "Install the OpenSpec CLI with: npm install -g @fission-ai/openspec";

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Parse a skill file's YAML frontmatter plus body.
 * @param {string} text - full file text (frontmatter + markdown body).
 * @returns Parsed skill `{ name, description, whenToUse?, metadata?, invocation, content }`,
 *   or `null` when the file is not a valid skill (missing/malformed frontmatter,
 *   invalid name grammar, missing description, or a non-boolean invocation field).
 */
export function parseSkillFile(text) {
  const match = FRONTMATTER_RE.exec(text);
  if (!match) return null;
  let front;
  try {
    front = parseYaml(match[1]);
  } catch {
    return null;
  }
  if (!isPlainObject(front)) return null;
  const { name: skillName, description } = front;
  if (typeof skillName !== "string" || !SKILL_NAME.test(skillName)) return null;
  if (typeof description !== "string" || description.trim() === "") return null;
  // Invocation policy fails closed: an invalid typed value drops the skill
  // rather than silently exposing it on a disabled surface.
  // `disable-model-invocation` is an inverse flag: true excludes the skill
  // from model-facing catalogs, so the positive policy is its negation.
  const disableModel = parseInvocationField(front, "disable-model-invocation");
  const userInvocable = parseInvocationField(front, "user-invocable");
  if (disableModel === null || userInvocable === null) return null;
  return {
    name: skillName,
    description,
    whenToUse: typeof front.whenToUse === "string" ? front.whenToUse : undefined,
    metadata: isPlainObject(front.metadata) ? front.metadata : undefined,
    invocation: {
      modelInvocable: disableModel === undefined ? true : !disableModel,
      userInvocable: userInvocable ?? true
    },
    // Mirror the filesystem provider: the body is the frontmatter-stripped
    // markdown, trimmed of leading/trailing whitespace.
    content: text.slice(match[0].length).trim()
  };
}

/**
 * Parse one DSH invocation-policy field. Accepts YAML booleans plus the
 * case-insensitive strings true/false, yes/no, on/off, 1/0.
 * @returns the boolean, `undefined` when absent, or `null` for an invalid value.
 */
function parseInvocationField(front, key) {
  if (!(key in front)) return undefined;
  const value = front[key];
  if (typeof value === "boolean") return value;
  if (typeof value === "number" && (value === 0 || value === 1)) return value === 1;
  if (typeof value === "string") {
    const v = value.trim().toLowerCase();
    if (["true", "yes", "on", "1"].includes(v)) return true;
    if (["false", "no", "off", "0"].includes(v)) return false;
  }
  return null;
}

/**
 * Skill provider for the bundled OpenSpec skills, satisfying the `ctx.skills`
 * provider contract (`list` / `get`, `SkillProviderControl` handled by the
 * caller). Discovers `<skillsDir>/<name>/SKILL.md` directory bundles and flat
 * `<skillsDir>/<name>.md` files, one level deep.
 */
export class OpenSpecSkillProvider {
  /**
   * @param {object} options
   * @param {string} options.skillsDir - directory to scan for skills.
   * @param {string} [options.name] - provider name, defaults to "openspec".
   * @param {number} [options.rank] - candidate rank, defaults to BUNDLED_SKILL_RANK (600).
   * @param {AbortSignal} [options.signal] - registration-scoped abort signal.
   */
  constructor({ skillsDir, name = "openspec", rank = BUNDLED_SKILL_RANK, signal = null } = {}) {
    this.name = name;
    this.skillsDir = skillsDir;
    this.rank = rank;
    this.signal = signal;
  }

  async list() {
    const { skillsDir, signal } = this;
    try {
      const entries = await readdir(skillsDir, { withFileTypes: true });
      const candidates = [];
      for (const entry of entries) {
        if (signal?.aborted) return { candidates, complete: false };
        const file = entry.isDirectory()
          ? join(skillsDir, entry.name, "SKILL.md")
          : entry.isFile() && entry.name.endsWith(".md")
            ? join(skillsDir, entry.name)
            : null;
        if (!file) continue;
        let parsed;
        try {
          parsed = parseSkillFile(await readFile(file, "utf8"));
        } catch {
          continue; // unreadable file: skip, keep the catalog complete
        }
        if (!parsed) {
          console.warn(`[openspec] skipping unparsable skill file ${file}`);
          continue;
        }
        if (entry.isDirectory() && parsed.name !== entry.name) {
          console.warn(
            `[openspec] skipping ${file}: frontmatter name "${parsed.name}" does not match bundle directory "${entry.name}"`
          );
          continue;
        }
        candidates.push({
          name: parsed.name,
          description: parsed.description,
          ...(parsed.whenToUse !== undefined ? { whenToUse: parsed.whenToUse } : {}),
          invocation: parsed.invocation,
          source: "bundled",
          provider: this.name,
          rank: this.rank,
          path: file,
          locator: file,
          ...(parsed.metadata !== undefined ? { metadata: parsed.metadata } : {})
        });
      }
      candidates.sort((a, b) => a.name.localeCompare(b.name));
      return candidates;
    } catch (error) {
      // Unexpected discovery failure: report incomplete rather than throwing,
      // so the registry keeps the last-good model catalog.
      console.warn(`[openspec] skill discovery failed for ${skillsDir}: ${error.message}`);
      return { candidates: [], complete: false };
    }
  }

  async get(candidate) {
    try {
      const parsed = parseSkillFile(await readFile(candidate.locator, "utf8"));
      // A frontmatter rename between discovery and loading is a stale
      // selection: return undefined so the registry invalidates this provider.
      if (!parsed || parsed.name !== candidate.name) return undefined;
      return {
        name: parsed.name,
        description: parsed.description,
        ...(parsed.whenToUse !== undefined ? { whenToUse: parsed.whenToUse } : {}),
        invocation: candidate.invocation,
        source: "bundled",
        provider: this.name,
        path: candidate.locator,
        content: parsed.content,
        ...(parsed.metadata !== undefined ? { metadata: parsed.metadata } : {})
      };
    } catch {
      return undefined;
    }
  }
}

/**
 * Spawn one `openspec` CLI invocation and capture its output.
 * Never throws: spawn failures resolve as `{ error: { code, message } }`.
 * @param {string} cliPath - executable path/name (resolved via PATH by spawn).
 * @param {string[]} argv - arguments.
 * @param {object} [options]
 * @param {string} [options.cwd] - working directory for the child process.
 * @param {AbortSignal} [options.signal] - cancels by killing the child.
 * @param {number} [options.timeoutMs] - kill the child after this many ms.
 * @returns `{ exitCode, stdout, stderr, timedOut, aborted }` or `{ error }`.
 */
export function runOpenspec(cliPath, argv, { cwd, signal, timeoutMs } = {}) {
  return new Promise((resolvePromise) => {
    let child;
    try {
      child = spawn(cliPath, argv, {
        cwd,
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" },
        shell: false
      });
    } catch (error) {
      resolvePromise({ error: { code: error.code, message: error.message } });
      return;
    }
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const onAbort = () => {
      try {
        child.kill("SIGTERM");
      } catch {
        /* already exited */
      }
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }
    const timer =
      timeoutMs !== undefined && timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            onAbort();
          }, timeoutMs)
        : null;
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolvePromise({ error: { code: error.code, message: error.message } });
    });
    child.on("close", (exitCode) => {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolvePromise({
        exitCode: exitCode ?? -1,
        stdout,
        stderr,
        timedOut,
        aborted: Boolean(signal?.aborted)
      });
    });
  });
}

/**
 * Best-effort JSON parse of CLI stdout. Returns `undefined` when the output
 * is not JSON (banner text, errors, empty output).
 * @param {string} text - raw stdout.
 */
export function tryParseJson(text) {
  const trimmed = (text ?? "").trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    return undefined;
  }
}

/**
 * Resolve the working directory for a tool call: the caller's explicit
 * (possibly relative) path, else the session workspace root.
 * @param {string|undefined} sessionCwd - `exec.agent.session.header.cwd`.
 * @param {string|undefined} requested - caller-supplied cwd/path.
 */
export function resolveCwd(sessionCwd, requested) {
  const base = sessionCwd ?? process.cwd();
  if (typeof requested === "string" && requested.trim() !== "") {
    return isAbsolute(requested) ? requested : resolve(base, requested);
  }
  return base;
}

/**
 * Normalize a `runOpenspec` result into the canonical tool result shape:
 * `{ exitCode, stdout, stderr, json? }` on success, or
 * `{ exitCode: null, error, hint? }` when the CLI could not run.
 * @param {object} out - result of {@link runOpenspec}.
 * @param {string} command - the subcommand name, for error messages.
 */
export function cliResult(out, command) {
  if (out.error) {
    return {
      exitCode: null,
      error: out.error.message,
      ...(out.error.code === "ENOENT" ? { hint: INSTALL_HINT } : {})
    };
  }
  if (out.timedOut) {
    return { exitCode: null, error: `openspec ${command} timed out` };
  }
  const parsed = tryParseJson(out.stdout);
  return {
    exitCode: out.exitCode,
    stdout: out.stdout,
    stderr: out.stderr,
    ...(parsed !== undefined ? { json: parsed } : {})
  };
}
