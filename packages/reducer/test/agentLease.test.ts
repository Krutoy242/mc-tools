import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'pathe'
import { describe, expect, it } from 'vitest'
import { claimAgentLease, clearAgentLease, clearAgentLeaseIfAllowed, detectAgentOwner, inspectAgentLease, readAgentLease, touchAgentLeaseIfOwned, writeAgentLease } from '../src/session/agentLease.js'

describe('agentLease parallel-agent isolation', () => {
  it('keeps client and server leases independent', () => {
    const base = mkdtempSync(join(tmpdir(), 'reducer-lease-'))
    const clientDir = join(base, 'client')
    const serverDir = join(base, '~server')
    const ownerA = { ownerId: 'antigravity:conv-A', reliable: true }
    const ownerB = { ownerId: 'antigravity:conv-B', reliable: true }

    claimAgentLease({ gameDir: clientDir, isServer: false, command: 'restart', gamePid: process.pid, owner: ownerA })

    const serverCheck = inspectAgentLease({ gameDir: serverDir, isServer: true, liveGamePid: null, owner: ownerB })
    expect(serverCheck.active).toBe(false)
    expect(serverCheck.foreign).toBe(false)

    const clientCheck = inspectAgentLease({ gameDir: clientDir, isServer: false, liveGamePid: process.pid, owner: ownerB })
    expect(clientCheck.active).toBe(true)
    expect(clientCheck.foreign).toBe(true)
    expect(clientCheck.foreignReliable).toBe(true)
    expect(clientCheck.warning).toContain('Client Minecraft')
    expect(clientCheck.blockReason).toContain('--force')

    const sameAgent = inspectAgentLease({ gameDir: clientDir, isServer: false, liveGamePid: process.pid, owner: ownerA })
    expect(sameAgent.active).toBe(true)
    expect(sameAgent.foreign).toBe(false)

    clearAgentLease(clientDir)
    clearAgentLease(serverDir)
  })

  it('never sets foreignReliable when session identity is unavailable', () => {
    const dir = mkdtempSync(join(tmpdir(), 'reducer-lease-unrel-'))
    const ownerA = { ownerId: 'antigravity:conv-A', reliable: true }
    const plainShell = { ownerId: null, reliable: false }

    claimAgentLease({ gameDir: dir, isServer: false, command: 'restart', gamePid: process.pid, owner: ownerA })
    const check = inspectAgentLease({ gameDir: dir, isServer: false, liveGamePid: process.pid, owner: plainShell })
    expect(check.foreign).toBe(true)
    expect(check.foreignReliable).toBe(false)
    expect(check.blockReason).toBeUndefined()

    clearAgentLease(dir)
  })

  it('detects Antigravity conversation ID reliably from env', () => {
    expect(detectAgentOwner({ ANTIGRAVITY_CONVERSATION_ID: 'abc-123' })).toEqual({
      ownerId : 'antigravity:abc-123',
      reliable: true,
    })
    expect(detectAgentOwner({})).toEqual({
      ownerId : null,
      reliable: false,
    })
  })

  it('keeps restart --detach lease active during the launch grace window before gamePid appears', () => {
    const dir = mkdtempSync(join(tmpdir(), 'reducer-lease-detach-'))
    const ownerA = { ownerId: 'antigravity:conv-A', reliable: true }
    const ownerB = { ownerId: 'antigravity:conv-B', reliable: true }

    claimAgentLease({ gameDir: dir, isServer: false, command: 'restart --detach', gamePid: null, launchedAt: Date.now(), owner: ownerA })
    // Touching lease from same owner before gamePid appears preserves launchedAt and grace window
    touchAgentLeaseIfOwned({ gameDir: dir, isServer: false, command: 'ready', gamePid: null, owner: ownerA })
    const lease = readAgentLease(dir)!
    // Simulate cliPid already exited (detached command finished)
    const deadCliLease = { ...lease, cliPid: 999999 }
    writeAgentLease(dir, deadCliLease)
    const check = inspectAgentLease({
      gameDir    : dir,
      isServer   : false,
      liveGamePid: null,
      owner      : ownerB,
      now        : deadCliLease.updatedAt + 5000,
    })
    expect(check.active).toBe(true)
    expect(check.foreignReliable).toBe(true)
    clearAgentLeaseIfAllowed({ gameDir: dir, isServer: false, owner: ownerB })
    expect(readAgentLease(dir)).not.toBeNull()
    clearAgentLease(dir)
  })

  it('clearAgentLeaseIfAllowed refuses to delete active foreign lease without force', () => {
    const dir = mkdtempSync(join(tmpdir(), 'reducer-lease-clr-'))
    const ownerA = { ownerId: 'antigravity:conv-A', reliable: true }
    const ownerB = { ownerId: 'antigravity:conv-B', reliable: true }
    claimAgentLease({ gameDir: dir, isServer: false, command: 'restart --detach', gamePid: process.pid, owner: ownerA })
    clearAgentLeaseIfAllowed({ gameDir: dir, isServer: false, owner: ownerB })
    expect(readAgentLease(dir)).not.toBeNull()
    clearAgentLeaseIfAllowed({ gameDir: dir, isServer: false, owner: ownerA })
    expect(readAgentLease(dir)).toBeNull()
    claimAgentLease({ gameDir: dir, isServer: false, command: 'restart --detach', gamePid: process.pid, owner: ownerA })
    clearAgentLeaseIfAllowed({ gameDir: dir, isServer: false, owner: ownerB, force: true })
    expect(readAgentLease(dir)).toBeNull()
  })

  it('still warns when reliable caller inspects a game claimed by an unidentified holder', () => {
    const dir = mkdtempSync(join(tmpdir(), 'reducer-lease-warn-'))
    const plain = { ownerId: null, reliable: false }
    const ownerB = { ownerId: 'antigravity:conv-B', reliable: true }

    claimAgentLease({ gameDir: dir, isServer: false, command: 'restart', gamePid: process.pid, owner: plain })
    const check = inspectAgentLease({ gameDir: dir, isServer: false, liveGamePid: process.pid, owner: ownerB })
    expect(check.active).toBe(true)
    expect(check.foreign).toBe(true)
    expect(check.foreignReliable).toBe(false)
    clearAgentLease(dir)
  })

  it('preserves launchedAt and gamePid on plain-shell touch, but never inherits across foreign --force takeover', () => {
    const dir = mkdtempSync(join(tmpdir(), 'reducer-lease-inherit-'))
    const plain = { ownerId: null, reliable: false }
    const ownerA = { ownerId: 'antigravity:conv-A', reliable: true }
    const ownerB = { ownerId: 'antigravity:conv-B', reliable: true }
    const launchTs = Date.now()

    claimAgentLease({ gameDir: dir, isServer: false, command: 'restart --detach', gamePid: process.pid, launchedAt: launchTs, owner: plain })
    touchAgentLeaseIfOwned({ gameDir: dir, isServer: false, command: 'ready', gamePid: null, owner: plain })
    const afterPlainTouch = readAgentLease(dir)!
    expect(afterPlainTouch.launchedAt).toBe(launchTs)
    expect(afterPlainTouch.gamePid).toBe(process.pid)

    claimAgentLease({ gameDir: dir, isServer: false, command: 'restart --detach', gamePid: process.pid, launchedAt: launchTs, owner: ownerA })
    claimAgentLease({ gameDir: dir, isServer: false, command: 'restart', gamePid: null, owner: ownerB, fresh: true })
    const afterTakeover = readAgentLease(dir)!
    expect(afterTakeover.ownerId).toBe(ownerB.ownerId)
    expect(afterTakeover.gamePid).toBeNull()
    expect(afterTakeover.launchedAt).toBeUndefined()

    // Expired/dead lease touched by same owner must not inherit stale gamePid/launchedAt
    const staleTs = Date.now() - 120_000
    claimAgentLease({ gameDir: dir, isServer: false, command: 'restart --detach', gamePid: 999999, launchedAt: staleTs, owner: plain })
    writeAgentLease(dir, { ...readAgentLease(dir)!, cliPid: 999999, updatedAt: staleTs })
    touchAgentLeaseIfOwned({ gameDir: dir, isServer: false, command: 'mc cmd', owner: plain })
    const afterExpiredTouch = readAgentLease(dir)!
    expect(afterExpiredTouch.gamePid).toBeNull()
    expect(afterExpiredTouch.launchedAt).toBeUndefined()

    clearAgentLease(dir)
  })
})
