/**
 * Application menu contract test.
 *
 * The native menu bar is built in Rust (`src-tauri/src/menu.rs`) and every item
 * it emits is routed to an action by a table in TypeScript
 * (`src/services/app-menu.service.ts`). Neither side can see the other, so a
 * menu item added, renamed or dropped on one side only compiles, type-checks
 * and ships — and shows up as a menu entry that does nothing, or an action no
 * menu can reach.
 *
 * This test compares the two tables directly:
 *   - the same ids, in the same order
 *   - the same repository-scoped flags, so an item that needs a repository is
 *     greyed out by both halves
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const RUST_MENU = 'src-tauri/src/menu.rs'
const TS_MENU = 'src/services/app-menu.service.ts'
const WINDOWS_MENU = 'src/components/toolbar/gn-title-bar.ts'
const PALETTE_COMMANDS = 'src/palette-commands.ts'
const DIALOG_STORE = 'src/stores/dialog.store.ts'

/** Replace comments with spaces outside string/template literals while keeping offsets intact. */
function stripComments(source) {
  let out = ''
  let i = 0
  while (i < source.length) {
    const ch = source[i]
    const next = source[i + 1]

    if (ch === '\'' || ch === '"' || ch === '`') {
      const quote = ch
      out += ch
      i += 1
      while (i < source.length) {
        const c = source[i]
        out += c
        if (c === '\\' && i + 1 < source.length) {
          out += source[i + 1]
          i += 2
          continue
        }
        i += 1
        if (c === quote) break
      }
      continue
    }

    if (ch === '/' && next === '/') {
      while (i < source.length && source[i] !== '\n') {
        out += ' '
        i += 1
      }
      continue
    }

    if (ch === '/' && next === '*') {
      out += '  '
      i += 2
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) {
        out += source[i] === '\n' ? '\n' : ' '
        i += 1
      }
      if (i < source.length) {
        out += '  '
        i += 2
      }
      continue
    }

    out += ch
    i += 1
  }
  return out
}

/** Items declared by the Rust menu table, in display order. */
function parseRustMenu(source) {
  const table = source.slice(source.indexOf('pub const APP_MENU'), source.indexOf('/// Every clickable item'))
  assert.ok(table.length > 0, `${RUST_MENU}: APP_MENU table not found`)

  const items = []
  const pattern = /\b(repo_item|item)\("([^"]+)",\s*"/g
  let match
  while ((match = pattern.exec(table)) !== null) {
    items.push({ id: match[2], repositoryScoped: match[1] === 'repo_item' })
  }
  return items
}

/** Items declared by the frontend action table, in display order. */
function parseTsMenu(source) {
  const start = source.indexOf('export const APP_MENU_ACTIONS')
  assert.notEqual(start, -1, `${TS_MENU}: APP_MENU_ACTIONS table not found`)
  const tableEnd = source.indexOf('\n];', start)
  const table = source.slice(start, tableEnd === -1 ? source.indexOf('\n]', start) : tableEnd)

  const items = []
  for (const entry of table.match(/\{[^{}]*\}/g) ?? []) {
    const id = entry.match(/id:\s*'([^']+)'/)
    const paletteId = entry.match(/paletteId:\s*'([^']+)'/)
    const scoped = entry.match(/repositoryScoped:\s*(true|false)/)
    assert.ok(id, `${TS_MENU}: menu entry without an id: ${entry}`)
    assert.ok(scoped, `${TS_MENU}: menu entry "${id[1]}" without repositoryScoped`)
    items.push({
      id: id[1],
      paletteId: paletteId ? paletteId[1] : null,
      repositoryScoped: scoped[1] === 'true',
    })
  }
  return items
}

