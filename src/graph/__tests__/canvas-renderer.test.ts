/**
 * Unit tests for canvas-renderer utility functions.
 * Covers sortRefsForDisplay (most important refs shown first when the refs
 * column has limited space), renderer state getters used by graph export,
 * and the avatar cache (LRU + failure retry + fetch opt-out).
 */
import { expect } from '@open-wc/testing'
import { setAppLocale } from '../../i18n/index.ts'
import type { RefInfo } from '../../types/git.types.ts'
import { CanvasRenderer, sortRefsForDisplay } from '../canvas-renderer.ts'

function makeRef(overrides: Partial<RefInfo>): RefInfo {
  return {
    name: `refs/heads/${overrides.shorthand ?? 'main'}`,
    shorthand: 'main',
    refType: 'localBranch',
    isHead: false,
    ...overrides,
  }
}

describe('sortRefsForDisplay', () => {
  it('returns the same array for 0 or 1 refs', () => {
    expect(sortRefsForDisplay([])).to.deep.equal([])

    const single = [makeRef({ shorthand: 'main', isHead: true })]
    expect(sortRefsForDisplay(single)).to.deep.equal(single)
  })

  it('puts HEAD branch first', () => {
    const refs = [makeRef({ shorthand: 'origin/main', refType: 'remoteBranch', isHead: false }), makeRef({ shorthand: 'develop', isHead: false }), makeRef({ shorthand: 'main', isHead: true })]

    const sorted = sortRefsForDisplay(refs)
    expect(sorted[0].shorthand).to.equal('main')
    expect(sorted[0].isHead).to.be.true
  })

  it('puts local branches before remote branches', () => {
    const refs = [makeRef({ shorthand: 'origin/feature/foo', refType: 'remoteBranch' }), makeRef({ shorthand: 'feature/foo', refType: 'localBranch' })]

    const sorted = sortRefsForDisplay(refs)
    expect(sorted[0].refType).to.equal('localBranch')
    expect(sorted[1].refType).to.equal('remoteBranch')
  })

  it('puts remote-only branches before remote duplicates of local branches', () => {
    // Scenario: feature/github-azure-devops-interop (local, HEAD) +
    // origin/feature/github-azure-devops-interop (remote duplicate) +
    // origin/new-nonprod-cert-dv3 (remote-only, no local counterpart)
    const refs = [
      makeRef({
        shorthand: 'feature/github-azure-devops-interop-vhDvn',
        refType: 'localBranch',
        isHead: true,
      }),
      makeRef({
        shorthand: 'origin/feature/github-azure-devops-interop-vhDvn',
        refType: 'remoteBranch',
      }),
      makeRef({
        shorthand: 'origin/new-nonprod-cert-dv3',
        refType: 'remoteBranch',
      }),
    ]

    const sorted = sortRefsForDisplay(refs)

    // HEAD local branch first
    expect(sorted[0].shorthand).to.equal('feature/github-azure-devops-interop-vhDvn')
    expect(sorted[0].isHead).to.be.true

    // Remote-only branch (dv3) second — this is the crucial fix
    expect(sorted[1].shorthand).to.equal('origin/new-nonprod-cert-dv3')
    expect(sorted[1].refType).to.equal('remoteBranch')

    // Remote duplicate last
    expect(sorted[2].shorthand).to.equal('origin/feature/github-azure-devops-interop-vhDvn')
  })

  it('puts tags after branches', () => {
    const refs = [makeRef({ shorthand: 'v1.0.0', refType: 'tag' }), makeRef({ shorthand: 'main', refType: 'localBranch' }), makeRef({ shorthand: 'origin/main', refType: 'remoteBranch' })]

    const sorted = sortRefsForDisplay(refs)
    expect(sorted[0].refType).to.equal('localBranch')
    expect(sorted[1].refType).to.equal('remoteBranch')
    expect(sorted[2].refType).to.equal('tag')
  })

  it('within the same priority, shorter names come first', () => {
    const refs = [makeRef({ shorthand: 'origin/very-long-branch-name', refType: 'remoteBranch' }), makeRef({ shorthand: 'origin/short', refType: 'remoteBranch' })]

    const sorted = sortRefsForDisplay(refs)
    expect(sorted[0].shorthand).to.equal('origin/short')
    expect(sorted[1].shorthand).to.equal('origin/very-long-branch-name')
  })

  it('handles multiple local branches sorted by length', () => {
    const refs = [makeRef({ shorthand: 'feature/very-long-name', refType: 'localBranch' }), makeRef({ shorthand: 'main', refType: 'localBranch', isHead: true }), makeRef({ shorthand: 'dev', refType: 'localBranch' })]

    const sorted = sortRefsForDisplay(refs)
    expect(sorted[0].shorthand).to.equal('main') // HEAD first
    expect(sorted[1].shorthand).to.equal('dev') // shorter name
    expect(sorted[2].shorthand).to.equal('feature/very-long-name')
  })

  it('does not mutate the original array', () => {
    const refs = [makeRef({ shorthand: 'origin/main', refType: 'remoteBranch' }), makeRef({ shorthand: 'main', refType: 'localBranch', isHead: true })]
    const original = [...refs]

    sortRefsForDisplay(refs)

    expect(refs[0].shorthand).to.equal(original[0].shorthand)
    expect(refs[1].shorthand).to.equal(original[1].shorthand)
  })

  it('handles remote-only branch without slash in shorthand', () => {
    // Edge case: remote shorthand with no slash (shouldn't happen in practice
    // but should not crash)
    const refs = [makeRef({ shorthand: 'main', refType: 'localBranch' }), makeRef({ shorthand: 'somebranch', refType: 'remoteBranch' })]

    const sorted = sortRefsForDisplay(refs)
    expect(sorted[0].refType).to.equal('localBranch')
    // Remote branch 'somebranch' matches local 'main'? No.
    // With no slash, branchName = shorthand = 'somebranch' — not in local set
    // So it's remote-only (priority 2)
    expect(sorted[1].refType).to.equal('remoteBranch')
  })

  it('full scenario: multiple branch types on same commit', () => {
    const refs = [
      makeRef({ shorthand: 'v2.0', refType: 'tag', isAnnotated: true }),
      makeRef({ shorthand: 'origin/release/v2', refType: 'remoteBranch' }),
      makeRef({ shorthand: 'origin/main', refType: 'remoteBranch' }),
      makeRef({ shorthand: 'main', refType: 'localBranch', isHead: true }),
      makeRef({ shorthand: 'release/v2', refType: 'localBranch' }),
    ]

    const sorted = sortRefsForDisplay(refs)

    expect(sorted[0].shorthand).to.equal('main') // HEAD
    expect(sorted[1].shorthand).to.equal('release/v2') // local branch
    expect(sorted[2].shorthand).to.equal('origin/main') // remote duplicate (main exists locally)
    expect(sorted[3].shorthand).to.equal('origin/release/v2') // remote duplicate (release/v2 exists locally)
    expect(sorted[4].shorthand).to.equal('v2.0') // tag
  })
})

