import { localized, msg, str } from '@lit/localize'
import { css, html, LitElement, nothing, svg, type PropertyValues } from 'lit'
import { customElement, property, state } from 'lit/decorators.js'
import { getAppLocale } from '../../i18n/index.ts'
import { getRepositoryActivity, type ActivityRange, type RepositoryActivity } from '../../services/git/repository.ts'
import { sharedStyles } from '../../styles/shared-styles.ts'
import { formatFileSize } from '../../utils/format.ts'

export interface ActivityGraphPeriod extends ActivityRange {
  repositoryPath: string
  refName: string
}

type Preset = 7 | 30 | 'custom'

interface ActivityPoint {
  dateFrom: string
  dateTo: string
  commits: number
}

const DAY_MS = 86_400_000
const CHART_WIDTH = 480
const CHART_HEIGHT = 132
const MAX_CHART_POINTS = 60
const REFRESH_DEBOUNCE_MS = 300

function localDateKey(date: Date): string {
  return [String(date.getFullYear()).padStart(4, '0'), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-')
}

function recentRange(days: number): ActivityRange {
  const today = new Date()
  const first = new Date(today)
  first.setDate(today.getDate() - days + 1)
  return { dateFrom: localDateKey(first), dateTo: localDateKey(today) }
}

function calendarDay(date: string): number {
  return Date.parse(`${date}T00:00:00Z`) / DAY_MS
}

function dateKey(day: number): string {
  return new Date(day * DAY_MS).toISOString().slice(0, 10)
}

function calendarRangeLabel(range: ActivityRange, full: boolean): string {
  const formatter = new Intl.DateTimeFormat(getAppLocale(), {
    timeZone: 'UTC',
    day: 'numeric',
    month: 'short',
    ...(full ? { year: 'numeric' } : {}),
  })
  return formatter.formatRange(new Date(calendarDay(range.dateFrom) * DAY_MS), new Date(calendarDay(range.dateTo) * DAY_MS))
}

function activityTimeline(range: ActivityRange, activity: RepositoryActivity) {
  const start = calendarDay(range.dateFrom)
  const end = calendarDay(range.dateTo)
  const interval = Math.max(1, Math.ceil((end - start + 1) / MAX_CHART_POINTS))
  const points: ActivityPoint[] = []
  for (let day = start; day <= end; day += interval) {
    points.push({ dateFrom: dateKey(day), dateTo: dateKey(Math.min(end, day + interval - 1)), commits: 0 })
  }
  for (const { date, commits } of activity.dailyCounts) {
    const offset = Math.floor((calendarDay(date) - start) / interval)
    if (points[offset]) points[offset].commits += commits
  }
  return { points, interval }
}

@customElement('gn-analytics-panel')
@localized()
export class GnAnalyticsPanel extends LitElement {
  static styles = [
    sharedStyles,
    css`
      :host {
        display: flex;
        flex: 1;
        min-width: 0;
        min-height: 0;
      }

      .content {
        flex: 1;
        min-width: 0;
        min-height: 0;
        overflow: auto;
        overscroll-behavior: contain;
        scrollbar-gutter: stable;
        scrollbar-width: thin;
        scrollbar-color: var(--color-text-muted) transparent;
      }

      .activity {
        box-sizing: border-box;
        width: min(100%, 1460px);
        margin-inline: auto;
        padding: var(--spacing-md);
      }

      h2,
      p,
      dl,
      dd {
        margin: 0;
      }
      h2 {
        font-size: var(--font-size-sm);
        font-weight: var(--font-weight-semibold);
      }
      .muted {
        color: var(--color-text-secondary);
      }
      .scope,
      .period-switch,
      .custom-range,
      .card-heading {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: var(--spacing-xs);
      }
      .scope {
        margin-bottom: var(--spacing-sm);
      }
      .period-switch {
        gap: 2px;
      }
      .period-label {
        font-size: var(--font-size-xs);
      }

      .branch,
      button,
      input {
        padding: 4px 8px;
        border: 1px solid var(--color-border);
        border-radius: var(--radius-sm);
        background: var(--color-bg-secondary);
        color: var(--color-text-primary);
        font: inherit;
        font-size: var(--font-size-xs);
      }
      .branch {
        overflow-wrap: anywhere;
      }
      .branch strong {
        font-family: var(--font-family-mono);
      }
      button {
        cursor: pointer;
      }
      button:hover:not(:disabled) {
        background: var(--color-bg-hover);
      }
      button[aria-pressed='true'] {
        border-color: var(--color-primary);
        background: var(--color-primary-bg);
        color: var(--color-primary);
      }
      button:disabled {
        cursor: default;
      }
      .refresh-btn {
        margin-inline-start: auto;
      }
      .custom-range {
        margin-bottom: var(--spacing-sm);
      }
      .custom-range[hidden] {
        display: none;
      }
      .custom-range label {
        display: inline-flex;
        align-items: center;
        gap: 4px;
      }
      .custom-range input {
        color-scheme: light dark;
      }
      .range-error,
      .error {
        color: var(--color-error-text, var(--color-error));
      }
      .notice,
      .empty,
      .error {
        padding: var(--spacing-sm);
        font-size: var(--font-size-sm);
      }

      .metrics {
        display: grid;
        grid-template-columns: repeat(3, minmax(0, 1fr));
        gap: var(--spacing-sm);
        margin-bottom: var(--spacing-sm);
      }
      .stat-card,
      .card {
        min-width: 0;
        border: 1px solid var(--color-border);
        border-radius: var(--radius-md);
        background: var(--color-bg-secondary);
      }
      .stat-card {
        display: flex;
        flex-direction: column;
        padding: 8px 12px;
      }
      .stat-card dt {
        order: 1;
        color: var(--color-text-secondary);
        font-size: var(--font-size-xs);
      }
      .stat-value {
        font-size: var(--font-size-xl);
        font-weight: var(--font-weight-semibold);
      }
      .stat-value,
      .file-count,
      .y-axis {
        font-variant-numeric: tabular-nums;
      }

      .panels {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(min(340px, 100%), 1fr));
        align-items: start;
        gap: var(--spacing-sm);
      }
      .card-heading {
        justify-content: space-between;
        padding: 8px 12px;
        border-bottom: 1px solid var(--color-border);
      }
      .card-heading > span {
        font-size: var(--font-size-xs);
      }
      .text-button {
        padding: 2px 4px;
        border-color: transparent;
        color: var(--color-primary);
        text-decoration: underline;
      }

      .chart {
        margin: 0;
        padding: 12px;
      }
      .chart-grid {
        display: grid;
        grid-template-columns: auto minmax(0, 1fr);
        gap: 6px;
      }
      .y-axis {
        min-width: 22px;
        position: relative;
        height: ${CHART_HEIGHT}px;
        font-size: var(--font-size-xs);
      }
      .y-axis span {
        position: absolute;
        right: 0;
        transform: translateY(-50%);
        white-space: nowrap;
      }
      .chart svg {
        display: block;
        width: 100%;
        height: ${CHART_HEIGHT}px;
        overflow: visible;
      }
      .chart-gridline {
        stroke: var(--color-border);
      }
      .chart-area {
        fill: var(--color-primary-bg);
      }
      .chart-line {
        stroke: var(--color-primary);
        stroke-width: 2;
        stroke-linejoin: round;
        fill: none;
      }
      .chart-mark {
        fill: var(--color-primary);
      }
      .chart-guide {
        stroke: var(--color-text-secondary);
        stroke-dasharray: 3 3;
      }
      .x-axis {
        position: relative;
        height: 1.4em;
        margin-top: 4px;
      }
      .x-axis span {
        position: absolute;
        transform: translateX(-50%);
        white-space: nowrap;
      }
      .x-axis span:first-child:not(:only-child) {
        transform: none;
      }
      .x-axis span:last-child:not(:only-child) {
        transform: translateX(-100%);
      }
      .x-axis,
      .chart figcaption {
        font-size: var(--font-size-xs);
        color: var(--color-text-secondary);
      }
      .chart figcaption {
        margin-top: var(--spacing-xs);
        min-height: 1.4em;
      }
      .daily-data {
        border-top: 1px solid var(--color-border);
      }
      summary {
        padding: 8px 12px;
        cursor: pointer;
      }
      .daily-data > summary {
        color: var(--color-primary);
      }
      .daily-table {
        width: calc(100% - 24px);
        margin: 0 12px 12px;
        border-collapse: collapse;
        text-align: start;
        font-size: var(--font-size-xs);
      }
      .daily-table td,
      .daily-table th {
        border-top: 1px solid var(--color-border);
        padding: 5px 3px;
        text-align: start;
      }
      .daily-table tr > :last-child {
        text-align: end;
      }

      .files {
        padding-inline: 12px;
      }
      .file-row {
        display: grid;
        grid-template-columns: minmax(0, 1fr) auto minmax(62px, auto);
        align-items: center;
        gap: 12px;
        padding: 7px 0;
        border-bottom: 1px solid var(--color-border);
        font-size: var(--font-size-xs);
      }
      .file-row:last-child {
        border-bottom: 0;
      }
      .file-heading {
        color: var(--color-text-secondary);
      }
      .file-path {
        overflow-wrap: anywhere;
      }
      .file-path strong {
        font-family: var(--font-family-mono);
      }
      .file-path small {
        display: block;
        color: var(--color-text-secondary);
      }
      .file-row button {
        justify-self: end;
      }

      .inventory {
        margin-top: var(--spacing-sm);
      }
      .inventory dl {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(min(135px, 100%), 1fr));
        gap: var(--spacing-sm);
        padding: 0 12px 12px;
        font-size: var(--font-size-xs);
      }
      .inventory dt {
        color: var(--color-text-secondary);
      }
      .inventory dd {
        font-weight: var(--font-weight-semibold);
      }
    `,
  ]

  @property({ type: String }) repositoryPath: string | null = null
  @property({ type: String }) branchRef = 'HEAD'
  @property({ type: String }) branchName = 'HEAD'
  @property({ type: Boolean }) active = true
  @state() private preset: Preset = 30
  @state() private range = recentRange(30)
  @state() private loading = false
  @state() private error: string | null = null
  @state() private rangeError = false
  @state() private activity: RepositoryActivity | null = null
  @state() private hoverIndex: number | null = null

  private requestVersion = 0
  private needsReload = true
  private refreshTimer: ReturnType<typeof setTimeout> | null = null
  private timeline: ReturnType<typeof activityTimeline> | null = null

  connectedCallback(): void {
    super.connectedCallback()
    window.addEventListener('repository-refresh', this.handleRepositoryRefresh)
    if (this.hasUpdated && this.active) this.refresh()
  }

  disconnectedCallback(): void {
    super.disconnectedCallback()
    window.removeEventListener('repository-refresh', this.handleRepositoryRefresh)
    this.cancelRefresh()
    this.requestVersion++
    this.needsReload = true
  }

  protected updated(changed: PropertyValues): void {
    if (changed.has('repositoryPath') || changed.has('branchRef') || changed.has('range')) {
      this.cancelRefresh()
      this.requestVersion++
      this.activity = null
      this.timeline = null
      this.hoverIndex = null
      this.error = null
      this.loading = false
      this.needsReload = true
      if (this.active) void this.loadActivity()
    } else if (changed.has('active')) {
      this.cancelRefresh()
      if (this.active && this.needsReload) this.refresh()
    }
  }

  private cancelRefresh(): void {
    if (this.refreshTimer === null) return
    clearTimeout(this.refreshTimer)
    this.refreshTimer = null
  }

  private handleRepositoryRefresh = (event: Event): void => {
    if (!this.repositoryPath) return
    const detail = (event as CustomEvent<{ repoPath?: string; source?: string }>).detail
    if (detail?.source === 'sidebar-panel' || (detail?.repoPath && detail.repoPath !== this.repositoryPath)) return
    this.needsReload = true
    if (!this.active) return
    this.cancelRefresh()
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null
      if (this.active && this.needsReload) this.refresh()
    }, REFRESH_DEBOUNCE_MS)
  }

  private refresh(): void {
    this.cancelRefresh()
    if (this.preset !== 'custom') {
      const currentRange = recentRange(this.preset)
      if (currentRange.dateTo !== this.range.dateTo || currentRange.dateFrom !== this.range.dateFrom) {
        this.range = currentRange
        return
      }
    }
    void this.loadActivity()
  }

  private async loadActivity(): Promise<void> {
    const repositoryPath = this.repositoryPath
    if (!repositoryPath) return
    const ref = this.branchRef
    const range = this.range
    const version = ++this.requestVersion
    const isCurrent = () => this.isConnected && this.requestVersion === version && this.repositoryPath === repositoryPath && this.branchRef === ref && this.range === range
    this.needsReload = false
    this.loading = true
    this.error = null
    try {
      const result = await getRepositoryActivity(repositoryPath, ref, range)
      if (!isCurrent()) return
      if (result.success && result.data) {
        this.timeline = activityTimeline(range, result.data)
        this.activity = result.data
        this.hoverIndex = null
      } else {
        this.error = result.error?.message ?? msg('Failed to load repository activity')
      }
    } catch (error) {
      if (isCurrent()) this.error = error instanceof Error ? error.message : msg('Failed to load repository activity')
    } finally {
      if (isCurrent()) this.loading = false
    }
  }

  private selectPreset(preset: Preset): void {
    this.preset = preset
    this.rangeError = false
    if (preset === 'custom') return
    const range = recentRange(preset)
    if (range.dateFrom !== this.range.dateFrom || range.dateTo !== this.range.dateTo) this.range = range
  }

  private applyCustomRange(event: SubmitEvent): void {
    event.preventDefault()
    const form = new FormData(event.currentTarget as HTMLFormElement)
    const dateFrom = String(form.get('from') ?? '')
    const dateTo = String(form.get('to') ?? '')
    const first = calendarDay(dateFrom)
    const last = calendarDay(dateTo)
    this.rangeError = !Number.isFinite(first) || !Number.isFinite(last) || first > last
    if (this.rangeError) return
    if (dateFrom !== this.range.dateFrom || dateTo !== this.range.dateTo) this.range = { dateFrom, dateTo }
  }

  private showPeriodInGraph(): void {
    if (!this.repositoryPath) return
    this.dispatchEvent(
      new CustomEvent<ActivityGraphPeriod>('show-activity-period', {
        detail: { repositoryPath: this.repositoryPath, refName: this.branchRef, ...this.range },
        bubbles: true,
        composed: true,
      }),
    )
  }

  private showFileHistory(filePath: string): void {
    this.dispatchEvent(
      new CustomEvent('show-file-history', {
        detail: { filePath },
        bubbles: true,
        composed: true,
      }),
    )
  }

  private pointAtPointer(event: PointerEvent, count: number): void {
    const { left, width } = (event.currentTarget as SVGSVGElement).getBoundingClientRect()
    const fraction = Math.max(0, Math.min(1, (event.clientX - left) / width))
    this.hoverIndex = Math.round(fraction * (count - 1))
  }

  private renderChart(points: ActivityPoint[], interval: number) {
    const peak = points.reduce((highest, point) => (point.commits > highest.commits ? point : highest))
    const step = Math.max(1, Math.ceil(peak.commits / 4))
    const maximum = Math.max(3, Math.ceil(peak.commits / step)) * step
    const ticks = Array.from({ length: maximum / step + 1 }, (_, index) => index * step)
    const x = (index: number) => CHART_WIDTH * (points.length === 1 ? 0.5 : index / (points.length - 1))
    const y = (commits: number) => CHART_HEIGHT * (1 - commits / maximum)
    const line = points.map((point, index) => `${x(index)},${y(point.commits)}`).join(' ')
    const hovered = this.hoverIndex === null ? undefined : points[this.hoverIndex]
    const labelCount = Math.min(5, points.length)
    const labelIndexes = Array.from({ length: labelCount }, (_, index) => (labelCount === 1 ? 0 : Math.round((index * (points.length - 1)) / (labelCount - 1))))
    const dateLabel = calendarRangeLabel(hovered ?? peak, false)
    const commitCount = hovered?.commits ?? peak.commits
    return html`
      <section class="card">
        <header class="card-heading">
          <h2>${msg('Commits over time')}</h2>
          <button class="text-button" type="button" @click=${this.showPeriodInGraph}>${msg('View period in graph')}</button>
        </header>
        <figure class="chart">
          <div class="chart-grid">
            <div class="y-axis muted" aria-hidden="true">${ticks.map(tick => html`<span style="top:${y(tick)}px">${tick.toLocaleString(getAppLocale())}</span>`)}</div>
            <div>
              <svg
                viewBox="0 0 ${CHART_WIDTH} ${CHART_HEIGHT}"
                preserveAspectRatio="none"
                role="img"
                aria-label=${msg('Commit activity timeline')}
                aria-describedby="chart-readout"
                @pointermove=${(event: PointerEvent) => this.pointAtPointer(event, points.length)}
                @pointerleave=${() => {
                  this.hoverIndex = null
                }}
              >
                ${ticks.map(
                  tick => svg`<line class="chart-gridline" x1="0" x2=${CHART_WIDTH}
                  y1=${y(tick)} y2=${y(tick)} vector-effect="non-scaling-stroke"></line>`,
                )}
                <polygon class="chart-area" points="${x(0)},${CHART_HEIGHT} ${line} ${x(points.length - 1)},${CHART_HEIGHT}"></polygon>
                <polyline class="chart-line" points=${line} vector-effect="non-scaling-stroke"></polyline>
                ${
                  this.hoverIndex === null || !hovered
                    ? nothing
                    : svg`
                  <line class="chart-guide" x1=${x(this.hoverIndex)} x2=${x(this.hoverIndex)}
                    y1="0" y2=${CHART_HEIGHT} vector-effect="non-scaling-stroke"></line>
                `
                }
                ${points.map(
                  (point, index) => svg`<circle class="chart-mark" cx=${x(index)} cy=${y(point.commits)}
                  r=${index === this.hoverIndex ? 4 : 2.2}></circle>`,
                )}
              </svg>
              <div class="x-axis" aria-hidden="true">
                ${labelIndexes.map(
                  index =>
                    html`<span style="left:${(100 * x(index)) / CHART_WIDTH}%"
                      >${calendarRangeLabel(
                        {
                          dateFrom: points[index].dateFrom,
                          dateTo: points[index].dateFrom,
                        },
                        false,
                      )}</span
                    >`,
                )}
              </div>
            </div>
          </div>
          <figcaption id="chart-readout">${hovered ? msg(str`${dateLabel} · Commits: ${commitCount}`) : commitCount === 0 ? msg('No commits in this period.') : msg(str`Peak on ${dateLabel} · Commits: ${commitCount}`)}</figcaption>
        </figure>
        <details class="daily-data">
          <summary>${interval === 1 ? msg('Show daily counts') : msg(str`Show counts for each ${interval}-day interval`)}</summary>
          <table class="daily-table">
            <thead>
              <tr>
                <th scope="col">${msg('Date')}</th>
                <th scope="col">${msg('Commits')}</th>
              </tr>
            </thead>
            <tbody>
              ${points.map(
                point =>
                  html`<tr>
                    <td>${calendarRangeLabel(point, true)}</td>
                    <td>${point.commits.toLocaleString(getAppLocale())}</td>
                  </tr>`,
              )}
            </tbody>
          </table>
        </details>
      </section>
    `
  }

  private renderActivity(activity: RepositoryActivity) {
    const format = (value: number) => value.toLocaleString(getAppLocale())
    const metrics = [
      [msg('Commits in period'), activity.commitCount],
      [msg('Changed files'), activity.fileCount],
      [msg('Active authors'), activity.authorCount],
    ] as const
    const inventory = [
      [msg('Local branches'), format(activity.inventory.branchCount)],
      [msg('Tags'), format(activity.inventory.tagCount)],
      [msg('Tracked files at the branch tip'), format(activity.inventory.trackedFiles)],
      [msg('Tracked file size at the branch tip'), formatFileSize(activity.inventory.trackedBytes)],
    ]
    return html`
      ${activity.truncated ? html`<p class="notice muted">${msg('Some Git history or objects were unavailable. The activity totals may be partial.')}</p>` : nothing}
      <dl class="metrics">
        ${metrics.map(
          ([label, value]) =>
            html`<div class="stat-card">
              <dt>${label}</dt>
              <dd class="stat-value">${format(value)}</dd>
            </div>`,
        )}
      </dl>
      <div class="panels">
        ${this.timeline ? this.renderChart(this.timeline.points, this.timeline.interval) : nothing}
        <section class="card">
          <header class="card-heading"><h2>${msg('Most changed files')}</h2></header>
          ${
            activity.topFiles.length === 0
              ? html`<p class="empty muted">${msg('No files changed in this period.')}</p>`
              : html`
                  <div class="files">
                    <div class="file-row file-heading" aria-hidden="true"><span>${msg('File')}</span><span>${msg('Commits')}</span><span></span></div>
                    ${activity.topFiles.map(({ path, commits }) => {
                      const nameStart = path.lastIndexOf('/') + 1
                      const name = path.slice(nameStart)
                      return html`
                        <div class="file-row">
                          <div class="file-path" title=${path}>
                            <strong>${name}</strong>
                            ${nameStart ? html`<small>${path.slice(0, nameStart)}</small>` : nothing}
                          </div>
                          <span class="file-count" aria-label=${msg(str`Commits: ${commits}`)}>${format(commits)}</span>
                          <button type="button" class="text-button" aria-label=${msg(str`History of ${path}`)} @click=${() => this.showFileHistory(path)}>${msg('History')}</button>
                        </div>
                      `
                    })}
                  </div>
                `
          }
        </section>
      </div>
      <details class="card inventory">
        <summary>${msg('Repository inventory')}</summary>
        <dl>
          ${inventory.map(
            ([label, value]) =>
              html`<div>
                <dt>${label}</dt>
                <dd>${value}</dd>
              </div>`,
          )}
        </dl>
      </details>
    `
  }

  render() {
    if (!this.repositoryPath) return html`<p class="empty muted">${msg('No repository open')}</p>`
    const today = localDateKey(new Date())
    return html`
      <div class="content" tabindex="0" role="region" aria-label=${msg('Repository activity')} data-keyboard-nav>
        <div class="activity" aria-busy=${this.loading}>
          <header class="scope">
            <span class="branch"><span class="muted">${msg('Branch')}</span> <strong>${this.branchName}</strong></span>
            <div class="period-switch" role="group" aria-label=${msg('Period')}>
              <button type="button" aria-pressed=${this.preset === 7} @click=${() => this.selectPreset(7)}>D-7</button>
              <button type="button" aria-pressed=${this.preset === 30} @click=${() => this.selectPreset(30)}>D-30</button>
              <button type="button" aria-pressed=${this.preset === 'custom'} aria-controls="custom-range" @click=${() => this.selectPreset('custom')}>${msg('Custom')}</button>
            </div>
            <span class="period-label muted" role="status">${calendarRangeLabel(this.range, true)}</span>
            <button class="refresh-btn" type="button" aria-label=${msg('Refresh activity')} title=${msg('Refresh activity')} ?disabled=${this.loading} @click=${this.refresh}>↻</button>
          </header>
          <form id="custom-range" class="custom-range" ?hidden=${this.preset !== 'custom'} @submit=${this.applyCustomRange}>
            <label
              >${msg('From')}
              <input
                name="from"
                type="date"
                max=${today}
                .value=${this.range.dateFrom}
                required
                @input=${() => {
                  this.rangeError = false
                }}
            /></label>
            <label
              >${msg('To')}
              <input
                name="to"
                type="date"
                max=${today}
                .value=${this.range.dateTo}
                required
                @input=${() => {
                  this.rangeError = false
                }}
            /></label>
            <button type="submit">${msg('Apply')}</button>
            ${this.rangeError ? html`<span class="range-error" role="alert">${msg('The end date must be on or after the start date.')}</span>` : nothing}
          </form>
          ${this.error ? html`<div class="error" role="alert">${this.error} <button type="button" class="retry-btn" @click=${this.refresh}>${msg('Retry')}</button></div>` : nothing}
          ${this.loading && !this.activity ? html`<p class="notice muted" role="status">${msg('Loading activity…')}</p>` : nothing} ${this.activity ? this.renderActivity(this.activity) : nothing}
        </div>
      </div>
    `
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'gn-analytics-panel': GnAnalyticsPanel
  }
}
