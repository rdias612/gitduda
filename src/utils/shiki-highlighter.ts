/**
 * Shiki-based Syntax Highlighter
 *
 * Uses VS Code's TextMate grammars for accurate highlighting of 200+ languages.
 * Provides line-by-line tokenization for integration with Lit templates.
 */

import { bundledLanguages, createHighlighter, createJavaScriptRegexEngine, type BundledLanguage, type Highlighter } from 'shiki'

// Singleton highlighter instance
let highlighterInstance: Highlighter | null = null
let initPromise: Promise<Highlighter> | null = null

// Themes for light and dark modes
const THEME_DARK = 'github-dark'
const THEME_LIGHT = 'github-light'

/**
 * Detect if the current theme is light mode.
 * Checks data-theme attribute first (user preference), then falls back to system preference.
 */
function isLightMode(): boolean {
  if (typeof document === 'undefined') return false

  // Check manual theme override first
  const dataTheme = document.documentElement.getAttribute('data-theme')
  if (dataTheme === 'light') return true
  if (dataTheme === 'dark') return false

  // Fall back to system preference
  return window.matchMedia('(prefers-color-scheme: light)').matches
}

/**
 * Get the appropriate Shiki theme based on current color scheme.
 * Respects both manual theme selection and system preference.
 */
export function getCurrentTheme(): 'github-dark' | 'github-light' {
  return isLightMode() ? THEME_LIGHT : THEME_DARK
}

/**
 * File extension to Shiki language mapping
 * Shiki handles most extensions automatically, but we add custom mappings
 */
const EXT_TO_LANG: Record<string, BundledLanguage> = {
  // JavaScript/TypeScript
  '.js': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.jsx': 'jsx',
  '.ts': 'typescript',
  '.tsx': 'tsx',
  '.mts': 'typescript',
  '.cts': 'typescript',

  // Web
  '.html': 'html',
  '.htm': 'html',
  '.css': 'css',
  '.scss': 'scss',
  '.sass': 'sass',
  '.less': 'less',
  '.vue': 'vue',
  '.svelte': 'svelte',

  // Data formats
  '.json': 'json',
  '.jsonc': 'jsonc',
  '.json5': 'json5',
  '.yaml': 'yaml',
  '.yml': 'yaml',
  '.toml': 'toml',
  '.xml': 'xml',
  '.svg': 'xml',

  // WiX and .NET project files
  '.wxs': 'xml',
  '.wxi': 'xml',
  '.wxl': 'xml',
  '.csproj': 'xml',
  '.vbproj': 'xml',
  '.fsproj': 'xml',
  '.vcxproj': 'xml',
  '.props': 'xml',
  '.targets': 'xml',
  '.nuspec': 'xml',
  '.config': 'xml',
  '.resx': 'xml',
  '.xaml': 'xml',
  '.plist': 'xml',
  '.xsl': 'xml',
  '.xslt': 'xml',
  '.xsd': 'xml',

  // Systems programming
  '.c': 'c',
  '.h': 'c',
  '.cpp': 'cpp',
  '.cc': 'cpp',
  '.cxx': 'cpp',
  '.hpp': 'cpp',
  '.hh': 'cpp',
  '.hxx': 'cpp',
  '.rs': 'rust',
  '.go': 'go',
  '.zig': 'zig',

  // .NET languages
  '.cs': 'csharp',
  '.vb': 'vb',
  '.razor': 'razor',
  '.cshtml': 'razor',

  // JVM languages
  '.java': 'java',
  '.kt': 'kotlin',
  '.kts': 'kotlin',
  '.scala': 'scala',
  '.groovy': 'groovy',
  '.gradle': 'groovy',

  // Apple/mobile
  '.swift': 'swift',
  '.m': 'objective-c',
  '.mm': 'objective-cpp',
  '.dart': 'dart',

  // Scripting
  '.py': 'python',
  '.pyw': 'python',
  '.pyi': 'python',
  '.rb': 'ruby',
  '.erb': 'erb',
  '.php': 'php',
  '.lua': 'lua',
  '.pl': 'perl',
  '.pm': 'perl',
  '.r': 'r',
  '.R': 'r',

  // Shell
  '.sh': 'bash',
  '.bash': 'bash',
  '.zsh': 'zsh',
  '.fish': 'fish',
  '.ps1': 'powershell',
  '.psm1': 'powershell',
  '.bat': 'batch',
  '.cmd': 'batch',

  // Database
  '.sql': 'sql',
  '.psql': 'sql',
  '.mysql': 'sql',

  // Config files
  '.ini': 'ini',
  '.env': 'dotenv',
  '.dockerfile': 'dockerfile',
  '.containerfile': 'dockerfile',
  '.nginx': 'nginx',
  '.htaccess': 'apache',

  // Documentation
  '.md': 'markdown',
  '.markdown': 'markdown',
  '.mdx': 'mdx',
  '.rst': 'rst',
  '.tex': 'latex',
  '.latex': 'latex',

  // Functional
  '.hs': 'haskell',
  '.lhs': 'haskell',
  '.ml': 'ocaml',
  '.mli': 'ocaml',
  '.fs': 'fsharp',
  '.fsi': 'fsharp',
  '.fsx': 'fsharp',
  '.ex': 'elixir',
  '.exs': 'elixir',
  '.erl': 'erlang',
  '.hrl': 'erlang',
  '.clj': 'clojure',
  '.cljs': 'clojure',
  '.cljc': 'clojure',
  '.lisp': 'lisp',
  '.el': 'lisp',
  '.scm': 'scheme',
  '.rkt': 'racket',

  // Other
  '.proto': 'proto',
  '.graphql': 'graphql',
  '.gql': 'graphql',
  '.tf': 'hcl',
  '.hcl': 'hcl',
  '.prisma': 'prisma',
  '.sol': 'solidity',
  '.v': 'v',
  '.nim': 'nim',
  '.cr': 'crystal',
  '.jl': 'julia',
  '.asm': 'asm',
  '.s': 'asm',
  '.wasm': 'wasm',
  '.wat': 'wasm',
  '.diff': 'diff',
  '.patch': 'diff',
  '.log': 'log',
  '.csv': 'csv',
  '.tsv': 'csv',

  // Lock files
  '.lock': 'toml', // Cargo.lock, etc.
  'package-lock.json': 'json',
  'yarn.lock': 'yaml',
}

