import { CLASS_STATS, SLOT_PITCH, stepYawInto } from './balance.ts'
import { wrapAngle } from './combat.ts'
import { tacticVariants } from './operation.ts'
import type { Fleet, SideId, SimState } from './types.ts'

/**
 * Dress the fleet on a wide, shallow grid and keep it there.
 * The anchor advances and turns. Ships slide onto their cells without yawing
 * off the enemy. Other tactics never enter this path.
 */

const GUN_RANGE = 900
const PITCH_FLOOR = 40
const DEPTH_CAP = 6
const HOLD_NEAR = 620
const HOLD_FAR = 780
const CRUISE = 18
const CLOSE = 16
const BACK = 10

export type LineKind = 'dress' | 'field' | 'spindle'

export function lineKind(side: SideId): LineKind | null {
  const variant = tacticVariants()[side]
  if (variant === 'dress' || variant === 'field' || variant === 'spindle') return variant
  return null
}

export function dressing(side: SideId): boolean {
  return lineKind(side) === 'dress'
}

/** Columns, ranks, and spacing for `count` living ships. */
export function dressShape(count: number): { cols: number; rows: number; pitch: number } {
  const n = Math.max(1, count)
  const scaled = SLOT_PITCH * Math.min(1.85, Math.max(1, Math.sqrt(n / 500)))
  const pitch = Math.max(PITCH_FLOOR, scaled)
  let rows = Math.max(1, Math.min(DEPTH_CAP, Math.round(Math.sqrt(n / 4))))
  let cols = Math.max(1, Math.ceil(n / rows))
  while (rows > 1 && cols / rows < 4) {
    rows -= 1
    cols = Math.ceil(n / rows)
  }
  return { cols, rows, pitch }
}

export function dressStation(state: SimState, index: number): { file: number; rank: number } | null {
  const book = books.get(state)
  if (!book) return null
  const file = book.file[index] ?? -1
  const rank = book.rank[index] ?? -1
  if (file < 0 || rank < 0) return null
  return { file, rank }
}

/** World point the dress fleet is pouring fire into, or null for every other tactic. */
export function dressAim(state: SimState, index: number): { x: number; y: number; r2: number } | null {
  const side: SideId = state.ships.side[index] === 1 ? 1 : 0
  const kind = lineKind(side)
  if (kind !== 'dress' && kind !== 'spindle') return null
  const book = books.get(state)
  if (!book) return null
  const division = state.divisions[state.ships.division[index] ?? -1]
  const fleetIndex = division?.fleet ?? side
  if (book.aimed[fleetIndex] !== 1) return null
  const radius = book.aimR[fleetIndex] ?? 0
  return { x: book.aimX[fleetIndex] ?? 0, y: book.aimY[fleetIndex] ?? 0, r2: radius * radius }
}

interface Book {
  file: Int16Array
  rank: Int16Array
  goalX: Float32Array
  goalY: Float32Array
  speed: Float32Array
  hot: Uint8Array
  aimX: Float64Array
  aimY: Float64Array
  aimR: Float64Array
  aimBin: Int16Array
  aimed: Uint8Array
  faceX: Float32Array
  faceY: Float32Array
  cap: [number, number]
}

interface Plan {
  fleet: Fleet
  ships: number[]
  originX: number
  originY: number
  ax: number
  ay: number
  fx: number
  fy: number
  speed: number
  hot: boolean
  cols: number
  rows: number
  pitch: number
  half: number
  aimX: number
  aimY: number
  aimR: number
  aimed: boolean
  bin: number
  kind?: LineKind
  preassigned?: boolean
}

const books = new WeakMap<SimState, Book>()
const spun = { yaw: 0, delta: 0 }
const columnPool: number[][] = []
const fresh: number[] = []

function bind(state: SimState): Book {
  const fleets = Math.max(8, state.fleets.length)
  let book = books.get(state)
  if (!book || book.file.length < state.ships.count || book.speed.length < fleets) {
    const n = state.ships.count
    book = {
      file: new Int16Array(n).fill(-1),
      rank: new Int16Array(n).fill(-1),
      goalX: new Float32Array(n),
      goalY: new Float32Array(n),
      speed: new Float32Array(fleets),
      hot: new Uint8Array(fleets),
      aimX: new Float64Array(fleets),
      aimY: new Float64Array(fleets),
      aimR: new Float64Array(fleets),
      aimBin: new Int16Array(fleets).fill(-1),
      aimed: new Uint8Array(fleets),
      faceX: new Float32Array(n),
      faceY: new Float32Array(n),
      cap: [-1, -1],
    }
    books.set(state, book)
  }
  return book
}

function rightOf(fx: number, fy: number): { rx: number; ry: number } {
  return { rx: fy, ry: -fx }
}