// ── Renderer state (export support + avatar cache) ─────────────────────────
type RendererInternals = {
  avatarCache: Map<string, HTMLImageElement>
  failedAvatars: Map<string, number>
  avatarLoadingSet: Set<string>
  pendingAvatarImages: Set<HTMLImageElement>
  loadAvatar(email: string): void
  getCachedAvatar(email: string): HTMLImageElement | undefined
}

function makeRenderer(config: Record<string, unknown> = {}): CanvasRenderer {
  const canvas = document.createElement('canvas')
  canvas.width = 100
  canvas.height = 100
  return new CanvasRenderer(canvas, config)
}

describe('CanvasRenderer state getters', () => {
  it('returns commit stats set via setCommitStats (used by PNG export)', () => {
    const renderer = makeRenderer()
    const stats = new Map([['abc', { additions: 5, deletions: 2, filesChanged: 1 }]])
    renderer.setCommitStats(stats)
    expect(renderer.getCommitStats().get('abc')).to.deep.equal({
      additions: 5,
      deletions: 2,
      filesChanged: 1,
    })
    renderer.destroy()
  })

  it('returns commit signatures set via setCommitSignatures (used by PNG export)', () => {
    const renderer = makeRenderer()
    const sigs = new Map([['abc', { signed: true, valid: true }]])
    renderer.setCommitSignatures(sigs)
    expect(renderer.getCommitSignatures().get('abc')).to.deep.equal({
      signed: true,
      valid: true,
    })
    renderer.destroy()
  })
})

describe('CanvasRenderer contrast color', () => {
  type ContrastInternals = {
    getContrastingIconColor(bgColor: string): string
  }

  it('returns a dark color for light hsl() backgrounds', () => {
    const renderer = makeRenderer()
    const internals = renderer as unknown as ContrastInternals

    // Very light background — must NOT return white
    const color = internals.getContrastingIconColor('hsl(210, 100%, 90%)')
    expect(color).to.not.equal('#ffffff')
    renderer.destroy()
  })

  it('returns white for dark hsl() backgrounds', () => {
    const renderer = makeRenderer()
    const internals = renderer as unknown as ContrastInternals

    expect(internals.getContrastingIconColor('hsl(210, 35%, 20%)')).to.equal('#ffffff')
    renderer.destroy()
  })

  it('still handles hex backgrounds', () => {
    const renderer = makeRenderer()
    const internals = renderer as unknown as ContrastInternals

    expect(internals.getContrastingIconColor('#101010')).to.equal('#ffffff')
    expect(internals.getContrastingIconColor('#f0f0f0')).to.not.equal('#ffffff')
    renderer.destroy()
  })
})

describe('CanvasRenderer theme', () => {
  it('exposes theme-derived row/stats/badge colors with dark fallbacks', async () => {
    const { getThemeFromCSS } = await import('../canvas-renderer.ts')
    const theme = getThemeFromCSS()

    expect(theme.rowColors.selectedBg).to.be.a('string').and.to.not.equal('')
    expect(theme.rowColors.hoveredBg).to.be.a('string').and.to.not.equal('')
    expect(theme.statsColors.additions).to.be.a('string').and.to.not.equal('')
    expect(theme.statsColors.deletions).to.be.a('string').and.to.not.equal('')
    expect(theme.badgeColors.verified).to.be.a('string').and.to.not.equal('')
    expect(theme.prColors.merged).to.be.a('string').and.to.not.equal('')
  })

  it('uses 16 distinct branch colors (no duplicated palette entries)', async () => {
    const { getThemeFromCSS } = await import('../canvas-renderer.ts')
    const theme = getThemeFromCSS()

    expect(theme.laneColors).to.have.length(16)
    expect(new Set(theme.laneColors).size).to.equal(16)
  })
})

describe('CanvasRenderer text truncation cache', () => {
  type TruncationInternals = {
    ctx: CanvasRenderingContext2D
    truncationCache: Map<string, string>
    truncateToWidth(text: string, maxWidth: number): string
  }

  it('truncates long text with an ellipsis and caches the result', () => {
    const renderer = makeRenderer()
    const internals = renderer as unknown as TruncationInternals
    internals.ctx.font = '13px sans-serif'

    const longText = 'A very long commit message that cannot possibly fit'
    const truncated = internals.truncateToWidth(longText, 60)
    expect(truncated.endsWith('…')).to.be.true
    expect(truncated.length).to.be.lessThan(longText.length)
    expect(internals.truncationCache.size).to.equal(1)

    // Second call is served from the cache
    expect(internals.truncateToWidth(longText, 60)).to.equal(truncated)
    expect(internals.truncationCache.size).to.equal(1)
    renderer.destroy()
  })

  it('returns short text unchanged', () => {
    const renderer = makeRenderer()
    const internals = renderer as unknown as TruncationInternals
    internals.ctx.font = '13px sans-serif'

    expect(internals.truncateToWidth('short', 500)).to.equal('short')
    renderer.destroy()
  })

  it('keys the cache on width so resizes re-truncate', () => {
    const renderer = makeRenderer()
    const internals = renderer as unknown as TruncationInternals
    internals.ctx.font = '13px sans-serif'

    const text = 'A very long commit message that cannot possibly fit'
    const narrow = internals.truncateToWidth(text, 60)
    const wide = internals.truncateToWidth(text, 200)
    expect(wide.length).to.be.greaterThan(narrow.length)
    expect(internals.truncationCache.size).to.equal(2)
    renderer.destroy()
  })
})

