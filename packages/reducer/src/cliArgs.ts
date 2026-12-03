import { readFileSync } from 'node:fs'
import { resolve } from 'pathe'

const VALUE_FLAGS = new Set(['-m', '--cwd', '-t', '--trusted', '-i', '--ignored', '-W', '--world', '-T', '--timeout', '--pid', '--mc-dir'])

/**
 * If flags (like `-y` or `-m ./pack`) appear before a known subcommand, move
 * them after the subcommand so `citty` delivers them to the subcommand instead
 * of swallowing them on the parent command.
 */
export function hoistSubcommand(argv: string[], subcommands: ReadonlySet<string>): string[] {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--') return argv
    if (a.startsWith('-')) {
      if (VALUE_FLAGS.has(a)) i++
      continue
    }
    if (!subcommands.has(a) || i === 0) return argv
    return [a, ...argv.slice(0, i), ...argv.slice(i + 1)]
  }
  return argv
}

const VARIADIC_MODE_FLAGS: Record<string, string> = {
  '--disable': '--disable',
  '-d'       : '-d',
  '--enable' : '--enable',
  '-e'       : '-e',
  '--only'   : '--only',
  '-o'       : '-o',
}

/**
 * Rewrite sequential variadic mode flags on `restart` (`--disable A B --enable C D`)
 * into repeated `<flag> <val>` pairs so `citty` collects every mod per flag cleanly.
 */
export function preprocessRestartArgv(argv: string[]): string[] {
  let firstCmd: string | null = null
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--') break
    if (a.startsWith('-')) {
      if (VALUE_FLAGS.has(a)) i++
      continue
    }
    firstCmd = a
    break
  }
  if (firstCmd !== 'restart') return argv

  const out: string[] = []
  let activeMode: string | null = null
  let activeCount = 0
  let literal = false
  const flushEmpty = () => {
    if (activeMode && activeCount === 0) out.push(activeMode)
    activeMode = null
    activeCount = 0
  }

  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i]
    if (literal) {
      out.push(tok)
      continue
    }
    if (tok === '--') {
      flushEmpty()
      literal = true
      out.push(tok)
      continue
    }
    if (VARIADIC_MODE_FLAGS[tok]) {
      flushEmpty()
      activeMode = VARIADIC_MODE_FLAGS[tok]
      continue
    }
    if (tok.startsWith('-')) {
      flushEmpty()
      if (VALUE_FLAGS.has(tok) && i + 1 < argv.length) {
        out.push(tok, argv[++i])
        continue
      }
      out.push(tok)
      continue
    }
    if (activeMode && tok !== 'restart') {
      out.push(activeMode, tok)
      activeCount++
      continue
    }
    out.push(tok)
  }
  flushEmpty()
  return out
}

function splitListLines(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l.length > 0 && !l.startsWith('#'))
}

/**
 * Expand `@file` (read lines from file relative to `cwd`) and `@-` (read stdin)
 * in mod query lists, stripping blank lines and `#` comments.
 */
export function expandQueryTokens(
  tokens: string[],
  opts: { cwd?: string, readStdin?: () => string } = {}
): string[] {
  const cwd = opts.cwd ?? '.'
  let stdinCache: string | null = null
  const out: string[] = []

  for (const tok of tokens) {
    if (tok === '@-') {
      if (stdinCache === null) {
        stdinCache = opts.readStdin ? opts.readStdin() : readFileSync(0, 'utf8')
      }
      out.push(...splitListLines(stdinCache))
      continue
    }
    if (tok.startsWith('@') && tok.length > 1) {
      const filePath = resolve(cwd, tok.slice(1))
      const text = readFileSync(filePath, 'utf8')
      out.push(...splitListLines(text))
      continue
    }
    out.push(tok)
  }
  return out
}