function slew(fx: number, fy: number, wx: number, wy: number, dt: number, rate: number): { fx: number; fy: number } {
  const cross = fx * wy - fy * wx
  const dot = fx * wx + fy * wy
  const err = Math.atan2(cross, dot)
  const step = Math.max(-rate * dt, Math.min(rate * dt, err))
  const c = Math.cos(step)
  const s = Math.sin(step)
  return { fx: fx * c - fy * s, fy: fx * s + fy * c }
}

function underGuns(state: SimState, fleet: Fleet): boolean {
  const reach = GUN_RANGE * GUN_RANGE
  const divisions = state.divisions
  for (const own of divisions) {
    if (own.fleet !== fleet.index || own.alive <= 0) continue
    for (const other of divisions) {
      if (other.fleet !== fleet.enemyFleet || other.alive <= 0) continue
      const dx = other.ax - own.ax
      const dy = other.ay - own.ay
      if (dx * dx + dy * dy <= reach) return true
    }
  }
  return false
}

function livingOf(state: SimState, fleet: Fleet): number[] {
  const ships = state.ships
  const out: number[] = []
  for (let i = 0; i < ships.count; i++) {
    if (ships.alive[i] !== 1 || ships.falling[i] === 1) continue
    const division = state.divisions[ships.division[i] ?? -1]
    if (!division || division.fleet !== fleet.index) continue
    out.push(i)
  }
  return out
}

function aimAt(state: SimState, fleet: Fleet, book: Book, ax: number, ay: number, fx: number, fy: number): { x: number; y: number; r: number; bin: number; ok: boolean } {
  const { rx, ry } = rightOf(fx, fy)
  const ships = state.ships
  const enemy = fleet.enemyFleet
  let minL = Infinity
  let maxL = -Infinity
  let n = 0
  for (let i = 0; i < ships.count; i++) {
    if (ships.alive[i] !== 1) continue
    const division = state.divisions[ships.division[i] ?? -1]
    if (!division || division.fleet !== enemy) continue
    const lat = ((ships.x[i] ?? 0) - ax) * rx + ((ships.y[i] ?? 0) - ay) * ry
    if (lat < minL) minL = lat
    if (lat > maxL) maxL = lat
    n += 1
  }
  if (n === 0 || !Number.isFinite(minL)) {
    return { x: ax + fx * 1000, y: ay + fy * 1000, r: 0, bin: -1, ok: false }
  }
  const span = Math.max(1, maxL - minL)
  const bins = Math.max(3, Math.min(16, Math.round(span / 700) || 3))
  const counts = new Float64Array(bins)
  const sumX = new Float64Array(bins)
  const sumY = new Float64Array(bins)
  for (let i = 0; i < ships.count; i++) {
    if (ships.alive[i] !== 1) continue
    const division = state.divisions[ships.division[i] ?? -1]
    if (!division || division.fleet !== enemy) continue
    const x = ships.x[i] ?? 0
    const y = ships.y[i] ?? 0
    const lat = (x - ax) * rx + (y - ay) * ry
    const bin = Math.min(bins - 1, Math.max(0, Math.floor(((lat - minL) / span) * bins)))
    counts[bin] = (counts[bin] ?? 0) + 1
    sumX[bin] = (sumX[bin] ?? 0) + x
    sumY[bin] = (sumY[bin] ?? 0) + y
  }
  const mean = n / bins
  const prev = book.aimBin[fleet.index] ?? -1
  let best = 0
  let bestScore = -Infinity
  for (let bin = 0; bin < bins; bin++) {
    const count = counts[bin] ?? 0
    if (count <= 0) continue
    const cx = (sumX[bin] ?? 0) / count
    const cy = (sumY[bin] ?? 0) / count
    const dist = Math.hypot(cx - ax, cy - ay)
    const end = bin === 0 || bin === bins - 1 ? 160 : 0
    const thin = Math.max(0, mean - count) * 50
    let score = end + thin - dist * 0.04
    if (bin === prev) score += 40
    if (score > bestScore) {
      bestScore = score
      best = bin
    }
  }
  const count = counts[best] ?? 0
  const x = count > 0 ? (sumX[best] ?? 0) / count : ax + fx * GUN_RANGE
  const y = count > 0 ? (sumY[best] ?? 0) / count : ay
  const radius = Math.max(180, (span / bins) * 0.55)
  return { x, y, r: radius, bin: best, ok: count > 0 }
}

