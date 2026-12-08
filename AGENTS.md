# 工程约定

更新日期：2026-12-09。

遵循 [StuHelper 根仓工程约定](https://github.com/StuHelper/stuhelper/blob/develop/AGENTS.md)。本仓库提供各仓共用的检查器 CLI（`@stuhelper/engineering-tools`）、GitHub Actions 工作流和 Lefthook 预设，具体业务配置留在调用方仓库。

## 规则与范围

- 检查与编排脚本使用 Node.js ESM。检查器默认只读，发现问题返回非零退出码；直接运行的脚本须带 shebang 并在 Git 中标记可执行权限。
- 语法解析、AST 遍历、Markdown 和 YAML 处理直接使用成熟开源库，不在检查器中自行编写词法或语法解析器。
- 文档检查器（`src/docs/check-docs.mjs`）检查单段 350 个可见字符上限、统一业务术语、Frontmatter 元数据、已归档仓库分支死链、场景与 ADR 编号唯一性，以及 `mkdocs.yml` 导航。
- 多语言检查器（`src/i18n/`）检查八种语言词典与阿拉伯语 RTL 配置，拦截 Web/Admin（`.vue`、`.ts`）和微信小程序（`.wxml`、`.ts`）中的未翻译硬编码文本。
- 公开仓库使用 GitHub 托管 `ubuntu-26.04`，私有仓库使用 `stuhelper-arc` runner 组；修改共享工作流时保持原有的作业名和只读权限。

## 本地验证

- 修改检查规则或报错路径时同步补充单测，运行 `make setup && make check` 验证仓库检查、单测和文档。
- 修改打包入口或发布文件清单时运行 `make build` 核对打包内容。
