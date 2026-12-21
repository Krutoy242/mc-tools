import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { Lang } from '../src/lang.js'

// `Lang` resolves files relative to cwd (`resources/<owner>/lang/`), so each
// test runs inside a throwaway temp dir with a minimal lang file.
describe('lang', () => {
  let cwd: string

  beforeEach(() => {
    cwd = process.cwd()
    const dir = mkdtempSync(join(tmpdir(), 'mctools-lang-'))
    process.chdir(dir)
    mkdirSync('resources/owner/lang', { recursive: true })
    writeFileSync(
      'resources/owner/lang/en_us.lang',
      '#PARSE_ESCAPES\nkey.a=Hello §aWorld\nkey.b=Bye\n'
    )
  })

  afterEach(() => {
    process.chdir(cwd)
  })

  it('reads a value for an existing key', () => {
    expect(new Lang('owner').get('key.b')).toBe('Bye')
  })

  it('returns the key itself when it is missing', () => {
    expect(new Lang('owner').get('key.missing')).toBe('key.missing')
  })

  it('strips § formatting codes in getClear', () => {
    expect(new Lang('owner').getClear('key.a')).toBe('Hello World')
  })

  it('save() writes the #PARSE_ESCAPES header and new entries', () => {
    const lang = new Lang('owner')
    lang.set('key.c', 'New value')
    lang.save()
    const out = readFileSync('resources/owner/lang/en_us.lang', 'utf8')
    expect(out.startsWith('#PARSE_ESCAPES\n')).toBe(true)
    expect(out).toContain('key.c=New value')
  })

  it('reads CRLF files without keeping \\r in values', () => {
    writeFileSync('resources/owner/lang/en_us.lang', '#PARSE_ESCAPES\r\nkey.a=A\r\nkey.b=B\r\n')
    expect(new Lang('owner').get('key.a')).toBe('A')
    expect(new Lang('owner').get('key.b')).toBe('B')
  })

  it('rejects a line that has no key before "=" instead of storing it under an empty key', () => {
    writeFileSync('resources/owner/lang/en_us.lang', '#PARSE_ESCAPES\nkey.a=A\nnot a lang entry\n')
    expect(() => new Lang('owner').get('key.a')).toThrow(/without a key before "="/)
  })

  it('rejects a line that starts with "="', () => {
    writeFileSync('resources/owner/lang/en_us.lang', '#PARSE_ESCAPES\nkey.a=A\n=orphan value\n')
    expect(() => new Lang('owner').get('key.a')).toThrow(/without a key before "="/)
  })

  it('returns an empty value instead of the key name', () => {
    writeFileSync('resources/owner/lang/en_us.lang', '#PARSE_ESCAPES\nkey.a=\n')
    expect(new Lang('owner').get('key.a')).toBe('')
  })

  it('drops a byte order mark from the first line', () => {
    writeFileSync('resources/owner/lang/en_us.lang', '\uFEFF#PARSE_ESCAPES\nkey.a=A\n')
    expect(new Lang('owner').get('key.a')).toBe('A')
  })

  it('escapes odd-length % runs and leaves even-length runs alone', () => {
    const lang = new Lang('owner')
    lang.set('key.pct', 'Deals 100% damage, already 5%% escaped, triple %%% -> %%%%')
    lang.save()
    expect(readFileSync('resources/owner/lang/en_us.lang', 'utf8')).toContain(
      'key.pct=Deals 100%% damage, already 5%% escaped, triple %%%% -> %%%%'
    )
  })

  it('turns a real line break into \\n so the file stays one entry per line', () => {
    const lang = new Lang('owner')
    lang.set('key.multi', ['Line one', 'Line two'])
    lang.set('key.crlf', 'a\r\nb')
    lang.save()
    const out = readFileSync('resources/owner/lang/en_us.lang', 'utf8')
    expect(out).toContain('key.multi=Line one\\nLine two')
    expect(out).toContain('key.crlf=a\\nb')
    expect(out).toContain('key.b=Bye')
  })

  it('filter() accepts a predicate', () => {
    const lang = new Lang('owner')
    lang.filter(k => k === 'key.b')
    lang.save()
    const out = readFileSync('resources/owner/lang/en_us.lang', 'utf8')
    expect(out).toContain('key.b=Bye')
    expect(out).not.toContain('key.a=')
  })
})