function planFleet(state: SimState, fleet: Fleet, book: Book, dt: number, snap: boolean): Plan | null {
  const ships = livingOf(state, fleet)
  if (ships.length === 0) return null
  let ox = 0
  let oy = 0
  for (const i of ships) {
    ox += state.ships.x[i] ?? 0
    oy += state.ships.y[i] ?? 0
  }
  ox /= ships.length
  oy /= ships.length
  let fx = fleet.facingX
  let fy = fleet.facingY
  if (fx * fx + fy * fy < 0.25) {
    fx = fleet.side === 0 ? 1 : -1
    fy = 0
  }
  const aim = aimAt(state, fleet, book, ox, oy, fx, fy)
  const wantLen = Math.hypot(aim.x - ox, aim.y - oy) || 1
  const hot = underGuns(state, fleet)
  if (!snap) {
    const wx = (aim.x - ox) / wantLen
    const wy = (aim.y - oy) / wantLen
    const cross = fx * wy - fy * wx
    const dot = fx * wx + fy * wy
    const err = Math.abs(Math.atan2(cross, dot))
    const rate = hot ? (err > 0.55 ? 1.4 : 0) : 0.9
    const turned = slew(fx, fy, wx, wy, dt, rate)
    fx = turned.fx
    fy = turned.fy
  }
  const along = (aim.x - ox) * fx + (aim.y - oy) * fy
  let speed = 0
  if (!snap && aim.ok) {
    if (!hot) speed = CRUISE
    else if (along > HOLD_FAR) speed = CLOSE
    else if (along < HOLD_NEAR) speed = -BACK
  }
  let ax = ox + fx * speed * dt
  let ay = oy + fy * speed * dt
  const shape = dressShape(ships.length)
  if (snap) {
    let oldFront = -Infinity
    for (const i of ships) {
      const front = ((state.ships.x[i] ?? 0) - ox) * fx + ((state.ships.y[i] ?? 0) - oy) * fy
      if (front > oldFront) oldFront = front
    }
    const newFront = ((shape.rows - 1) / 2) * shape.pitch
    const excess = newFront - oldFront
    if (excess > 0) {
      ax -= fx * excess
      ay -= fy * excess
    }
  }
  return {
    fleet,
    ships,
    originX: ox,
    originY: oy,
    ax,
    ay,
    fx,
    fy,
    speed,
    hot,
    cols: shape.cols,
    rows: shape.rows,
    pitch: shape.pitch,
    half: Math.max(0, shape.cols - 1) * shape.pitch * 0.5,
    aimX: aim.x,
    aimY: aim.y,
    aimR: aim.r,
    aimed: aim.ok,
    bin: aim.bin,
  }
}

function formLine(state: SimState, plans: Plan[], dt: number, snap: boolean): void {
  if (plans.length < 2) return
  const side = plans[0]?.fleet.side ?? 0
  let ox = 0
  let oy = 0
  let weight = 0
  let fx = 0
  let fy = 0
  for (const plan of plans) {
    const n = plan.ships.length
    ox += plan.originX * n
    oy += plan.originY * n
    weight += n
    fx += plan.fleet.facingX
    fy += plan.fleet.facingY
  }
  if (weight <= 0) return
  ox /= weight
  oy /= weight
  const facingLen = Math.hypot(fx, fy) || 1
  fx /= facingLen
  fy /= facingLen
  let ex = 0
  let ey = 0
  let enemies = 0
  const ships = state.ships
  for (let i = 0; i < ships.count; i++) {
    if (ships.alive[i] !== 1 || ships.side[i] === side) continue
    ex += ships.x[i] ?? 0
    ey += ships.y[i] ?? 0
    enemies += 1
  }
  if (enemies > 0) {
    ex /= enemies
    ey /= enemies
  }
  let hot = false
  for (const plan of plans) {
    if (underGuns(state, plan.fleet)) hot = true
  }
  if (!snap && enemies > 0) {
    const wantLen = Math.hypot(ex - ox, ey - oy) || 1
    const wx = (ex - ox) / wantLen
    const wy = (ey - oy) / wantLen
    const err = Math.abs(Math.atan2(fx * wy - fy * wx, fx * wx + fy * wy))
    const rate = hot ? (err > 0.55 ? 1.4 : 0) : 0.9
    const turned = slew(fx, fy, wx, wy, dt, rate)
    fx = turned.fx
    fy = turned.fy
  }
  const halfDepth = Math.max(...plans.map((plan) => Math.max(0, plan.rows - 1) * plan.pitch * 0.5))
  const along = enemies > 0 ? (ex - ox) * fx + (ey - oy) * fy - halfDepth : 0
  let speed = 0
  if (!snap && enemies > 0) {
    if (!hot) speed = CRUISE
    else if (along > HOLD_FAR) speed = CLOSE
    else if (along < HOLD_NEAR) speed = -BACK
  }
  let ax = ox + fx * speed * dt
  let ay = oy + fy * speed * dt
  if (snap) {
    let oldFront = -Infinity
    for (const plan of plans) {
      for (const i of plan.ships) {
        const front = ((ships.x[i] ?? 0) - ox) * fx + ((ships.y[i] ?? 0) - oy) * fy
        if (front > oldFront) oldFront = front
      }
    }
    const excess = halfDepth - oldFront
    if (excess > 0) {
      ax -= fx * excess
      ay -= fy * excess
    }
  }
  plans.sort((a, b) => a.fleet.ordinal - b.fleet.ordinal)
  let width = 0
  for (let i = 0; i < plans.length; i++) {
    const plan = plans[i]
    if (!plan) continue
    width += plan.half * 2
    if (i > 0) width += plan.pitch
  }
  const rx = fy
  const ry = -fx
  let cursor = -width / 2
  for (let i = 0; i < plans.length; i++) {
    const plan = plans[i]
    if (!plan) continue
    if (i > 0) cursor += plan.pitch
    const center = cursor + plan.half
    cursor += plan.half * 2
    plan.ax = ax + rx * center
    plan.ay = ay + ry * center
    plan.fx = fx
    plan.fy = fy
    plan.speed = speed
    plan.hot = hot
  }
}