describe('CanvasRenderer optional columns', () => {
  type ColumnInternals = {
    getRightColumnLayout(): {
      timeColumnX: number
      statsColumnX: number
      dateColumnX: number | null
      authorColumnX: number | null
      messageRightEdge: number
    }
    formatAbsoluteDate(timestamp: number): string
  }

  it('reserves no space for author/date when disabled', () => {
    const renderer = makeRenderer()
    const layout = (renderer as unknown as ColumnInternals).getRightColumnLayout()

    expect(layout.authorColumnX).to.be.null
    expect(layout.dateColumnX).to.be.null
    expect(layout.messageRightEdge).to.equal(layout.statsColumnX - 8)
    renderer.destroy()
  })

  it('places author and date columns left of the stats column when enabled', () => {
    const renderer = makeRenderer({ showAuthorColumn: true, showDateColumn: true })
    const layout = (renderer as unknown as ColumnInternals).getRightColumnLayout()

    expect(layout.dateColumnX).to.be.a('number')
    expect(layout.authorColumnX).to.be.a('number')
    expect(layout.dateColumnX!).to.be.lessThan(layout.statsColumnX)
    expect(layout.authorColumnX!).to.be.lessThan(layout.dateColumnX!)
    // Message space shrinks to end before the author column
    expect(layout.messageRightEdge).to.equal(layout.authorColumnX! - 8)
    renderer.destroy()
  })

  it('drops optional columns instead of squeezing the message on narrow canvases', () => {
    const canvas = document.createElement('canvas')
    canvas.width = 900
    canvas.height = 100
    const renderer = new CanvasRenderer(canvas, {
      showAuthorColumn: true,
      showDateColumn: true,
    })
    const internals = renderer as unknown as ColumnInternals & {
      getRightColumnLayout(messageColumnX?: number): {
        statsColumnX: number
        dateColumnX: number | null
        authorColumnX: number | null
        messageRightEdge: number
      }
    }

    // Plenty of room: both columns reserved
    const roomy = internals.getRightColumnLayout(100)
    expect(roomy.dateColumnX).to.be.a('number')
    expect(roomy.authorColumnX).to.be.a('number')

    // Message starts late: the author column yields first
    const tight = internals.getRightColumnLayout(450)
    expect(tight.dateColumnX).to.be.a('number')
    expect(tight.authorColumnX).to.be.null

    // Tighter still: both optional columns yield, message keeps its width
    const cramped = internals.getRightColumnLayout(620)
    expect(cramped.dateColumnX).to.be.null
    expect(cramped.authorColumnX).to.be.null
    expect(cramped.messageRightEdge - 620).to.be.at.least(0)
    renderer.destroy()
  })

  it('refreshes cached absolute dates when the locale changes', async () => {
    const renderer = makeRenderer()
    const internals = renderer as unknown as ColumnInternals

    const first = internals.formatAbsoluteDate(1700000000)
    expect(first).to.be.a('string').and.to.not.equal('')
    expect(internals.formatAbsoluteDate(1700000000)).to.equal(first)
    try {
      await setAppLocale('pt-BR')
      expect(internals.formatAbsoluteDate(1700000000)).to.equal(
        new Date(1700000000000).toLocaleDateString('pt-BR', {
          day: '2-digit',
          month: 'short',
          year: '2-digit',
        }),
      )
    } finally {
      await setAppLocale('en')
      renderer.destroy()
    }
  })
})

describe('CanvasRenderer merge edge dashing', () => {
  it('draws merge edges dashed and first-parent edges solid', () => {
    const renderer = makeRenderer()
    const internals = renderer as unknown as { ctx: CanvasRenderingContext2D }

    const dashCalls: number[][] = []
    const originalSetLineDash = internals.ctx.setLineDash.bind(internals.ctx)
    internals.ctx.setLineDash = (segments: number[]) => {
      dashCalls.push([...segments])
      originalSetLineDash(segments)
    }

    const commit = {
      oid: 'child',
      parentIds: ['p1', 'p2'],
      timestamp: 1,
      message: 'msg',
      author: 'a',
    }
    const makeNode = (oid: string, row: number) => ({
      oid,
      row,
      lane: 0,
      commit: { ...commit, oid },
      childLanes: [],
      parentLanes: [],
      colorIndex: 0,
      hasMissingParents: false,
    })

    renderer.render({
      nodes: [makeNode('child', 0), makeNode('p1', 1), makeNode('p2', 2)],
      edges: [
        {
          fromOid: 'p1',
          toOid: 'child',
          fromRow: 1,
          toRow: 0,
          fromLane: 0,
          toLane: 0,
          isMerge: false,
          colorIndex: 0,
        },
        {
          fromOid: 'p2',
          toOid: 'child',
          fromRow: 2,
          toRow: 0,
          fromLane: 1,
          toLane: 0,
          isMerge: true,
          colorIndex: 1,
        },
      ],
      range: { startRow: 0, endRow: 2, startLane: 0, endLane: 1 },
      offsetX: 20,
      scrollLeft: 0,
      offsetY: 20,
      refsByCommit: {},
      authorEmails: {},
      maxLane: 1,
    })

    // Solid for the first-parent edge, dashed for the merge edge, plus the
    // trailing reset to solid
    expect(dashCalls).to.deep.include([])
    expect(dashCalls.some(d => d.length === 2)).to.be.true
    // Last call restores solid strokes
    expect(dashCalls[dashCalls.length - 1]).to.deep.equal([])
    renderer.destroy()
  })
})

