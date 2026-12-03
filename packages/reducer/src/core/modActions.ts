import type { Mod } from '../Mod.js'
import { Mod as ModClass } from '../Mod.js'
import { dependencyClosure, dependentsClosure } from './graph.js'

export type ActionKind = 'disable' | 'enable' | 'only' | 'except' | 'full'

export interface ActionPlan {
  /** Mods that must end up enabled (already-closed under dependencies). */
  toEnable   : Mod[]
  /** Mods that must end up disabled (already-closed under dependents). */
  toDisable  : Mod[]
  /** Optional human-readable triggers explaining why each mod was disabled. */
  whyDisable?: Map<Mod, string[]>
  /** Optional human-readable triggers explaining why each mod was enabled. */
  whyEnable? : Map<Mod, string[]>
}

export interface ConflictPlan {
  /** Mods requested both enabled (via deps) and disabled (via dependents). */
  conflict: Mod[]
}

function arr(set: Set<Mod>): Mod[] {
  return [...set]
}

function addReason(map: Map<Mod, string[]>, mod: Mod, reason: string): void {
  const list = map.get(mod) ?? []
  if (!list.includes(reason)) list.push(reason)
  map.set(mod, list)
}

function traceDependentReasons(targets: Mod[]): Map<Mod, string[]> {
  const why = new Map<Mod, string[]>()
  for (const root of targets) {
    addReason(why, root, 'requested')
    const sub = dependentsClosure([root])
    for (const m of sub) {
      if (m !== root) addReason(why, m, `dependent of ${root.displayName}`)
    }
  }
  return why
}

function traceDependencyReasons(targets: Mod[]): Map<Mod, string[]> {
  const why = new Map<Mod, string[]>()
  for (const root of targets) {
    addReason(why, root, 'requested')
    const sub = dependencyClosure([root])
    for (const m of sub) {
      if (m !== root) addReason(why, m, `dependency of ${root.displayName}`)
    }
  }
  return why
}

/**
 * Compute the closed change-set for a single-mode action. Returned lists are
 * already closed under the relevant graph direction, so applying them never
 * triggers a surprising cascade:
 *  - `disable X` → X and every dependent go down; the rest is untouched.
 *  - `enable  X` → X and every dependency come up; the rest is untouched.
 *  - `only   X` → X+deps stay/are enabled, everything else is disabled.
 *  - `except X` → X+dependents are disabled, everything else is enabled.
 *  - `full`     → every mod is enabled.
 */
export function computeAction(allMods: Mod[], kind: ActionKind, targets: Mod[]): ActionPlan {
  switch (kind) {
    case 'full':
      return { toEnable: allMods.filter(m => m.disabled), toDisable: [] }
    case 'disable': {
      const down = dependentsClosure(targets)
      return {
        toEnable  : [],
        toDisable : arr(down).filter(m => m.enabled),
        whyDisable: traceDependentReasons(targets),
      }
    }
    case 'enable': {
      const up = dependencyClosure(targets)
      return {
        toEnable : arr(up).filter(m => m.disabled),
        toDisable: [],
        whyEnable: traceDependencyReasons(targets),
      }
    }
    case 'only': {
      const keep = dependencyClosure(targets)
      return {
        toEnable : arr(keep).filter(m => m.disabled),
        toDisable: allMods.filter(m => !keep.has(m) && m.enabled),
        whyEnable: traceDependencyReasons(targets),
      }
    }
    case 'except': {
      const kill = dependentsClosure(targets)
      return {
        toEnable  : allMods.filter(m => !kill.has(m) && m.disabled),
        toDisable : arr(kill).filter(m => m.enabled),
        whyDisable: traceDependentReasons(targets),
      }
    }
  }
}

/**
 * Combine an explicit `--disable` set with an explicit `--enable` set (the
 * `restart --disable A --enable B` form). Reports a conflict when the two
 * closures overlap — e.g. enabling B pulls in dependency A while disabling A
 * pulls in dependent B, which is a self-excluding request.
 */
export function computeCombined(disableTargets: Mod[], enableTargets: Mod[]): ActionPlan | ConflictPlan {
  const down = dependentsClosure(disableTargets)
  const up = dependencyClosure(enableTargets)
  const conflict = [...down].filter(m => up.has(m))
  if (conflict.length) return { conflict }
  return {
    toEnable  : [...up].filter(m => m.disabled),
    toDisable : [...down].filter(m => m.enabled),
    whyDisable: traceDependentReasons(disableTargets),
    whyEnable : traceDependencyReasons(enableTargets),
  }
}

export function isConflict(plan: ActionPlan | ConflictPlan): plan is ConflictPlan {
  return 'conflict' in plan
}

export interface ApplyResult {
  enabled : number
  disabled: number
  failed  : { mod: Mod, error: string }[]
}

/**
 * Apply a plan to disk. Disables first (frees jar handles) then enables.
 * In `dry` mode nothing is renamed — the plan is projected onto the in-memory
 * roster instead, so whatever the caller reports afterwards describes the
 * resulting set; the caller still logs the transitions with an "assumed" marker.
 */
export async function applyPlan(plan: ActionPlan, dry: boolean): Promise<ApplyResult> {
  if (dry) {
    // Project the plan onto the in-memory roster without renaming a single jar, so
    // everything printed afterwards (roster counts, lost-capability warnings)
    // describes the set the plan *would* produce. Reporting the pre-plan state
    // instead is how a dry run used to hide that `--only` drops, say, the
    // relauncher. Nothing reads these mods again after the caller's report.
    for (const mod of plan.toDisable) mod.isDisabled = true
    for (const mod of plan.toEnable) mod.isDisabled = false
    return { enabled: plan.toEnable.length, disabled: plan.toDisable.length, failed: [] }
  }
  const dis = await ModClass.disable(plan.toDisable)
  const en = await ModClass.enable(plan.toEnable)
  return {
    enabled : en.ok,
    disabled: dis.ok,
    failed  : [...dis.failed, ...en.failed],
  }
}