function columns(cols: number): number[][] {
  if (columnPool.length < cols) {
    for (let i = columnPool.length; i < cols; i++) columnPool.push([])
  }
  for (let i = 0; i < cols; i++) columnPool[i]!.length = 0
  return columnPool
}

function seat(state: SimState, book: Book, plan: Plan): void {
  if (plan.preassigned) return
  const { ships } = state
  const indexes = plan.ships
  const cols = plan.cols
  const pool = columns(cols)
  fresh.length = 0
  let known = 0
  for (const i of indexes) {
    const file = book.file[i] ?? -1
    if (file >= 0 && file < cols) {
      pool[file]!.push(i)
      known += 1
    } else fresh.push(i)
  }
  const reseat = known * 2 < indexes.length
  if (reseat) {
    for (let c = 0; c < cols; c++) pool[c]!.length = 0
    const ordered = indexes.slice().sort((a, b) => {
      const la = ((ships.x[a] ?? 0) - plan.ax) * plan.fy + ((ships.y[a] ?? 0) - plan.ay) * -plan.fx
      const lb = ((ships.x[b] ?? 0) - plan.ax) * plan.fy + ((ships.y[b] ?? 0) - plan.ay) * -plan.fx
      if (la !== lb) return la - lb
      return a - b
    })
    const n = ordered.length
    for (let k = 0; k < n; k++) {
      const ship = ordered[k]
      if (ship === undefined) continue
      const file = Math.min(cols - 1, Math.floor((k * cols) / Math.max(1, n)))
      book.file[ship] = file
      book.rank[ship] = -1
      pool[file]!.push(ship)
    }
  } else {
    for (const ship of fresh) {
      let best = 0
      for (let c = 1; c < cols; c++) if (pool[c]!.length < pool[best]!.length) best = c
      book.file[ship] = best
      book.rank[ship] = -1
      pool[best]!.push(ship)
    }
  }
  const { fx, fy, ax, ay, pitch, rows } = plan
  const rx = fy
  const ry = -fx
  for (let c = 0; c < cols; c++) {
    const col = pool[c]!
    col.sort((a, b) => {
      const ra = book.rank[a] ?? -1
      const rb = book.rank[b] ?? -1
      if (ra >= 0 && rb >= 0 && ra !== rb) return ra - rb
      const fa = ((ships.x[a] ?? 0) - ax) * fx + ((ships.y[a] ?? 0) - ay) * fy
      const fb = ((ships.x[b] ?? 0) - ax) * fx + ((ships.y[b] ?? 0) - ay) * fy
      if (fa !== fb) return fb - fa
      return a - b
    })
    for (let r = 0; r < col.length; r++) {
      const ship = col[r]
      if (ship === undefined) continue
      book.rank[ship] = r
      const along = ((rows - 1) / 2 - r) * pitch
      const across = (c - (cols - 1) / 2) * pitch
      book.goalX[ship] = ax + fx * along + rx * across
      book.goalY[ship] = ay + fy * along + ry * across
    }
  }
}

function placeDivisions(state: SimState, plan: Plan, deltaX: number, deltaY: number): void {
  const ships = state.ships
  const { fx, fy, speed } = plan
  const rx = fy
  const ry = -fx
  for (let d = 0; d < state.divisions.length; d++) {
    const division = state.divisions[d]
    if (!division || division.fleet !== plan.fleet.index) continue
    let sx = 0
    let sy = 0
    let n = 0
    for (const i of plan.ships) {
      if ((ships.division[i] ?? -1) !== d) continue
      sx += ships.x[i] ?? 0
      sy += ships.y[i] ?? 0
      n += 1
    }
    if (n > 0) {
      division.ax = sx / n + deltaX
      division.ay = sy / n + deltaY
    }
    division.fx = fx
    division.fy = fy
    division.rx = rx
    division.ry = ry
    division.vx = fx * speed
    division.vy = fy * speed
    division.focus = plan.aimed
    division.focusX = plan.aimX
    division.focusY = plan.aimY
    division.hunt = -1
  }
}

