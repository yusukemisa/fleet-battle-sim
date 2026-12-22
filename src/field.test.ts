import { afterEach, describe, expect, it } from 'vitest'
import { createSim, dispatch } from './sim.ts'
import { resetTacticVariants, setTacticVariant } from './operation.ts'
import type { SimState } from './types.ts'

afterEach(() => {
  resetTacticVariants()
})

function span(state: SimState, side: 0 | 1): { width: number; depth: number } {
  const fleet = state.fleets.find((item) => item.side === side && item.ships > 0)
  const fx = fleet?.facingX || (side === 0 ? 1 : -1)
  const fy = fleet?.facingY || 0
  const rx = fy
  const ry = -fx
  let n = 0
  let x = 0
  let y = 0
  const ships = state.ships
  for (let i = 0; i < ships.count; i++) {
    if (ships.alive[i] !== 1 || ships.side[i] !== side) continue
    x += ships.x[i] ?? 0
    y += ships.y[i] ?? 0
    n += 1
  }
  x /= n
  y /= n
  let minL = Infinity
  let maxL = -Infinity
  let minF = Infinity
  let maxF = -Infinity
  for (let i = 0; i < ships.count; i++) {
    if (ships.alive[i] !== 1 || ships.side[i] !== side) continue
    const dx = (ships.x[i] ?? 0) - x
    const dy = (ships.y[i] ?? 0) - y
    const lat = dx * rx + dy * ry
    const fwd = dx * fx + dy * fy
    minL = Math.min(minL, lat)
    maxL = Math.max(maxL, lat)
    minF = Math.min(minF, fwd)
    maxF = Math.max(maxF, fwd)
  }
  return { width: maxL - minL, depth: maxF - minF }
}

function firstShot(kind: 'field' | 'spindle'): number {
  setTacticVariant(0, kind)
  let state = createSim({ shipCount: 1000, commanders: ['balanced', 'cunning'], brains: ['rule', 'rule'] })
  state.rng = 3
  state = dispatch(state, { type: 'set-speed', speed: 4 })
  state = dispatch(state, { type: 'start' })
  while (state.phase.kind === 'running' && state.time < 40) {
    state = dispatch(state, { type: 'tick', dt: 0.05 })
    if (state.tally.shots > 0) return state.time
  }
  return -1
}

describe('field and spindle', () => {
  it('keeps a 5000-ship field near the enemy front and still shallow', () => {
    setTacticVariant(0, 'field')
    const state = createSim({ shipCount: 10000, commanders: ['balanced', 'cunning'], brains: ['rule', 'rule'] })
    const blue = span(state, 0)
    expect(blue.width).toBeLessThan(22000)
    expect(blue.depth).toBeLessThan(1400)
    expect(blue.width / Math.max(1, blue.depth)).toBeGreaterThan(6)
  })

  it('keeps a spindle as a short central mass, not a long column', () => {
    setTacticVariant(0, 'spindle')
    const state = createSim({ shipCount: 10000, commanders: ['balanced', 'cunning'], brains: ['rule', 'rule'] })
    const blue = span(state, 0)
    expect(blue.width).toBeLessThan(7000)
    expect(blue.depth).toBeLessThan(2000)
    expect(blue.width).toBeGreaterThan(1500)
  })

  it('fires within 40s', () => {
    for (const kind of ['field', 'spindle'] as const) {
      const first = firstShot(kind)
      expect(first, kind).toBeGreaterThan(0)
      expect(first, kind).toBeLessThan(40)
      resetTacticVariants()
    }
  }, 60_000)
})