describe('CanvasRenderer avatar cache', () => {
  it('does not start avatar loads when fetchAvatars is false', () => {
    const renderer = makeRenderer({ fetchAvatars: false })
    const internals = renderer as unknown as RendererInternals

    internals.loadAvatar('someone@example.com')
    expect(internals.avatarLoadingSet.size).to.equal(0)
    expect(internals.pendingAvatarImages.size, 'no Image() request created').to.equal(0)
    renderer.destroy()
  })

  it('defaults to NOT fetching when no policy is supplied', () => {
    // Default-deny: a renderer built without an explicit decision must not
    // reach out to gravatar.com.
    const renderer = makeRenderer()
    const internals = renderer as unknown as RendererInternals

    internals.loadAvatar('someone@example.com')
    expect(internals.pendingAvatarImages.size).to.equal(0)
    expect(internals.avatarLoadingSet.size).to.equal(0)
    renderer.destroy()
  })

  it('creates exactly one Image request per author when fetching is allowed', () => {
    const renderer = makeRenderer({ fetchAvatars: true })
    const internals = renderer as unknown as RendererInternals

    internals.loadAvatar('someone@example.com')
    internals.loadAvatar('someone@example.com')

    expect(internals.pendingAvatarImages.size).to.equal(1)
    expect(internals.avatarLoadingSet.has('someone@example.com')).to.be.true
    renderer.destroy()
  })

  it('stops loads and aborts in-flight requests when fetching is turned off', () => {
    // Switching Offline Mode on mid-session must stop the requests already on
    // the wire, not just the next ones.
    const renderer = makeRenderer({ fetchAvatars: true })
    const internals = renderer as unknown as RendererInternals

    internals.loadAvatar('someone@example.com')
    const inFlight = [...internals.pendingAvatarImages][0]
    expect(inFlight, 'a request was started').to.not.be.undefined

    renderer.setConfig({ fetchAvatars: false })

    expect(internals.pendingAvatarImages.size, 'in-flight requests aborted').to.equal(0)
    expect(internals.avatarLoadingSet.size).to.equal(0)
    expect(inFlight.onload, 'callbacks released').to.equal(null)

    // And no new request starts afterwards
    internals.loadAvatar('another@example.com')
    expect(internals.pendingAvatarImages.size).to.equal(0)
    renderer.destroy()
  })

  it('keeps in-flight requests when an unrelated config change lands', () => {
    const renderer = makeRenderer({ fetchAvatars: true })
    const internals = renderer as unknown as RendererInternals

    internals.loadAvatar('someone@example.com')
    renderer.setConfig({ scaleNodesByCommitSize: false })

    expect(internals.pendingAvatarImages.size).to.equal(1)
    renderer.destroy()
  })

  it('does not retry a recently failed avatar load', () => {
    const renderer = makeRenderer({ fetchAvatars: true })
    const internals = renderer as unknown as RendererInternals

    internals.failedAvatars.set('someone@example.com', Date.now())
    internals.loadAvatar('someone@example.com')
    expect(internals.avatarLoadingSet.size).to.equal(0)
    renderer.destroy()
  })

  it('retries a failed avatar load after the retry window has passed', () => {
    const renderer = makeRenderer({ fetchAvatars: true })
    const internals = renderer as unknown as RendererInternals

    // Failure recorded 10 minutes ago — outside the 5-minute retry window
    internals.failedAvatars.set('someone@example.com', Date.now() - 10 * 60 * 1000)
    internals.loadAvatar('someone@example.com')
    expect(internals.avatarLoadingSet.has('someone@example.com')).to.be.true
    renderer.destroy()
  })

  it('refreshes LRU position when a cached avatar is read', () => {
    const renderer = makeRenderer()
    const internals = renderer as unknown as RendererInternals

    internals.avatarCache.set('first@example.com', new Image())
    internals.avatarCache.set('second@example.com', new Image())

    // Reading the oldest entry moves it to the most-recent end
    internals.getCachedAvatar('first@example.com')
    const keys = [...internals.avatarCache.keys()]
    expect(keys).to.deep.equal(['second@example.com', 'first@example.com'])
    renderer.destroy()
  })

  it('bounds the failed-avatar map when loads keep failing', () => {
    const renderer = makeRenderer({ fetchAvatars: true })
    const internals = renderer as unknown as RendererInternals & {
      pendingAvatarImages: Set<HTMLImageElement>
    }

    // Simulate a long offline session with many distinct failed authors
    for (let i = 0; i < 500; i++) {
      internals.failedAvatars.set(`author${i}@example.com`, Date.now())
    }

    // The next failure must evict rather than grow unbounded
    internals.loadAvatar('one-more@example.com')
    const img = [...internals.pendingAvatarImages][0]
    expect(img).to.not.be.undefined
    img.onerror?.(new Event('error'))

    expect(internals.failedAvatars.size).to.be.at.most(500)
    expect(internals.failedAvatars.has('one-more@example.com')).to.be.true
    renderer.destroy()
  })

  it('returns undefined for uncached avatars without touching the cache', () => {
    const renderer = makeRenderer()
    const internals = renderer as unknown as RendererInternals

    expect(internals.getCachedAvatar('missing@example.com')).to.be.undefined
    expect(internals.avatarCache.size).to.equal(0)
    renderer.destroy()
  })
})

describe('CanvasRenderer commit-size node scaling', () => {
  type NodeRadiusInternals = { getNodeRadius(oid: string): number }

  // A fresh Map per test: CanvasRenderer.destroy() clears the Map it was
  // handed, so a shared instance would silently empty out between tests.
  const bigStats = () => new Map([['a', { additions: 5000, deletions: 5000, filesChanged: 20 }]])

  it('scales the node radius by change volume by default', () => {
    const renderer = makeRenderer({ nodeRadius: 6, minNodeRadius: 5, maxNodeRadius: 10 })
    renderer.setCommitStats(bigStats())
    const internals = renderer as unknown as NodeRadiusInternals

    expect(internals.getNodeRadius('a')).to.be.greaterThan(6)
    renderer.destroy()
  })

  it('uses the configured node radius when scaleNodesByCommitSize is false', () => {
    const renderer = makeRenderer({
      nodeRadius: 6,
      minNodeRadius: 5,
      maxNodeRadius: 10,
      scaleNodesByCommitSize: false,
    })
    renderer.setCommitStats(bigStats())
    const internals = renderer as unknown as NodeRadiusInternals

    expect(internals.getNodeRadius('a')).to.equal(6)
    renderer.destroy()
  })

  it('falls back to the configured radius for commits with no stats', () => {
    const renderer = makeRenderer({
      nodeRadius: 6,
      minNodeRadius: 5,
      maxNodeRadius: 10,
      scaleNodesByCommitSize: false,
    })
    renderer.setCommitStats(new Map())
    const internals = renderer as unknown as NodeRadiusInternals

    expect(internals.getNodeRadius('missing')).to.equal(6)
    renderer.destroy()
  })
})