function writeSlots(state: SimState, book: Book, plan: Plan): void {
  const ships = state.ships
  for (const i of plan.ships) {
    const division = state.divisions[ships.division[i] ?? -1]
    if (!division) continue
    const dx = (book.goalX[i] ?? 0) - division.ax
    const dy = (book.goalY[i] ?? 0) - division.ay
    const sx = dx * division.rx + dy * division.ry
    const sy = dx * division.fx + dy * division.fy
    ships.slotX[i] = sx
    ships.slotY[i] = sy
    ships.homeX[i] = sx
    ships.homeY[i] = sy
  }
}

function commit(state: SimState, book: Book, plan: Plan, snap: boolean): void {
  seat(state, book, plan)
  const ships = state.ships
  const dx = plan.ax - plan.originX
  const dy = plan.ay - plan.originY
  if (snap) {
    for (const i of plan.ships) {
      ships.x[i] = book.goalX[i] ?? ships.x[i] ?? 0
      ships.y[i] = book.goalY[i] ?? ships.y[i] ?? 0
      ships.vx[i] = 0
      ships.vy[i] = 0
      ships.yaw[i] = 0
      const ffx = book.faceX[i] ?? 0
      const ffy = book.faceY[i] ?? 0
      const faced = ffx * ffx + ffy * ffy > 0.25
      const hx = faced ? ffx : plan.fx
      const hy = faced ? ffy : plan.fy
      const heading = Math.atan2(hy, hx)
      ships.heading[i] = heading
      ships.headingCos[i] = hx
      ships.headingSin[i] = hy
      ships.headingStamp[i] = heading
      ships.headingKnown[i] = 1
    }
    placeDivisions(state, plan, 0, 0)
  } else {
    placeDivisions(state, plan, dx, dy)
  }
  writeSlots(state, book, plan)
  const fleet = plan.fleet
  fleet.meanX = plan.ax
  fleet.meanY = plan.ay
  fleet.facingX = plan.fx
  fleet.facingY = plan.fy
  const index = fleet.index
  book.speed[index] = plan.speed
  book.hot[index] = plan.hot ? 1 : 0
  book.aimX[index] = plan.aimX
  book.aimY[index] = plan.aimY
  book.aimR[index] = plan.aimR
  book.aimBin[index] = plan.bin
  book.aimed[index] = plan.aimed ? 1 : 0
}

function sideShips(state: SimState, side: SideId): number[] {
  const ships = state.ships
  const out: number[] = []
  for (let i = 0; i < ships.count; i++) {
    if (ships.alive[i] !== 1 || ships.falling[i] === 1 || ships.side[i] !== side) continue
    out.push(i)
  }
  return out
}

function sideFrame(state: SimState, side: SideId): { x: number; y: number; fx: number; fy: number; width: number; depth: number } | null {
  const indexes = sideShips(state, side)
  if (indexes.length === 0) return null
  const ships = state.ships
  let x = 0
  let y = 0
  let fx = 0
  let fy = 0
  for (const fleet of state.fleets) {
    if (fleet.side !== side || fleet.ships <= 0) continue
    fx += fleet.facingX
    fy += fleet.facingY
  }
  if (fx * fx + fy * fy < 0.25) {
    fx = side === 0 ? 1 : -1
    fy = 0
  }
  const len = Math.hypot(fx, fy) || 1
  fx /= len
  fy /= len
  for (const i of indexes) {
    x += ships.x[i] ?? 0
    y += ships.y[i] ?? 0
  }
  x /= indexes.length
  y /= indexes.length
  const rx = fy
  const ry = -fx
  let minL = Infinity
  let maxL = -Infinity
  let minF = Infinity
  let maxF = -Infinity
  for (const i of indexes) {
    const dx = (ships.x[i] ?? 0) - x
    const dy = (ships.y[i] ?? 0) - y
    const lat = dx * rx + dy * ry
    const fwd = dx * fx + dy * fy
    if (lat < minL) minL = lat
    if (lat > maxL) maxL = lat
    if (fwd < minF) minF = fwd
    if (fwd > maxF) maxF = fwd
  }
  return { x, y, fx, fy, width: maxL - minL, depth: maxF - minF }
}

function rotate(fx: number, fy: number, angle: number): { x: number; y: number } {
  const c = Math.cos(angle)
  const s = Math.sin(angle)
  return { x: fx * c - fy * s, y: fx * s + fy * c }
}

