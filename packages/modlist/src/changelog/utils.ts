import { markdownToHtml } from '../utils/markdown.js'
import {
  BOILERPLATE_KEYWORDS,
  BOILERPLATE_MAX_LENGTH,
  GARBAGE_HEADING_TITLES,
  MOD_NAME_GARBAGE_PATTERNS,
  PLACEHOLDER_PATTERNS,
  VERSION_HEADING_PATTERN,
} from './garbage-config.js'

interface VersionHeading {
  version: string
  index  : number
}

function extractVersionHeadings(html: string): VersionHeading[] {
  const headings: VersionHeading[] = []
  const tagRegex = /<(h[1-6]|b)(?=[\s>])[^>]*>([\s\S]*?)<\/\1>/gi

  let match = tagRegex.exec(html)
  while (match !== null) {
    const text = match[2]
      .replace(/<[^>]+>/g, '')
      .replace(/\b(?:for\s+)?minecraft\s+v?\d+(?:\.\d+)+/gi, '')
    const versionMatch = text.match(/\d+(?:\.\d+)+(?:[-._+][a-z][a-z0-9]*(?:[-._+][a-z0-9]+)*)?/gi)
    if (versionMatch) {
      // Use the last version number in the heading (e.g. "1.12.2-2.3.2" -> "2.3.2")
      headings.push({ version: versionMatch[versionMatch.length - 1], index: match.index })
    }

    match = tagRegex.exec(html)
  }

  return headings
}

function extractLiFingerprint(liHtml: string): string {
  const text = liHtml.replace(/<[^>]+>/g, '').trim().slice(0, 80)
  const hrefMatch = liHtml.match(/href=["']([^"']+)["']/)
  if (hrefMatch) {
    const segments = hrefMatch[1].split('/')
    return `href:${segments.at(-1)!.slice(0, 40)}|${text}`
  }
  return text
}

function extractLiItems(html: string) {
  const items: Array<{ index: number, fingerprint: string }> = []
  const regex = /<li[^>]*>.*?<\/li>/gi
  let match: RegExpExecArray | null = regex.exec(html)
  while (match !== null) {
    items.push({ index: match.index, fingerprint: extractLiFingerprint(match[0]) })
    match = regex.exec(html)
  }
  return items
}

function findFirstDuplicateLi(current: string, references: string[]): number {
  const currentItems = extractLiItems(current)
  if (!currentItems.length) return -1

  const referenceFingerprints = new Set<string>()
  for (const ref of references) {
    for (const item of extractLiItems(ref)) {
      referenceFingerprints.add(item.fingerprint)
    }
  }

  for (const item of currentItems) {
    if (referenceFingerprints.has(item.fingerprint)) {
      return item.index
    }
  }
  return -1
}

function trimBeforeBoundary(text: string, index: number): string {
  const before = text.slice(0, index)
  const lastHr = Math.max(
    before.lastIndexOf('<hr>'),
    before.lastIndexOf('<hr/>'),
    before.lastIndexOf('<hr />')
  )
  if (lastHr >= 0) {
    const trimmed = before.slice(0, lastHr).trim()
    // If trimming at <hr> leaves almost nothing, the <hr> was right after the
    // current version's heading (not between versions). Fall back to trimming
    // at the duplicated heading itself so the current version content is kept.
    if (trimmed.length > 200) {
      return trimmed
    }
  }
  return before.trim()
}

export function truncateOverlap(
  current: string,
  referenceTexts: string[]
): string {
  if (!current || !referenceTexts.length) return current

  // Strategy 1: Find version headings in current that exist in references
  const currentHeadings = extractVersionHeadings(current)
  if (currentHeadings.length) {
    const referenceVersions = new Set<string>()
    for (const ref of referenceTexts) {
      for (const h of extractVersionHeadings(ref)) {
        referenceVersions.add(h.version)
      }
    }
    let earliestHeading: VersionHeading | undefined
    for (const h of currentHeadings) {
      if (referenceVersions.has(h.version) && (!earliestHeading || h.index < earliestHeading.index)) {
        earliestHeading = h
      }
    }
    if (earliestHeading && earliestHeading.index > 0) {
      return trimBeforeBoundary(current, earliestHeading.index)
    }
  }

  // Strategy 2: Find duplicated list items
  const earliestDupe = findFirstDuplicateLi(current, referenceTexts)
  if (earliestDupe > 0) {
    return trimBeforeBoundary(current, earliestDupe)
  }

  return current
}