describe('CanvasRenderer graph column', () => {
  const LANE = 16
  const PADDING = 20

  function makeWideRenderer(canvasWidth: number, config: Record<string, unknown> = {}): CanvasRenderer {
    const canvas = document.createElement('canvas')
    canvas.width = canvasWidth
    canvas.height = 300
    return new CanvasRenderer(canvas, { laneWidth: LANE, ...config })
  }

  it('hugs the lanes of a narrow graph', () => {
    const renderer = makeWideRenderer(1200)
    const column = renderer.getGraphColumnLayout(2, PADDING)

    expect(column.width).to.equal(3 * LANE)
    expect(column.maxScrollLeft).to.equal(0)
    renderer.destroy()
  })

  it('keeps minimum 3-lane width for 1-lane and 2-lane graphs', () => {
    const renderer = makeWideRenderer(1200)

    const zero = renderer.getGraphColumnLayout(0, 8)
    expect(zero.width).to.equal(3 * LANE)
    expect(zero.maxScrollLeft).to.equal(0)

    const one = renderer.getGraphColumnLayout(1, 8)
    expect(one.width).to.equal(3 * LANE)
    expect(one.maxScrollLeft).to.equal(0)

    renderer.destroy()
  })

  it('caps a wide graph to a few visible lanes by default', () => {
    const renderer = makeWideRenderer(1200)
    const column = renderer.getGraphColumnLayout(99, PADDING)

    expect(column.fullLaneWidth).to.equal(100 * LANE)
    expect(column.width).to.equal(4 * LANE)
    expect(column.maxScrollLeft).to.equal(100 * LANE - column.width)
    renderer.destroy()
  })

  it('keeps the same bounded lane width on wide canvases', () => {
    const wide = makeWideRenderer(2000)

    expect(wide.getGraphColumnLayout(99, PADDING).width).to.equal(4 * LANE)

    wide.destroy()
  })

  it('honours a user-chosen column width', () => {
    const renderer = makeWideRenderer(1200, { graphColumnWidth: 200 })
    const column = renderer.getGraphColumnLayout(99, PADDING)

    expect(column.width).to.equal(200)
    renderer.destroy()
  })

  it('never lets the column squeeze the message below its minimum width', () => {
    const renderer = makeWideRenderer(700, { graphColumnWidth: 2000 })
    const column = renderer.getGraphColumnLayout(99, PADDING)
    const bounds = renderer.getColumnBoundaries(99, PADDING)
    const internals = renderer as unknown as {
      getRightColumnLayout(messageColumnX?: number): { messageRightEdge: number }
    }
    // Message starts after the refs column (160) and gap (12)
    const messageColumnX = bounds.refsEnd + 12
    const { messageRightEdge } = internals.getRightColumnLayout(messageColumnX)

    expect(column.width).to.be.lessThan(2000)
    expect(bounds.graphEnd).to.equal(column.right)
    expect(messageRightEdge - messageColumnX).to.be.at.least(160)
    renderer.destroy()
  })

  it('anchors the resize handles to the capped column, not the lane count', () => {
    const renderer = makeWideRenderer(1200)
    const bounds = renderer.getColumnBoundaries(99, PADDING)
    const column = renderer.getGraphColumnLayout(99, PADDING)

    expect(bounds.graphEnd).to.equal(column.right)
    expect(bounds.refsEnd).to.equal(column.right + 12 + 160)
    expect(bounds.refsEnd).to.be.lessThan(bounds.statsStart)
    expect(bounds.statsStart).to.be.lessThan(1200)
    renderer.destroy()
  })

  it('reserves the avatar column only when avatars are enabled', () => {
    const renderer = makeWideRenderer(1200, { showAvatars: true })
    const bounds = renderer.getColumnBoundaries(99, PADDING)
    const column = renderer.getGraphColumnLayout(99, PADDING)

    expect(bounds.refsEnd).to.equal(column.right + 20 + 22 + 8 + 160)
    renderer.destroy()
  })

  function makeNode(oid: string, row: number, lane: number) {
    return {
      oid,
      row,
      lane,
      commit: { oid, parentIds: [], timestamp: 1, message: 'msg', author: 'a' },
      childLanes: [],
      parentLanes: [],
      colorIndex: 0,
      hasMissingParents: false,
    }
  }

  function renderWide(renderer: CanvasRenderer, scrollLeft: number, nodes = [makeNode('main', 0, 0), makeNode('far', 1, 99)]): number[] {
    const internals = renderer as unknown as { ctx: CanvasRenderingContext2D }
    const arcXs: number[] = []
    const originalArc = internals.ctx.arc.bind(internals.ctx)
    internals.ctx.arc = (x: number, ...rest: [number, number, number, number, boolean?]) => {
      arcXs.push(x)
      originalArc(x, ...rest)
    }

    renderer.markDirty()
    renderer.render({
      nodes,
      edges: [],
      range: { startRow: 0, endRow: 1, startLane: 0, endLane: 99 },
      offsetX: PADDING,
      scrollLeft,
      offsetY: PADDING,
      refsByCommit: {},
      authorEmails: {},
      maxLane: 99,
    })
    internals.ctx.arc = originalArc
    return arcXs
  }

  it('draws lane 0 against the column edge at the home position', () => {
    const renderer = makeWideRenderer(1200, { graphColumnWidth: 200 })
    const column = renderer.getGraphColumnLayout(99, PADDING)

    const arcXs = renderWide(renderer, column.maxScrollLeft)

    // Node circles (plus the avatar circle in the text column) are drawn
    // with arc(); the mainline node sits half a lane inside the right edge
    expect(arcXs).to.include(column.right - LANE / 2)
    renderer.destroy()
  })

  it('reveals the far lane when scrolled fully left', () => {
    const renderer = makeWideRenderer(1200, { graphColumnWidth: 200 })
    const column = renderer.getGraphColumnLayout(99, PADDING)

    const arcXs = renderWide(renderer, 0)

    expect(arcXs).to.include(column.left + LANE / 2)
    renderer.destroy()
  })

  it('clamps an out-of-range scroll to the home position', () => {
    const renderer = makeWideRenderer(1200, { graphColumnWidth: 200 })
    const column = renderer.getGraphColumnLayout(99, PADDING)

    const arcXs = renderWide(renderer, 99999)

    expect(arcXs).to.include(column.right - LANE / 2)
    renderer.destroy()
  })

  it('clips lane drawing to the column when lanes overflow it', () => {
    const renderer = makeWideRenderer(1200, { graphColumnWidth: 200 })
    const column = renderer.getGraphColumnLayout(99, PADDING)
    const internals = renderer as unknown as { ctx: CanvasRenderingContext2D }

    const clipRects: Array<[number, number, number, number]> = []
    const originalRect = internals.ctx.rect.bind(internals.ctx)
    internals.ctx.rect = (x: number, y: number, w: number, h: number) => {
      clipRects.push([x, y, w, h])
      originalRect(x, y, w, h)
    }
    renderWide(renderer, column.maxScrollLeft)
    internals.ctx.rect = originalRect

    const columnClip = clipRects.find(([x]) => x === column.left)
    expect(columnClip, 'a clip rect starting at the column edge').to.not.be.undefined
    // Wide enough for the column plus the overhang of a node on lane 0
    expect(columnClip![2]).to.equal(column.width + 10)
    renderer.destroy()
  })

  it('does not clip when every lane fits', () => {
    const renderer = makeWideRenderer(1200)
    const internals = renderer as unknown as { ctx: CanvasRenderingContext2D }

    const clipRects: number[] = []
    const originalRect = internals.ctx.rect.bind(internals.ctx)
    internals.ctx.rect = (x: number, y: number, w: number, h: number) => {
      clipRects.push(x)
      originalRect(x, y, w, h)
    }
    renderer.markDirty()
    renderer.render({
      nodes: [makeNode('main', 0, 0)],
      edges: [],
      range: { startRow: 0, endRow: 0, startLane: 0, endLane: 0 },
      offsetX: PADDING,
      scrollLeft: 0,
      offsetY: PADDING,
      refsByCommit: {},
      authorEmails: {},
      maxLane: 0,
    })
    internals.ctx.rect = originalRect

    // Only the header clip (which starts at x = 0)
    expect(clipRects.every(x => x === 0)).to.be.true
    renderer.destroy()
  })

  it('places the text columns after the capped column at any scroll', () => {
    const renderer = makeWideRenderer(1200, { graphColumnWidth: 200 })
    const column = renderer.getGraphColumnLayout(99, PADDING)
    const internals = renderer as unknown as { ctx: CanvasRenderingContext2D }

    for (const scrollLeft of [0, column.maxScrollLeft / 2, column.maxScrollLeft]) {
      const textXs: number[] = []
      const commitHeaderXs: number[] = []
      const originalFillText = internals.ctx.fillText.bind(internals.ctx)
      internals.ctx.fillText = (text: string, x: number, y: number, maxWidth?: number) => {
        if (text === 'msg') textXs.push(x)
        if (text === 'COMMIT') commitHeaderXs.push(x)
        originalFillText(text, x, y, maxWidth)
      }
      renderWide(renderer, scrollLeft)
      internals.ctx.fillText = originalFillText

      const expectedMessageX = column.right + 12 + 160 + 12
      expect(textXs, `scrollLeft ${scrollLeft}`).to.deep.equal([expectedMessageX, expectedMessageX])
      expect(commitHeaderXs, `commit header at scrollLeft ${scrollLeft}`).to.deep.equal([expectedMessageX])
    }
    renderer.destroy()
  })

  it('shows a "more" hint for the lanes hidden beyond the column', () => {
    const renderer = makeWideRenderer(1200, { graphColumnWidth: 320 })
    const column = renderer.getGraphColumnLayout(99, PADDING)
    const internals = renderer as unknown as { ctx: CanvasRenderingContext2D }

    const texts: string[] = []
    const originalFillText = internals.ctx.fillText.bind(internals.ctx)
    internals.ctx.fillText = (text: string, x: number, y: number, maxWidth?: number) => {
      texts.push(text)
      originalFillText(text, x, y, maxWidth)
    }
    renderWide(renderer, column.maxScrollLeft)

    const hiddenLeft = (column.fullLaneWidth - column.width) / LANE
    expect(texts).to.include(`◂ ${hiddenLeft} more`)
    expect(texts.some(t => t.endsWith('more ▸'))).to.be.false

    texts.length = 0
    renderWide(renderer, 0)
    expect(texts).to.include(`${hiddenLeft} more ▸`)
    expect(texts.some(t => t.startsWith('◂'))).to.be.false
    internals.ctx.fillText = originalFillText
    renderer.destroy()
  })

  it('shows no hint when every lane fits', () => {
    const renderer = makeWideRenderer(1200)
    const internals = renderer as unknown as { ctx: CanvasRenderingContext2D }

    const texts: string[] = []
    const originalFillText = internals.ctx.fillText.bind(internals.ctx)
    internals.ctx.fillText = (text: string, x: number, y: number, maxWidth?: number) => {
      texts.push(text)
      originalFillText(text, x, y, maxWidth)
    }
    renderer.markDirty()
    renderer.render({
      nodes: [makeNode('main', 0, 0)],
      edges: [],
      range: { startRow: 0, endRow: 0, startLane: 0, endLane: 0 },
      offsetX: PADDING,
      scrollLeft: 0,
      offsetY: PADDING,
      refsByCommit: {},
      authorEmails: {},
      maxLane: 0,
    })
    internals.ctx.fillText = originalFillText

    expect(texts.some(t => t.includes('more'))).to.be.false
    renderer.destroy()
  })
})