function layoutFormedSide(state: SimState, side: SideId, dt: number, snap: boolean): void {
  const kind = lineKind(side)
  if (kind !== 'field' && kind !== 'spindle') return
  const book = bind(state)
  const indexes = sideShips(state, side)
  if (indexes.length === 0) return
  const fleets = state.fleets.filter((fleet) => fleet.side === side && fleet.ships > 0)
  const own = sideFrame(state, side)
  if (!own) return
  const enemySide: SideId = side === 0 ? 1 : 0
  const enemy = sideFrame(state, enemySide)
  const pitch = Math.max(PITCH_FLOOR, SLOT_PITCH * Math.min(1.85, Math.max(1, Math.sqrt(indexes.length / 500))))
  const enemyWidth = enemy?.width ?? 4000
  const enemyDepth = enemy?.depth ?? 400
  const spindleThreat = kind === 'field' && enemyDepth > 1600 && enemyDepth > enemyWidth * 0.65
  let cols = 8
  let rows = 1
  let rowCap = 24
  if (kind === 'spindle') {
    rows = Math.max(8, Math.round(1100 / pitch) + 1)
    cols = Math.max(12, Math.ceil(indexes.length / rows))
    if ((cols - 1) * pitch > 6400) {
      cols = Math.max(12, Math.round(6400 / pitch))
      rows = Math.max(8, Math.ceil(indexes.length / cols))
    }
  } else {
    if (book.cap[side] < 0) book.cap[side] = enemyWidth + 1200
    const overhang = spindleThreat ? 1600 : 1200
    rowCap = spindleThreat ? 36 : 24
    const width = spindleThreat ? enemyWidth + overhang : Math.min(enemyWidth + overhang, book.cap[side])
    cols = Math.max(8, Math.round(Math.max(pitch * 8, width) / pitch))
    rows = Math.max(1, Math.ceil(indexes.length / cols))
    if (rows > rowCap) {
      rows = rowCap
      cols = Math.max(8, Math.ceil(indexes.length / rows))
    }
  }
  const ex = enemy?.x ?? own.x + own.fx * 1500
  const ey = enemy?.y ?? own.y
  let fx = own.fx
  let fy = own.fy
  const wantX = ex - own.x
  const wantY = ey - own.y
  const wantLen = Math.hypot(wantX, wantY) || 1
  const wx = wantX / wantLen
  const wy = wantY / wantLen
  const absErr = Math.abs(Math.atan2(fx * wy - fy * wx, fx * wx + fy * wy))
  const halfW = Math.max(200, (cols - 1) * pitch * 0.5)
  const hot = enemy !== null && wantLen - enemyDepth * 0.5 < GUN_RANGE
  let rate = 0
  if (!snap) {
    if (absErr > 1.15) rate = 1.7
    else if (!hot) rate = Math.min(0.35, 70 / halfW)
  }
  if (rate > 0) {
    const turned = slew(fx, fy, wx, wy, dt, rate)
    fx = turned.fx
    fy = turned.fy
  }
  const halfDepth = Math.max(0, rows - 1) * pitch * 0.5
  const along = (ex - own.x) * fx + (ey - own.y) * fy
  const nose = along - halfDepth
  const passed = kind === 'spindle' && along < -Math.max(400, enemyDepth * 0.45)
  let speed = 0
  if (!snap && enemy) {
    if (kind === 'spindle' && !passed) speed = 26
    else if (absErr > 1.15) speed = 8
    else if (!hot) speed = CRUISE
    else if (nose > 700) speed = CLOSE
    else if (nose < 500) speed = -BACK
  }
  let ax = own.x + fx * speed * dt
  let ay = own.y + fy * speed * dt
  const ships = state.ships
  const rx = fy
  const ry = -fx
  if (snap) {
    let oldFront = -Infinity
    for (const i of indexes) {
      const front = ((ships.x[i] ?? 0) - own.x) * fx + ((ships.y[i] ?? 0) - own.y) * fy
      if (front > oldFront) oldFront = front
    }
    const excess = halfDepth - oldFront
    if (excess > 0) {
      ax -= fx * excess
      ay -= fy * excess
    }
  }
  let reseat = false
  for (const i of indexes) {
    const file = book.file[i] ?? -1
    if (file < 0 || file >= cols) reseat = true
  }
  const byFile: number[][] = []
  for (let c = 0; c < cols; c++) byFile.push([])
  const flank = kind === 'spindle' ? 0 : Math.max(2, Math.min(Math.floor(cols / 5), Math.round(700 / pitch)))
  if (reseat) {
    const ordered = indexes.slice().sort((a, b) => {
      const la = ((ships.x[a] ?? 0) - ax) * rx + ((ships.y[a] ?? 0) - ay) * ry
      const lb = ((ships.x[b] ?? 0) - ax) * rx + ((ships.y[b] ?? 0) - ay) * ry
      if (la !== lb) return la - lb
      return a - b
    })
    const centerCols = Math.max(1, cols - flank * 2)
    let flankBudget = Math.min(ordered.length, flank * 8 * 2)
    if (kind !== 'spindle' && (ordered.length - flankBudget) / centerCols > rowCap) {
      flankBudget = Math.max(0, ordered.length - centerCols * rowCap)
    }
    const leftN = Math.floor(flankBudget / 2)
    const rightN = flankBudget - leftN
    const left = ordered.slice(0, leftN)
    const center = ordered.slice(leftN, Math.max(leftN, ordered.length - rightN))
    const right = ordered.slice(ordered.length - rightN)
    const put = (list: number[], file0: number, fileN: number) => {
      if (list.length === 0 || fileN <= 0) return
      for (let k = 0; k < list.length; k++) {
        const ship = list[k]
        if (ship === undefined) continue
        const file = file0 + Math.min(fileN - 1, Math.floor((k * fileN) / list.length))
        book.file[ship] = file
        book.rank[ship] = -1
        byFile[file]?.push(ship)
      }
    }
    put(left, 0, flank)
    put(center, flank, centerCols)
    put(right, cols - flank, flank)
  } else {
    for (const i of indexes) byFile[book.file[i] ?? 0]?.push(i)
  }
  const pinch = spindleThreat && along < halfDepth + 200
  for (let c = 0; c < cols; c++) {
    const col = byFile[c] ?? []
    col.sort((a, b) => {
      const ra = book.rank[a] ?? -1
      const rb = book.rank[b] ?? -1
      if (ra >= 0 && rb >= 0 && ra !== rb) return ra - rb
      const fa = ((ships.x[a] ?? 0) - ax) * fx + ((ships.y[a] ?? 0) - ay) * fy
      const fb = ((ships.x[b] ?? 0) - ax) * fx + ((ships.y[b] ?? 0) - ay) * fy
      if (fa !== fb) return fb - fa
      return a - b
    })
    const wing = flank > 0 && (c < flank || c >= cols - flank)
    const hook = wing ? 280 : 0
    const yaw = wing ? (c < cols / 2 ? -0.55 : 0.55) : 0
    const face = rotate(fx, fy, yaw)
    for (let r = 0; r < col.length; r++) {
      const ship = col[r]
      if (ship === undefined) continue
      book.rank[ship] = r
      const alongSlot = halfDepth - r * pitch + hook
      const across = (c - (cols - 1) / 2) * pitch
      let gx = ax + fx * alongSlot + rx * across
      let gy = ay + fy * alongSlot + ry * across
      if (pinch && wing) {
        gx = gx * 0.4 + ex * 0.6
        gy = gy * 0.4 + ey * 0.6
      }
      book.goalX[ship] = gx
      book.goalY[ship] = gy
      const aimed = pinch && wing ? { x: ex - gx, y: ey - gy } : face
      const aimLen = Math.hypot(aimed.x, aimed.y) || 1
      book.faceX[ship] = aimed.x / aimLen
      book.faceY[ship] = aimed.y / aimLen
    }
  }
  for (const fleet of fleets) {
    const members = indexes.filter((i) => state.divisions[ships.division[i] ?? -1]?.fleet === fleet.index)
    if (members.length === 0) continue
    commit(state, book, {
      fleet,
      ships: members,
      originX: own.x,
      originY: own.y,
      ax,
      ay,
      fx,
      fy,
      speed,
      hot: hot || passed,
      cols,
      rows,
      pitch,
      half: halfW,
      aimX: ex,
      aimY: ey,
      aimR: kind === 'spindle' ? 700 : 0,
      aimed: kind === 'spindle',
      bin: -1,
      kind,
      preassigned: true,
    }, snap)
  }
}

