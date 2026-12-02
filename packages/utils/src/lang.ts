import { readFileSync, writeFileSync } from 'node:fs'

import { globSync } from 'tinyglobby'

const SECTION_SIGN_REGEX = /§./g
const LANG_EXT_REGEX = /\.lang$/
const LINE_BREAK_REGEX = /\r?\n/

function assertLangEntry(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

export class Lang {
  static defaultLangCode = 'en_us'
  private deleteSet = new Set<string>()
  private langFileCache = new Map<string, { [key: string]: string }>()
  private codesCache: string[] | null = null

  constructor(public langOwner: string) {

  }

  private langPath(langCode = Lang.defaultLangCode) {
    return `resources/${this.langOwner}/lang/${langCode}.lang`
  }

  private getLangFile(langCode = Lang.defaultLangCode): { [key: string]: string } {
    if (this.langFileCache.has(langCode)) {
      return this.langFileCache.get(langCode)!
    }
    const text = readFileSync(this.langPath(langCode), 'utf8').replace(/^\uFEFF/, '')
    const tuples: [string, string][] = text
      .split(LINE_BREAK_REGEX)
      .filter(l => l.trim() && !l.trim().startsWith('#'))
      .map((l) => {
        const eqIndex = l.indexOf('=')
        assertLangEntry(eqIndex > 0, `Malformed line without a key before "=" in ${this.langPath(langCode)}: ${JSON.stringify(l.substring(0, 120))}`)
        return [l.substring(0, eqIndex), l.substring(eqIndex + 1)]
      })
    const result = Object.fromEntries(tuples)
    this.langFileCache.set(langCode, result)
    return result
  }

  public get(langEntry: string, langCode = Lang.defaultLangCode) {
    const f = this.getLangFile(langCode)
    if (!f) throw new Error(`Cant find lang code: ${langCode}`)
    const result = f[langEntry]
    if (result === undefined) return langEntry
    return result
  }

  public set(key: string, text: string | string[]) {
    // Escape every lone `%` so Java `String.format` does not treat it as a placeholder.
    // Lookarounds are required: a `%` preceded by another `%` is already escaped.
    const escapePercent = (s: string) => s.replace(/(?<!%)%(?!%)/g, '%%')
    const value = Array.isArray(text) ? text.join('\\n') : text
    // `save()` writes one line per entry, so a real line break has to become `\n`
    const unbroken = value.replace(/\r?\n/g, '\\n')
    const escaped = escapePercent(unbroken)
    this.getCodes()
      .forEach(langCode =>
        this.getLangFile(langCode)[key] = escaped
      )
  }

  /**
   * Get value for lang key entry without formatting symbols `§`
   */
  public getClear(langEntry: string, langCode = Lang.defaultLangCode) {
    return this.get(langEntry, langCode).replace(SECTION_SIGN_REGEX, '')
  }

  public getCodes() {
    if (this.codesCache !== null) {
      return this.codesCache
    }
    this.codesCache = globSync(
      '*.lang',
      { cwd: `resources/${this.langOwner}/lang/` }
    ).map(s => s.replace(LANG_EXT_REGEX, ''))
    return this.codesCache
  }

  /**
   * Delete every entry the predicate (or set) does not keep.
   */
  public filter(keep: Set<string> | ((langKey: string) => boolean)) {
    const keepFn = typeof keep === 'function' ? keep : (key: string) => keep.has(key)
    for (const langCode of this.getCodes()) {
      const lang = this.getLangFile(langCode)
      for (const key of Object.keys(lang)) {
        if (!keepFn(key))
          delete lang[key]
      }
    }
  }

  public save(sortWeight?: (langKey: string) => number) {
    for (const langCode of this.getCodes()) {
      const lang = this.getLangFile(langCode)
      this.deleteSet.forEach(del => delete lang[del])
      const lines = Object.entries(lang)
      if (sortWeight) lines.sort(([a], [b]) => sortWeight(a) - sortWeight(b))

      writeFileSync(
        this.langPath(langCode),
        `#PARSE_ESCAPES\n${lines.map(([k, v]) => `${k}=${v}`).join('\n')}\n`
      )
    }
  }

  public rename(old: string, fresh: string) {
    for (const langCode of this.getCodes()) {
      const lang = this.getLangFile(langCode)
      if (lang[old] === undefined) {
        console.error('Lang code doesnt exist: ', langCode, old)
        continue
      }
      lang[fresh] = lang[old]
      this.deleteSet.add(old)
    }
  }
}