// Special filename mappings (for files without extensions)
const FILENAME_TO_LANG: Record<string, BundledLanguage> = {
  dockerfile: 'dockerfile',
  Dockerfile: 'dockerfile',
  makefile: 'makefile',
  Makefile: 'makefile',
  GNUmakefile: 'makefile',
  'CMakeLists.txt': 'cmake',
  Jenkinsfile: 'groovy',
  Vagrantfile: 'ruby',
  Gemfile: 'ruby',
  Rakefile: 'ruby',
  Podfile: 'ruby',
  Fastfile: 'ruby',
  '.gitignore': 'ini',
  '.gitattributes': 'ini',
  '.editorconfig': 'ini',
  '.prettierrc': 'json',
  '.eslintrc': 'json',
  '.babelrc': 'json',
  'tsconfig.json': 'jsonc',
  'jsconfig.json': 'jsonc',
  '.env': 'dotenv',
  '.env.local': 'dotenv',
  '.env.development': 'dotenv',
  '.env.production': 'dotenv',
}

/**
 * Initialize the highlighter (lazy, singleton)
 */
export async function initHighlighter(): Promise<Highlighter> {
  if (highlighterInstance) {
    return highlighterInstance
  }

  if (initPromise) {
    return initPromise
  }

  initPromise = createHighlighter({
    themes: [THEME_DARK, THEME_LIGHT],
    langs: [],
    engine: createJavaScriptRegexEngine(),
  })

  highlighterInstance = await initPromise
  return highlighterInstance
}

/**
 * Get the highlighter instance (returns null if not initialized)
 */
export function getHighlighter(): Highlighter | null {
  return highlighterInstance
}

/**
 * Detect language from file path
 */