function layoutSide(state: SimState, side: SideId, dt: number, snap: boolean): void {
  const kind = lineKind(side)
  if (kind === 'field' || kind === 'spindle') {
    layoutFormedSide(state, side, dt, snap)
    return
  }
  if (kind !== 'dress') return
  const book = bind(state)
  const plans: Plan[] = []
  for (const fleet of state.fleets) {
    if (fleet.side !== side || fleet.ships <= 0) continue
    const plan = planFleet(state, fleet, book, dt, snap)
    if (plan) plans.push(plan)
  }
  formLine(state, plans, dt, snap)
  for (const plan of plans) commit(state, book, plan, snap)
}

function layoutLines(state: SimState, dt: number, snap: boolean): void {
  for (const side of [0, 1] as const) {
    const kind = lineKind(side)
    if (kind === 'spindle' || kind === 'dress') layoutSide(state, side, dt, snap)
  }
  for (const side of [0, 1] as const) {
    if (lineKind(side) === 'field') layoutSide(state, side, dt, snap)
  }
}

/** Put a line tactic on its grid before the first order. */
export function dressDeploy(state: SimState): void {
  if (!lineKind(0) && !lineKind(1)) return
  const book = bind(state)
  book.file.fill(-1)
  book.rank.fill(-1)
  book.aimed.fill(0)
  book.faceX.fill(0)
  book.faceY.fill(0)
  book.cap[0] = -1
  book.cap[1] = -1
  if (lineKind(0) === 'field' && lineKind(1) === 'field') {
    const blue = sideFrame(state, 0)
    const red = sideFrame(state, 1)
    book.cap[0] = (red?.width ?? 4000) + 1200
    book.cap[1] = (blue?.width ?? 4000) + 1200
  }
  layoutLines(state, 0, true)
}

