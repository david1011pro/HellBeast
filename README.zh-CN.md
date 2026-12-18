![HellBeast](docs/banner.svg)

# HellBeast · 在 AI 交付前检查多余的代码

[English](README.md)

HellBeast 可以在 Codex 或 Claude Code 完成任务前自动检查 JavaScript 和 TypeScript 代码改动。即使项目没有测试，也能在本地发现重复函数、未使用的声明、简单的转发函数和未找到导入记录的新增依赖。工具不会自动删除代码。

## 一条命令安装

Windows 用户使用 [Scoop](https://github.com/david1011pro/scoop-bucket)。

```powershell
scoop install https://raw.githubusercontent.com/david1011pro/scoop-bucket/main/bucket/hellbeast.json
```

macOS 和 Linux 用户使用 [Homebrew](https://github.com/david1011pro/homebrew-tap)。

```sh
brew install david1011pro/tap/hellbeast
```

请先安装对应的包管理器。上述两种方式都会安装 Node.js 和 Git，无需运行 npm 命令。运行 `hellbeast demo` 体验四种检查，再到 Git 项目目录中运行 `hellbeast audit` 查看自己的改动。通过 MCP 调用 `audit_patch` 也不需要提供测试命令。

使用发布包时，选择需要的客户端。

```sh
hellbeast install codex
hellbeast doctor codex
```

Claude Code 用户可将 codex 改为 claude。在客户端审核并信任新增的钩子，再开启新会话。安装器会备份已有设置。卸载软件包前先运行 `hellbeast uninstall codex`。

工具在提交提示时记录修改摘要，结束前最多请求一次额外复查，可能增加模型用量。静态分析会出现误报，标记的代码量按字符数估算，不能代表实际费用。可在项目根目录的 `.hellbeast.json` 中设置 `{"protect":["src/auth.ts#verifyToken"]}` 来保护指定函数。此规则无法拦截任意终端命令。

## 有测试时缩小补丁

运行以下命令，比较两种缩小补丁的策略。

```sh
hellbeast demo --reduce
```

演示会在临时仓库中修改计价函数。同一个 Git 差异块中包含四行新增代码，其中只有一行修正了数量计算。按差异块搜索时，四行都会保留。使用抽象语法树（AST）搜索时，最终只保留 `return price * qty;`。这是一个特定示例，实际效果取决于项目和测试覆盖范围。

## 在项目中使用

```sh
node cli.js inspect --repo /path/to/project
node cli.js reduce --repo /path/to/project --only src --keep src/audit.ts -- node checks/acceptance.cjs
```

- `inspect` 列出变更单元、受保护的文件和回退原因，不运行验收命令。
- `reduce` 在临时目录中验证候选版本。命令退出码为 0 表示通过。
- `--base HEAD~1` 以当前提交的父提交为基准，默认使用 HEAD。
- `--keep` 保护文件或目录，`--only` 限制搜索范围。两者都可重复使用。
- `--budget` 限制验证次数，`--confirm` 设置最终复验次数。
- `--copy-deps` 为每次验证复制项目根目录的 node_modules。大型项目可能较慢。
- `--summary` 仅返回摘要和变更位置，不返回补丁内容。

## MCP 接入

```json
{
  "mcpServers": {
    "hellbeast": {
      "command": "hellbeast",
      "args": ["mcp", "--repo", "/path/to/project",
               "--keep", "checks", "--", "node", "checks/acceptance.cjs"]
    }
  }
}
```

按实际路径修改配置。智能体可先调用 `inspect_patch`，再调用 `minimize_patch`。启动时指定的仓库和验收命令不能通过工具参数更改。

## 技术方案与局限

工具通过 TypeScript 编译器 API 对齐新旧语法树中的语句、类成员和表达式，支持 JavaScript、TypeScript、JSX 和 TSX。解析失败时会回退到 Git 差异块或整文件处理。搜索先尝试移除成组的修改，再尝试单个修改。最后重新运行验收命令，并核对补丁生成的 Git 树。

搜索结果不保证全局最小。测试通过也不能证明被移除的代码没有价值。请人工检查权限、日志、性能和用户已有的修改。返回的补丁基于报告中的基准提交，不要直接叠加到当前工作区。

仅在可信仓库中运行可信命令。临时目录不能隔离网络、环境变量和主机文件系统。完整补丁可能包含未跟踪文件中的敏感内容。
