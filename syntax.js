import ts from 'typescript'

export const supported = (path) => /\.(?:[cm]?[jt]s|[jt]sx)$/i.test(path)

function parse(path, text) {
  return ts.createSourceFile(path, text, ts.ScriptTarget.Latest, false)
}

export function valid(path, text) {
  return parse(path, text).parseDiagnostics.length === 0
}

// Align sibling lists by stable identities. Exact matches win ties so, for
// example, inserting a log before an existing call doesn't replace that call.
function key(node, source) {
  const name =
    node.name ??
    node.declarationList?.declarations[0]?.name ??
    node.moduleSpecifier ??
    (ts.isExpressionStatement(node) && ts.isCallExpression(node.expression)
      ? node.expression.expression
      : undefined)
  return node.kind + ':' + (name?.getText(source) ?? '')
}

function align(left, right, before, after) {
  const m = left.length,
    n = right.length
  if (!m || !n) return [...left.map((a) => [a, null]), ...right.map((b) => [null, b])]
  if (m * n > 250000) return null
  const keysA = left.map((a) => key(a, before)),
    keysB = right.map((b) => key(b, after))
  const textA = left.map((a) => a.getText(before)),
    textB = right.map((b) => b.getText(after))
  const score = (i, j) => (textA[i] === textB[j] ? 4 : keysA[i] === keysB[j] ? 1 : 0)
  const table = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1))
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      table[i][j] = Math.max(table[i + 1][j], table[i][j + 1], score(i, j) + table[i + 1][j + 1])
    }
  }
  const pairs = []
  let i = 0,
    j = 0
  while (i < m || j < n) {
    if (i < m && j < n && score(i, j) && table[i][j] === score(i, j) + table[i + 1][j + 1]) {
      pairs.push([left[i++], right[j++]])
    } else if (j === n || (i < m && table[i + 1][j] >= table[i][j + 1])) {
      pairs.push([left[i++], null])
    } else pairs.push([null, right[j++]])
  }
  return pairs
}

function siblings(node) {
  if (ts.isBlock(node) || ts.isSourceFile(node) || ts.isModuleBlock(node)) return node.statements
  if (ts.isClassLike(node) || ts.isInterfaceDeclaration(node)) return node.members
}

function kind(node) {
  if (ts.isVariableStatement(node)) return 'VariableStatement'
  if (ts.isNumericLiteral(node)) return 'NumericLiteral'
  return ts.SyntaxKind[node.kind]
}

// An edit always stores both sides. No printer or formatter rewrites the rest
// of the file. Child edits are accepted only when the parent shell is identical.
export function plan(path, oldText, newText) {
  if (Math.max(oldText.length, newText.length) > 512 * 1024) return { fallback: 'size_limit' }
  const before = parse(path, oldText),
    after = parse(path, newText)
  if (before.parseDiagnostics.length || after.parseDiagnostics.length) return { fallback: 'parse_error' }
  const old = (node) => oldText.slice(node.pos, node.end)
  const next = (node) => newText.slice(node.pos, node.end)
  function edit(a, b, offset) {
    const node = b ?? a
    const location = (b ? after : before).getLineAndCharacterOfPosition(
      node.getStart(b ? after : before),
    )
    return {
      start: a?.pos ?? offset,
      end: a?.end ?? offset,
      text: b ? next(b) : '',
      kind: kind(node),
      action: !a ? 'add' : !b ? 'delete' : 'replace',
      location: (b ? 'new' : 'old') + ':' + (location.line + 1) + ':' + (location.character + 1),
    }
  }
  function visit(a, b) {
    if (old(a) === next(b)) return []
    const whole = () => [edit(a, b)]
    if (a.kind !== b.kind) return whole()
    const l = siblings(a),
      r = siblings(b)
    if (l && r) {
      const pairs = align(l, r, before, after)
      if (!pairs) return whole()
      if (oldText.slice(a.pos, l.pos) !== newText.slice(b.pos, r.pos)) return whole()
      const edits = []
      let pos = l.pos
      for (const [x, y] of pairs) {
        if (x && y) edits.push(...visit(x, y))
        else edits.push(edit(x, y, pos))
        if (x) pos = x.end
      }
      const suffix = newText.slice(r.end, b.end)
      if (oldText.slice(l.end, a.end) !== suffix) {
        if (!ts.isSourceFile(a)) return whole()
        // Link trailing newline/comments to the last change when possible.
        const last = edits.at(-1)
        if (last && last.end === l.end) {
          last.end = a.end
          last.text += suffix
        } else
          edits.push({
            start: l.end,
            end: a.end,
            text: suffix,
            kind: 'Trivia',
            action: 'replace',
            location: 'eof',
          })
      }
      return edits
    }
    const left = [],
      right = []
    ts.forEachChild(a, (child) => {
      left.push(child)
    })
    ts.forEachChild(b, (child) => {
      right.push(child)
    })
    if (!left.length || left.length !== right.length) return whole()
    let x = a.pos,
      y = b.pos
    const changes = []
    for (let i = 0; i < left.length; i++) {
      const u = left[i],
        v = right[i]
      if (oldText.slice(x, u.pos) !== newText.slice(y, v.pos)) return whole()
      if (old(u) !== next(v)) changes.push([u, v])
      x = u.end
      y = v.end
    }
    if (oldText.slice(x, a.end) !== newText.slice(y, b.end)) return whole()
    // Keep a simple replacement together unless we can separate independent edits.
    const sub = changes.flatMap(([u, v]) => visit(u, v))
    return sub.length === 1 && sub[0].action === 'replace' && ts.isStatement(a) ? whole() : sub
  }
  const edits = visit(before, after)
  if (!edits.length || rebuild(oldText, edits) !== newText) return { fallback: 'roundtrip' }
  return { edits }
}

export function rebuild(original, edits) {
  let text = '',
    offset = 0
  for (const e of edits) {
    if (e.start < offset) throw Error('overlapping_edits')
    text += original.slice(offset, e.start) + e.text
    offset = e.end
  }
  return text + original.slice(offset)
}
