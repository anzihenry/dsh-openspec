// dsh-openspec: OpenSpec (spec-driven development) integration for DeepSeek Harness.
//
// A Cordis plugin that makes OpenSpec's capabilities available to the dsh
// agent in two complementary ways:
//
// 1. Skills — registers the 12 canonical OpenSpec SDD workflow skills
//    (openspec-propose, openspec-explore, openspec-apply-change,
//    openspec-verify-change, openspec-archive-change, ...) as a bundled skill
//    provider on `ctx.skills`. The model-facing catalog (`dsh-tool-skill`)
//    renders them like any other skill, so the agent can run the whole
//    propose → apply → verify → archive cycle guided by OpenSpec's own
//    instructions, using the existing bash tool for the CLI calls the skills
//    describe.
//
// 2. Tools — registers native `openspec_*` tools on `ctx.tools` that wrap the
//    `openspec` CLI with structured output (stdout/stderr/exit code + parsed
//    JSON), so the mechanical steps (context probe, status, list, validate,
//    init, and a generic passthrough for everything else) stay robust without
//    raw terminal parsing.
//
// Install as a profile bundle (`dsh.bundle.patch` → cordis.patch.yml), or
// reference it directly from a profile's cordis.patch.yml:
//
//   - insert:
//       - id: openspec
//         name: dsh-openspec
//         config:
//           cliPath: openspec        # executable, resolved via PATH
//           skillsEnabled: true      # register the bundled SDD workflow skills
//           toolsEnabled: true       # register the openspec_* native tools
//           skillsDir: ''            # override the bundled skills directory
//           skillRank: 600           # bundled-rank; project/user skills win
//           timeoutMs: 60000         # per CLI call budget
//           initTools: agents        # default `openspec init --tools` value
//
// @module dsh-openspec

import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import z from "@deepseek-ai/schemastery";
import { defineTool } from "@deepseek-ai/dsh-tools";
import {
  BUNDLED_SKILL_RANK,
  OpenSpecSkillProvider,
  cliResult,
  resolveCwd,
  runOpenspec,
  tryParseJson
} from "./core.js";

const name = "openspec";
const inject = ["skills", "tools"];

const DEFAULT_TIMEOUT_MS = 60_000;
/** The skills shipped inside this package (kept in sync with the OpenSpec repo's skills/). */
const BUNDLED_SKILLS_DIR = fileURLToPath(new URL("../skills/", import.meta.url));

const Config = z.object({
  cliPath: z.string().default("openspec"),
  skillsDir: z.string(),
  skillsEnabled: z.boolean().default(true),
  toolsEnabled: z.boolean().default(true),
  skillRank: z.number().default(BUNDLED_SKILL_RANK),
  timeoutMs: z.number().default(DEFAULT_TIMEOUT_MS),
  initTools: z.string().default("agents")
});

function apply(ctx, config = {}) {
  const resolved = {
    cliPath: config.cliPath ?? "openspec",
    // A configured skillsDir is resolved against the launch directory (the
    // workspace root); the bundled directory is the default.
    skillsDir: config.skillsDir ? resolve(config.skillsDir) : BUNDLED_SKILLS_DIR,
    skillsEnabled: config.skillsEnabled ?? true,
    toolsEnabled: config.toolsEnabled ?? true,
    skillRank: config.skillRank ?? BUNDLED_SKILL_RANK,
    timeoutMs: config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    initTools: config.initTools ?? "agents"
  };
  const disposers = [];
  if (resolved.skillsEnabled) {
    disposers.push(
      ctx.skills.registerProvider((control) => {
        const provider = new OpenSpecSkillProvider({
          skillsDir: resolved.skillsDir,
          name: "openspec",
          rank: resolved.skillRank,
          signal: control.signal
        });
        return provider;
      })
    );
  }
  if (resolved.toolsEnabled) {
    for (const tool of buildTools(resolved)) {
      disposers.push(ctx.tools.register(tool));
    }
  }
  ctx.effect(
    function* () {
      yield () => {
        for (const dispose of disposers) {
          try {
            dispose();
          } catch {
            /* best-effort teardown */
          }
        }
      };
    },
    "openspec teardown"
  );
}

/** Render one tool result as plain indented JSON text. */
function renderJson(_args, value) {
  return [{ type: "text", text: JSON.stringify(value, null, 2) }];
}

/** Output contract shared by every openspec_* tool: any object. */
const JSON_OUTPUT = {
  schema: { type: "object", additionalProperties: true },
  render: renderJson
};

