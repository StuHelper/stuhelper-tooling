# 工程约定

更新日期：2026-12-09。

遵循 [StuHelper 根仓工程约定](https://github.com/StuHelper/stuhelper/blob/develop/AGENTS.md)。本仓库维护跨仓复用的检查器 CLI（`@stuhelper/engineering-tools`）、共享 GitHub Actions 与 Lefthook 预设，业务配置由各调用方仓库提供。

## 专属边界与约束

- 编排与检查脚本使用 Node.js ESM；检查器默认只读，失败时返回非零退出码；直接执行的脚本须包含 shebang 并在 Git 索引中标记可执行位。
- 语法解析、AST 遍历、Markdown 校验与 YAML 处理优先复用成熟标准库，不在检查器中手写复杂词法或语法解析器。
- 文档检查器（`src/docs/check-docs.mjs`）执行单段 350 可见字符上限、术语表校验、Frontmatter 元数据、场景/ADR 编号唯一性与 `mkdocs.yml` 导航一致性检查。
- 国际化检查规则（`src/i18n/`）要求覆盖八种语言和阿拉伯语 RTL，Web/Admin（`.vue`/`.ts`）与微信小程序（`.wxml`/`.ts`）均遵循裸文本零容忍原则。
- 维护共享工作流时保持公开仓库（GitHub 托管 `ubuntu-26.04`）与私有仓库（`stuhelper-arc`）的 runner 隔离，保留调用方依赖的作业名与只读权限边界。

## 本地验证

- 修改检查器规则或失败路径时同步补充回归测试，执行 `make setup && make check` 验证仓库检查、单测、文档和工作流。
- 调整打包入口或发布文件清单时运行 `make build` 核对工具包内容。
