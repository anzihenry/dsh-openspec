# OpenSpec 分析

> 分析对象：[Fission-AI/OpenSpec](https://github.com/Fission-AI/OpenSpec)（v1.9.0，MIT）。
> 本文是「为 DeepSeek Harness 集成 OpenSpec 能力」的前置调研；集成方案见
> [`dsh-openspec-design.md`](./dsh-openspec-design.md)。

## 1. 它是什么

OpenSpec 是一个 **AI 原生的规格驱动开发（Spec-Driven Development, SDD）框架**。
它把「先写规格、再写代码」的流程固化为一套可由 AI 编码助手直接执行的工件结构：

- 以普通 Markdown 书写规格（requirements + 可执行场景 WHEN/THEN），无特殊语法；
- 由一个 `openspec` CLI（npm 包 `@fission-ai/openspec`）管理生命周期；
- 由一组 SKILL.md 工作流技能（12 个）教会任意编码助手按步骤执行。

设计哲学：fluid 而非 rigid、迭代而非瀑布、适配存量项目（brownfield）而非只适配新项目。

## 2. 仓库结构（一个 openspec/ 目录）

在项目根初始化后生成：

```
openspec/
├── config.yaml            # 工作流 schema 选择、store 指针、其他配置
├── specs/                 # 主规格：<capability-path>/spec.md（能力规格，含
│                          #   ADDED/MODIFIED requirements + scenarios）
├── changes/               # 进行中的变更
│   ├── <change-name>/
│   │   ├── proposal.md    # 为什么做、做什么（delta）
│   │   ├── specs/         # 增量规格（delta），<capability-path>/spec.md
│   │   ├── design.md      # 怎么做
│   │   └── tasks.md       # 实现清单
│   └── archive/           # 已归档变更（归档时增量规格合并回 specs/）
├── initiatives/           # 长期倡议
├── work/                  # 工作视图
└── explorations/          # explore 模式的探索记录
```

核心思想：**变更（change）即增量（delta）**。实现完成后归档（archive），增量规格合并进
主规格，主规格始终反映「已实现的事实」。

## 3. 能力清单

### 3.1 CLI（`openspec`）

| 命令 | 用途 |
|---|---|
| `init` | 初始化 openspec/ 根，可为 40+ 种 AI 工具安装技能/命令 |
| `update` | 更新指令文件 |
| `list` / `show` / `view` | 列出/查看变更与规格（支持 `--json`） |
| `new change` | 创建变更脚手架（`--name`、`--schema`） |
| `status --change X --json` | 变更工件完成度状态 |
| `instructions` | 输出面向 AI 的工件/应用/归档指令 |
| `validate --json` | 校验变更与规格（一致性、任务完整性） |
| `archive` | 归档完成的变更并把 delta 合并进主规格 |
| `sync` | 把 delta 合并进主规格但不归档 |
| `context --json` | 解析当前 openspec 根与上下文（无根时返回 `no_openspec_root`） |
| `schemas` / `schema` | 工作流 schema 管理（默认 `spec-driven`，可自定义） |
| `store` | 独立 openspec 仓库（跨仓库共享规格，beta） |
| `doctor` | 报告规格/变更关系健康度 |
| `config profile` | 选择工作流 profile：`core`（默认）/ 自定义扩展 |

关键点：几乎所有命令都支持 `--json` 结构化输出，且「无根」场景是**优雅降级**
（`context --json` 退出码 1，但输出含 `root: null` + `status[]` 诊断），非常适合程序化调用。

### 3.2 工作流技能（12 个 SKILL.md）

| 技能 | 对应指令 | 用途 |
|---|---|---|
| `openspec-explore` | `/opsx:explore` | 无压力的思路伙伴：读代码、比较方案、澄清需求 |
| `openspec-propose` | `/opsx:propose` | 一步生成完整提案（proposal/specs/design/tasks）|
| `openspec-new-change` | `/opsx:new` | 创建变更脚手架（扩展工作流）|
| `openspec-continue-change` | `/opsx:continue` | 按依赖顺序生成下一个工件 |
| `openspec-ff-change` | `/opsx:ff` | 快进：一次生成全部规划工件 |
| `openspec-apply-change` | `/opsx:apply` | 按 tasks.md 实现代码 |
| `openspec-update-change` | `/opsx:update` | 修订规划工件并保持互相一致（不碰代码）|
| `openspec-sync-specs` | `/opsx:sync` | 把 delta 合并进主规格（不归档）|
| `openspec-verify-change` | `/opsx:verify` | 校验实现与工件一致（归档前）|
| `openspec-archive-change` | `/opsx:archive` | 归档 + 合并主规格 |
| `openspec-bulk-archive-change` | `/opsx:bulk-archive` | 批量归档 |
| `openspec-onboard` | `/opsx:onboard` | 引导式完整工作流演练 |

核心 profile 默认只含 propose / explore / apply / update / sync / archive；扩展命令
（new / continue / ff / verify / bulk-archive / onboard）通过 `openspec config profile`
启用后 `openspec update` 生效。

### 3.3 与 AI 工具的集成方式

OpenSpec 通过两种载体接入各编码助手：

1. **Skills**：向工具目录写入 `openspec-*/SKILL.md`（如 Claude Code 的
   `.claude/skills/`、Codex 与共享 `.agents` 的 `.agents/skills/`）；
2. **Commands**：写入工具专属命令文件（如 `.claude/commands/opsx/<id>.md`）。

技能正文指示助手用 bash 执行 `openspec <subcommand> --json` 并解析 JSON。

## 4. 与 DeepSeek Harness 的契合点

DSH 恰好具备 OpenSpec 集成所需的全部三类能力：

| OpenSpec 需要 | DSH 提供 | 契合度 |
|---|---|---|
| SKILL.md 技能目录 | `ctx.skills` 注册表 + `skill-filesystem` provider（自动扫描 `<project>/.dsh/skills`、`<project>/.agents/skills`、`~/.dsh/skills`）| 高：`.agents/skills` 与 Codex 路径一致，`openspec init --tools agents` 装出的技能可被 DSH 直接发现 |
| bash 执行 CLI 并解析 JSON | 现有 `bash` 工具 | 高：技能原文即「bash + `--json`」 |
| 结构化工具封装 | `ctx.tools` + `defineTool` | 高：可注册原生 `openspec_*` 工具返回解析后 JSON |
| 插件/配置层 | Cordis patch 层 + `dsh plugin` 管理 | 高：可做成一键安装的 bundle |

## 5. 集成路径选择

1. **零代码路径**：`openspec init --tools agents` 把技能装进 `.agents/skills`，
   DSH 的 filesystem provider（rank 200）自动发现——几乎零成本，但依赖用户手动执行
   openspec init，且没有工具封装。
2. **插件路径（本项目）**：Cordis bundle 插件 `dsh-openspec`：
   - 捆绑 12 个技能以 bundled 源注册（rank 600，项目/用户技能优先覆盖）；
   - 注册 6 个原生 `openspec_*` 工具（context / run / status / list / validate / init）；
   - 一条命令装入任意 profile。

详见 [`dsh-openspec-design.md`](./dsh-openspec-design.md)。