describe('CanvasRenderer GRAPH header centering and node labels', () => {
  const LANE = 16
  const LEFT_PADDING = 8

  function makeNode(oid: string, row: number, lane: number) {
    return {
      oid,
      row,
      lane,
      commit: { oid, parentIds: [], timestamp: 1, message: 'Commit message', author: 'Alice' },
      childLanes: [],
      parentLanes: [],
      colorIndex: 0,
      hasMissingParents: false,
    }
  }

  function makeHeaderRenderer(width: number, height: number, config: Record<string, unknown> = {}): CanvasRenderer {
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    return new CanvasRenderer(canvas, { laneWidth: LANE, rowHeight: 36, ...config })
  }

  it('centers GRAPH over visible lanes while ignoring out-of-viewport overscan rows', () => {
    const renderer = makeHeaderRenderer(1200, 120, { graphColumnWidth: 8 * LANE })
    const internals = renderer as unknown as { ctx: CanvasRenderingContext2D }
    const column = renderer.getGraphColumnLayout(9, LEFT_PADDING)
    const visibleNodes = [makeNode('v0', 0, 0), makeNode('v1', 1, 3)]
    const overscanNodes = [makeNode('ov1', 10, 8), makeNode('ov2', 11, 9)]
    const overscanEdges = [
      {
        fromOid: 'ov2',
        toOid: 'ov1',
        fromRow: 11,
        toRow: 10,
        fromLane: 9,
        toLane: 8,
        isMerge: false,
        colorIndex: 0,
      },
    ]

    const captureGraphX = (nodes: typeof visibleNodes, edges: typeof overscanEdges) => {
      let graphX = -1
      let graphWidth = 0
      const originalFillText = internals.ctx.fillText.bind(internals.ctx)
      internals.ctx.fillText = (text: string, x: number, y: number, maxWidth?: number) => {
        if (text === 'GRAPH') {
          graphX = x
          graphWidth = internals.ctx.measureText('GRAPH').width
        }
        originalFillText(text, x, y, maxWidth)
      }
      renderer.markDirty()
      renderer.render({
        nodes,
        edges,
        range: { startRow: 0, endRow: 11, startLane: 0, endLane: 9 },
        offsetX: LEFT_PADDING,
        scrollLeft: column.maxScrollLeft,
        offsetY: 20,
        refsByCommit: {},
        authorEmails: {},
        maxLane: 9,
      })
      internals.ctx.fillText = originalFillText
      return { graphX, graphWidth }
    }

    const withOverscan = captureGraphX([...visibleNodes, ...overscanNodes], overscanEdges)
    const withoutOverscan = captureGraphX(visibleNodes, [])

    expect(withOverscan.graphX).to.equal(withoutOverscan.graphX)
    // Visible lanes 0 and 3 sit on the right half of the 8-lane column
    expect(withOverscan.graphX).to.be.greaterThan(column.left + column.width / 2)
    expect(withOverscan.graphX - withOverscan.graphWidth / 2).to.be.at.least(column.left + 2)
    expect(withOverscan.graphX + withOverscan.graphWidth / 2).to.be.at.most(column.right - 2)
    renderer.destroy()
  })

  it('keeps GRAPH unclipped on the left edge for a single-lane graph with LEFT_PADDING = 8', () => {
    const renderer = makeHeaderRenderer(1200, 300)
    const internals = renderer as unknown as { ctx: CanvasRenderingContext2D }
    const column = renderer.getGraphColumnLayout(0, LEFT_PADDING)

    let graphX = -1
    let graphWidth = 0
    const originalFillText = internals.ctx.fillText.bind(internals.ctx)
    internals.ctx.fillText = (text: string, x: number, y: number, maxWidth?: number) => {
      if (text === 'GRAPH') {
        graphX = x
        graphWidth = internals.ctx.measureText('GRAPH').width
      }
      originalFillText(text, x, y, maxWidth)
    }

    renderer.markDirty()
    renderer.render({
      nodes: [makeNode('single0', 0, 0)],
      edges: [],
      range: { startRow: 0, endRow: 0, startLane: 0, endLane: 0 },
      offsetX: LEFT_PADDING,
      scrollLeft: 0,
      offsetY: 20,
      refsByCommit: {},
      authorEmails: {},
      maxLane: 0,
    })
    internals.ctx.fillText = originalFillText

    expect(graphX).to.equal(column.left + column.width / 2)
    expect(graphX - graphWidth / 2).to.be.at.least(column.left)
    renderer.destroy()
  })

  it('clamps GRAPH away from "more" hints when visible lanes hug a hinted edge', () => {
    const renderer = makeHeaderRenderer(1200, 300, { graphColumnWidth: 320 })
    const internals = renderer as unknown as { ctx: CanvasRenderingContext2D }
    const column = renderer.getGraphColumnLayout(99, LEFT_PADDING)
    const hiddenLeft = (column.fullLaneWidth - column.width) / LANE
    // Lane at the far-left visible edge of the home window sits under the left hint
    const leftmostVisibleLane = column.width / LANE - 1

    let graphX = -1
    let graphWidth = 0
    let leftHintWidth = 0
    const originalFillText = internals.ctx.fillText.bind(internals.ctx)
    internals.ctx.fillText = (text: string, x: number, y: number, maxWidth?: number) => {
      if (text === 'GRAPH') {
        graphX = x
        graphWidth = internals.ctx.measureText('GRAPH').width
      } else if (text === `◂ ${hiddenLeft} more`) {
        leftHintWidth = internals.ctx.measureText(text).width
      }
      originalFillText(text, x, y, maxWidth)
    }

    renderer.markDirty()
    renderer.render({
      nodes: [makeNode('edge0', 0, leftmostVisibleLane)],
      edges: [],
      range: { startRow: 0, endRow: 0, startLane: 0, endLane: 99 },
      offsetX: LEFT_PADDING,
      scrollLeft: column.maxScrollLeft,
      offsetY: 20,
      refsByCommit: {},
      authorEmails: {},
      maxLane: 99,
    })
    internals.ctx.fillText = originalFillText

    expect(leftHintWidth).to.be.greaterThan(0)
    expect(graphX - graphWidth / 2).to.be.at.least(column.left + 2 + leftHintWidth + 4 - 0.01)
    renderer.destroy()
  })

  it('does not draw a floating short hash near selected or hovered nodes', () => {
    const renderer = makeHeaderRenderer(1200, 300)
    const internals = renderer as unknown as { ctx: CanvasRenderingContext2D }
    const drawnTexts: string[] = []
    const originalFillText = internals.ctx.fillText.bind(internals.ctx)
    internals.ctx.fillText = (text: string, x: number, y: number, maxWidth?: number) => {
      drawnTexts.push(text)
      originalFillText(text, x, y, maxWidth)
    }

    renderer.setSelection('aaa1111deadbeef', 'bbb2222cafebabe')
    renderer.render({
      nodes: [makeNode('aaa1111deadbeef', 0, 0), makeNode('bbb2222cafebabe', 1, 0)],
      edges: [],
      range: { startRow: 0, endRow: 1, startLane: 0, endLane: 0 },
      offsetX: LEFT_PADDING,
      scrollLeft: 0,
      offsetY: 20,
      refsByCommit: {},
      authorEmails: {},
      maxLane: 0,
    })
    internals.ctx.fillText = originalFillText

    expect(drawnTexts).to.not.include('aaa1111')
    expect(drawnTexts).to.not.include('bbb2222')
    renderer.destroy()
  })
})

