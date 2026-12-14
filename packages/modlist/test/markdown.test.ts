import { describe, expect, it } from 'vitest'

import { markdownToHtml, sanitizeHtml } from '../src/utils/markdown.js'

describe('sanitizeHtml', () => {
  it('returns empty string for empty input', () => {
    expect(sanitizeHtml('')).toBe('')
  })

  it('strips <script> blocks', () => {
    expect(sanitizeHtml('<script>alert(1)</script>hello')).toBe('hello')
  })

  it('strips inline event handlers and javascript: urls', () => {
    expect(sanitizeHtml('<b onclick="x()">hi</b>')).toBe('<b>hi</b>')
    expect(sanitizeHtml('<a href="javascript:evil()">x</a>')).toBe('<a href="evil()">x</a>')
  })
})

describe('markdownToHtml', () => {
  it('returns empty string for empty input', () => {
    expect(markdownToHtml('')).toBe('')
  })

  it('converts bold', () => {
    expect(markdownToHtml('**bold**')).toBe('<b>bold</b>')
  })

  it('converts links', () => {
    expect(markdownToHtml('[GitHub](https://gh.com)')).toBe('<a href="https://gh.com">GitHub</a>')
  })

  it('converts newlines to <br>', () => {
    expect(markdownToHtml('line1\nline2')).toBe('line1<br>line2')
  })

  it('wraps a list item in a <ul>', () => {
    expect(markdownToHtml('* single item')).toBe('<ul><li>single item</li></ul>')
  })

  it('wraps multi-item lists in a single <ul> without <br> between items', () => {
    expect(markdownToHtml('- first\n- second')).toBe('<ul><li>first</li><li>second</li></ul>')
  })

  it('normalizes CRLF line endings for headings, rules, and lists', () => {
    expect(markdownToHtml('## Title\r\n---\r\n- item 1\r\n- item 2')).toBe(
      '<h2>Title</h2><hr/><ul><li>item 1</li><li>item 2</li></ul>'
    )
  })

  it('preserves nested sub-bullets instead of merging them into parent text', () => {
    expect(markdownToHtml('- parent\n  - child')).toBe('<ul><li>parent</li><li>child</li></ul>')
    expect(markdownToHtml('- parent\n  continued')).toBe('<ul><li>parent continued</li></ul>')
  })

  it('does not turn bullet markers into italics when the item contains *italic*', () => {
    expect(markdownToHtml('  * foo *bar*')).toBe('<ul><li>foo <i>bar</i></li></ul>')
  })
})
