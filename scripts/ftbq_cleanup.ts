import type { QuestUid } from '../packages/utils/src/mods/ftbquests.ts'

import chalk from 'chalk'
import { globSync } from 'tinyglobby'

import { Lang } from '../packages/utils/src/lang.js'
import { buildIcon, getChapters, getCountValue, getIconCount, getRewardFile, getTaskName, isLangKeyInParenth, langKeyWithoutParenth, saveChapter, saveQuest, saveReward, uidGenerator } from '../packages/utils/src/mods/ftbquests.js'

interface TextSource {
  description?: string | string[]
  text       ?: string | string[]
  title      ?: string | string[]
}

const nonWordRegex = /\W+/g

/** Folder with FTB Quests reward tables (`title` of a table can be a lang key). */
const rewardTableFolder = 'config/ftbquests/normal/reward_tables'

/**
 * Keys owned by the FTB Quests mod UI itself (GUI labels, item names,
 * command help, keybinds, creative tab) rather than by pack content. They are
 * translated by hand in `resources/ftbquests/lang/` and must survive a cleanup
 * run.
 */
const modUiKeyRegex = /^(?:(?:tile|item|itemGroup|sidebar_button|jei|commands|key)\.)?ftbquests(?:\.|$)/

/**
 * Sort weight of mod-UI keys - always after quest and reward-table entries.
 * Every mod-UI key shares this weight, so the sort keeps the order translators
 * grouped them in (by `ftbquests`, `tile.`, `commands.`, ... prefix) instead of
 * shuffling 300 hand-written lines alphabetically.
 */
const modUiWeight = 2e9

/** Sort weight of the first reward table; tables follow in uid order. */
const rewardTableWeight = 1e9

/**
 * Change every text entry in quest book to lang code
 * for easily translate to other languages
 */