describe('CanvasRenderer HASH column', () => {
  const LANE = 16
  const LEFT_PADDING = 8

  function makeNode(oid: string, row: number) {
    return {
      oid,
      row,
      lane: 0,
      commit: { oid, parentIds: [], timestamp: 1700000000, message: `Message ${oid.slice(0, 7)}`, author: 'Alice' },
      childLanes: [],
      parentLanes: [],
      colorIndex: 0,
      hasMissingParents: false,
    }
  }

  function makeHashRenderer(width: number, config: Record<string, unknown> = {}): CanvasRenderer {
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = 300
    return new CanvasRenderer(canvas, { laneWidth: LANE, showHashColumn: true, ...config })
  }

  it('places HASH header and 7-char hash between refsColumn and COMMIT when enabled', () => {
    const renderer = makeHashRenderer(1200)
    const internals = renderer as unknown as { ctx: CanvasRenderingContext2D }
    const bounds = renderer.getColumnBoundaries(0, LEFT_PADDING)

    const calls: Array<{ text: string; x: number; font: string }> = []
    const originalFillText = internals.ctx.fillText.bind(internals.ctx)
    internals.ctx.fillText = (text: string, x: number, y: number, maxWidth?: number) => {
      calls.push({ text, x, font: internals.ctx.font })
      originalFillText(text, x, y, maxWidth)
    }

    renderer.markDirty()
    renderer.render({
      nodes: [makeNode('abcdef1234567890', 0)],
      edges: [],
      range: { startRow: 0, endRow: 0, startLane: 0, endLane: 0 },
      offsetX: LEFT_PADDING,
      scrollLeft: 0,
      offsetY: 20,
      refsByCommit: {},
      authorEmails: {},
      maxLane: 0,
    })
    internals.ctx.fillText = originalFillText

    const hashHeader = calls.find(c => c.text === 'HASH')
    const commitHeader = calls.find(c => c.text === 'COMMIT')
    const hashCell = calls.find(c => c.text === 'abcdef1')

    expect(hashHeader).to.not.be.undefined
    expect(commitHeader).to.not.be.undefined
    expect(hashCell).to.not.be.undefined

    // refsEnd -> REFS_TO_HASH_GAP (10) -> hashColumnX -> HASH_COLUMN_WIDTH (58) -> REFS_TO_MESSAGE_GAP (12) -> messageColumnX
    expect(hashHeader!.x).to.equal(bounds.refsEnd + 10)
    expect(commitHeader!.x).to.equal(bounds.refsEnd + 10 + 58 + 12)
    expect(hashHeader!.x).to.be.greaterThan(bounds.refsEnd)
    expect(hashHeader!.x).to.be.lessThan(commitHeader!.x)
    expect(hashCell!.x).to.equal(hashHeader!.x)
    expect(hashCell!.font).to.include('monospace')
    renderer.destroy()
  })

  it('preserves search dimming globalAlpha on HASH column cells', () => {
    const renderer = makeHashRenderer(1200)
    const internals = renderer as unknown as { ctx: CanvasRenderingContext2D }
    renderer.setHighlightedCommits(new Set(['match0011111111']))

    const alphas: Record<string, number> = {}
    const originalFillText = internals.ctx.fillText.bind(internals.ctx)
    internals.ctx.fillText = (text: string, x: number, y: number, maxWidth?: number) => {
      if (text === 'match00' || text === 'dimmed2') {
        alphas[text] = internals.ctx.globalAlpha
      }
      originalFillText(text, x, y, maxWidth)
    }

    renderer.markDirty()
    renderer.render({
      nodes: [makeNode('match0011111111', 0), makeNode('dimmed222222222', 1)],
      edges: [],
      range: { startRow: 0, endRow: 1, startLane: 0, endLane: 0 },
      offsetX: LEFT_PADDING,
      scrollLeft: 0,
      offsetY: 20,
      refsByCommit: {},
      authorEmails: {},
      maxLane: 0,
    })
    internals.ctx.fillText = originalFillText

    expect(alphas['match00']).to.be.closeTo(0.75, 0.01)
    expect(alphas['dimmed2']).to.be.closeTo(0.25, 0.01)
    renderer.destroy()
  })

  it('yields HASH on narrow canvases so COMMIT preserves MIN_MESSAGE_WIDTH (160px)', () => {
    const renderer = makeHashRenderer(560)
    const internals = renderer as unknown as { ctx: CanvasRenderingContext2D }
    const bounds = renderer.getColumnBoundaries(0, LEFT_PADDING)

    const calls: Array<{ text: string; x: number }> = []
    const originalFillText = internals.ctx.fillText.bind(internals.ctx)
    internals.ctx.fillText = (text: string, x: number, y: number, maxWidth?: number) => {
      calls.push({ text, x })
      originalFillText(text, x, y, maxWidth)
    }

    renderer.markDirty()
    renderer.render({
      nodes: [makeNode('abcdef1234567890', 0)],
      edges: [],
      range: { startRow: 0, endRow: 0, startLane: 0, endLane: 0 },
      offsetX: LEFT_PADDING,
      scrollLeft: 0,
      offsetY: 20,
      refsByCommit: {},
      authorEmails: {},
      maxLane: 0,
    })
    internals.ctx.fillText = originalFillText

    expect(calls.some(c => c.text === 'HASH')).to.be.false
    expect(calls.some(c => c.text === 'abcdef1')).to.be.false

    const commitHeader = calls.find(c => c.text === 'COMMIT')
    expect(commitHeader).to.not.be.undefined
    expect(commitHeader!.x).to.equal(bounds.refsEnd + 12)
    expect(bounds.statsStart - 8 - commitHeader!.x).to.be.at.least(160)
    renderer.destroy()
  })
})

