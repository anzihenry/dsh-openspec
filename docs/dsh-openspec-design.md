# dsh-openspec 设计文档

DeepSeek Harness（dsh）的 OpenSpec 集成插件。目标：**让 dsh 的 agent 具备 OpenSpec
规格驱动开发（SDD）的完整能力** —— 从探索、提案、实现到验证、归档。

## 1. 目标与非目标

**目标**

1. 开箱即用：装入 profile 后，agent 的技能目录里立即出现 12 个 OpenSpec 工作流技能，
   无需用户先跑 `openspec init` 或手动安装技能。
2. 结构化执行：机械性 CLI 操作（探测上下文、状态、列表、校验、初始化）走原生工具，
   返回解析后的 JSON，不依赖 agent 解析终端文本。
3. 兼容上游：技能正文与 [Fission-AI/OpenSpec](https://github.com/Fission-AI/OpenSpec)
   仓库 `skills/` 完全一致（逐字捆绑），agent 遵循的指令与 Claude Code / Codex 等
   工具完全同源。
4. 可降级、可覆盖：CLI 未安装、无 openspec 根等场景都返回结构化诊断而不是崩溃；
   rank 语义保证项目/用户技能优先于捆绑技能。

**非目标**

- 不改写上游技能正文（避免与上游工作流漂移；技能里写的是 bash + `--json`，DSH 的
  bash 工具完全兼容）。
- 不提供 openspec 之外的规格管理 UI。
- 不维护 `store` 的专属 UI（通过通用 `openspec_run` 透传）。

## 2. 架构

```
plugins/dsh-openspec/
├── package.json          # dsh.bundle.patch → cordis.patch.yml（自动成为 profile 层）
├── cordis.patch.yml      # insert 一行: id=openspec, name=dsh-openspec
├── lib/
│   ├── index.js          # Cordis 插件：注册 skill provider + 6 个原生工具
│   └── core.js           # 纯逻辑：provider/CLI 封装/JSON 解析（无 DSH 依赖，可单测）
├── skills/               # 捆绑的上游 12 个 SKILL.md（与 OpenSpec 仓库同步）
└── test/core.test.mjs    # node:test 单元测试（13 例）
```

### 2.1 技能通道（`ctx.skills`）

- 通过 `ctx.skills.registerProvider(...)` 注册 provider，名字 `openspec`，源 `bundled`，
  **rank 600**（`BUNDLED_SKILL_RANK`，与 dsh 官方「打包/捆绑技能」优先级一致）。
- 发现：`<skillsDir>/<name>/SKILL.md` 目录捆绑 与 `<name>.md` 扁平文件，一层深度；
  解析 YAML frontmatter（`name` kebab-case 校验 + `description` 必填 +
  `whenToUse`/`metadata` 可选 + `disable-model-invocation`/`user-invocable` 反义/正向
  策略，非法取值 fail-closed 丢弃）。
- 加载：`get(candidate)` 按需重读文件、剥离 frontmatter、`content` trim（镜像官方
  filesystem provider 行为）；frontmatter 改名导致的选择陈旧返回 `undefined`，触发
  注册表内部失效重发现。
- 优先级语义：项目 `.dsh/skills`(100) / `.agents/skills`(200) > 自定义(300) > 用户
  级(400/500) > runtime(250) > **捆绑(600)**。因此用户执行过
  `openspec init --tools agents`（写入 `.agents/skills/openspec-*`）时，项目级技能
  覆盖捆绑版本（内容相同，无冲突）；什么都没装时捆绑版本兜底。
- 模型可见性：`dsh-tool-skill` 会把 12 个技能渲染进 `<system-reminder>` 目录 + `skill`
  工具，与其它技能完全一致，零额外前端工作。

### 2.2 工具通道（`ctx.tools`）

6 个 `openspec_*` 工具，全部通过 `defineTool` 注册，统一返回
`{ exitCode, stdout, stderr, json? }`（成功）或 `{ exitCode: null, error, hint? }`
（CLI 缺失/超时），并带默认 JSON render。

| 工具 | 封装命令 | 说明 |
|---|---|---|
| `openspec_context` | `--version` + `context --json` + `list --json` | 一次调用回答「这里能不能用 openspec」：CLI 版本、解析出的根（或无根原因）、活动变更 |
| `openspec_run` | 任意子命令 | 透传（new/show/instructions/schemas/doctor/store/view/update…），`change`/`store`/`schema`/`json` 独立字段追加 flag，stdout 是 JSON 时自动解析 |
| `openspec_status` | `status --change X --json` | 归档/实现前的工件完成度 |
| `openspec_list` | `list --json [--specs]` | 变更或规格列表 |
| `openspec_validate` | `validate [item] [--all] [--strict] --json` | 归档前一致性校验 |
| `openspec_init` | `init --tools … --no-animation [--force] [--profile P]` | 非交互初始化；默认 `--tools agents`（顺带装 `.agents/skills`，DSH 可直接发现）|

执行细节：

- **cwd 解析**：`exec.agent.session.header.cwd`（会话工作区）为基准；显式 `cwd` 参数
  绝对路径直接用、相对路径基于会话 cwd 解析。
- **取消与超时**：`exec.signal` 中止时 SIGTERM 子进程；`timeoutMs`（默认 60s）兜底。
- **环境**：`NO_COLOR=1` / `FORCE_COLOR=0` 保证输出可解析。
- **无根优雅降级**：`openspec context --json` 无根时退出码 1 但输出合法 JSON
  （`root: null` + `status[]` 诊断）——工具如实返回，模型据此建议 `openspec_init`。

### 2.3 配置（schemastery）

| 字段 | 默认 | 含义 |
|---|---|---|
| `cliPath` | `openspec` | CLI 可执行文件（经 PATH 解析）|
| `skillsDir` | 包内 `skills/` | 技能目录覆盖（相对路径按启动目录解析）|
| `skillsEnabled` | `true` | 是否注册技能 provider |
| `toolsEnabled` | `true` | 是否注册原生工具 |
| `skillRank` | `600` | 捆绑技能候选 rank |
| `timeoutMs` | `60000` | 每次 CLI 调用预算 |
| `initTools` | `agents` | `openspec_init` 的默认 `--tools` |

用户可在 profile 的 `cordis.patch.yml` 用 `- update: { id: openspec, config: … }` 覆盖。

## 3. 安装与使用

### 3.1 作为 bundle 一键安装（推荐）

```sh
# 需要 pnpm
dsh plugin --profile web add /path/to/plugins/dsh-openspec
dsh web     # 重启 web GUI（或按 profile 的 HMR 行为热载）
```

`dsh plugin` 会把声明了 `dsh.bundle.patch` 的包自动加入 `dsh.profile.bundles` 层。

### 3.2 作为普通插件手动挂载

```yaml
# <profile>/cordis.patch.yml
- insert:
    - id: openspec
      name: dsh-openspec
      config: {}
```

### 3.3 使用流程（agent 视角）

```
用户: 给登录页加个暗色模式
agent: openspec_context → 无根 → openspec_init（或建议用户执行）
       skill: openspec-propose → 生成 openspec/changes/add-dark-mode/{proposal,specs,design,tasks}.md
       （中间可 openspec_status / openspec_validate 检查进度）
       skill: openspec-apply-change → 按 tasks.md 实现
       skill: openspec-verify-change → openspec_validate --strict
       skill: openspec-archive-change → 归档并合并主规格
```

### 3.4 与 openspec 原生安装的关系

- `openspec init --tools agents`（或 codex）把技能装进 `.agents/skills`，DSH 的
  filesystem provider 本来就扫这个目录（rank 200）——**零代码路径依然可用**；
  本插件的捆绑 provider 是它的兜底与一键化。
- 两者同名技能按 rank 去重，模型目录里只会出现一个。

## 4. 测试策略

1. **单元测试**（`node --test test/core.test.mjs`，13 例，无 DSH 运行时）：
   frontmatter 解析、策略字段 fail-closed、12 技能发现与排序、body 加载与陈旧选择、
   ENOENT/超时/JSON 解析、cwd 解析、扁平技能、缺目录不完整观测。
2. **配置组合**：`dsh --profile headless --dump-config` 验证 bundle patch 行生效。
3. **端到端**：headless profile 跑真实会话，验证技能目录出现 12 个 `openspec-*`、
   6 个 `openspec_*` 工具、`openspec_context` 实际调用返回结构化结果
   （CLI 1.9.0、无根诊断）。

## 5. 已知限制与后续

- 捆绑技能正文逐字来自上游；若上游技能大改，需重新同步（`skills/` 目录
  标注了来源与同步方式）。
- provider 不做文件监听（静态捆绑）；自定义 `skillsDir` 的改动需重启。
- `openspec_run` 的参数是字符串数组，不适合 shell 元字符注入——这正是设计意图
  （`shell: false`，无注入面）。
- 后续可做：web 侧 skill 徽标/命令面板（`/opsx:propose` 风格用户命令）、
  store 支持的可视化、`openspec view` 仪表盘内嵌。
