import { html, LitElement, TemplateResult } from 'lit'
import { state } from 'lit/decorators.js'
import { unsafeHTML } from 'lit/directives/unsafe-html.js'
import type { BundledLanguage } from 'shiki'
import type { InlineDiffSegment } from '../utils/diff-utils.ts'
import { detectLanguage, highlightLinesToHtmlSync, highlightLineToHtmlSync, preloadLanguage } from '../utils/shiki-highlighter.ts'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Constructor<T = object> = new (...args: any[]) => T

export interface CodeRenderMixinInterface {
  codeLanguage: BundledLanguage | null
  initCodeLanguage(filePath: string): Promise<void>
  highlightLinesBatch(lines: string[]): string[]
  renderPrecomputedHighlight(highlightedHtml: string): TemplateResult
  renderHighlightedContent(content: string): TemplateResult
  renderInlineWhitespaceContent(segments: InlineDiffSegment[]): TemplateResult
}

/**
 * Lit mixin providing shared syntax highlighting and code rendering logic.
 *
 * Adds:
 * - `codeLanguage` reactive state property
 * - `initCodeLanguage(filePath)` to initialize the highlighter and detect language
 * - `highlightLinesBatch(lines)` to tokenize multiple lines as a single multiline batch
 * - `renderPrecomputedHighlight(highlightedHtml)` to render pre-highlighted escaped HTML
 * - `renderHighlightedContent(content)` to render syntax-highlighted HTML for a single line
 * - `renderInlineWhitespaceContent(segments)` to render inline whitespace diff segments
 * - Automatic re-render when `document.documentElement[data-theme]` changes
 */
export const CodeRenderMixin = <T extends Constructor<LitElement>>(superClass: T) => {
  class CodeRenderMixinClass extends superClass {
    @state() codeLanguage: BundledLanguage | null = null
    private codeLanguageRequestId = 0
    private themeObserver: MutationObserver | null = null

    connectedCallback(): void {
      super.connectedCallback()
      if (this.themeObserver) {
        this.themeObserver.disconnect()
        this.themeObserver = null
      }
      if (typeof document !== 'undefined' && typeof MutationObserver !== 'undefined') {
        this.themeObserver = new MutationObserver(() => {
          this.requestUpdate()
        })
        this.themeObserver.observe(document.documentElement, {
          attributes: true,
          attributeFilter: ['data-theme'],
        })
      }
    }

    disconnectedCallback(): void {
      super.disconnectedCallback()
      this.themeObserver?.disconnect()
      this.themeObserver = null
    }

    /**
     * Apply syntax highlighting when the selected file's grammar is ready.
     */
    async initCodeLanguage(filePath: string): Promise<void> {
      const requestId = ++this.codeLanguageRequestId
      const language = detectLanguage(filePath)
      if (language === this.codeLanguage) return

      this.codeLanguage = null
      if (language && (await preloadLanguage(language)) && requestId === this.codeLanguageRequestId) {
        this.codeLanguage = language
      }
    }

    /**
     * Tokenize multiple lines in a single multiline batch, preserving grammar state
     * across lines and returning escaped HTML per line.
     */
    highlightLinesBatch(lines: string[]): string[] {
      return highlightLinesToHtmlSync(lines, this.codeLanguage)
    }

    /**
     * Render pre-highlighted, HTML-escaped line output using a single unsafeHTML directive.
     */
    renderPrecomputedHighlight(highlightedHtml: string): TemplateResult {
      return html`${unsafeHTML(highlightedHtml)}`
    }

    /**
     * Render a line of code with syntax highlighting.
     * Returns a TemplateResult with a single unsafeHTML directive backed by the line cache.
     */
    renderHighlightedContent(content: string): TemplateResult {
      return html`${unsafeHTML(highlightLineToHtmlSync(content, this.codeLanguage))}`
    }

    /**
     * Render inline whitespace diff segments.
     * Unchanged segments get syntax highlighting; added/removed segments
     * get the `.code-ws-highlight` class with appropriate visual treatment.
     */
    renderInlineWhitespaceContent(segments: InlineDiffSegment[]): TemplateResult {
      return html`${segments.map(seg => {
        if (seg.type === 'unchanged') {
          return html`${this.renderHighlightedContent(seg.text)}`
        }
        if (seg.type === 'added') {
          return html`<span class="code-ws-highlight">${seg.text || '\u00a0'}</span>`
        }
        // 'removed' segments: show as highlighted strikethrough
        return html`<span class="code-ws-highlight" style="text-decoration: line-through; opacity: 0.6;">${seg.text || '\u00a0'}</span>`
      })}`
    }
  }

  return CodeRenderMixinClass as Constructor<CodeRenderMixinInterface> & T
}
