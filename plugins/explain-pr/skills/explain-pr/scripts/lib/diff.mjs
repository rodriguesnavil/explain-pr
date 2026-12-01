// Parse a unified diff (git diff / gh pr diff output) into files and hunks.
// Each line keeps its old and new line numbers so notes can be pinned to it.

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/

// Parse "diff --git a/X b/Y" reliably even when X contains " b/".
// For non-renames X == Y, so we find the unique split where both halves are equal.
// Falls back to the first " b/" split when no equal-halves split exists (renames).
function parseDiffGitPaths(line) {
  const content = line.slice('diff --git '.length) // "a/X b/Y" or "a/X" "b/Y"

  // Handle fully-quoted format: "a/path" "b/path" (git quotes non-ASCII paths)
  if (content.startsWith('"')) {
    const sep = content.indexOf('" "')
    if (sep !== -1 && content.endsWith('"')) {
      const a = unquote(content.slice(0, sep + 1))
      const b = unquote(content.slice(sep + 2))
      return {
        oldPath: a.startsWith('a/') ? a.slice(2) : a,
        newPath: b.startsWith('b/') ? b.slice(2) : b,
      }
    }
  }

  const candidates = []
  let i = content.indexOf(' b/')
  while (i !== -1) {
    candidates.push(i)
    i = content.indexOf(' b/', i + 1)
  }
  for (const pos of candidates) {
    const a = content.slice(2, pos)
    const b = content.slice(pos + 3)
    if (a === b) return { oldPath: unquote(a), newPath: unquote(b) }
  }
  // No equal pair — take the first split (rename; headers will override anyway).
  if (candidates.length) {
    const pos = candidates[0]
    return { oldPath: unquote(content.slice(2, pos)), newPath: unquote(content.slice(pos + 3)) }
  }
  return { oldPath: '', newPath: '' }
}

// Decode git's C-style quoted paths: octal bytes → UTF-8 string.
const unquote = (p) => {
  if (!p.startsWith('"') || !p.endsWith('"')) return p
  p = p.slice(1, -1)
  const bytes = []
  let i = 0
  while (i < p.length) {
    if (p[i] === '\\' && i + 1 < p.length) {
      if (/[0-7]/.test(p[i + 1]) && i + 3 < p.length) {
        bytes.push(parseInt(p.slice(i + 1, i + 4), 8))
        i += 4
      } else {
        const map = { n: 10, t: 9, r: 13, '\\': 92, '"': 34 }
        bytes.push(map[p[i + 1]] ?? p.charCodeAt(i + 1))
        i += 2
      }
    } else {
      bytes.push(p.charCodeAt(i))
      i++
    }
  }
  return Buffer.from(bytes).toString('utf8')
}

export function parseDiff(text) {
  const files = []
  let file = null
  let hunk = null
  let oldNo = 0
  let newNo = 0
  const lines = text.replace(/\r\n/g, '\n').split('\n')

  const startFile = (line) => {
    const { oldPath, newPath } = parseDiffGitPaths(line)
    file = { path: newPath, oldPath, status: 'modified', binary: false, add: 0, del: 0, hunks: [] }
    files.push(file)
    hunk = null
  }

  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      startFile(line)
      continue
    }
    if (!file) continue

    if (!hunk) {
      // Extended header lines before the first hunk.
      if (line.startsWith('new file mode')) file.status = 'added'
      else if (line.startsWith('deleted file mode')) file.status = 'deleted'
      else if (line.startsWith('old mode ')) file.oldMode = line.slice(9).trim()
      else if (line.startsWith('new mode ')) file.newMode = line.slice(9).trim()
      else if (line.startsWith('rename from ')) { file.oldPath = unquote(line.slice(12)); file.status = 'renamed' }
      else if (line.startsWith('rename to ')) { file.path = unquote(line.slice(10)); file.status = 'renamed' }
      else if (line.startsWith('Binary files ') || line.startsWith('GIT binary patch')) file.binary = true
      else if (line.startsWith('--- ')) {
        if (line === '--- /dev/null') file.status = 'added'
        else {
          // git diff --no-index appends \t<timestamp>; strip it.
          // Handle both "a/path" (unquoted) and a/"quoted" (filename quoted, prefix outside).
          // After unquoting, strip the a/ prefix to get the bare path.
          const raw = line.slice(4).split('\t')[0]
          const p = raw.startsWith('a/') ? unquote(raw.slice(2)) : (unquote(raw).startsWith('a/') ? unquote(raw).slice(2) : unquote(raw))
          if (p === '/dev/null') file.status = 'added'
          else file.oldPath = p
        }
      } else if (line.startsWith('+++ ')) {
        if (line === '+++ /dev/null') file.status = 'deleted'
        else {
          const raw = line.slice(4).split('\t')[0]
          const p = raw.startsWith('b/') ? unquote(raw.slice(2)) : (unquote(raw).startsWith('b/') ? unquote(raw).slice(2) : unquote(raw))
          if (p === '/dev/null') file.status = 'deleted'
          else file.path = p
        }
      }
    }

    const hm = line.match(HUNK_RE)
    if (hm) {
      oldNo = Number(hm[1])
      newNo = Number(hm[3])
      hunk = {
        index: file.hunks.length,
        header: line,
        oldStart: oldNo,
        oldCount: hm[2] === undefined ? 1 : Number(hm[2]),
        newStart: newNo,
        newCount: hm[4] === undefined ? 1 : Number(hm[4]),
        context: hm[5] || '',
        lines: [],
      }
      file.hunks.push(hunk)
      continue
    }
    if (!hunk) continue

    const c = line[0]
    if (c === '+') {
      hunk.lines.push({ t: 'add', text: line.slice(1), n: newNo++ })
      file.add++
    } else if (c === '-') {
      hunk.lines.push({ t: 'del', text: line.slice(1), o: oldNo++ })
      file.del++
    } else if (c === ' ') {
      hunk.lines.push({ t: 'ctx', text: line.slice(1), o: oldNo++, n: newNo++ })
    } else if (c === '\\') {
      // "\ No newline at end of file" — keep it out of the page.
    } else if (line === '') {
      // A blank line inside a hunk can be an empty context line whose leading space was stripped.
      if (hunkHasRoom(hunk, oldNo, newNo)) hunk.lines.push({ t: 'ctx', text: '', o: oldNo++, n: newNo++ })
    }
  }
  return files
}

function hunkHasRoom(h, oldNo, newNo) {
  return oldNo < h.oldStart + h.oldCount && newNo < h.newStart + h.newCount
}

// Find a file by full path or by a unique whole-segment ending ("api/users.ts" matches "src/api/users.ts").
export function findFile(files, ref) {
  const exact = files.find((f) => f.path === ref || f.oldPath === ref)
  if (exact) return { file: exact }
  const ends = files.filter((f) =>
    f.path.endsWith('/' + ref) || (f.oldPath && f.oldPath.endsWith('/' + ref))
  )
  if (ends.length === 1) return { file: ends[0] }
  if (ends.length > 1) return { error: `"${ref}" matches ${ends.length} files: ${ends.map((f) => f.path).join(', ')}` }
  return { error: `no file in the diff matches "${ref}"` }
}

export function stats(files) {
  return {
    files: files.length,
    add: files.reduce((n, f) => n + f.add, 0),
    del: files.reduce((n, f) => n + f.del, 0),
  }
}