export function detectLanguage(filePath: string): BundledLanguage | null {
  if (!filePath) return null

  // Check filename first (for special files like Dockerfile, Makefile)
  const filename = filePath.split('/').pop() || ''
  if (FILENAME_TO_LANG[filename]) {
    return FILENAME_TO_LANG[filename]
  }

  // Check extension
  const ext = filePath.substring(filePath.lastIndexOf('.'))
  if (ext && EXT_TO_LANG[ext.toLowerCase()]) {
    return EXT_TO_LANG[ext.toLowerCase()]
  }

  // Check if Shiki has this language bundled
  const langFromExt = ext.slice(1).toLowerCase()
  if (langFromExt in bundledLanguages) {
    return langFromExt as BundledLanguage
  }

  return null
}

/**
 * Check if a language is loaded, load it if not
 */
async function ensureLanguageLoaded(lang: BundledLanguage): Promise<boolean> {
  try {
    const highlighter = await initHighlighter()
    if (highlighter.getLoadedLanguages().includes(lang)) {
      return true
    }

    if (!(lang in bundledLanguages)) {
      return false
    }

    await highlighter.loadLanguage(lang)
    return true
  } catch (e) {
    console.warn(`Failed to load language: ${lang}`, e)
    return false
  }
}

/**
 * Token from Shiki with color information
 */
export interface HighlightToken {
  content: string
  color: string
}

/**
 * Static CSS class palette covering all 23 unique hex colors from
 * github-dark and github-light themes (declared in src/styles/code-styles.ts).
 */
export const TOKEN_COLOR_CLASS_MAP: Record<string, string> = {
  '#005cc5': 'tok-0',
  '#032f62': 'tok-1',
  '#22863a': 'tok-2',
  '#24292e': 'tok-3',
  '#2f363d': 'tok-4',
  '#586069': 'tok-5',
  '#6a737d': 'tok-6',
  '#6f42c1': 'tok-7',
  '#79b8ff': 'tok-8',
  '#85e89d': 'tok-9',
  '#9ecbff': 'tok-10',
  '#b31d28': 'tok-11',
  '#b392f0': 'tok-12',
  '#d1d5da': 'tok-13',
  '#d73a49': 'tok-14',
  '#dbedff': 'tok-15',
  '#e1e4e8': 'tok-16',
  '#e36209': 'tok-17',
  '#f6f8fa': 'tok-18',
  '#f97583': 'tok-19',
  '#fafbfc': 'tok-20',
  '#fdaeb7': 'tok-21',
  '#ffab70': 'tok-22',
}

const VALID_HEX_COLOR_RE = /^#[0-9a-fA-F]{3,8}$/

// LRU cache for multiline batch HTML highlighting
const MAX_BATCH_CACHE_ENTRIES = 12
const MAX_BATCH_CACHE_BYTES = 4 * 1024 * 1024 // ~4 MB
const batchHtmlCache = new Map<string, { htmlLines: string[]; bytes: number }>()
let batchCacheBytes = 0

// LRU cache for single-line HTML highlighting
const MAX_LINE_CACHE_ENTRIES = 2000
const lineHtmlCache = new Map<string, string>()

/**
 * Strict HTML escaping for untrusted code/token text before inserting into unsafeHTML.
 */
export function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
}

function emitMergedSegment(color: string, content: string): string {
  if (!content) return ''
  const escaped = escapeHtml(content)
  if (!color || color === 'inherit') {
    return escaped
  }
  if (Object.prototype.hasOwnProperty.call(TOKEN_COLOR_CLASS_MAP, color)) {
    return `<span class="${TOKEN_COLOR_CLASS_MAP[color]}">${escaped}</span>`
  }
  if (VALID_HEX_COLOR_RE.test(color)) {
    return `<span style="color:${color}">${escaped}</span>`
  }
  return escaped
}

/**
 * Convert Shiki tokens for a single line into escaped static HTML,
 * merging adjacent tokens that share the same normalized color and
 * mapping known palette colors to `.tok-*` CSS classes.
 */
export function tokensToMergedHtml(tokens: ReadonlyArray<{ content: string; color?: string }>): string {
  if (tokens.length === 0) return ''

  const parts: string[] = []
  let currentColor = (tokens[0].color ?? '').trim().toLowerCase()
  let currentContent = tokens[0].content

  for (let i = 1; i < tokens.length; i++) {
    const token = tokens[i]
    const color = (token.color ?? '').trim().toLowerCase()
    if (color === currentColor) {
      currentContent += token.content
    } else {
      parts.push(emitMergedSegment(currentColor, currentContent))
      currentColor = color
      currentContent = token.content
    }
  }

  parts.push(emitMergedSegment(currentColor, currentContent))
  return parts.join('')
}

