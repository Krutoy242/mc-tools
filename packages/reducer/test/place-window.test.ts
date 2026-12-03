import { describe, expect, it } from 'vitest'
import { tallestTop, topRightCorner } from '../src/launcher/place-window.ts'

describe('place-window geometry', () => {
  it('tallest = smallest y (highest top edge)', () => {
    const screens = [
      { x: 0, y: 0, w: 1920, h: 1080 },
      { x: 1920, y: -400, w: 1920, h: 1200 },
    ]
    expect(tallestTop(screens)).toEqual({ x: 1920, y: -400, w: 1920, h: 1200 })
  })

  it('top-right corner keeps window inside the screen', () => {
    expect(topRightCorner({ x: 1920, y: -400, w: 1920, h: 1200 }, 800, 600))
      .toEqual({ x: 1920 + 1920 - 800, y: -400 })
  })

  it('empty list returns null', () => {
    expect(tallestTop([])).toBeNull()
  })

  it('window wider than screen clamps to left edge', () => {
    expect(topRightCorner({ x: 1920, y: -400, w: 1080, h: 1920 }, 2000, 600))
      .toEqual({ x: 1920, y: -400 })
  })

  it('window taller than screen clamps to top edge', () => {
    expect(topRightCorner({ x: 0, y: 0, w: 1920, h: 1080 }, 800, 2000))
      .toEqual({ x: 1120, y: 0 })
    // Shorter than the screen: still the top edge, never below the bottom one.
    expect(topRightCorner({ x: 0, y: 0, w: 1920, h: 1080 }, 800, 600))
      .toEqual({ x: 1120, y: 0 })
  })

  it('picks the window of the given pid (or child ppid), not the largest', async () => {
    const { pickWindow } = await import('../src/launcher/place-window.ts')
    const wins = [
      { hwnd: 11, pid: 111, ppid: 0, x: 0, y: 0, w: 1920, h: 1080 },
      { hwnd: 22, pid: 222, ppid: 111, x: 0, y: 0, w: 800, h: 600 },
    ]
    expect(pickWindow(wins, 222)).toEqual(wins[1])
    expect(pickWindow([wins[1]], 111)).toEqual(wins[1])
    expect(pickWindow(wins, undefined)).toEqual(wins[0])
    expect(pickWindow(wins, 999)).toBeNull()
  })

  it('passes SWP_NOACTIVATE, ignores crash_assistant windows, and matches mcDir fallback', async () => {
    const mod = await import('../src/launcher/place-window.ts')
    expect((mod.SET_WINDOW_POS_FLAGS & 0x0010) !== 0).toBe(true)
    const wins = [
      { hwnd: 10, pid: 100, ppid: 0, cmd: 'javaw.exe crash_assistant/100_ca.jar', x: 0, y: 0, w: 1200, h: 900 },
      { hwnd: 20, pid: 200, ppid: 0, cmd: 'javaw.exe --gameDir D:/mc/E2E-E', x: 0, y: 0, w: 800, h: 600 },
    ]
    expect(mod.pickWindow(wins, undefined, 'D:\\mc\\E2E-E')).toEqual(wins[1])
  })
})
