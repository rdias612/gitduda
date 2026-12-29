import { expect } from '@open-wc/testing'
import { codeStyles } from '../../styles/code-styles.ts'
import {
  clearHighlightCache,
  detectLanguage,
  escapeHtml,
  getCurrentTheme,
  getSupportedLanguages,
  highlightLinesToHtmlSync,
  highlightLineToHtmlSync,
  initHighlighter,
  preloadLanguage,
  TOKEN_COLOR_CLASS_MAP,
  tokensToMergedHtml,
} from '../shiki-highlighter.ts'

describe('shiki-highlighter', () => {
  describe('detectLanguage', () => {
    it('should return null for empty path', () => {
      expect(detectLanguage('')).to.be.null
    })

    it('should detect JavaScript from .js extension', () => {
      expect(detectLanguage('app.js')).to.equal('javascript')
    })

    it('should detect TypeScript from .ts extension', () => {
      expect(detectLanguage('main.ts')).to.equal('typescript')
    })

    it('should detect TSX from .tsx extension', () => {
      expect(detectLanguage('component.tsx')).to.equal('tsx')
    })

    it('should detect JSX from .jsx extension', () => {
      expect(detectLanguage('component.jsx')).to.equal('jsx')
    })

    it('should detect Python from .py extension', () => {
      expect(detectLanguage('script.py')).to.equal('python')
    })

    it('should detect Rust from .rs extension', () => {
      expect(detectLanguage('lib.rs')).to.equal('rust')
    })

    it('should detect Go from .go extension', () => {
      expect(detectLanguage('main.go')).to.equal('go')
    })

    it('should detect JSON from .json extension', () => {
      expect(detectLanguage('package.json')).to.equal('json')
    })

    it('should detect YAML from .yaml extension', () => {
      expect(detectLanguage('config.yaml')).to.equal('yaml')
    })

    it('should detect YAML from .yml extension', () => {
      expect(detectLanguage('config.yml')).to.equal('yaml')
    })

    it('should detect TOML from .toml extension', () => {
      expect(detectLanguage('Cargo.toml')).to.equal('toml')
    })

    it('should detect Markdown from .md extension', () => {
      expect(detectLanguage('README.md')).to.equal('markdown')
    })

    it('should detect HTML from .html extension', () => {
      expect(detectLanguage('index.html')).to.equal('html')
    })

    it('should detect CSS from .css extension', () => {
      expect(detectLanguage('styles.css')).to.equal('css')
    })

    it('should detect SCSS from .scss extension', () => {
      expect(detectLanguage('styles.scss')).to.equal('scss')
    })

    it('should detect SQL from .sql extension', () => {
      expect(detectLanguage('query.sql')).to.equal('sql')
    })

    it('should detect Bash from .sh extension', () => {
      expect(detectLanguage('build.sh')).to.equal('bash')
    })

    it('should detect C from .c extension', () => {
      expect(detectLanguage('main.c')).to.equal('c')
    })

    it('should detect C headers as C', () => {
      expect(detectLanguage('header.h')).to.equal('c')
    })

    it('should detect C++ from .cpp extension', () => {
      expect(detectLanguage('main.cpp')).to.equal('cpp')
    })

    it('should detect C# from .cs extension', () => {
      expect(detectLanguage('Program.cs')).to.equal('csharp')
    })

    it('should detect Java from .java extension', () => {
      expect(detectLanguage('App.java')).to.equal('java')
    })

    it('should detect Kotlin from .kt extension', () => {
      expect(detectLanguage('Main.kt')).to.equal('kotlin')
    })

    it('should detect Swift from .swift extension', () => {
      expect(detectLanguage('App.swift')).to.equal('swift')
    })

    it('should detect Ruby from .rb extension', () => {
      expect(detectLanguage('app.rb')).to.equal('ruby')
    })

    it('should detect PHP from .php extension', () => {
      expect(detectLanguage('index.php')).to.equal('php')
    })

    it('should detect .csproj as xml', () => {
      expect(detectLanguage('project.csproj')).to.equal('xml')
    })

    it('should detect .wxs as xml', () => {
      expect(detectLanguage('installer.wxs')).to.equal('xml')
    })

    it('should detect Vue from .vue extension', () => {
      expect(detectLanguage('App.vue')).to.equal('vue')
    })

    it('should detect Svelte from .svelte extension', () => {
      expect(detectLanguage('App.svelte')).to.equal('svelte')
    })

    it('should detect Docker from .dockerfile extension', () => {
      expect(detectLanguage('app.dockerfile')).to.equal('dockerfile')
    })

    it('should detect diff from .diff extension', () => {
      expect(detectLanguage('changes.diff')).to.equal('diff')
    })

    it('should detect Dockerfile by filename', () => {
      expect(detectLanguage('Dockerfile')).to.equal('dockerfile')
    })

    it('should detect Makefile by filename', () => {
      expect(detectLanguage('Makefile')).to.equal('makefile')
    })

    it('should detect Gemfile as ruby', () => {
      expect(detectLanguage('Gemfile')).to.equal('ruby')
    })

    it('should detect .gitignore as ini', () => {
      expect(detectLanguage('.gitignore')).to.equal('ini')
    })

    it('should detect tsconfig.json as jsonc', () => {
      expect(detectLanguage('tsconfig.json')).to.equal('jsonc')
    })

    it('should detect .env as dotenv', () => {
      expect(detectLanguage('.env')).to.equal('dotenv')
    })

    it('should handle paths with directories', () => {
      expect(detectLanguage('src/components/App.tsx')).to.equal('tsx')
    })

    it('should return null for files with no known extension', () => {
      expect(detectLanguage('unknown.xyz123')).to.be.null
    })

    it('should detect lock files as toml', () => {
      expect(detectLanguage('Cargo.lock')).to.equal('toml')
    })

    it('should detect GraphQL from .graphql extension', () => {
      expect(detectLanguage('schema.graphql')).to.equal('graphql')
    })

    it('should detect Elixir from .ex extension', () => {
      expect(detectLanguage('app.ex')).to.equal('elixir')
    })

    it('should detect Haskell from .hs extension', () => {
      expect(detectLanguage('main.hs')).to.equal('haskell')
    })

    it('should detect PowerShell from .ps1 extension', () => {
      expect(detectLanguage('script.ps1')).to.equal('powershell')
    })
  })

  describe('getCurrentTheme', () => {
    it('should return a valid theme string', () => {
      const theme = getCurrentTheme()
      expect(['github-dark', 'github-light']).to.include(theme)
    })

    it('should fall back to system preference when no data-theme is set', () => {
      document.documentElement.removeAttribute('data-theme')
      const theme = getCurrentTheme()
      // Result depends on browser's prefers-color-scheme setting
      const prefersLight = window.matchMedia('(prefers-color-scheme: light)').matches
      expect(theme).to.equal(prefersLight ? 'github-light' : 'github-dark')
    })

    it('should respect data-theme=light attribute', () => {
      document.documentElement.setAttribute('data-theme', 'light')
      expect(getCurrentTheme()).to.equal('github-light')
      document.documentElement.removeAttribute('data-theme')
    })

    it('should respect data-theme=dark attribute', () => {
      document.documentElement.setAttribute('data-theme', 'dark')
      expect(getCurrentTheme()).to.equal('github-dark')
      document.documentElement.removeAttribute('data-theme')
    })
  })

  describe('getSupportedLanguages', () => {
    it('should return an array of language strings', () => {
      const langs = getSupportedLanguages()
      expect(langs).to.be.an('array')
      expect(langs.length).to.be.greaterThan(0)
    })

    it('should include common languages', () => {
      const langs = getSupportedLanguages()
      expect(langs).to.include('javascript')
      expect(langs).to.include('typescript')
      expect(langs).to.include('python')
      expect(langs).to.include('rust')
      expect(langs).to.include('go')
    })
  })

  describe('escapeHtml', () => {
    it('should escape &, <, >, " and single quotes', () => {
      expect(escapeHtml(`<script>alert("xss" & '1')</script>`)).to.equal('&lt;script&gt;alert(&quot;xss&quot; &amp; &#39;1&#39;)&lt;/script&gt;')
      expect(escapeHtml('<img src=x onerror=1>')).to.equal('&lt;img src=x onerror=1&gt;')
    })
  })

  describe('tokensToMergedHtml and palette', () => {
    it('should declare all 23 palette classes in codeStyles', () => {
      const entries = Object.entries(TOKEN_COLOR_CLASS_MAP)
      expect(entries.length).to.equal(23)
      for (const [hex, cls] of entries) {
        expect(codeStyles.cssText).to.include(`.${cls}`)
        expect(codeStyles.cssText.toLowerCase()).to.include(hex)
      }
    })

    it('should merge adjacent tokens with the same color into a single span', () => {
      const html = tokensToMergedHtml([
        { content: 'const', color: '#F97583' },
        { content: ' ', color: '#f97583' },
        { content: 'x', color: '#79B8FF' },
        { content: ' = 1', color: '#79b8ff' },
      ])
      expect(html).to.equal('<span class="tok-19">const </span><span class="tok-8">x = 1</span>')
    })

    it('should emit plain escaped text without span for inherit or empty color', () => {
      const html = tokensToMergedHtml([{ content: 'a < b', color: 'inherit' }, { content: ' && ', color: '' }, { content: 'c > d' }])
      expect(html).to.equal('a &lt; b &amp;&amp; c &gt; d')
      expect(html).to.not.include('<span')
    })

    it('should fall back to inline style only for valid hex colors outside palette', () => {
      const html = tokensToMergedHtml([
        { content: 'valid', color: '#123456' },
        { content: 'bad', color: 'red;background:url(javascript:alert(1))' },
        { content: 'proto', color: 'toString' },
      ])
      expect(html).to.equal('<span style="color:#123456">valid</span>badproto')
    })

    it('should escape XSS payloads inside token content', () => {
      const html = tokensToMergedHtml([
        { content: '<script>alert(1)</script>', color: '#f97583' },
        { content: '<img src=x onerror=1>', color: '#123456' },
      ])
      expect(html).to.not.include('<script>')
      expect(html).to.not.include('<img')
      expect(html).to.include('&lt;script&gt;alert(1)&lt;/script&gt;')
      expect(html).to.include('&lt;img src=x onerror=1&gt;')
    })
  })

  describe('JS engine, on-demand loading, batch highlighting and LRU cache', () => {
    afterEach(() => {
      clearHighlightCache()
      document.documentElement.removeAttribute('data-theme')
    })

    it('should initialize with JS engine and zero preloaded languages', async () => {
      const highlighter = await initHighlighter()
      expect(highlighter.getLoadedLanguages()).to.deep.equal([])
    })

    it('should fall back to escaped HTML when language is not yet loaded and load on demand', async () => {
      await initHighlighter()
      const unsafeLine = '<script>alert(1)</script>'
      // Language not loaded yet -> safe escaped fallback
      const fallback = highlightLineToHtmlSync(unsafeLine, 'typescript')
      expect(fallback).to.equal('&lt;script&gt;alert(1)&lt;/script&gt;')

      const loaded = await preloadLanguage('typescript')
      expect(loaded).to.be.true

      const highlighter = await initHighlighter()
      expect(highlighter.getLoadedLanguages()).to.include('typescript')
    })

    it('should preserve multiline grammar state in highlightLinesToHtmlSync and use .tok-* classes', async () => {
      await preloadLanguage('typescript')
      document.documentElement.setAttribute('data-theme', 'dark')

      const lines = ['/* start comment', '   still inside comment */', 'const x = 1']
      const htmlLines = highlightLinesToHtmlSync(lines, 'typescript')

      expect(htmlLines).to.have.lengthOf(3)
      // Both lines of the block comment share the github-dark comment color (#6a737d -> tok-6)
      expect(htmlLines[0]).to.include('class="tok-6"')
      expect(htmlLines[1]).to.include('class="tok-6"')
      // Palette colors must use classes instead of inline style="color:..."
      expect(htmlLines[2]).to.include('class="tok-')
      expect(htmlLines[2]).to.not.include('style="color:')
    })

    it('should reflect theme switches between light and dark without stale cache hits', async () => {
      await preloadLanguage('typescript')
      const lines = ['const value = "hello"']

      document.documentElement.setAttribute('data-theme', 'dark')
      const darkHtml = highlightLinesToHtmlSync(lines, 'typescript')

      document.documentElement.setAttribute('data-theme', 'light')
      const lightHtml = highlightLinesToHtmlSync(lines, 'typescript')

      expect(darkHtml[0]).to.not.equal(lightHtml[0])
      expect(darkHtml[0]).to.include('class="tok-19"') // #f97583 keyword in github-dark
      expect(lightHtml[0]).to.include('class="tok-14"') // #d73a49 keyword in github-light
    })

    it('should avoid repeated Shiki tokenization on cache hit and evict oldest entries on LRU overflow', async () => {
      await preloadLanguage('typescript')
      document.documentElement.setAttribute('data-theme', 'dark')
      clearHighlightCache()

      const highlighter = await initHighlighter()
      const originalCodeToTokens = highlighter.codeToTokens.bind(highlighter)
      let callCount = 0
      highlighter.codeToTokens = ((...args: Parameters<typeof highlighter.codeToTokens>) => {
        callCount++
        return originalCodeToTokens(...args)
      }) as typeof highlighter.codeToTokens

      try {
        // First call populates cache
        const first = highlightLinesToHtmlSync(['const a = 0'], 'typescript')
        expect(callCount).to.equal(1)

        // Second identical call must hit cache (no extra codeToTokens call)
        const second = highlightLinesToHtmlSync(['const a = 0'], 'typescript')
        expect(callCount).to.equal(1)
        expect(second).to.deep.equal(first)

        // Fill 12 more distinct batches to evict 'const a = 0' (MAX_BATCH_CACHE_ENTRIES = 12)
        for (let i = 1; i <= 12; i++) {
          highlightLinesToHtmlSync([`const a = ${i}`], 'typescript')
        }
        expect(callCount).to.equal(13)

        // Re-requesting the evicted first batch must re-tokenize
        highlightLinesToHtmlSync(['const a = 0'], 'typescript')
        expect(callCount).to.equal(14)
      } finally {
        highlighter.codeToTokens = originalCodeToTokens
      }
    })

    it('should prevent XSS in highlightLinesToHtmlSync and highlightLineToHtmlSync', async () => {
      await preloadLanguage('typescript')
      document.documentElement.setAttribute('data-theme', 'dark')

      const payloads = ['const a = "<script>alert(1)</script>"', 'const b = `<img src=x onerror=1>`', `const c = "&'<>\\""`]

      const batchHtml = highlightLinesToHtmlSync(payloads, 'typescript')
      for (const html of batchHtml) {
        expect(html).to.not.include('<script>')
        expect(html).to.not.include('<img')
      }
      expect(batchHtml[0]).to.include('&lt;script&gt;alert(1)&lt;/script&gt;')
      expect(batchHtml[1]).to.include('&lt;img src=x onerror=1&gt;')

      const singleHtml = highlightLineToHtmlSync(payloads[0], 'typescript')
      expect(singleHtml).to.not.include('<script>')
      expect(singleHtml).to.include('&lt;script&gt;alert(1)&lt;/script&gt;')

      // Null language fallback must also escape HTML
      expect(highlightLineToHtmlSync('<img src=x onerror=1>', null)).to.equal('&lt;img src=x onerror=1&gt;')
      expect(highlightLinesToHtmlSync(['<script>alert(1)</script>'], null)).to.deep.equal(['&lt;script&gt;alert(1)&lt;/script&gt;'])
    })

    it('should strip trailing LF and CRLF newlines without duplicating or shifting lines', async () => {
      await preloadLanguage('java')
      document.documentElement.setAttribute('data-theme', 'dark')
      clearHighlightCache()

      const lfLines = ['int a = 1;\n', 'int b = 2;\n', '\n', 'int c = 3;\n']
      const crlfLines = ['int a = 1;\r\n', 'int b = 2;\r\n', '\r\n', 'int c = 3;\r\n']
      const plainLines = ['int a = 1;', 'int b = 2;', '', 'int c = 3;']

      const plainHtml = highlightLinesToHtmlSync(plainLines, 'java')
      const lfHtml = highlightLinesToHtmlSync(lfLines, 'java')
      const crlfHtml = highlightLinesToHtmlSync(crlfLines, 'java')

      expect(lfHtml).to.have.lengthOf(4)
      expect(crlfHtml).to.have.lengthOf(4)
      expect(lfHtml).to.deep.equal(plainHtml)
      expect(crlfHtml).to.deep.equal(plainHtml)

      expect(highlightLineToHtmlSync('int a = 1;\n', 'java')).to.equal(highlightLineToHtmlSync('int a = 1;', 'java'))
      expect(highlightLineToHtmlSync('int a = 1;\r\n', 'java')).to.equal(highlightLineToHtmlSync('int a = 1;', 'java'))
      expect(highlightLinesToHtmlSync(['int a = 1;\n', 'int b = 2;\r\n'], null)).to.deep.equal(['int a = 1;', 'int b = 2;'])
    })
  })
})
