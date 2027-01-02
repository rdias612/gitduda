import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(import.meta.dirname, '..')
const rustSrcRoot = join(root, 'src-tauri', 'src')
const baselinePath = join(import.meta.dirname, 'check-rust-blocking-commands.baseline.json')

function stripCommentsAndStrings(source) {
  const chars = Array.from(source)
  const len = chars.length
  let i = 0

  const mask = (start, end) => {
    for (let idx = start; idx < end; idx += 1) {
      if (chars[idx] !== '\n') {
        chars[idx] = ' '
      }
    }
  }

  while (i < len) {
    const ch = chars[i]
    const next = chars[i + 1]

    // Line comment
    if (ch === '/' && next === '/') {
      const start = i
      i += 2
      while (i < len && chars[i] !== '\n') {
        i += 1
      }
      mask(start, i)
      continue
    }

    // Block comment (supports Rust nesting)
    if (ch === '/' && next === '*') {
      const start = i
      i += 2
      let depth = 1
      while (i < len && depth > 0) {
        if (chars[i] === '/' && chars[i + 1] === '*') {
          depth += 1
          i += 2
        } else if (chars[i] === '*' && chars[i + 1] === '/') {
          depth -= 1
          i += 2
        } else {
          i += 1
        }
      }
      mask(start, i)
      continue
    }

    // Raw string literals: r"...", r#"..."#, br#"..."#, cr#"..."#
    if (ch === 'r' && (i === 0 || !/[A-Za-z0-9_]/.test(chars[i - 1]) || ((chars[i - 1] === 'b' || chars[i - 1] === 'c') && (i < 2 || !/[A-Za-z0-9_]/.test(chars[i - 2]))))) {
      let j = i + 1
      let hashes = 0
      while (j < len && chars[j] === '#') {
        hashes += 1
        j += 1
      }
      if (j < len && chars[j] === '"') {
        const start = i
        i = j + 1
        while (i < len) {
          if (chars[i] === '"') {
            let closeHashes = 0
            while (closeHashes < hashes && chars[i + 1 + closeHashes] === '#') {
              closeHashes += 1
            }
            if (closeHashes === hashes) {
              i += 1 + hashes
              break
            }
          }
          i += 1
        }
        mask(start, i)
        continue
      }
    }

    // Double-quoted string literal
    if (ch === '"') {
      const start = i
      i += 1
      while (i < len) {
        if (chars[i] === '\\') {
          i += 2
          continue
        }
        if (chars[i] === '"') {
          i += 1
          break
        }
        i += 1
      }
      mask(start, i)
      continue
    }

    // Char literal (avoid confusing with lifetimes like 'a or 'static)
    if (ch === "'") {
      if (next === '\\') {
        const start = i
        i += 2
        while (i < len && chars[i] !== '\n') {
          if (chars[i] === "'") {
            i += 1
            mask(start, i)
            break
          }
          i += 1
        }
        continue
      }
      if (i + 2 < len && chars[i + 2] === "'" && next !== '\n' && next !== "'") {
        mask(i, i + 3)
        i += 3
        continue
      }
    }

    i += 1
  }

  return chars.join('')
}

function findMatchingDelimiter(source, openIndex, openChar, closeChar) {
  let depth = 0
  for (let i = openIndex; i < source.length; i += 1) {
    if (source[i] === openChar) {
      depth += 1
    } else if (source[i] === closeChar) {
      depth -= 1
      if (depth === 0) {
        return i
      }
    }
  }
  return -1
}

function findCfgTestRegions(cleanSource) {
  const regions = []
  const cfgTestPattern = /#\s*\[\s*cfg\s*\(\s*test\s*\)\s*\]/g

  for (const match of cleanSource.matchAll(cfgTestPattern)) {
    let i = match.index + match[0].length
    let braceStart = -1

    while (i < cleanSource.length) {
      const ch = cleanSource[i]
      if (ch === '{') {
        braceStart = i
        break
      }
      if (ch === ';') {
        break
      }
      i += 1
    }

    if (braceStart === -1) {
      continue
    }

    const braceEnd = findMatchingDelimiter(cleanSource, braceStart, '{', '}')
    if (braceEnd !== -1) {
      regions.push([braceStart, braceEnd])
    }
  }

  return regions
}

