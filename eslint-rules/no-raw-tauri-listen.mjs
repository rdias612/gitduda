/**
 * Raw `listen` from `@tauri-apps/api/event` bypasses the teardown-safe wrapper
 * in `src/services/tauri-api.ts`.
 *
 * `listenToEvent` returns an unlisten whose failures are swallowed by
 * `safeUnlisten` (see the comment there): the closure Tauri hands back reads
 * `window.__TAURI_EVENT_PLUGIN_INTERNALS__` and makes an IPC round trip, so
 * outside a real webview - unit tests that mock `invoke`, the Vite preview -
 * calling it rejects, and a disconnectedCallback has nowhere to put that
 * rejection. Every direct `listen` call is therefore a listener waiting to
 * leak or an unhandled rejection waiting to fail an unrelated test.
 *
 * `src/services/tauri-api.ts` is the one module allowed to touch the raw API;
 * `emit` and type-only imports of `UnlistenFn` stay allowed everywhere.
 */

const RAW_LISTEN_MODULE = '@tauri-apps/api/event'
const WRAPPER_FILE = 'src/services/tauri-api.ts'
const FORBIDDEN_EXPORTS = new Set(['listen', 'once'])

const rule = {
  meta: {
    type: 'problem',
    docs: {
      description: 'forbid importing listen/once from @tauri-apps/api/event outside tauri-api.ts',
    },
    schema: [],
    messages: {
      rawListen: "Don't import `{{name}}` from @tauri-apps/api/event directly. Use listenToEvent() from src/services/tauri-api.ts - its unlisten goes through safeUnlisten(), so teardown cannot leak a listener or raise an unhandled rejection.",
    },
  },
  create(context) {
    const filename = (context.filename ?? context.getFilename()).replace(/\\/g, '/')
    // The wrapper module is the single place that may call the raw API.
    if (filename.endsWith(WRAPPER_FILE)) return {}

    return {
      ImportDeclaration(node) {
        if (node.source.value !== RAW_LISTEN_MODULE) return
        // `import type { listen }` is erased at runtime and harmless.
        if (node.importKind === 'type') return
        for (const specifier of node.specifiers) {
          if (specifier.type !== 'ImportSpecifier') continue
          if (specifier.importKind === 'type') continue
          const imported = specifier.imported
          const name = imported.type === 'Identifier' ? imported.name : imported.value
          if (!FORBIDDEN_EXPORTS.has(name)) continue
          context.report({ node: specifier, messageId: 'rawListen', data: { name } })
        }
      },
    }
  },
}

export default rule