export function isPlaceholderChangelog(text: string): boolean {
  if (!text) return true
  const trimmed = text.trim()
  if (trimmed.length < 30) {
    const strippedShort = trimmed.replace(/<[^>]+>/g, '').trim()
    if (!strippedShort || PLACEHOLDER_PATTERNS.readChangelog.test(strippedShort)) return true
    return !/<li[^>]*>\s*\S/i.test(trimmed) && strippedShort.length < 15
  }
  const stripped = trimmed.replace(/<[^>]+>/g, '').trim()
  if (stripped.length >= 250) return false
  const withoutCompare = trimmed
    .replace(/<p[^>]*>\s*(?:<strong>|<b>)?Full Changelog(?:<\/strong>|<\/b>)?[\s\S]*?<\/p>/gi, '')
    .replace(/^(?:\*\*)?Full Changelog(?:\*\*)?\s*:.*$/gim, '')
    .replace(/https?:\/\/(?:github\.com\/[^/\s"'<>]+\/[^/\s"'<>]+\/compare\/\S+|modrinth\.com\/mod\/[^/\s"'<>]+\/changelog\S*)/gi, '')
    .replace(/<[^>]+>/g, '')
    .trim()
  if (withoutCompare.length >= 30 || (/<li[^>]*>\s*\S/i.test(trimmed) && withoutCompare.length >= 10)) {
    return false
  }
  if (PLACEHOLDER_PATTERNS.fullChangelog.test(trimmed)) return true
  if (/full changelog/i.test(trimmed)) return true
  if (PLACEHOLDER_PATTERNS.readChangelog.test(trimmed)) return true
  if (PLACEHOLDER_PATTERNS.bareUrl.test(trimmed) && trimmed.split('\n').length === 1) return true
  if (PLACEHOLDER_PATTERNS.markdownLink.test(trimmed) && trimmed.split('\n').length === 1) return true
  if (PLACEHOLDER_PATTERNS.htmlChangelogLink.test(trimmed)) return true
  if (PLACEHOLDER_PATTERNS.modrinthChangelog.test(trimmed)) return true
  if (PLACEHOLDER_PATTERNS.githubCompare.test(trimmed)) return true
  return false
}

export function truncateToLength(html: string, maxLength: number): string {
  if (!html || html.length <= maxLength) return html

  let bestIndex = -1
  let bestTag = ''
  for (const tag of ['</li>', '</p>', '</ul>']) {
    const idx = html.lastIndexOf(tag, Math.max(0, maxLength - tag.length))
    if (idx >= 0 && idx + tag.length > bestIndex) {
      bestIndex = idx + tag.length
      bestTag = tag
    }
  }

  if (bestIndex > 0) {
    const truncated = html.slice(0, bestIndex).trim()
    const remaining = html.slice(bestIndex).match(/<li[^>]*>/gi)
    const remainingCount = remaining?.length ?? 0
    if (remainingCount > 0) {
      const note = `... and ${remainingCount} more change${remainingCount > 1 ? 's' : ''}`
      if (bestTag === '</li>') {
        return `${truncated}<li><em>${note}</em></li></ul>`
      }
      return `${truncated}<p><em>${note}</em></p>`
    }
    if (bestTag === '</li>') return `${truncated}</ul>`
    return truncated
  }

  return `${html.slice(0, maxLength)}...`
}