/**
 * Build the native `openspec_*` tools. Each wraps one `openspec` CLI
 * invocation, resolved against the calling agent's session workspace.
 */
function buildTools(config) {
  const run = (argv, exec, cwd) =>
    runOpenspec(config.cliPath, argv, { cwd, signal: exec.signal, timeoutMs: config.timeoutMs });

  return [
    defineTool({
      name: "openspec_context",
      description:
        "Probe OpenSpec availability for the current workspace: CLI version, the resolved openspec/ root (or the reason none exists), and active changes. Call this once at the start of any OpenSpec workflow to decide whether spec-driven development applies here, and whether openspec init is needed.",
      parameters: {
        cwd: { type: "string", description: "Working directory; defaults to the session workspace." }
      },
      output: JSON_OUTPUT,
      async execute(args, exec) {
        const cwd = resolveCwd(exec.agent?.session?.header?.cwd, args.cwd);
        const versionOut = await run(["--version"], exec, cwd);
        if (versionOut.error) {
          return {
            cli: { available: false },
            cwd,
            error: versionOut.error.message,
            ...(versionOut.error.code === "ENOENT" ? { hint: "Install the OpenSpec CLI with: npm install -g @fission-ai/openspec" } : {})
          };
        }
        const contextOut = await run(["context", "--json"], exec, cwd);
        const contextJson = contextOut.error ? undefined : tryParseJson(contextOut.stdout);
        const rootFound = contextJson?.root != null;
        let changes = [];
        if (rootFound) {
          const listOut = await run(["list", "--json"], exec, cwd);
          const listJson = listOut.error ? undefined : tryParseJson(listOut.stdout);
          changes = Array.isArray(listJson?.changes) ? listJson.changes : [];
        }
        return {
          cli: { available: true, version: versionOut.stdout.trim().split("\n")[0] || undefined },
          cwd,
          root: {
            found: rootFound,
            ...(contextJson?.root?.path ? { path: contextJson.root.path } : {}),
            ...(rootFound && contextJson ? { context: contextJson } : {})
          },
          changes,
          status: Array.isArray(contextJson?.status) ? contextJson.status : []
        };
      }
    }),

    defineTool({
      name: "openspec_run",
      description:
        "Run any openspec CLI subcommand (OpenSpec, the spec-driven development CLI) in the workspace and return stdout, stderr, exit code, and parsed JSON when the output is JSON. Prefer this over raw bash for openspec commands so results stay structured. Use it for subcommands without a dedicated tool (new, show, instructions, schemas, doctor, store, view, update, feedback, ...).",
      parameters: {
        command: {
          type: "string",
          required: true,
          description: 'openspec subcommand, e.g. "new", "show", "instructions", "doctor", "schema", "store", "view", "update".'
        },
        args: {
          type: "array",
          items: { type: "string" },
          description: "Extra positional arguments and flags for the subcommand (do not put --change/--store/--schema/--json here; use their dedicated fields)."
        },
        change: { type: "string", description: "Change name; appended as --change <name> when the subcommand accepts it." },
        store: { type: "string", description: "Store id; appended as --store <id> when the subcommand accepts it." },
        schema: { type: "string", description: "Schema name; appended as --schema <name> when the subcommand accepts it." },
        json: { type: "boolean", description: "Append --json for structured output (default false; stdout is still parsed as JSON whenever it is valid JSON)." },
        cwd: { type: "string", description: "Working directory; defaults to the session workspace." }
      },
      output: JSON_OUTPUT,
      async execute(args, exec) {
        const cwd = resolveCwd(exec.agent?.session?.header?.cwd, args.cwd);
        const argv = [args.command, ...(Array.isArray(args.args) ? args.args : [])];
        if (args.change) argv.push("--change", args.change);
        if (args.store) argv.push("--store", args.store);
        if (args.schema) argv.push("--schema", args.schema);
        if (args.json) argv.push("--json");
        return cliResult(await run(argv, exec, cwd), args.command);
      }
    }),

    defineTool({
      name: "openspec_status",
      description:
        "Show artifact completion status for one OpenSpec change (openspec status --json): which planning artifacts exist (proposal, specs, design, tasks) and how many tasks are done. Use before applying, verifying, or archiving a change.",
      parameters: {
        change: { type: "string", required: true, description: 'Change name (kebab-case, e.g. "add-dark-mode").' },
        store: { type: "string", description: "Store id when the change lives in a registered store." },
        schema: { type: "string", description: "Schema override; auto-detected from openspec/config.yaml when omitted." },
        cwd: { type: "string", description: "Working directory; defaults to the session workspace." }
      },
      output: JSON_OUTPUT,
      async execute(args, exec) {
        const cwd = resolveCwd(exec.agent?.session?.header?.cwd, args.cwd);
        const argv = ["status", "--change", args.change, "--json"];
        if (args.store) argv.push("--store", args.store);
        if (args.schema) argv.push("--schema", args.schema);
        return cliResult(await run(argv, exec, cwd), "status");
      }
    }),

    defineTool({
      name: "openspec_list",
      description:
        "List OpenSpec changes or specs in the workspace (openspec list --json). Returns every change's name, status, and path, or the spec tree.",
      parameters: {
        kind: { type: "string", enum: ["changes", "specs"], description: "What to list; defaults to changes." },
        store: { type: "string", description: "Store id when the root lives in a registered store." },
        cwd: { type: "string", description: "Working directory; defaults to the session workspace." }
      },
      output: JSON_OUTPUT,
      async execute(args, exec) {
        const cwd = resolveCwd(exec.agent?.session?.header?.cwd, args.cwd);
        const argv = ["list", "--json"];
        if (args.kind === "specs") argv.push("--specs");
        if (args.store) argv.push("--store", args.store);
        return cliResult(await run(argv, exec, cwd), "list");
      }
    }),

    defineTool({
      name: "openspec_validate",
      description:
        "Validate an OpenSpec change or spec against the workflow schema (openspec validate --json). Reports requirement/scenario coherence and task completeness. Use before archiving a change.",
      parameters: {
        item: { type: "string", description: 'Optional item name (a change or spec path); omit to validate everything in scope.' },
        all: { type: "boolean", description: "Validate all changes and specs (--all)." },
        strict: { type: "boolean", description: "Enable strict validation mode (--strict)." },
        store: { type: "string", description: "Store id when the root lives in a registered store." },
        cwd: { type: "string", description: "Working directory; defaults to the session workspace." }
      },
      output: JSON_OUTPUT,
      async execute(args, exec) {
        const cwd = resolveCwd(exec.agent?.session?.header?.cwd, args.cwd);
        const argv = ["validate"];
        if (typeof args.item === "string" && args.item.trim() !== "") argv.push(args.item);
        if (args.all) argv.push("--all");
        if (args.strict) argv.push("--strict");
        argv.push("--json");
        if (args.store) argv.push("--store", args.store);
        return cliResult(await run(argv, exec, cwd), "validate");
      }
    }),

    defineTool({
      name: "openspec_init",
      description:
        "Initialize an openspec/ root in a directory (non-interactive openspec init). Creates the specs/changes skeleton and, with the default tools=agents, installs the OpenSpec workflow skills under .agents/skills so they are also discoverable as project skills. Run this in the workspace when openspec_context reports no root and the user wants spec-driven development.",
      parameters: {
        path: { type: "string", description: "Target directory for the openspec/ root; defaults to the session workspace." },
        tools: { type: "string", description: 'AI tools to configure: "agents" (default, installs skills under .agents/skills), "none", "all", or a comma-separated list of tool ids.' },
        profile: { type: "string", description: "Workflow profile override: core (default) or custom." },
        force: { type: "boolean", description: "Auto-cleanup legacy openspec files without prompting." },
        copilotCloud: { type: "boolean", description: "Set up GitHub Copilot cloud coding-agent files without prompting (default false; skipped)." },
        cwd: { type: "string", description: "Working directory for resolving a relative path; defaults to the session workspace." }
      },
      output: JSON_OUTPUT,
      async execute(args, exec) {
        const base = resolveCwd(exec.agent?.session?.header?.cwd, args.cwd);
        const target =
          typeof args.path === "string" && args.path.trim() !== ""
            ? resolve(base, args.path)
            : base;
        const argv = ["init"];
        if (args.profile) argv.push("--profile", args.profile);
        if (args.force) argv.push("--force");
        if (args.copilotCloud) argv.push("--copilot-cloud");
        else argv.push("--no-copilot-cloud");
        argv.push("--tools", args.tools ?? config.initTools, "--no-animation", target);
        return cliResult(await run(argv, exec, base), "init");
      }
    })
  ];
}

export { apply, Config, inject, name };
export default { name, inject, Config, apply };
