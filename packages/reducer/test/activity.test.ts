import { describe, expect, it, vi } from 'vitest'
import { classifyBootActivity, createActivityMonitor, evaluateJstack, parseActivityCimJson } from '../src/launcher/activity.js'

describe('boot activity and wedge detection', () => {
  it('parses CIM CPU, IO, window title, and responding fields', () => {
    const parsed = parseActivityCimJson(JSON.stringify({
      ProcessId         : 10048,
      UserModeTime      : 25_000_000, // 2.5s in 100ns units
      KernelModeTime    : 5_000_000, // 0.5s
      ReadTransferCount : 1_048_576,
      WriteTransferCount: 524_288,
      MainWindowTitle   : 'Minecraft 1.12.2',
      Responding        : true,
    }))
    expect(parsed).toEqual({
      cpuSeconds : 3.0,
      ioBytes    : 1_572_864,
      windowTitle: 'Minecraft 1.12.2',
      responding : true,
    })
  })

  it('detects instant halted stacks and active rendering/stitching stacks from jstack', () => {
    const halted = evaluateJstack(`
"Client thread" #1 prio=5 os_prio=0 runnable
   java.lang.Thread.State: TIMED_WAITING (sleeping)
\tat java.lang.Thread.sleep(Native Method)
\tat net.minecraftforge.fml.client.FMLClientHandler.haltGame(FMLClientHandler.java:320)
`)
    expect(halted.kind).toBe('halted')
    expect(halted.detail).toContain('FMLClientHandler.haltGame')

    const active = evaluateJstack(`
"Client thread" #1 prio=5 os_prio=0 runnable
   java.lang.Thread.State: RUNNABLE
\tat net.minecraft.client.renderer.texture.TextureMap.func_110571_b(TextureMap.java:142)
\tat net.minecraftforge.client.model.ModelLoader.func_177570_a(ModelLoader.java:190)
`)
    expect(active.kind).toBe('active')
    expect(active.detail).toMatch(/TextureMap|ModelLoader/)

    const idle = evaluateJstack(`
"Client thread" #1 prio=5 os_prio=0 waiting on condition
   java.lang.Thread.State: WAITING (parking)
\tat sun.misc.Unsafe.park(Native Method)
\tat java.util.concurrent.locks.LockSupport.park(LockSupport.java:175)
`)
    expect(idle.kind).toBe('idle-stack')
  })

  it('distinguishes active gear-spinning (CPU/IO/file growth) from a sustained wedge', () => {
    const prev = { ts: 100_000, pid: 10, cpu: 12.0, io: 10_000, logBytes: 1000, tmpBytes: 0, title: 'MC', responding: true }
    const busyCpu = classifyBootActivity(
      prev,
      { ts: 195_000, pid: 10, cpu: 18.5, io: 10_000, logBytes: 1000, tmpBytes: 0, title: 'MC', responding: true },
      { quietMs: 95_000, wedgeMs: 90_000, lastActiveAt: 100_000 }
    )
    expect(busyCpu.kind).toBe('active')

    const downloading = classifyBootActivity(
      prev,
      { ts: 195_000, pid: 10, cpu: 12.0, io: 10_000, logBytes: 1000, tmpBytes: 4096, title: 'MC', responding: true },
      { quietMs: 95_000, wedgeMs: 90_000, lastActiveAt: 100_000 }
    )
    expect(downloading.kind).toBe('active')

    const earlyZero = classifyBootActivity(
      prev,
      { ts: 150_000, pid: 10, cpu: 12.01, io: 10_000, logBytes: 1000, tmpBytes: 0, title: 'MC', responding: true },
      { quietMs: 50_000, wedgeMs: 90_000, lastActiveAt: 100_000 }
    )
    expect(earlyZero.kind).toBe('active')

    const wedged = classifyBootActivity(
      prev,
      { ts: 195_000, pid: 10, cpu: 12.01, io: 10_000, logBytes: 1000, tmpBytes: 0, title: 'MC', responding: true },
      { quietMs: 95_000, wedgeMs: 90_000, lastActiveAt: 100_000 }
    )
    expect(wedged.kind).toBe('wedged')
  })

  it('never calls a boot wedged without a CPU/IO counter to prove it, and re-anchors across long gaps', async () => {
    // A sample where the process probe could not read either OS counter: silence
    // behind it is not evidence of a wedge (jstack/UAC/CIM can all fail).
    const prev = { ts: 100_000, pid: 10, cpu: null, io: null, logBytes: 1000, tmpBytes: 0, title: 'MC', responding: null }
    const curr = { ts: 300_000, pid: 10, cpu: null, io: null, logBytes: 1000, tmpBytes: 0, title: 'MC', responding: null }
    expect(classifyBootActivity(prev, curr, { quietMs: 200_000, wedgeMs: 90_000, lastActiveAt: 100_000 }).kind).toBe('active')

    vi.useFakeTimers()
    try {
      vi.setSystemTime(1_000_000)
      let logBytes = 1000
      const monitor = createActivityMonitor('d:/unused', {
        wedgeMs: 90_000,
        jstack : async () => ({ kind: 'idle-stack', detail: 'WAITING' }),
        sampler: async pid => ({
          ts        : Date.now(),
          pid,
          cpu       : 10,
          io        : 5000,
          logBytes,
          tmpBytes  : 0,
          title     : 'Static',
          responding: true,
        }),
      })
      await monitor(3, 45_000)
      // No probe for two minutes, then the log finally moves: the stale sample must
      // not be diffed against the fresh one as if no time had passed.
      vi.setSystemTime(1_130_000)
      logBytes = 4000
      const afterGap = await monitor(3, 2_000)
      expect(afterGap?.kind).toBe('active')
    }
    finally {
      vi.useRealTimers()
    }
  })

  it('does not wedge after one quiet 5s sample when attaching to an already-silent boot', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(1_000_000)
      const monitor = createActivityMonitor('d:/unused', {
        wedgeMs: 90_000,
        jstack : async () => ({ kind: 'idle-stack', detail: 'WAITING' }),
        sampler: async pid => ({
          ts        : Date.now(),
          pid,
          cpu       : 10.0,
          io        : 5000,
          logBytes  : 1000,
          tmpBytes  : 0,
          title     : 'Static Title',
          responding: true,
        }),
      })
      // Attaching when debug.log has already been silent for ~95s proves nothing
      // about the silence that follows: the clock starts at the first sample.
      const first = await monitor(7, 95_000)
      expect(first?.kind).toBe('active')
      vi.setSystemTime(1_005_000)
      const second = await monitor(7, 100_000)
      expect(second?.kind).toBe('active')
      // Only a *measured* 90s+ of idleness is a wedge.
      vi.setSystemTime(1_093_000)
      expect((await monitor(7, 188_000))?.kind).toBe('wedged')
    }
    finally {
      vi.useRealTimers()
    }
  })

  it('drops a stack dump when the probe switches JVM (EntryPoint → RelaunchMainWrapper)', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(2_000_000)
      let stackCalls = 0
      const monitor = createActivityMonitor('d:/unused', {
        wedgeMs: 90_000,
        // First dump (EntryPoint) shows a halted FML handler; the next query finds
        // nothing, so any retained dump would be the only thing saying "halted".
        jstack : async () => ++stackCalls === 1 ? { kind: 'halted', detail: 'FMLClientHandler.haltGame' } : null,
        sampler: async samplePid => ({
          ts        : Date.now(),
          pid       : samplePid,
          cpu       : 10.0,
          io        : 5000,
          logBytes  : 1000,
          tmpBytes  : 0,
          title     : 'Static Title',
          responding: true,
        }),
      })
      await monitor(100, 50_000)
      vi.setSystemTime(2_020_000)
      const halted = await monitor(100, 95_000)
      expect(halted?.kind).toBe('halted')

      // Same quiet boot, but now the launcher reports the child JVM that does the
      // loading: the previous process's stack must not be reused for it.
      vi.setSystemTime(2_040_000)
      const switched = await monitor(200, 95_000)
      expect(stackCalls).toBe(2)
      expect(switched?.kind).not.toBe('halted')
    }
    finally {
      vi.useRealTimers()
    }
  })

  it('createActivityMonitor detects wedged around wedgeMs (~90s) instead of 45s+90s and treats title changes as active', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(1_000_000)
      let title = 'Loading - Stage 1'
      const monitor = createActivityMonitor('d:/unused', {
        wedgeMs: 90_000,
        jstack : async () => ({ kind: 'idle-stack', detail: 'WAITING' }),
        sampler: async pid => ({
          ts        : Date.now(),
          pid,
          cpu       : 10.0,
          io        : 5000,
          logBytes  : 1000,
          tmpBytes  : 0,
          title,
          responding: true,
        }),
      })

      // First sample at quietMs=45s -> sampling
      const v1 = await monitor(1, 45_000)
      expect(v1?.kind).toBe('active')

      // Advance 50s -> total quiet=95s (>= wedgeMs), first with title change -> still active!
      vi.setSystemTime(1_050_000)
      title = 'Loading - Stage 2'
      const vTitle = await monitor(1, 95_000)
      expect(vTitle?.kind).toBe('active')

      // Reset with a clean silent monitor: at quiet=45s then quiet=92s -> wedged at 92s total!
      const m2 = createActivityMonitor('d:/unused', {
        wedgeMs: 90_000,
        jstack : async () => ({ kind: 'idle-stack', detail: 'WAITING' }),
        sampler: async pid => ({
          ts        : Date.now(),
          pid,
          cpu       : 10.0,
          io        : 5000,
          logBytes  : 1000,
          tmpBytes  : 0,
          title     : 'Static Title',
          responding: true,
        }),
      })
      await m2(2, 45_000)
      // Idle is measured from the first sample, never backdated from quietMs, so
      // the wedge needs a real ~90s of observed silence between two samples.
      vi.setSystemTime(1_145_000)
      const vWedged = await m2(2, 140_000)
      expect(vWedged?.kind).toBe('wedged')
    }
    finally {
      vi.useRealTimers()
    }
  })

  it('classifies BLOCKED thread dumps as idle-stack and wedges despite background CPU/IO noise', async () => {
    const blocked = evaluateJstack(`
"Client thread" #1 prio=5 os_prio=0 waiting for monitor entry
   java.lang.Thread.State: BLOCKED (on object monitor)
\tat net.minecraft.client.Minecraft.func_71411_J(Minecraft.java:1098)
`)
    expect(blocked.kind).toBe('idle-stack')
    expect(blocked.detail).toContain('BLOCKED')

    vi.useFakeTimers()
    try {
      vi.setSystemTime(1_000_000)
      let cpu = 10.0
      let io = 5000
      const monitor = createActivityMonitor('d:/unused', {
        wedgeMs: 90_000,
        jstack : async () => blocked,
        sampler: async (pid) => {
          cpu += 0.3
          io += 4096
          return {
            ts        : Date.now(),
            pid,
            cpu,
            io,
            logBytes  : 1000,
            tmpBytes  : 0,
            title     : 'Minecraft 1.12.2',
            responding: true,
          }
        },
      })
      const first = await monitor(9, 45_000)
      expect(first?.kind).toBe('active')

      vi.setSystemTime(1_005_000)
      const anchor = await monitor(9, 50_000)
      expect(anchor?.kind).toBe('active')

      vi.setSystemTime(1_050_000)
      const mid = await monitor(9, 95_000)
      expect(mid?.kind).toBe('active')

      vi.setSystemTime(1_095_000)
      const wedged = await monitor(9, 140_000)
      expect(wedged?.kind).toBe('wedged')
      expect(wedged?.reason).toContain('BLOCKED')
    }
    finally {
      vi.useRealTimers()
    }
  })

  it('skips JDK wait frames in evaluateJstack, treats RUNNABLE Server thread as active, and does not false-wedge high CPU', async () => {
    const jeiWait = evaluateJstack(`
"Client thread" #1 prio=5 os_prio=0 waiting on condition
   java.lang.Thread.State: WAITING (parking)
\tat jdk.internal.misc.Unsafe.park(Native Method)
\tat java.util.concurrent.locks.LockSupport.park(LockSupport.java:223)
\tat java.util.concurrent.CompletableFuture.get(CompletableFuture.java:2092)
\tat mezz.jei.startup.JeiStarter.await(JeiStarter.java:172)
`)
    expect(jeiWait.kind).toBe('idle-stack')
    expect(jeiWait.detail).toContain('JeiStarter.await')

    const serverActive = evaluateJstack(`
"Client thread" #1 prio=5 os_prio=0 waiting on condition
   java.lang.Thread.State: TIMED_WAITING (sleeping)
\tat java.lang.Thread.sleep(Native Method)
\tat net.minecraft.client.Minecraft.launchIntegratedServer(Minecraft.java:2500)

"Server thread" #25 prio=5 os_prio=0 runnable
   java.lang.Thread.State: RUNNABLE
\tat net.minecraft.world.gen.ChunkGeneratorOverworld.func_185932_a(ChunkGeneratorOverworld.java:196)
`)
    expect(serverActive.kind).toBe('active')
    expect(serverActive.detail).toBe('Server thread RUNNABLE')

    // Even with a persistent idle-stack on Client thread, >= 0.25 core/s CPU keeps it active.
    const prev = { ts: 100_000, pid: 10, cpu: 10.0, io: 1000, logBytes: 1000, tmpBytes: 0, title: 'MC', responding: true }
    const highCpu = classifyBootActivity(
      prev,
      { ts: 110_000, pid: 10, cpu: 20.0, io: 1000, logBytes: 1000, tmpBytes: 0, title: 'MC', responding: true },
      { quietMs: 120_000, wedgeMs: 90_000, lastActiveAt: 100_000, stack: jeiWait, stackIdleSince: 10_000 }
    )
    expect(highCpu.kind).toBe('active')
    expect(highCpu.lowCpu).toBe(false)

    // Missing CPU/IO counters (null) must NOT be treated as lowCpu or trigger an idle-stack wedge.
    const nullCpuPrev = { ts: 100_000, pid: 10, cpu: null, io: null, logBytes: 1000, tmpBytes: 0, title: 'MC', responding: true }
    const nullCpu = classifyBootActivity(
      nullCpuPrev,
      { ts: 200_000, pid: 10, cpu: null, io: null, logBytes: 1000, tmpBytes: 0, title: 'MC', responding: true },
      { quietMs: 120_000, wedgeMs: 90_000, lastActiveAt: 100_000, stack: jeiWait, stackIdleSince: 100_000 }
    )
    expect(nullCpu.kind).toBe('active')
    expect(nullCpu.lowCpu).toBe(false)

    // Missing CPU counter with growing I/O must NOT trigger an idle-stack wedge either.
    const nullCpuIo = classifyBootActivity(
      { ...nullCpuPrev, io: 1000 },
      { ts: 200_000, pid: 10, cpu: null, io: 5000, logBytes: 1000, tmpBytes: 0, title: 'MC', responding: true },
      { quietMs: 120_000, wedgeMs: 90_000, lastActiveAt: 100_000, stack: jeiWait, stackIdleSince: 100_000 }
    )
    expect(nullCpuIo.kind).toBe('active')
    expect(nullCpuIo.lowCpu).toBe(false)

    // 90s of high CPU followed by a brief 5s low-CPU dip resets stuckStackSince instead of wedging.
    vi.useFakeTimers()
    try {
      vi.setSystemTime(1_000_000)
      let cpu = 10.0
      const m = createActivityMonitor('d:/unused', {
        wedgeMs: 90_000,
        jstack : async () => jeiWait,
        sampler: async pid => ({ ts: Date.now(), pid, cpu, io: 1000, logBytes: 1000, tmpBytes: 0, title: 'MC', responding: true }),
      })
      expect((await m(11, 45_000))?.kind).toBe('active')
      vi.setSystemTime(1_050_000)
      cpu += 100.0 // 2.0 core/s over 50s
      expect((await m(11, 95_000))?.kind).toBe('active')
      vi.setSystemTime(1_100_000)
      cpu += 100.0 // 2.0 core/s over 50s
      expect((await m(11, 145_000))?.kind).toBe('active')
      vi.setSystemTime(1_105_000)
      cpu += 0.1 // brief 5s dip (< 0.25 core/s)
      const afterDip = await m(11, 150_000)
      expect(afterDip?.kind).toBe('active')
    }
    finally {
      vi.useRealTimers()
    }
  })
})