function safeDecodeLinkoutParam(encoded: string): string | undefined {
  let value = encoded
  for (let i = 0; i < 2; i++) {
    if (/^https?:\/\//i.test(value)) break
    if (!/%[0-9a-f]{2}/i.test(value)) break
    try {
      const decoded = decodeURIComponent(value)
      if (decoded === value) break
      value = decoded
    }
    catch {
      break
    }
  }
  return /^https?:\/\//i.test(value) ? value : undefined
}

export function decodeLinkout(text: string): string | undefined {
  const mdMatch = text.match(/\/linkout\?remoteUrl=([^"'\s)&]+)/i)
  if (mdMatch) {
    const decoded = safeDecodeLinkoutParam(mdMatch[1])
    if (decoded) return decoded
  }
  const htmlMatch = text.match(/href=["'][^"']*\/linkout\?remoteUrl=([^"'\s&]+)(?:&[^"'\s]*)?["']/i)
  if (htmlMatch) {
    const decoded = safeDecodeLinkoutParam(htmlMatch[1])
    if (decoded) return decoded
  }
  return undefined
}

export function unwrapLinkouts(html: string): string {
  return html.replace(
    /(href=["'])[^"']*\/linkout\?remoteUrl=([^"'\s&]+)(?:&[^"'\s]*)?(["'])/gi,
    (full, pre: string, encoded: string, post: string) => {
      const decoded = safeDecodeLinkoutParam(encoded)
      if (!decoded) return full
      const safeHref = decoded
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
      return `${pre}${safeHref}${post}`
    }
  )
}

export function cleanChangelogHtml(html: string): string {
  if (!html) return ''

  // Unwrap CurseForge /linkout?remoteUrl=... links so they work outside curseforge.com
  let cleaned = unwrapLinkouts(html)

  // Strip leading <h1>Changelog</h1> (common in CurseForge HTML)
  cleaned = cleaned.replace(/^\s*<h1[^>]*>\s*Changelog\s*<\/h1>\s*/i, '')

  // Strip leading <h2>Changelog</h2>
  cleaned = cleaned.replace(/^\s*<h2[^>]*>\s*Changelog\s*<\/h2>\s*/i, '')

  // Strip leading version heading like <h2>v2.2.0</h2>, <h2>v2.7.1 (03/02/2026)</h2> or <h2>1.12.2-2.0.4</h2> followed by optional <hr>
  cleaned = cleaned.replace(new RegExp(`^\\s*<h[1-6][^>]*>\\s*${VERSION_HEADING_PATTERN}[^<]*<\\/h[1-6]>\\s*(?:<hr\\/?>\\s*)?`, 'i'), '')

  // Strip leading plain text version lines like "1.11.8:" or "v2.0.0" followed by <br>
  cleaned = cleaned.replace(/^\s*v?\d+(?:[.\-]\d+)+[:\s]*(?:<br\s*\/?>\s*)+/i, '')

  // Strip leading <p> tags containing only a version number (e.g. <p>2.5.0 :</p>)
  cleaned = cleaned.replace(/^\s*<p[^>]*>\s*(?:v(?:ersion)?\s*)?\d+(?:[.\-]\d+)+[\s:]*<\/p>\s*/i, '')

  // Normalize multiple consecutive <hr> tags
  cleaned = cleaned.replace(/(?:<hr\/?>\s*){2,}/gi, '<hr/>')

  // Strip leading/trailing whitespace
  cleaned = cleaned.trim()

  return cleaned
}

export function isEmptyChangelog(html: string): boolean {
  if (!html) return true
  const trimmed = html.trim()
  const stripped = trimmed.replace(/<[^>]+>/g, '').trim()
  // Consider empty if only whitespace, just "Changelog", just a version number, or empty list
  return stripped.length === 0
    || /^Changelog$/i.test(stripped)
    || /^v?\d+(?:[.\-]\d+)+$/i.test(stripped)
    || /^<ul>\s*<\/ul>$/i.test(trimmed)
}

export function extractMarkdownChangelogLink(html: string): string | undefined {
  const stripped = unwrapLinkouts(html).trim()
  const inner = stripped.replace(/^<p[^>]*>(.*?)<\/p>$/i, '$1').trim()

  // Bare URL to markdown or changelog
  if (/^https?:\/\/[^\s<>"']+(?:\.md|changelog|changes)[^\s<>"']*$/i.test(inner)) {
    return inner
  }

  // Markdown link
  const mdMatch = inner.match(/^\[[^\]]+\]\((https?:\/\/[^)]*(?:\.md|changelog|changes)[^)]*)\)$/i)
  if (mdMatch) return mdMatch[1]

  // HTML link (entire content is just the link)
  const htmlMatch = inner.match(/^<a[^>]*href=["'](https?:\/\/[^"']*(?:\.md|changelog|changes)[^"']*)["'][^>]*>.*?<\/a>$/i)
  if (htmlMatch) return htmlMatch[1]

  // First block is a link paragraph to a changelog file
  const firstBlockMatch = stripped.match(/^<p[^>]*>\s*<a[^>]*href=["'](https?:\/\/[^"']*(?:\.md|changelog|changes)[^"']*)["'][^>]*>.*?<\/a>\s*<\/p>/i)
  if (firstBlockMatch) return firstBlockMatch[1]

  return undefined
}

export function stripGarbagePreamble(html: string): string {
  let result = html.trim()

  const modNamePatterns = MOD_NAME_GARBAGE_PATTERNS.join('|')
  const boilerplateKeywords = BOILERPLATE_KEYWORDS.join('|')

  while (true) {
    const before = result

    // Remove leading breaks, rules, and whitespace
    result = result.replace(/^(?:<br\s*\/?>\s*|<hr\s*\/?>\s*|\s)+/, '')

    // Empty paragraphs
    const emptyPara = result.match(/^<p(?:\s[^>]*)?>\s*<\/p>\s*/i)
    if (emptyPara) {
      result = result.slice(emptyPara[0].length)
      continue
    }

    // Paragraphs containing only a version number (e.g. <p>2.5.0 :</p>)
    const versionPara = result.match(/^\s*<p[^>]*>\s*(?:v(?:ersion)?\s*)?\d+(?:[.\-]\d+)+[\s:]*<\/p>\s*/i)
    if (versionPara) {
      result = result.slice(versionPara[0].length)
      continue
    }

    // Headings with only garbage titles (including "Changes:", "Changes since X.Y", version numbers with optional dates)
    const headingMatch = result.match(/^<h[1-6][^>]*>(.*?)<\/h[1-6]>\s*/i)
    if (headingMatch) {
      const headingText = headingMatch[1].replace(/<[^>]+>/g, '').trim()
      const lowerText = headingText.toLowerCase()
      const isGarbageTitle = GARBAGE_HEADING_TITLES.some((t) => {
        const lt = t.toLowerCase()
        return lowerText === lt || lowerText.startsWith(`${lt}:`) || lowerText.startsWith(`${lt} since`)
      })
      const isChangesSince = /^Changes\s+since\s+[\w.]+/i.test(headingText)
      const isVersionHeading = /^\[?(?:v(?:ersion)?\s*)?\d+(?:[.\-]\d+)+\]?(?:\s+changelog)?/i.test(headingText)
      if (isGarbageTitle || isChangesSince || isVersionHeading) {
        result = result.slice(headingMatch[0].length)
        continue
      }
    }

    // Mod name + Changelog/Changes headings
    const modHeadingRegex = new RegExp(
      String.raw`^<h[1-6][^>]*>[^<]*\S\s+(?:${modNamePatterns})\s*</h[1-6]>\s*`,
      'i'
    )
    const modHeading = result.match(modHeadingRegex)
    if (modHeading) {
      result = result.slice(modHeading[0].length)
      continue
    }

    // Short boilerplate paragraphs
    const paraMatch = result.match(/^<p[^>]*>(.*?)<\/p>\s*/i)
    if (paraMatch) {
      const text = paraMatch[1].replace(/<[^>]+>/g, '').trim()
      if (text.length < BOILERPLATE_MAX_LENGTH && new RegExp(`\\b(?:${boilerplateKeywords})\\b`, 'i').test(text)) {
        result = result.slice(paraMatch[0].length)
        continue
      }
    }

    if (result === before) break
  }

  return result
}
const mdCache = new Map<string, string>()

function versionMatches(text: string, version: string): boolean {
  const escaped = version
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    .replace(/[-_\s]+/g, '[-_.\\s]+')
  const regex = new RegExp(`(^|[^\\da-z.])${escaped}(?![\\da-z.]|-[a-z0-9])`, 'i')
  return regex.test(text)
}

export function extractVersionSection(md: string, versionHint: string): string | undefined {
  const lines = md.replace(/\r\n?/g, '\n').split('\n')
  let startIdx = -1
  let headingLevel = 0
  const plainVersionRe = /^(?:\[?v?\d+(?:\.\d+)+(?:[-._+][a-zA-Z0-9]+)*\]?\s*[:\-]\s*)+/

  for (let i = 0; i < lines.length; i++) {
    // Markdown heading: # Title
    const mdMatch = lines[i].match(/^(#{1,6})\s+(\S.*)$/)
    if (mdMatch && versionMatches(mdMatch[2], versionHint)) {
      startIdx = i
      headingLevel = mdMatch[1].length
      break
    }
    // Plain version line: 1.2.3: or 1.2.3 - or [1.2.3]
    const plainMatch = lines[i].match(plainVersionRe)
    if (plainMatch && versionMatches(lines[i], versionHint)) {
      startIdx = i
      headingLevel = 99 // treat as lowest priority, only split on next version line
      break
    }
  }

  if (startIdx < 0) return undefined

  let endIdx = lines.length
  for (let i = startIdx + 1; i < lines.length; i++) {
    if (headingLevel === 99) {
      // For plain version lines, stop at next plain version line or markdown heading
      if (/^#{1,6}\s/.test(lines[i]) || plainVersionRe.test(lines[i])) {
        endIdx = i
        break
      }
    }
    else {
      const match = lines[i].match(/^(#{1,6})\s/)
      if (match && match[1].length <= headingLevel) {
        endIdx = i
        break
      }
    }
  }

  return lines.slice(startIdx, endIdx).join('\n')
}

export async function fetchMarkdownChangelog(url: string, versionHint?: string): Promise<string | undefined> {
  const rawUrl = url
    .replace(/github\.com\/([^/]+)\/([^/]+)\/blob\/([^/]+)\/(.+)/i, 'raw.githubusercontent.com/$1/$2/$3/$4')
    .replace(/gitlab\.com\/([^/]+)\/([^/]+)\/-\/blob\/([^/]+)\/(.+)/i, 'gitlab.com/$1/$2/-/raw/$3/$4')

  let md: string | undefined
  if (mdCache.has(rawUrl)) {
    md = mdCache.get(rawUrl)
  }
  else {
    try {
      const response = await fetch(rawUrl, { headers: { 'User-Agent': 'mctools-modlist/0.1.2' } })
      if (!response.ok) return undefined
      md = await response.text()
      mdCache.set(rawUrl, md)
    }
    catch {
      return undefined
    }
  }

  if (!md) return undefined

  if (versionHint) {
    const section = extractVersionSection(md, versionHint)
    if (section) return markdownToHtml(section)
    const isPrerelease = /[-._+](?:dev|alpha|beta|rc|pre|snapshot)\b/i.test(versionHint)
    const baseVersion = versionHint.match(/^\d+(?:\.\d+)+/)?.[0]
    if (!isPrerelease && baseVersion && baseVersion !== versionHint) {
      const baseSection = extractVersionSection(md, baseVersion)
      if (baseSection) return markdownToHtml(baseSection)
    }
    return undefined
  }

  return markdownToHtml(md)
}
