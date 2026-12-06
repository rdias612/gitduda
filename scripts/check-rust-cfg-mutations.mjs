import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'

const root = join(import.meta.dirname, '..')
const rustRoot = join(root, 'src-tauri')

export function findCfgOnlyMutations(source) {
  const cfgRegions = []
  const cfgPattern = /#\s*\[\s*cfg\s*\([^)]*\)\s*\]/g

  for (const match of source.matchAll(cfgPattern)) {
    const blockStart = source.indexOf('{', match.index + match[0].length)
    if (blockStart === -1 || blockStart - (match.index + match[0].length) > 500) {
      continue
    }

    let depth = 1
    let blockEnd = -1
    for (let index = blockStart + 1; index < source.length; index += 1) {
      if (source[index] === '{') depth += 1
      if (source[index] === '}') {
        depth -= 1
        if (depth === 0) {
          blockEnd = index
          break
        }
      }
    }

    if (blockEnd !== -1) {
      cfgRegions.push([blockStart, blockEnd])
    }
  }

  const lines = source.split('\n')
  const lineOffsets = []
  const lineDepths = []
  let offset = 0
  let depthBefore = 0

  for (const line of lines) {
    for (const character of line) {
      if (character === '{') depthBefore += 1
      if (character === '}') depthBefore -= 1
    }

    lineOffsets.push(offset)
    lineDepths.push(depthBefore)
    offset += line.length + 1
  }

  const mutations = []
  const declarationPattern = /\blet\s+mut\s+([A-Za-z_][A-Za-z0-9_]*)\b/g

  for (const declaration of source.matchAll(declarationPattern)) {
    const declarationOffset = declaration.index
    const declarationIsInCfg = cfgRegions.some(([start, end]) => declarationOffset > start && declarationOffset < end)
    if (declarationIsInCfg) {
      continue
    }

    const declarationLine = source.slice(0, declarationOffset).split('\n').length - 1
    const declarationDepth = lineDepths[declarationLine]
    let scopeEnd = source.length

    for (let lineIndex = declarationLine + 1; lineIndex < lineOffsets.length; lineIndex += 1) {
      if (lineDepths[lineIndex] < declarationDepth) {
        scopeEnd = lineOffsets[lineIndex]
        break
      }
    }

    const name = declaration[1]
    const assignmentPattern = new RegExp(`\\b${name}\\s*(?:[+*/%-]?=)`, 'g')
    const assignments = []

    for (const assignment of source.slice(declarationOffset + declaration[0].length, scopeEnd).matchAll(assignmentPattern)) {
      const assignmentOffset = declarationOffset + declaration[0].length + assignment.index
      const charAfterEquals = source[assignmentOffset + assignment[0].length]
      if (charAfterEquals === '=' || source.slice(assignmentOffset, assignmentOffset + 2) === '==') {
        continue
      }
      assignments.push(assignmentOffset)
    }

    if (assignments.length > 0) {
      const cfgAssignments = assignments.filter(assignmentOffset => cfgRegions.some(([start, end]) => assignmentOffset > start && assignmentOffset < end))
      if (cfgAssignments.length === assignments.length) {
        const lineNumber = source.slice(0, declarationOffset).split('\n').length
        mutations.push({ name, line: lineNumber })
      }
    }
  }

  return mutations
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

const mutations = findRustFiles(rustRoot).flatMap(file =>
  findCfgOnlyMutations(readFileSync(file, 'utf8')).map(mutation => ({
    ...mutation,
    file: relative(root, file).replaceAll('\\', '/'),
  })),
)

if (mutations.length > 0) {
  for (const mutation of mutations) {
    console.error(`${mutation.file}:${mutation.line}: variable '${mutation.name}' is mutably assigned only inside cfg blocks; use immutable rebinding instead`)
  }
  process.exit(1)
}
