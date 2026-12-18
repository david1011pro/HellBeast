# HellBeast reference

[Quick start](../README.md) · [简体中文](../README.zh-CN.md)

## Install and try the no-test demo

With Scoop on Windows, install the [project manifest](https://github.com/david1011pro/scoop-bucket).

```powershell
scoop install https://raw.githubusercontent.com/david1011pro/scoop-bucket/main/bucket/hellbeast.json
```

With Homebrew on macOS or Linux, install the [project formula](https://github.com/david1011pro/homebrew-tap).

```sh
brew install david1011pro/tap/hellbeast
```

Run `hellbeast demo`. One tiny fixture contains a duplicate calculation, an unused variable, a forwarding
wrapper and a dependency with no detected import. The demo asserts all four findings.
It installs no hooks. To inspect your own project, run
`hellbeast audit --repo /path/to/project`.

## Optional automatic reviews

Once the CLI is installed, choose your agent.

```sh
hellbeast install codex
hellbeast doctor codex
```

For Claude Code use `hellbeast install claude`. From source you can substitute
`node cli.js` for `hellbeast`. Keep that checkout in place if installed from source.
The installer backs up existing user settings, preserves other hooks and registers
three events. Review and trust the new hooks in your client and start a fresh session.
Use [Codex Hooks](https://developers.openai.com/codex/hooks/) or
[Claude Code hooks](https://code.claude.com/docs/en/hooks) for client-specific steps.
Doctor checks the configuration entries only. To remove them, run
`hellbeast uninstall codex` or `hellbeast uninstall claude` **before** removing the package.

- **UserPromptSubmit** captures a summary of already dirty files so a review can
  focus on the new turn. Work inside the target Git root or one of its subdirectories.
- **PreToolUse** checks explicit scope rules for Edit, Write and apply_patch.
- **Stop** requests at most one extra review pass for suspected issues. This can
  consume agent tokens. If there are no findings, the agent can finish immediately.

No background daemon or telemetry. Turn state under `~/.hellbeast/state` includes
file paths, symbol names, dependency names, hashes, and scope rules. It does not store
the prompt or full files. State is removed at Stop, with best-effort cleanup of
abandoned entries after 24 hours. Review feedback passes filenames, locations,
rule names and a size estimate to the connected agent.

## Review rules

HellBeast looks for parse errors, unreferenced identifiers, unused imports, identical
printed function bodies of at least 64 characters, simple pass-through functions
and new runtime dependencies without a static import or literal require. A turn
mentioning a changed function as `total()` can trigger a warning about companion
changes to existing functions. Dynamic loading, plugin entry points, global scripts,
shadowed variables, parallel edits and deliberate wrappers can change the interpretation.

For an explicit boundary, add a file named `.hellbeast.json` in the project root.

```json
{"only":["src","tests"],"protect":["src/auth.ts#verifyToken","src/billing"]}
```

Paths are literal and relative. Function rules compare named function text, including
methods with the same name. Ambiguous edits to guarded functions may be denied.
The guard does not intercept arbitrary shell commands. A later review may flag such
edits. This is a workflow aid, not a security boundary or a guarantee of correct intent.

Static results use `review`, `partial`, `no_findings` or `clean`. Check `skipped` and
`truncated` before relying on coverage. Limits include 100 changed paths, 350 context
files, 512 KiB per working file and about six million UTF-16 code units per scan.
`estimatedFlaggedTokens` counts overlapping source spans once and divides their
UTF-16 length by four. It cannot measure billed tokens or actual savings.

## Optional test-guided reduction

With an acceptance command, HellBeast searches for a smaller Git patch that still
passes. Use `hellbeast demo --reduce` to compare Git hunks with AST edits.

The archive bundles the TypeScript parser. The demo creates a temporary Git
repository, checks three quantities, compares two strategies and deletes its own
fixture. The input has four added lines inside one hunk.

```diff
 module.exports = function total(price, qty) {
-  return price;
+  const tracking = new Map();
+  tracking.set("last", price);
+  return price * qty;
 }
+function debugTotal(value) { return String(value); }
```

The hunk strategy retains all four additions. The AST strategy retains only
`return price * qty;`. This is a reproducible example, not a general savings estimate.

## Run on your own project

Use a trusted Git repository with at least one commit for patch reduction.
Pass the target root explicitly or run from the project root.

```sh
hellbeast inspect --repo /path/to/project
hellbeast reduce --repo /path/to/project --only src --keep src/metrics.ts -- node checks/acceptance.cjs
hellbeast reduce --repo /path/to/project --base HEAD~1 --confirm 2 --summary -- node --test
```

The executable and its arguments follow `--` and run directly, without a shell.
Use relative paths for project scripts. Exit 0 signals acceptance. Output from the
check is discarded. A command that always exits 0 cannot verify the requested behavior.

| Option | Effect |
| --- | --- |
| `--base REF` | Compare files on disk against a commit, default HEAD. Includes later commits and local edits. |
| `--only PATH` | Limit the search to files or subdirectories. Other edits stay in every candidate and in the full patch. |
| `--keep PATH` | Always preserve the specified path. Takes precedence over only. |
| `--strategy auto\|hunks` | Default auto uses AST where supported. Hunks forces Git granularity. |
| `--budget N` | At most 3–1000 command invocations, default 32, including baseline and confirmation runs. |
| `--confirm N` | Repeat final verification in fresh folders, default 1, maximum budget minus 2. |
| `--timeout MS` | Per-command timeout, default 30000, maximum 3600000. Excludes Git and copying. |
| `--copy-deps` | Copy root node_modules into each trial. Can be expensive. Links remain links. |
| `--summary` | Withhold patch content. Paths, locations and metrics remain visible. |

Repeat keep and only as needed. Use literal repository-relative paths with the same
case as Git. Inspect never runs the acceptance command. Pass it the same command
after `--` to include automatic script protection in its analysis.

## Connect an agent

Hooks do not require MCP. For on-demand static review only, start
`hellbeast mcp --repo /path/to/project` and call `audit_patch` with `{}`.
With a check configured, two more tools become available.

Example MCP stdio configuration for the installed CLI. Replace the project path
and the check script with your own. The server takes its command from startup
arguments. Tool calls cannot replace it or select another repository.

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

1. Call `inspect_patch` with `{}` to list AST edits, Git fallback reasons and pinned files.
2. Call `minimize_patch` with e.g. `{"keep":["src/audit.ts"],"budget":20,"summary":true}`.
   Both tools accept extra protected paths. The server caps the budget.
3. Review omitted edits against the task. Preserve user work and requirements outside
   the check, including accessibility, observability and error handling. To get a
   full proposal, run without summary. Each call takes a new snapshot.

**The patch applies to the reported base commit.** Use a separate clean checkout of
that commit for review. Applying it over the current workspace can duplicate edits.
The original tree and candidateTree IDs identify content in temporary object storage.
They need not exist in your Git database after return.

## Interpret the report

| Status | Meaning |
| --- | --- |
| clean | Working files match the selected commit. |
| inspected | Analysis only. No acceptance command ran. |
| unchanged | No smaller passing subset was accepted within the search limits. |
| reduced | At least one unit was omitted. Review the proposed patch. |
| check_does_not_require_optional_changes | Only protected edits were needed. Check coverage before discarding anything. |
| original_failed | The full snapshot failed. Check dependencies and the supplied command. |
| unstable | Final verification failed. No patch is returned. |
| error | Invalid configuration, timeout, changed workspace or another execution failure. |

CLI exit codes are 0 for a report, 1 for failed baseline or final verification and
2 for tool errors. `original` and `proposed` count added and deleted text lines,
binary patches and changed-line bytes including diff markers, excluding line endings.
AST locations use one-based line and column in the old or new source. Unit counts
can include pinned edits.

## Design and boundaries

- A temporary index and object directory capture the working files, including
  non-ignored untracked files. Staged and unstaged edits are considered together
  as they appear on disk. A staged-only intermediate version is not tested.
- The TypeScript compiler API aligns sibling lists and traverses matched nodes in
  JS, JSX, TS, TSX, MJS, CJS, MTS and CTS. Source slices preserve unchanged text.
  New top-level declarations are separate units. An entirely new function stays
  together. Matched functions can be split inside their bodies.
- Parse errors, large sources above 512 Ki UTF-16 code units and unsupported
  files use Git hunks or whole-file changes. Syntax checks do not replace type
  checking. Put the compiler and behavioral checks in your verification script.
- The search removes groups, then individual units. It skips malformed AST candidates,
  caches check outcomes within one search and rejects increases in changed line
  count or, on ties, changed text bytes. A smaller unit count breaks remaining ties.
  This greedy algorithm does not guarantee a global minimum.
- The full snapshot must pass. The final candidate runs again without the cache.
  The emitted patch must recreate the verified Git tree. A fresh snapshot detects
  concurrent edits before returning the proposal.
- Common tests, fixtures, CI configuration, package manifests and some lockfiles
  are pinned automatically. Review the actual list with inspect and protect custom
  checks explicitly. Use a full checkout, UTF-8 text and Git on PATH. Changed
  symlinks, submodules, unresolved conflicts and sparse checkouts are unsupported.
  Each Git command has a 32 MiB output limit.

## Trust boundary

Run only trusted repositories, filters and commands. Temporary directories isolate
ordinary file edits. They do **not** sandbox host access, links, network calls or
inherited environment variables. Checks should be deterministic and side-effect free.
Keep credentials out of the diff. The full response can include untracked files
and binary patches. Use server-side `--summary` to suppress the patch for every call.

Trials exclude .git and ignored files by default. For large dependencies or special
build steps, use a protected wrapper script. Set HELLBEAST_TMP to an existing
writable directory outside the target repository if necessary.

## Development

Run `npm run check` for formatting and tests, `npm run demo` for the controlled
comparison and `npm pack` to build the local archive. The included CI matrix
targets Linux, Windows and macOS with Node.js 22 and 24.
