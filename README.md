<p align="center">
  <img src="https://raw.githubusercontent.com/david1011pro/HellBeast/main/docs/banner.svg" width="100%" alt="HellBeast — Local code review for AI agents">
</p>

<p align="center">
  <a href="https://github.com/david1011pro/HellBeast/actions/workflows/ci.yml"><img alt="Continuous integration" src="https://github.com/david1011pro/HellBeast/actions/workflows/ci.yml/badge.svg"></a>
  <a href="https://github.com/david1011pro/HellBeast/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/david1011pro/HellBeast?color=ed5939&amp;label=release"></a>
  <img alt="Node.js 22 or newer" src="https://img.shields.io/badge/Node.js-22%2B-26745c">
  <img alt="JS, TS, JSX and TSX" src="https://img.shields.io/badge/JS%20%2F%20TS-JSX%20%2F%20TSX-4664aa">
</p>

<p align="center">
  <strong>Catch the extra code your agent wrote while fixing one thing.</strong><br>
  Works with Codex and Claude Code. Runs locally, even in a repo with zero tests.
</p>

<p align="center">
  <a href="#install">Install</a> · <a href="#automatic-review">Automatic review</a> · <a href="https://github.com/david1011pro/HellBeast/blob/main/docs/guide.md">CLI &amp; MCP guide</a> · <a href="https://github.com/david1011pro/HellBeast/blob/main/README.zh-CN.md">简体中文</a>
</p>

## Install

**Windows** · [Scoop](https://github.com/david1011pro/scoop-bucket)

```powershell
scoop install https://raw.githubusercontent.com/david1011pro/scoop-bucket/main/bucket/hellbeast.json
```

**macOS and Linux** · [Homebrew](https://github.com/david1011pro/homebrew-tap)

```sh
brew install david1011pro/tap/hellbeast
```

Choose one command with your package manager already installed. Both packages bring in Node.js and Git. No npm command or account required.

Run `hellbeast demo` to try the example below, then `hellbeast audit` inside a Git project to review your own changes. Both commands leave your agent settings alone.

## One price fix. Four things worth checking.

You asked for a quantity discount. Your agent added a second copy of the calculation, a debug variable, a helper and a package. Here's what HellBeast flags in the [runnable example](https://github.com/david1011pro/HellBeast/blob/main/demo.js).

| Where | Finding | Review question |
| --- | --- | --- |
| `price.ts:2` | `duplicate-function` | Why does `copy` repeat the body of `total`? |
| `price.ts:3` | `unreferenced-binding` | Who reads `debugLabel`? |
| `price.ts:4` | `forwarding-wrapper` | Does `compute(a, b)` need its own API? |
| `package.json` | `dependency-without-import` | Where is `left-pad` used? |

**You decide what stays.** HellBeast leaves the working files alone. A wrapper can be an intentional API, and a dependency can load dynamically.

<details>
<summary>Alternative installation from the GitHub release with npm</summary>

With **Node.js 22+ and Git**, run this self-contained example. It creates a temporary repository and installs no hooks.

```sh
npx --yes https://github.com/david1011pro/HellBeast/releases/download/v0.3.0/hellbeast-0.3.0.tgz demo
```

To review a real diff, install the CLI and run it inside a Git project.

```sh
npm install -g https://github.com/david1011pro/HellBeast/releases/download/v0.3.0/hellbeast-0.3.0.tgz
hellbeast audit
```

</details>

The audit returns JSON. It uses the TypeScript parser and local Git data. No model key, telemetry or background service.

## Automatic review

Choose the client you use. Each installation backs up your user settings and preserves other hooks.

| Client | Install | Check registration | Remove hooks |
| --- | --- | --- | --- |
| Codex | `hellbeast install codex` | `hellbeast doctor codex` | `hellbeast uninstall codex` |
| Claude Code | `hellbeast install claude` | `hellbeast doctor claude` | `hellbeast uninstall claude` |

Review the hooks in your client and start a fresh session in your Git project. Remove hooks before uninstalling the CLI.

1. **At the prompt**, HellBeast records a summary of existing edits.
2. **Before an edit**, it checks any path and function rules you set.
3. **Before the agent finishes**, it can request one extra review of new findings. That pass can use agent tokens.

<details>
<summary><strong>Protect a function or directory</strong></summary>

Create `.hellbeast.json` in the project root.

```json
{
  "only": ["src", "tests"],
  "protect": ["src/auth.ts#verifyToken", "src/billing"]
}
```

The guard checks supported Edit, Write and apply_patch calls. Shell commands can bypass it. See [scope and privacy](https://github.com/david1011pro/HellBeast/blob/main/docs/guide.md#review-rules) for the limits.

</details>

## Got tests? Try a smaller patch.

```sh
hellbeast demo --reduce
hellbeast reduce --only src -- node --test
```

In the second demo, the fix and three extra lines share one Git hunk. The AST search tests smaller combinations and keeps only the calculation.

```diff
 module.exports = function total(price, qty) {
-  return price;
+  return price * qty;
 }
```

The proposal targets the base commit. Review it in a clean checkout. Passing your check only covers the behavior it exercises. Run checks in trusted projects because temporary folders do not sandbox commands.

## Use it from another agent

Run `hellbeast mcp` to expose `audit_patch` over standard input and output. Supply a check with `hellbeast mcp -- node --test` for `inspect_patch` and `minimize_patch` too.

[Read the full guide](https://github.com/david1011pro/HellBeast/blob/main/docs/guide.md) · [See the implementation](https://github.com/david1011pro/HellBeast/blob/main/audit.js) · [Report a false positive](https://github.com/david1011pro/HellBeast/issues/new?template=false-positive.yml)

---

**Did HellBeast catch an edit you would have missed?** A star on [GitHub](https://github.com/david1011pro/HellBeast) helps other developers find it.