function setBatchCacheEntry(key: string, htmlLines: string[]): void {
  let entryBytes = 0
  for (let i = 0; i < htmlLines.length; i++) {
    entryBytes += htmlLines[i].length * 2
  }
  if (entryBytes > MAX_BATCH_CACHE_BYTES) {
    return
  }

  const existing = batchHtmlCache.get(key)
  if (existing) {
    batchCacheBytes -= existing.bytes
    batchHtmlCache.delete(key)
  }

  while (batchHtmlCache.size >= MAX_BATCH_CACHE_ENTRIES || (batchHtmlCache.size > 0 && batchCacheBytes + entryBytes > MAX_BATCH_CACHE_BYTES)) {
    const oldestKey = batchHtmlCache.keys().next().value
    if (oldestKey === undefined) break
    const oldest = batchHtmlCache.get(oldestKey)
    if (oldest) {
      batchCacheBytes -= oldest.bytes
    }
    batchHtmlCache.delete(oldestKey)
  }

  batchHtmlCache.set(key, { htmlLines, bytes: entryBytes })
  batchCacheBytes += entryBytes
}

function setLineCacheEntry(key: string, html: string): void {
  if (lineHtmlCache.has(key)) {
    lineHtmlCache.delete(key)
  } else if (lineHtmlCache.size >= MAX_LINE_CACHE_ENTRIES) {
    const oldestKey = lineHtmlCache.keys().next().value
    if (oldestKey !== undefined) {
      lineHtmlCache.delete(oldestKey)
    }
  }
  lineHtmlCache.set(key, html)
}

/**
 * Clear both batch and single-line HTML highlight LRU caches.
 */
export function clearHighlightCache(): void {
  batchHtmlCache.clear()
  batchCacheBytes = 0
  lineHtmlCache.clear()
}

/**
 * Synchronously highlight multiple lines as a single multiline batch,
 * preserving grammar state across lines and returning escaped HTML per line.
 * Results are cached in a bounded LRU cache keyed by (theme, language, content).
 */
export function highlightLinesToHtmlSync(lines: string[], language: BundledLanguage | null): string[] {
  if (lines.length === 0) return []
  const normalizedLines = lines.map(line => line.replace(/\r?\n$/, ''))
  if (!language || !highlighterInstance) {
    return normalizedLines.map(escapeHtml)
  }

  const loadedLangs = highlighterInstance.getLoadedLanguages()
  if (!loadedLangs.includes(language)) {
    void ensureLanguageLoaded(language)
    return normalizedLines.map(escapeHtml)
  }

  const theme = getCurrentTheme()
  const joinedCode = normalizedLines.join('\n')
  const cacheKey = `${theme}\0${language}\0${joinedCode}`

  const cached = batchHtmlCache.get(cacheKey)
  if (cached) {
    // Refresh LRU recency
    batchHtmlCache.delete(cacheKey)
    batchHtmlCache.set(cacheKey, cached)
    return cached.htmlLines
  }

  try {
    const result = highlighterInstance.codeToTokens(joinedCode, {
      lang: language,
      theme,
    })
    const htmlLines = result.tokens.map(tokenLine => tokensToMergedHtml(tokenLine))
    setBatchCacheEntry(cacheKey, htmlLines)
    return htmlLines
  } catch (e) {
    console.warn('Failed to highlight lines:', e)
    return lines.map(escapeHtml)
  }
}

/**
 * Synchronously highlight a single line and return escaped HTML.
 * Results are cached in a bounded LRU cache keyed by (theme, language, line).
 */