/** Dialog descriptors declared by DIALOG_REGISTRY. */
function parseDialogRegistry(source) {
  const cleaned = stripComments(source)
  const start = cleaned.indexOf('export const DIALOG_REGISTRY')
  assert.notEqual(start, -1, `${DIALOG_STORE}: DIALOG_REGISTRY not found`)
  const openBrace = cleaned.indexOf('{', start)
  const end = cleaned.indexOf('} as const', openBrace)
  assert.notEqual(openBrace, -1, `${DIALOG_STORE}: DIALOG_REGISTRY opening brace not found`)
  assert.notEqual(end, -1, `${DIALOG_STORE}: DIALOG_REGISTRY closing marker not found`)

  const block = cleaned.slice(openBrace + 1, end)
  const registry = new Map()
  const pattern = /\b([A-Za-z0-9_]+)\s*:\s*\{\s*repoScoped:\s*(true|false)\s*\}/g
  let match
  while ((match = pattern.exec(block)) !== null) {
    registry.set(match[1], match[2] === 'true')
  }
  assert.ok(registry.size >= 20, `${DIALOG_STORE}: parsed too few dialogs (${registry.size})`)
  return registry
}

/** Palette command entries declared in buildPaletteCommands(). */
function parsePaletteCommands(source) {
  const cleaned = stripComments(source)
  const decl = /\bcommands\s*:\s*PaletteCommand\[\]\s*=\s*\[/.exec(cleaned)
  assert.ok(decl, `${PALETTE_COMMANDS}: commands array not found`)
  const arrayStart = decl.index + decl[0].length - 1

  const objectBlocks = []
  let i = arrayStart + 1
  let arrayDepth = 1
  let objDepth = 0
  let objStart = -1

  while (i < cleaned.length && arrayDepth > 0) {
    const ch = cleaned[i]
    if (ch === '\'' || ch === '"' || ch === '`') {
      const quote = ch
      i += 1
      while (i < cleaned.length) {
        if (cleaned[i] === '\\') {
          i += 2
          continue
        }
        if (cleaned[i] === quote) {
          i += 1
          break
        }
        i += 1
      }
      continue
    }

    if (objDepth === 0) {
      if (ch === '[') arrayDepth += 1
      else if (ch === ']') arrayDepth -= 1
      else if (ch === '{') {
        objDepth = 1
        objStart = i
      }
    } else {
      if (ch === '{') objDepth += 1
      else if (ch === '}') {
        objDepth -= 1
        if (objDepth === 0 && objStart !== -1) {
          objectBlocks.push(cleaned.slice(objStart, i + 1))
          objStart = -1
        }
      }
    }
    i += 1
  }

  const commands = []
  for (const block of objectBlocks) {
    const idMatch = block.match(/\bid:\s*'([^']+)'/)
    assert.ok(idMatch, `${PALETTE_COMMANDS}: command entry without id: ${block.slice(0, 80)}`)
    const requiresRepository = /\baction:\s*shell\.requiresRepository\s*\(/.test(block)
    const dialogIds = [...block.matchAll(/\bdialogs\.open\(\s*'([^']+)'/g)].map(m => m[1])
    commands.push({ id: idMatch[1], requiresRepository, dialogIds })
  }
  assert.ok(commands.length >= 20, `${PALETTE_COMMANDS}: parsed too few commands (${commands.length})`)
  return commands
}

const rustItems = parseRustMenu(readFileSync(RUST_MENU, 'utf8'))
const tsItems = parseTsMenu(readFileSync(TS_MENU, 'utf8'))
const dialogRegistry = parseDialogRegistry(readFileSync(DIALOG_STORE, 'utf8'))
const paletteCommands = parsePaletteCommands(readFileSync(PALETTE_COMMANDS, 'utf8'))

test('both tables declare at least the documented menu items', () => {
  assert.ok(rustItems.length >= 20, `only ${rustItems.length} items parsed from ${RUST_MENU}`)
  assert.ok(tsItems.length >= 20, `only ${tsItems.length} items parsed from ${TS_MENU}`)
})

test('neither table repeats an id', () => {
  for (const [file, items] of [
    [RUST_MENU, rustItems],
    [TS_MENU, tsItems],
  ]) {
    const ids = items.map(i => i.id)
    assert.equal(new Set(ids).size, ids.length, `${file} has duplicate menu ids`)
  }
})

test('every native menu item has a frontend action, and vice versa', () => {
  const rustIds = rustItems.map(i => i.id)
  const tsIds = tsItems.map(i => i.id)

  const missingInTs = rustIds.filter(id => !tsIds.includes(id))
  const missingInRust = tsIds.filter(id => !rustIds.includes(id))

  assert.deepEqual(missingInTs, [], `menu items with no frontend action in ${TS_MENU}: ${missingInTs.join(', ')}`)
  assert.deepEqual(missingInRust, [], `frontend actions no menu item emits in ${RUST_MENU}: ${missingInRust.join(', ')}`)
})

test('the two tables stay in the same order', () => {
  assert.deepEqual(
    tsItems.map(i => i.id),
    rustItems.map(i => i.id),
    'reorder the two menu tables together so they stay readable side by side',
  )
})

test('repository-scoped flags agree on both sides', () => {
  const rustScoped = new Map(rustItems.map(i => [i.id, i.repositoryScoped]))

  for (const item of tsItems) {
    assert.equal(item.repositoryScoped, rustScoped.get(item.id), `"${item.id}" is repository-scoped in one table but not the other; ` + 'the native item would be clickable with no repository open, or greyed out with one')
  }
})

test('the Windows title bar exposes the same application menu actions in order', () => {
  const source = readFileSync(WINDOWS_MENU, 'utf8')
  const ids = [...source.matchAll(/\['([a-z-]+)', msg\(/g)].map(match => match[1])
  assert.deepEqual(ids, rustItems.map(item => item.id))
})

test('every paletteId in APP_MENU_ACTIONS exists in palette-commands and matches repositoryScoped / DIALOG_REGISTRY', () => {
  const paletteById = new Map(paletteCommands.map(cmd => [cmd.id, cmd]))

  for (const item of tsItems) {
    if (!item.paletteId) continue
    const command = paletteById.get(item.paletteId)
    assert.ok(command, `${TS_MENU}: menu item "${item.id}" points to missing paletteId "${item.paletteId}" in ${PALETTE_COMMANDS}`)
    assert.equal(
      command.requiresRepository,
      item.repositoryScoped,
      `"${item.id}" has repositoryScoped=${item.repositoryScoped} in ${TS_MENU}, but palette command "${item.paletteId}" has requiresRepository=${command.requiresRepository}`,
    )

    for (const dialogId of command.dialogIds) {
      assert.ok(
        dialogRegistry.has(dialogId),
        `${PALETTE_COMMANDS}: command "${command.id}" opens unknown dialog "${dialogId}" not declared in ${DIALOG_STORE}`,
      )
      assert.equal(
        dialogRegistry.get(dialogId),
        item.repositoryScoped,
        `menu item "${item.id}" (repositoryScoped=${item.repositoryScoped}) opens dialog "${dialogId}" with repoScoped=${dialogRegistry.get(dialogId)} in ${DIALOG_STORE}`,
      )
    }
  }
})

test('every dialogs.open() in palette-commands matches DIALOG_REGISTRY repoScoped', () => {
  for (const command of paletteCommands) {
    for (const dialogId of command.dialogIds) {
      assert.ok(
        dialogRegistry.has(dialogId),
        `${PALETTE_COMMANDS}: command "${command.id}" opens unknown dialog "${dialogId}" not declared in ${DIALOG_STORE}`,
      )
      assert.equal(
        dialogRegistry.get(dialogId),
        command.requiresRepository,
        `${PALETTE_COMMANDS}: command "${command.id}" has requiresRepository=${command.requiresRepository} but opens dialog "${dialogId}" with repoScoped=${dialogRegistry.get(dialogId)} in ${DIALOG_STORE}`,
      )
    }
  }
})
