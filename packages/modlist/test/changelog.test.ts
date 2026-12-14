import { afterEach, describe, expect, it, vi } from 'vitest'

import { extractGitHubCompare } from '../src/changelog/github.js'
import { extractVersionFromFilename } from '../src/changelog/processor.js'
import {
  cleanChangelogHtml,
  decodeLinkout,
  extractMarkdownChangelogLink,
  extractVersionSection,
  fetchMarkdownChangelog,
  isPlaceholderChangelog,
  stripGarbagePreamble,
  truncateOverlap,
  truncateToLength,
  unwrapLinkouts,
} from '../src/changelog/utils.js'

describe('extractVersionFromFilename', () => {
  it('preserves pre-release qualifiers', () => {
    expect(extractVersionFromFilename('Alfheim-1.7-Dev-2.jar')).toBe('1.7-Dev-2')
    expect(extractVersionFromFilename('Alfheim-1.7-Dev-1.jar')).toBe('1.7-Dev-1')
    expect(extractVersionFromFilename('Mekanism-Community-Edition-1.12.2-9.12.18-Core.jar')).toBe('9.12.18-Core')
  })
})

describe('extractVersionSection', () => {
  it('handles CRLF markdown and pre-release headings', () => {
    const md = '# Changelog\r\n\r\n## 1.7-Dev-2\r\n- Fix B\r\n\r\n## 1.7-Dev-1\r\n- Fix A\r\n'
    expect(extractVersionSection(md, '1.7-Dev-2')).toBe('## 1.7-Dev-2\n- Fix B\n')
    expect(extractVersionSection(md, '1.7-Dev-1')).toBe('## 1.7-Dev-1\n- Fix A\n')
  })

  it('matches plain pre-release lines', () => {
    const md = '1.7-Dev-2:\n- Fix B\n1.7-Dev-1:\n- Fix A\n'
    expect(extractVersionSection(md, '1.7-Dev-2')).toBe('1.7-Dev-2:\n- Fix B')
  })

  it('does not match 1.7-Dev-1 when searching for 1.7 or 1.7-Dev-2', async () => {
    const md = '## 1.7-Dev-1\n- Dev fix\n\n## 1.7\n- Final fix\n'
    expect(extractVersionSection(md, '1.7')).toBe('## 1.7\n- Final fix\n')

    vi.stubGlobal('fetch', vi.fn(async () => new Response(md, { status: 200 })))
    try {
      expect(await fetchMarkdownChangelog('https://example.com/no-dev2/CHANGELOG.md', '1.7-Dev-2')).toBeUndefined()
    }
    finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('curseforge linkout unwrapping', () => {
  it('decodes double-encoded and single-encoded /linkout URLs safely', () => {
    const doubleUrl = '<a href="/linkout?remoteUrl=https%253a%252f%252fexample.com%252fa%252fb">link</a>'
    const singleUrl = '<a href="/linkout?remoteUrl=https%3A%2F%2Fexample.com%2Fa%2520b%25">link</a>'
    expect(decodeLinkout(doubleUrl)).toBe('https://example.com/a/b')
    expect(decodeLinkout(singleUrl)).toBe('https://example.com/a%20b%')
    expect(unwrapLinkouts(doubleUrl)).toBe('<a href="https://example.com/a/b">link</a>')
    expect(cleanChangelogHtml(`<p>${doubleUrl}</p>`)).toBe('<p><a href="https://example.com/a/b">link</a></p>')
  })

  it('unwraps /linkout before extracting markdown changelog links', () => {
    const html = '<p><a href="/linkout?remoteUrl=https%253a%252f%252fgithub.com%252fo%252fr%252fblob%252fmain%252fCHANGELOG.md">Changelog</a></p>'
    expect(extractMarkdownChangelogLink(html)).toBe('https://github.com/o/r/blob/main/CHANGELOG.md')
  })

  it('stops capturing at & and escapes quotes in unwrapped hrefs', () => {
    const html = '<a href="/linkout?remoteUrl=https%3A%2F%2Fexample.com%2Fa%22b&foo=1">x</a>'
    expect(decodeLinkout(html)).toBe('https://example.com/a"b')
    expect(unwrapLinkouts(html)).toBe('<a href="https://example.com/a&quot;b">x</a>')
  })
})

describe('stripGarbagePreamble', () => {
  it('does not delete real paragraphs before a trailing empty <p></p>', () => {
    const html = '<p>Important fix</p><ul><li>Item 1</li></ul><p></p>'
    expect(stripGarbagePreamble(html)).toBe(html)
  })

  it('strips leading mod-name changelog headings and bracketed version headings', () => {
    expect(stripGarbagePreamble('<h2>Alfheim Changelog</h2><ul><li>Fix</li></ul>')).toBe('<ul><li>Fix</li></ul>')
    expect(stripGarbagePreamble('<h2>[1.3.1]</h2><ul><li>Fix</li></ul>')).toBe('<ul><li>Fix</li></ul>')
  })
})

describe('truncateOverlap', () => {
  it('ignores <br> tags when extracting version headings', () => {
    const current = '<ul><li>First fix</li></ul><br>Notes for MC 1.12.2<br><b>End</b>'
    const old = '<h2>1.12.2</h2><ul><li>Old</li></ul>'
    expect(truncateOverlap(current, [old])).toBe(current)
  })

  it('ignores Minecraft 1.12.2 inside headings so it does not chop newer content', () => {
    const current = '<ul><li>New item</li></ul><h1>Bonus for Minecraft 1.12.2</h1><ul><li>More</li></ul>'
    const old = '<h1>Mekanism CE 9.12.17 for Minecraft 1.12.2</h1><ul><li>Old</li></ul>'
    expect(truncateOverlap(current, [old])).toBe(current)
  })

  it('distinguishes dependency list items with different versions on the same URL', () => {
    const current = '<ul><li>Updated to <a href="https://github.com/gmazzo/gradle-buildconfig-plugin">plugin</a> 6.1.2</li></ul>'
    const old = '<ul><li>Updated to <a href="https://github.com/gmazzo/gradle-buildconfig-plugin">plugin</a> 5.6.6</li></ul>'
    expect(truncateOverlap(current, [old])).toBe(current)
  })
})

describe('truncateToLength', () => {
  it('closes <ul> when truncating inside a list', () => {
    const html = '<ul><li>First change</li><li>Second change</li><li>Third change</li></ul>'
    expect(truncateToLength(html, 48)).toBe(
      '<ul><li>First change</li><li>Second change</li><li><em>... and 1 more change</em></li></ul>'
    )
  })

  it('uses <p> instead of bare <li> when truncating after </p>', () => {
    const html = '<p>First paragraph</p><p>Second paragraph</p><ul><li>Trailing</li></ul>'
    expect(truncateToLength(html, 30)).toBe('<p>First paragraph</p><p><em>... and 1 more change</em></p>')
  })
})

describe('extractGitHubCompare', () => {
  it('strips markdown closing parenthesis and rejects unsafe characters', () => {
    expect(extractGitHubCompare('[Full Changelog](https://github.com/owner/repo/compare/v1.0...v1.1)')).toEqual({
      owner: 'owner',
      repo : 'repo',
      base : 'v1.0',
      head : 'v1.1',
    })
    expect(extractGitHubCompare('https://github.com/o/r/compare/a...b;rm')).toBeUndefined()
  })
})

describe('isPlaceholderChangelog', () => {
  it('does not classify real GitHub release notes with trailing Full Changelog compare link as placeholders', () => {
    const longHtml = `<h1>Release 9.12.18</h1><ul><li>${'Detailed player-facing change notes. '.repeat(10)}</li></ul><p>Full Changelog: <a href="https://github.com/o/r/compare/v1...v2">v1...v2</a></p>`
    const shortRealHtml = '<ul><li>Fixed crash on load</li><li>Added config option</li></ul><p>Full Changelog: https://github.com/o/r/compare/v1...v2</p>'
    expect(isPlaceholderChangelog(longHtml)).toBe(false)
    expect(isPlaceholderChangelog(shortRealHtml)).toBe(false)
    expect(isPlaceholderChangelog('<ul><li>Fix #51</li></ul>')).toBe(false)
    expect(isPlaceholderChangelog('<p>Full Changelog: <a href="https://github.com/o/r/compare/v1...v2">v1...v2</a></p>')).toBe(true)
  })
})

describe('buildModChangelog', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.resetModules()
  })

  it('keeps embedded CurseForge changelog when linked CHANGELOG.md lacks the dev section, and deduplicates against oldMd', async () => {
    vi.resetModules()
    vi.doMock('@mctools/curseforge', () => ({
      fetchIntermediateFileChangelogs: vi.fn(async () => ({
        changelogs: [
          {
            fileId   : 20,
            fileName : 'Alfheim-1.7-Dev-2.jar',
            fileDate : '2026-12-07T00:00:00Z',
            changelog: '<p><a href="https://github.com/o/r/blob/main/CHANGELOG.md">Changelog File</a></p><h3>Changed</h3><ul><li>Change B</li></ul>',
          },
          {
            fileId   : 15,
            fileName : 'Alfheim-1.7-Dev-1.jar',
            fileDate : '2026-12-03T00:00:00Z',
            changelog: '<p><a href="https://github.com/o/r/blob/main/CHANGELOG.md">Changelog File</a></p><h3>Added</h3><ul><li>Change A (<a href="/linkout?remoteUrl=https%253a%252f%252fexample.com">docs</a>)</li><li>Old change</li></ul>',
          },
        ],
        totalCount: 2,
      })),
      fetchChangelogs: vi.fn(async () => new Map([[10, '<ul><li>Old change</li></ul>']])),
    }))

    vi.stubGlobal('fetch', vi.fn(async () => new Response('# Changelog\n## [Unreleased]\n- Stuff\n', { status: 200 })))

    const { buildModChangelog } = await import('../src/changelog/processor.js')
    const result = await buildModChangelog(
      {
        was: {
          addonID      : 1 as never,
          name         : 'Alfheim',
          installedFile: { id: 10 as never, fileName: 'Alfheim-1.6.jar', fileDate: '2025-06-23T00:00:00Z' } as never,
        } as never,
        now: {
          addonID      : 1 as never,
          name         : 'Alfheim',
          installedFile: { id: 20 as never, fileName: 'Alfheim-1.7-Dev-2.jar', fileDate: '2026-12-07T00:00:00Z' } as never,
        } as never,
      },
      'key',
      '1.12.2'
    )

    expect(result.arrows).toBe('↑↑')
    expect(result.content).toContain('Change B')
    expect(result.content).toContain('Change A (<a href="https://example.com">docs</a>)')
    expect(result.content).not.toContain('↗')
    expect(result.content).not.toContain('Old change')
  })

  it('preserves short changelogs that only contain an inline /linkout link', async () => {
    vi.resetModules()
    vi.doMock('@mctools/curseforge', () => ({
      fetchIntermediateFileChangelogs: vi.fn(async () => ({
        changelogs: [
          {
            fileId   : 20,
            fileName : 'mod-1.0.1.jar',
            fileDate : '2026-12-07T00:00:00Z',
            changelog: '<ul><li>Fixed crash (<a href="/linkout?remoteUrl=https%253a%252f%252fexample.com%252f1">#1</a>)</li></ul>',
          },
        ],
        totalCount: 1,
      })),
      fetchChangelogs: vi.fn(async () => new Map()),
    }))

    const { buildModChangelog } = await import('../src/changelog/processor.js')
    const result = await buildModChangelog(
      {
        was: {
          addonID      : 2 as never,
          name         : 'Mod',
          installedFile: { id: 10 as never, fileName: 'mod-1.0.0.jar', fileDate: '2026-12-01T00:00:00Z' } as never,
        } as never,
        now: {
          addonID      : 2 as never,
          name         : 'Mod',
          installedFile: { id: 20 as never, fileName: 'mod-1.0.1.jar', fileDate: '2026-12-07T00:00:00Z' } as never,
        } as never,
      },
      'key',
      '1.12.2'
    )

    expect(result.content).toBe('<ul><li>Fixed crash (<a href="https://example.com/1">#1</a>)</li></ul>')
  })

  it('keeps short embedded list body after a lead <p><a ...>Changelog</a></p> link when markdown lookup misses', async () => {
    vi.resetModules()
    vi.doMock('@mctools/curseforge', () => ({
      fetchIntermediateFileChangelogs: vi.fn(async () => ({
        changelogs: [
          {
            fileId   : 20,
            fileName : 'mod-1.0.1.jar',
            fileDate : '2026-12-07T00:00:00Z',
            changelog: '<p><a href="https://github.com/o/r/blob/main/CHANGELOG.md">Changelog</a></p><ul><li>Fix #51</li></ul>',
          },
        ],
        totalCount: 1,
      })),
      fetchChangelogs: vi.fn(async () => new Map()),
    }))
    vi.stubGlobal('fetch', vi.fn(async () => new Response('# Changelog\n## 1.0.0\n- Old\n', { status: 200 })))

    const { buildModChangelog } = await import('../src/changelog/processor.js')
    const result = await buildModChangelog(
      {
        was: {
          addonID      : 3 as never,
          name         : 'Mod3',
          installedFile: { id: 10 as never, fileName: 'mod-1.0.0.jar', fileDate: '2026-12-01T00:00:00Z' } as never,
        } as never,
        now: {
          addonID      : 3 as never,
          name         : 'Mod3',
          installedFile: { id: 20 as never, fileName: 'mod-1.0.1.jar', fileDate: '2026-12-07T00:00:00Z' } as never,
        } as never,
      },
      'key',
      '1.12.2'
    )

    expect(result.content).toBe('<ul><li>Fix #51</li></ul>')
  })
})