describe('CanvasRenderer performance & lifecycle optimizations (PR 3)', () => {
  it('setMultiSelection is a no-op when selection contents and hoveredOid are unchanged', () => {
    const renderer = makeRenderer()
    const internals = renderer as unknown as {
      isDirty: boolean
      selectedOids: Set<string>
      selectedOid: string | null
      hoveredOid: string | null
    }

    renderer.setMultiSelection(new Set(['aaa', 'bbb']), 'ccc')
    expect(internals.selectedOid).to.equal('bbb')
    expect(internals.hoveredOid).to.equal('ccc')
    const setBefore = internals.selectedOids

    // Clear dirty flag and call again with a fresh Set with identical contents
    internals.isDirty = false
    renderer.setMultiSelection(new Set(['aaa', 'bbb']), 'ccc')
    expect(internals.isDirty).to.be.false
    expect(internals.selectedOids).to.equal(setBefore)

    // Changing hoveredOid marks dirty
    renderer.setMultiSelection(new Set(['aaa', 'bbb']), 'ddd')
    expect(internals.isDirty).to.be.true
    expect(internals.hoveredOid).to.equal('ddd')

    // Changing selection contents marks dirty
    internals.isDirty = false
    renderer.setMultiSelection(new Set(['aaa', 'eee']), 'ddd')
    expect(internals.isDirty).to.be.true
    expect(internals.selectedOid).to.equal('eee')

    renderer.destroy()
  })

  it('exposes cached theme via getTheme() and updates it on setTheme()', () => {
    const renderer = makeRenderer()
    const initial = renderer.getTheme()
    expect(initial.background).to.be.a('string')

    renderer.setTheme({ background: '#123456', textColor: '#abcdef' })
    const updated = renderer.getTheme()
    expect(updated.background).to.equal('#123456')
    expect(updated.textColor).to.equal('#abcdef')

    renderer.destroy()
  })

  it('skips DPR media-query watching when watchDpr is false and honors dpr override', () => {
    const renderer = makeRenderer({ watchDpr: false, dpr: 1 })
    const internals = renderer as unknown as {
      dpr: number
      dprMediaQuery: MediaQueryList | null
    }

    expect(internals.dprMediaQuery).to.be.null
    expect(internals.dpr).to.equal(1)
    renderer.destroy()
  })

  it('destroy() releases borrowed stats/signatures/highlighted collections without mutating caller state', () => {
    const renderer = makeRenderer({ watchDpr: false })
    const stats = new Map([['abc', { additions: 3, deletions: 1, filesChanged: 1 }]])
    const sigs = new Map([['abc', { signed: true, valid: true }]])
    const highlighted = new Set(['abc'])

    renderer.setCommitStats(stats)
    renderer.setCommitSignatures(sigs)
    renderer.setHighlightedCommits(highlighted)

    renderer.destroy()

    expect(stats.size).to.equal(1)
    expect(sigs.size).to.equal(1)
    expect(highlighted.size).to.equal(1)
    expect(renderer.getCommitStats().size).to.equal(0)
    expect(renderer.getCommitSignatures().size).to.equal(0)
  })
})