function findExcludedCallRegions(cleanSource, startOffset, endOffset) {
  const regions = []
  const slice = cleanSource.slice(startOffset, endOffset)
  const callPattern = /\b(?:blocking_git|spawn_blocking)\s*\(/g

  for (const match of slice.matchAll(callPattern)) {
    const openParen = startOffset + match.index + match[0].length - 1
    const closeParen = findMatchingDelimiter(cleanSource, openParen, '(', ')')
    if (closeParen !== -1 && closeParen <= endOffset) {
      regions.push([openParen, closeParen])
    }
  }

  return regions
}

function isInRegions(offset, regions) {
  return regions.some(([start, end]) => offset >= start && offset <= end)
}

function countLineNumber(source, offset) {
  let line = 1
  for (let i = 0; i < offset; i += 1) {
    if (source[i] === '\n') {
      line += 1
    }
  }
  return line
}

export function findBlockingOutputs(source) {
  const clean = stripCommentsAndStrings(source)
  const cfgTestRegions = findCfgTestRegions(clean)
  const fnPattern = /\bpub(?:\s*\([^)]*\))?\s+async\s+fn\s+([A-Za-z_][A-Za-z0-9_]*)\b/g
  const outputPattern = /\.output\s*\(\s*\)/g
  const findings = []

  for (const fnMatch of clean.matchAll(fnPattern)) {
    const fnStart = fnMatch.index
    if (isInRegions(fnStart, cfgTestRegions)) {
      continue
    }

    const fnName = fnMatch[1]
    let i = fnStart + fnMatch[0].length
    let parenDepth = 0
    let bracketDepth = 0
    let bodyStart = -1

    while (i < clean.length) {
      const ch = clean[i]
      if (ch === '(') parenDepth += 1
      else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1)
      else if (ch === '[') bracketDepth += 1
      else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1)
      else if (parenDepth === 0 && bracketDepth === 0) {
        if (ch === '{') {
          bodyStart = i
          break
        }
        if (ch === ';') {
          break
        }
      }
      i += 1
    }

    if (bodyStart === -1) {
      continue
    }

    const bodyEnd = findMatchingDelimiter(clean, bodyStart, '{', '}')
    if (bodyEnd === -1) {
      continue
    }

    const excludedRegions = findExcludedCallRegions(clean, bodyStart, bodyEnd)
    const bodySlice = clean.slice(bodyStart, bodyEnd + 1)

    for (const outputMatch of bodySlice.matchAll(outputPattern)) {
      const absoluteOffset = bodyStart + outputMatch.index
      if (isInRegions(absoluteOffset, cfgTestRegions) || isInRegions(absoluteOffset, excludedRegions)) {
        continue
      }

      const afterOffset = absoluteOffset + outputMatch[0].length
      if (/^\s*\.\s*await\b/.test(clean.slice(afterOffset))) {
        continue
      }

      findings.push({
        fnName,
        line: countLineNumber(source, absoluteOffset),
      })
    }
  }

  return findings
}

export function compareWithBaseline(counts, baseline) {
  const allFiles = new Set([...Object.keys(baseline), ...Object.keys(counts)])
  const violations = []
  const improvements = []

  for (const file of [...allFiles].sort()) {
    const actual = counts[file] ?? 0
    const expected = baseline[file] ?? 0
    if (actual > expected) {
      violations.push({ file, actual, expected })
    } else if (actual < expected) {
      improvements.push({ file, actual, expected })
    }
  }

  return { violations, improvements }
}

function findRustFiles(directory, files = []) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) {
      findRustFiles(path, files)
    } else if (entry.isFile() && entry.name.endsWith('.rs')) {
      files.push(path)
    }
  }
  return files
}

function scanWorkspace() {
  const files = findRustFiles(rustSrcRoot).sort()
  const counts = {}
  const detailsByFile = {}

  for (const file of files) {
    const relPath = relative(root, file).replaceAll('\\', '/')
    const findings = findBlockingOutputs(readFileSync(file, 'utf8'))
    if (findings.length > 0) {
      counts[relPath] = findings.length
      detailsByFile[relPath] = findings
    }
  }

  return { counts, detailsByFile }
}

function main() {
  const updateMode = process.argv.includes('--update')
  const { counts, detailsByFile } = scanWorkspace()

  if (updateMode) {
    const sortedCounts = Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)))
    writeFileSync(baselinePath, `${JSON.stringify(sortedCounts, null, 2)}\n`, 'utf8')
    console.log(`Updated baseline at ${relative(root, baselinePath).replaceAll('\\', '/')} (${Object.keys(sortedCounts).length} files).`)
    return
  }

  let baseline
  try {
    baseline = JSON.parse(readFileSync(baselinePath, 'utf8'))
  } catch (error) {
    console.error(`Failed to read baseline file ${relative(root, baselinePath).replaceAll('\\', '/')}: ${error.message}`)
    process.exit(1)
  }

  const { violations, improvements } = compareWithBaseline(counts, baseline)

  if (improvements.length > 0) {
    console.warn('Blocking .output() count decreased below baseline (run `node scripts/check-rust-blocking-commands.mjs --update` to ratchet down):')
    for (const { file, actual, expected } of improvements) {
      console.warn(`  ${file}: ${actual} (baseline: ${expected})`)
    }
  }

  if (violations.length > 0) {
    console.error('Blocking synchronous .output() calls detected in `pub async fn` exceeding baseline:')
    for (const { file, actual, expected } of violations) {
      console.error(`  ${file}: found ${actual} (baseline allows ${expected})`)
      for (const finding of detailsByFile[file] ?? []) {
        console.error(`    ${file}:${finding.line} (in ${finding.fnName})`)
      }
    }
    process.exit(1)
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
