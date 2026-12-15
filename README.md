# StuHelper 工程工具

更新日期：2026-12-15。

供 StuHelper 各仓库复用的本地检查器、GitHub Actions 和 Lefthook 预设。模块清单、业务术语和部署配置由各自仓库维护。

## 版本与引用

工具包通过带注释的 Git 标签发布，标签号与 `package.json` 的 `version` 一致。各业务仓库的实际引用见各自的锁文件和工作流。[工具包发行页](https://github.com/StuHelper/stuhelper-tooling/releases) · [工具链版本清单](https://github.com/StuHelper/stuhelper/blob/develop/architecture/toolchains.yaml)

使用方按固定 Git tag 安装 `@stuhelper/engineering-tools`，并为复用的 Actions 与工作流指定明确的版本 tag。升级时同步更新依赖声明、锁文件与工作流引用。

## 本地检查

使用方运行 `pnpm exec stuhelper-check <命令>`。Node.js 和 pnpm 版本由使用方仓库声明，`workflows` 另需在 `PATH` 中安装 `actionlint` 1.7.12。

| 命令 | 检查范围 |
| --- | --- |
| `repository` | 跟踪文件和未忽略新文件的 JSON/YAML 语法、受限路径、私钥头与脚本可执行权限 |
| `contracts` | 生成文件头标记、`contracts/*.source.json` 的来源提交、版本与摘要，以及手动修改生成文件拦截 |
| `docs [--glossary FILE]` | Markdown 格式、可选的 YAML 元数据、场景与 ADR 编号、导航、相对链接与锚点、归档仓链接和业务术语 |
| `i18n` | 八语词典、RTL、默认时区、重复键、缺键与多键、插值、复数分支及 `.vue`、`.ts`、`.wxml` 的硬编码界面文案 |
| `locale-policy [--write]` | 比对 YAML 与运行时 JSON 快照；传入 `--write` 从 YAML 生成 JSON |
| `staged [--eslint] [--glossary FILE]` | 检查暂存文件的内容、语法、Git 权限、文档、界面文案和生成文件头。加 `--eslint` 检查暂存的前端代码 |
| `standards --gates=LIST` | 逗号分隔的检查项。检查 SDK 使用方的契约目录和 SDK 核心代码对宿主环境的直接引用 |
| `workflows` | 调用 `actionlint` 验证 GitHub 工作流语法 |

检查默认只读，失败返回非零退出码。在 GitHub Actions 中会输出对应的文件和行号注解。文件安全检查同时覆盖符号链接。

`staged` 从 Git 索引读取新增、复制、修改、重命名或类型变更的文件以及必要配置。未暂存的修改留在工作区。CI 运行全量检查，覆盖删除文件后的反向引用、跨文档锚点、站点导航、跨语言键集合和契约摘要。

`docs` 校验 `updated` 的日期格式和有效性，允许 `TEMPLATE.md` 使用 `YYYY-MM-DD` 占位符，浅克隆即可运行。`i18n` 允许不同语言使用相同译文，无需登记。若保留 `same_text_exceptions`，该字段也须在 `locale-policy.yaml` 和 `locale-policy.json` 中保持一致。

`sdk-domains` 禁止使用方维护本地 `contracts/` 目录。`sdk-internal` 调用 SDK 仓库安装的 ESLint，检查核心代码直接引用 `window`、`document` 和 `wx` 的情况，平台适配代码放在 `src/transport/`。

`go-pgxpool`、`go-sqlc`、`go-outbox`、`go-etag`、`fe-query` 和原有 `--require-*` 参数保留供现有 Makefile 调用。各仓通过 golangci-lint v2、go vet、sqlc、PostgreSQL 行为测试和 ESLint 执行相应检查。

前端仓库可用 `presets/lefthook-frontend.yml` 启用 `staged --eslint`，并通过 `@stuhelper/engineering-tools/presets/frontend-eslint` 检查 Vue 组件可访问名称、键盘操作、多语言文案及 JSON 重复键。

本仓库使用 Node.js 24.22.1 和 pnpm 10.33.4。安装 `actionlint` 后运行：

```bash
make setup
make check
```

`make check` 依次运行仓库检查、单测、文档和工作流检查。`make build` 检查脚本语法与 `pnpm pack` 发布文件白名单。`make hooks` 安装 Lefthook 提交前检查。

## CI 复用

公开 Linux 仓库使用 `node-checks.yml` 或 `go-checks.yml`，运行在 GitHub 托管的 `ubuntu-26.04` 上。私有仓库使用对应的 `-private.yml`，由 `stuhelper-arc` runner 组执行。Go 检查固定设置 `GOWORK=off`。

`actions/setup` 按调用方仓库声明安装 Node.js、pnpm 和可选的 Go，下载 `actionlint` 时校验归档摘要，并在作业摘要记录工具版本与耗时。声明了 pnpm 归档摘要时会校验 npm SHA-512；仅声明版本号时直接复用环境内匹配的 pnpm。

公开托管作业可恢复 pnpm store、Go 模块和编译缓存；私有自建作业在站点设置 `STUHELPER_CACHE_READY=true` 后启用缓存。`develop` 和 `main` 分支的 push 或手动运行成功后写入缓存，PR 仅读取缓存。

托管前端作业可用 `actions/frontend-cache` 缓存 Vite 和 TypeScript 增量构建产物，安装依赖后通过 `actions/chromium` 安装锁文件对应版本的 Chromium 及系统依赖库。

### PostgreSQL 与私有模块

`actions/setup` 在传入 `postgres: 'true'` 时，复用或从官方签名源安装 `postgresql-18` 与 `postgresql-client-18`，并导出 `STUHELPER_TEST_PG_BIN` 供测试脚本使用。

私有 Go 工作流支持传入 `modules-read-token`，通过临时 Git 配置拉取私有模块依赖，并在作业结束时清理临时配置。

## 应用发行

### GitHub 发行附件

调用方按仓库可见性选择 `release.yml` 或 `release-private.yml`。打包前会核验 `backend` 可执行文件、Web 与 Admin 的非空入口页以及校园同步工具的唯一版本记录。

构建作业以只读权限生成制品并上传为保留 1 天的 Actions artifact，记录 artifact ID、SHA-256 与文件清单。发布作业按 ID 下载制品，上传至 GitHub Release 草稿，重新下载校验全部字节一致后再公开。

在 tag 注释中单独写一行 `Release-Assets: actions-only` 时，制品仅通过 Actions artifact 交付，跳过 GitHub Release 上传。此模式下 Admin 制品按 `/admin/` 路径构建并核对静态资源引用。

同一提交与工具链重复构建会按固定文件顺序、权限和提交时间产出一致的归档文件。重试发布时会校验同名附件字节，不一致则中止发布。

### OCI 镜像

`image.yml` 在托管 runner 上使用 Buildx 容器驱动；`image-private.yml` 在 `stuhelper-arc` 上使用 `BUILDKIT_HOST` 提供的远程 BuildKit，按版本 tag 推送至 GHCR。

镜像作业核对带注释的 tag 是否位于 `main` 分支历史中，构建 `linux/amd64` 镜像并附带来源证明与 SBOM。远端已存在同名 tag 时直接中止。作业使用隔离的 Registry 认证目录并在结束时清理。