export function highlightLineToHtmlSync(line: string, language: BundledLanguage | null): string {
  const normalizedLine = line.replace(/\r?\n$/, '')
  if (!language || !highlighterInstance) {
    return escapeHtml(normalizedLine)
  }

  const loadedLangs = highlighterInstance.getLoadedLanguages()
  if (!loadedLangs.includes(language)) {
    void ensureLanguageLoaded(language)
    return escapeHtml(normalizedLine)
  }

  const theme = getCurrentTheme()
  const cacheKey = `${theme}\0${language}\0${normalizedLine}`

  const cached = lineHtmlCache.get(cacheKey)
  if (cached !== undefined) {
    // Refresh LRU recency
    lineHtmlCache.delete(cacheKey)
    lineHtmlCache.set(cacheKey, cached)
    return cached
  }

  try {
    const result = highlighterInstance.codeToTokens(normalizedLine, {
      lang: language,
      theme,
    })
    const html = result.tokens.length === 0 ? '' : result.tokens.length === 1 ? tokensToMergedHtml(result.tokens[0]) : result.tokens.map(tokenLine => tokensToMergedHtml(tokenLine)).join('\n')
    setLineCacheEntry(cacheKey, html)
    return html
  } catch (e) {
    console.warn('Failed to highlight line:', e)
    return escapeHtml(line)
  }
}

/**
 * Highlight a single line of code and return tokens
 */
export async function highlightLine(line: string, language: BundledLanguage | null): Promise<HighlightToken[]> {
  if (!language) {
    return [{ content: line, color: 'inherit' }]
  }

  try {
    const loaded = await ensureLanguageLoaded(language)
    if (!loaded) {
      return [{ content: line, color: 'inherit' }]
    }

    const highlighter = await initHighlighter()
    const result = highlighter.codeToTokens(line, {
      lang: language,
      theme: getCurrentTheme(),
    })

    // Flatten tokens from all lines (should be just one line)
    const tokens: HighlightToken[] = []
    for (const tokenLine of result.tokens) {
      for (const token of tokenLine) {
        tokens.push({
          content: token.content,
          color: token.color || 'inherit',
        })
      }
    }

    return tokens
  } catch (e) {
    console.warn(`Failed to highlight line:`, e)
    return [{ content: line, color: 'inherit' }]
  }
}

/**
 * Highlight multiple lines of code (more efficient for full files)
 */
export async function highlightCode(code: string, language: BundledLanguage | null): Promise<HighlightToken[][]> {
  if (!language) {
    return code.split('\n').map(line => [{ content: line, color: 'inherit' }])
  }

  try {
    const loaded = await ensureLanguageLoaded(language)
    if (!loaded) {
      return code.split('\n').map(line => [{ content: line, color: 'inherit' }])
    }

    const highlighter = await initHighlighter()
    const result = highlighter.codeToTokens(code, {
      lang: language,
      theme: getCurrentTheme(),
    })

    return result.tokens.map(tokenLine =>
      tokenLine.map(token => ({
        content: token.content,
        color: token.color || 'inherit',
      })),
    )
  } catch (e) {
    console.warn(`Failed to highlight code:`, e)
    return code.split('\n').map(line => [{ content: line, color: 'inherit' }])
  }
}

/**
 * Synchronous highlight using cached highlighter (for use in render methods)
 * Falls back to plain text if highlighter not ready
 */
export function highlightLineSync(line: string, language: BundledLanguage | null): HighlightToken[] {
  if (!language || !highlighterInstance) {
    return [{ content: line, color: 'inherit' }]
  }

  try {
    // Check if language is loaded
    const loadedLangs = highlighterInstance.getLoadedLanguages()
    if (!loadedLangs.includes(language)) {
      // Trigger async load for next time
      ensureLanguageLoaded(language)
      return [{ content: line, color: 'inherit' }]
    }

    const result = highlighterInstance.codeToTokens(line, {
      lang: language,
      theme: getCurrentTheme(),
    })

    const tokens: HighlightToken[] = []
    for (const tokenLine of result.tokens) {
      for (const token of tokenLine) {
        tokens.push({
          content: token.content,
          color: token.color || 'inherit',
        })
      }
    }

    return tokens
  } catch {
    return [{ content: line, color: 'inherit' }]
  }
}

/**
 * Preload a language for future use
 */
export function preloadLanguage(language: BundledLanguage): Promise<boolean> {
  return ensureLanguageLoaded(language)
}

/**
 * Get list of all supported languages
 */
export function getSupportedLanguages(): string[] {
  return Object.keys(bundledLanguages)
}
