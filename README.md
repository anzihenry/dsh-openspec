# dsh-sdd-openspec

让 DeepSeek Harness（dsh）用上 [OpenSpec](https://github.com/Fission-AI/OpenSpec)
（规格驱动开发 / SDD）能力的插件项目。

## 内容

```
docs/
├── openspec-analysis.md      # OpenSpec 开源工具分析（CLI/技能/集成点）
└── dsh-openspec-design.md    # 插件架构与设计决策
plugins/
└── dsh-openspec/             # 插件本体（Cordis bundle）
    ├── lib/index.js          # 插件入口：skill provider + 6 个原生工具
    ├── lib/core.js           # 纯逻辑（无 dsh 依赖，可单测）
    ├── skills/               # 捆绑的上游 12 个 OpenSpec 工作流技能
    ├── cordis.patch.yml      # bundle patch（一键挂载）
    └── test/core.test.mjs    # 13 例单元测试
```

## 快速开始

```sh
# 1) 安装到你的 profile（web / headless / 自定义；需要 pnpm）
dsh plugin --profile web add "$PWD/plugins/dsh-openspec"

# 2) 重启 GUI 或运行 headless 会话
dsh web
```

装好后，agent 的技能目录会出现 12 个 `openspec-*` 技能，工具列表出现 6 个
`openspec_*` 工具。典型流程：

```
用户: 给登录页加个暗色模式
agent: openspec_context  → 无根 → openspec_init
       skill: openspec-propose   → 生成 openspec/changes/add-dark-mode/…
       skill: openspec-apply-change → 按 tasks.md 实现
       skill: openspec-verify-change → openspec_validate
       skill: openspec-archive-change → 归档并合并主规格
```

## 验证结果（本仓库实测）

- 单元测试 13/13 通过（`cd plugins/dsh-openspec && npm test`）。
- 端到端：独立 headless profile 装入插件后，真实会话确认技能目录出现 12 个
  `openspec-*`、6 个 `openspec_*` 工具，`openspec_context` 实际调用返回
  CLI 1.9.0 可用、工作区无根诊断（`no_openspec_root`）的结构化结果。

## 开发环境说明

- 本仓库根目录的 `node_modules` 是一个指向 dsh 安装目录依赖的符号链接
  （仅本地开发用，已被 `.gitignore` 忽略），使 `lib/core.js` 的单元测试能解析
  `yaml` 且无需网络安装依赖。
- 单元测试只覆盖 `lib/core.js`（无 dsh 运行时）；插件入口的验证走 headless
  profile 端到端。
- 仓库内留有一个 `~/.dsh/profiles/headless` 测试 profile（bundle 列表
  `dsh-base` + `dsh-headless` + `dsh-openspec`），可随时重复端到端验证；
  删掉该目录即可移除。

## 文档

- [OpenSpec 分析](docs/openspec-analysis.md)
- [插件设计](docs/dsh-openspec-design.md)

## CI 与发布

GitHub Actions 配置在 [`.github/workflows/`](.github/workflows/)：

- **质量门禁（`ci.yml`）**：push/PR 触发——单元测试（`npm test`）、
  质量脚本（`node scripts/check-quality.mjs`：捆绑技能完整性/frontmatter 校验、
  cordis.patch.yml 与 package.json 结构、GitHub 模板、源码语法）、
  `npm pack --dry-run` 打包清单核对。
- **自动发布（`release.yml`）**：推送 `v*` tag 触发（推荐），或手动
  `workflow_dispatch` 输入版本号触发。流程：tag 与 `package.json` 版本一致性校验
  → 测试与质量门禁 → `npm pack` 核对 → **npm Trusted Publishing（OIDC）发布**
  （`npm publish --provenance`，无 token、无 OTP，自动生成 SLSA provenance，
  要求 npm 包页面已配置 Trusted Publisher：owner `anzihenry` / repo `dsh-openspec`
  / workflow `release.yml`）→ 创建 GitHub Release。

```sh
# 发布一个新版本（以 patch 为例）
cd plugins/dsh-openspec
npm version patch          # bump 到 0.1.1 并打 tag（需本地已提交、工作区干净）
git push && git push --tags
```

## License

- 插件本体（`plugins/dsh-openspec` 除 `skills/` 外）：MIT，见 [LICENSE](LICENSE)。
- 捆绑的 OpenSpec 技能（`plugins/dsh-openspec/skills/`）：版权归
  OpenSpec Contributors（MIT），来源与许可证全文见 [NOTICE](NOTICE)。