/** Move each lined fleet's anchor and refill holes left by sunk ships. */
export function applyDress(state: SimState, dt: number): void {
  if (!lineKind(0) && !lineKind(1)) return
  bind(state)
  layoutLines(state, dt, false)
}

/** Face the enemy and add lateral thrust toward the slot. Returns false when this ship is not dressed. */
export function stepDressShip(state: SimState, index: number, dt: number, turnScale: number): boolean {
  const book = books.get(state)
  if (!book || (book.file[index] ?? -1) < 0) return false
  const ships = state.ships
  const division = state.divisions[ships.division[index] ?? -1]
  const fleet = division ? state.fleets[division.fleet] : undefined
  if (!fleet) return false
  const kind = lineKind(fleet.side)
  if (!kind) return false
  const stats = CLASS_STATS[ships.shipClass[index] ?? 0] ?? state.stats
  const fx = fleet.facingX
  const fy = fleet.facingY
  const rx = fy
  const ry = -fx
  let desired = Math.atan2(fy, fx)
  let wing = false
  if (kind !== 'dress') {
    const ffx = book.faceX[index] ?? 0
    const ffy = book.faceY[index] ?? 0
    if (ffx * ffx + ffy * ffy > 0.25) {
      desired = Math.atan2(ffy, ffx)
      wing = Math.abs(wrapAngle(desired - Math.atan2(fy, fx))) > 0.2
    }
  }
  const prevHeading = ships.heading[index] ?? desired
  const error = wrapAngle(desired - prevHeading)
  const hot = book.hot[fleet.index] === 1
  const locked = kind === 'dress' ? hot && Math.abs(error) < 0.55 : hot && !wing && Math.abs(error) < 0.4
  const turnRate = stats.turnRate * turnScale * (locked ? 0.05 : 1)
  stepYawInto(spun, ships.yaw[index] ?? 0, error, turnRate, stats.yawAccel, dt)
  ships.yaw[index] = spun.yaw
  const heading = prevHeading + spun.delta
  ships.heading[index] = heading
  const hx = Math.cos(heading)
  const hy = Math.sin(heading)
  ships.headingCos[index] = hx
  ships.headingSin[index] = hy
  ships.headingStamp[index] = heading
  ships.headingKnown[index] = 1
  const x = ships.x[index] ?? 0
  const y = ships.y[index] ?? 0
  const gx = book.goalX[index] ?? x
  const gy = book.goalY[index] ?? y
  const ex = gx - x
  const ey = gy - y
  const alongErr = ex * fx + ey * fy
  const latErr = ex * rx + ey * ry
  let speed = book.speed[fleet.index] ?? 0
  if (alongErr > 16) speed += Math.min(8, alongErr * 0.2)
  else if (alongErr < -16) speed -= Math.min(14, -alongErr * 0.25)
  const reverse = stats.maxSpeed * stats.reverse
  speed = Math.max(-reverse, Math.min(stats.maxSpeed, speed))
  if (kind !== 'dress' && alongErr > 8) speed = Math.min(speed, (book.speed[fleet.index] ?? 0) + 5)
  const slideCap = kind === 'dress' ? 14 : 11
  const slide = Math.max(-slideCap, Math.min(slideCap, latErr * 1.4))
  const prevAlong = kind === 'dress'
    ? (ships.vx[index] ?? 0) * hx + (ships.vy[index] ?? 0) * hy
    : (ships.vx[index] ?? 0) * fx + (ships.vy[index] ?? 0) * fy
  speed = prevAlong + Math.max(-8, Math.min(8, speed - prevAlong))
  const driveX = kind === 'dress' ? hx : fx
  const driveY = kind === 'dress' ? hy : fy
  const vx = driveX * speed + rx * slide
  const vy = driveY * speed + ry * slide
  ships.vx[index] = vx
  ships.vy[index] = vy
  ships.x[index] = x + vx * dt
  ships.y[index] = y + vy * dt
  return true
}