export function cleanupLangEntries() {
  const chaps = getChapters()
  const lang = new Lang('ftbquests')

  /** List of lang entries that actually used in quest book */
  const usedLangs = new Map<string, number>()
  const keepLang = (k: string, weight: number) => usedLangs.set(k, weight)

  const questDeps = new Map<QuestUid, number>()
  const questsInProgress = new Set<QuestUid>()
  function getQuestDeph(quest: QuestUid): number {
    if (questDeps.has(quest)) return questDeps.get(quest) as number
    // A cycle would recurse forever; treat the back edge as depth 0 instead.
    if (questsInProgress.has(quest)) return 0
    questsInProgress.add(quest)
    const v = quest.dependencies?.map((uid) => {
      for (const ch of chaps) {
        const found = ch.quests.find(q => q.uid === uid)
        if (found) return getQuestDeph(found) + 1
      }
      // Dependency exist but not quest file found. Probably chapter wasnt updated.
      return 0
    }).reduce((a, b) => a + b, 0) ?? 0
    questsInProgress.delete(quest)
    questDeps.set(quest, v)
    return v
  }

  /**
   * Keep the lang keys a text field already points at.
   *
   * A field like `["{q.a.one}", "{q.a.two}"]` is fully translated, and a mixed
   * one still has translations worth keeping, so every element is registered
   * instead of only the first.
   */
  function keepExistingLangKeys(obj: TextSource, sortWeight: number) {
    for (const key of ['title', 'description', 'text'] as const) {
      const text = obj[key]
      if (text === undefined) continue
      const elements = Array.isArray(text) ? text : [text]
      elements.forEach((el, i) => {
        if (isLangKeyInParenth(el))
          keepLang(langKeyWithoutParenth(el), sortWeight + i * 0.0000001)
      })
    }
  }

  /**
   * Replace old text in field to lang code
   * @returns true if replaced
   */
  function langify(obj: TextSource, key: keyof TextSource, newLangKey: string, sortWeight: number) {
    const text = obj[key]
    if (text === undefined || !text.length) return false // Skip if no desc or already lang key
    const elements = Array.isArray(text) ? text : [text]
    const isPlain = elements.map(el => !isLangKeyInParenth(el))
    if (!isPlain.some(Boolean)) {
      keepExistingLangKeys(obj, sortWeight)
      return false
    }
    if (isPlain.some(Boolean) && !isPlain.every(Boolean)) {
      // Mixed `["{q.key}", "plain text"]`: translating it would overwrite the
      // existing translation, so leave the quest alone and keep what it has.
      console.warn(`${chalk.yellow('!')} ${key} mixes lang keys and plain text, skipped: ${JSON.stringify(elements).substring(0, 100)}`)
      keepExistingLangKeys(obj, sortWeight)
      return false
    }
    keepLang(newLangKey, sortWeight)
    lang.set(newLangKey, text)
    const t = `{${newLangKey}}`
    ;(obj as Record<keyof TextSource, string | string[]>)[key] = Array.isArray(obj[key]) ? [t] : t
    console.log(`${`${chalk.green('+')} ${chalk.gray(newLangKey)}`} = ${chalk.rgb(10, 10, 10)(JSON.stringify(text).substring(0, 100))}`)
    return true
  }

  const uidChap = uidGenerator(20, '')

  /** Make string lang-key compatible */
  const trim = (s: string) => s.toLocaleLowerCase().replace(nonWordRegex, '_')
  const toKey = (s: string) => trim(lang.getClear(langKeyWithoutParenth(s)))

  /** Get key that would be used in lang key */
  const titleToName = (s: string) => isLangKeyInParenth(s)
    ? s.split('.').slice(1, -1).pop() as string
    : toKey(s)

  chaps.forEach((ch, chapIndex) => {
    const chapWeight = chapIndex * 1000000
    const chapName = uidChap(titleToName(ch.title))

    if (
      +langify(ch, 'title', `q.${chapName}.name`, chapWeight)
      + +langify(ch, 'description', `q.${chapName}.desc`, chapWeight + 0.000001)
      + +langify(ch, 'text', `q.${chapName}.desc`, chapWeight + 0.000002)
    ) {
      saveChapter(ch)
    }

    const uidQuest = uidGenerator(20, '')
    ch.quests.forEach((q, questIndex) => {
      const questWeight = chapWeight + getQuestDeph(q) + questIndex / 10000
      const questName = uidQuest(q.title
        ? titleToName(q.title)
        : trim(getTaskName(q) ?? '')
      )

      if (!questName) {
        // The quest has no name to build a key from, but the translations it
        // already references must survive the cleanup.
        keepExistingLangKeys(q, questWeight)
        console.warn(`Quest name identification error: ${JSON.stringify({
          title: q.title,
          icon : q.icon,
          text : q.text,
          uid  : q.uid,
        }, null, 2)}`)
        return
      }

      const isQuestChanged = +langify(q, 'title', `q.${chapName}.${questName}.name`, questWeight)
        + +langify(q, 'description', `q.${chapName}.${questName}.subtitle`, questWeight + 0.000001)
        + +langify(q, 'text', `q.${chapName}.${questName}.desc`, questWeight + 0.000002)

      let isSubChanged = false
      q.tasks?.forEach((task, taskIndex) => {
        if (langify(task, 'title', `q.${chapName}.${questName}.task.${taskIndex}`, questWeight + (taskIndex + 1) * 0.00001))
          isSubChanged = true
      })
      q.rewards?.forEach((reward, rewardIndex) => {
        if (langify(reward, 'title', `q.${chapName}.${questName}.reward.${rewardIndex}`, questWeight + (rewardIndex + 1) * 0.00001 + 0.000005))
          isSubChanged = true
      })

      if (isQuestChanged || isSubChanged) {
        saveQuest(ch.uid, q)
      }
    })
  })

  // Reward tables are part of the quest book: their titles may be lang keys
  // consumed outside of quest files, so keep them and sort after quests.
  const rewardTableUids = globSync(['*.snbt'], { cwd: rewardTableFolder })
    .filter(f => f !== 'index.snbt')
    .map(f => f.replace(/\.snbt$/, ''))
    .sort()

  rewardTableUids.forEach((uid, tableIndex) => {
    const table = getRewardFile(uid)
    const weight = rewardTableWeight + tableIndex
    const tableTitle = table?.title
    if (tableTitle !== undefined && isLangKeyInParenth(tableTitle))
      keepLang(langKeyWithoutParenth(tableTitle), weight)
    // A single reward can carry its own title instead of showing the item name.
    table?.rewards?.forEach((reward, rewardIndex) => {
      const rewardTitle = reward.title
      if (rewardTitle !== undefined && isLangKeyInParenth(rewardTitle))
        keepLang(langKeyWithoutParenth(rewardTitle), weight + (rewardIndex + 1) * 0.00001)
    })
  })

  lang.filter(k => usedLangs.has(k) || modUiKeyRegex.test(k))
  lang.save(k => usedLangs.get(k) ?? (modUiKeyRegex.test(k) ? modUiWeight : 0))
}

/**
 * Add icons to rewards with >1 amount.
 *
 * The problem is when FTBQuest reward table have many item in one slot, it
 * wont show the amount of those items, only icon of a single.
 *
 * This will explicitely add icons with correct amounts.
 */
function matchCountOfRewards() {
  const folder = 'config/ftbquests/normal/reward_tables'
  const fileUids = globSync(['*.snbt'], { cwd: folder })
    .map(f => f.replace('.snbt', ''))
  const fileRewards = fileUids
    .map(f => [f, getRewardFile(f)] as const)

  fileRewards.forEach(([f, table]) => {
    let hasChanges = false
    if (!table?.rewards) return
    for (const reward of table.rewards) {
      const item = reward.item
      if (!item) continue

      const countVal = getCountValue(reward.count)
      if (countVal <= 1) continue

      const iconCount = getIconCount(reward.icon)
      if (iconCount === countVal) continue

      reward.icon = buildIcon(item, countVal)
      hasChanges = true
    }

    if (hasChanges) {
      saveReward(f, table)
    }
  })
}

cleanupLangEntries()
matchCountOfRewards()
