#!/usr/bin/env node
// Concurrency and host-rule test suite for the auction API.
//
//   BASE_URL=http://127.0.0.1:5173 npm run test:race
//   BASE_URL=... SESSION_SECRET=<same as the server> npm run test:race   # also runs S11/S12
//   ... ZOOM_WEBHOOK_SECRET_TOKEN=<same as the server>                    # also runs S14
//   ... ZOOM_CLIENT_SECRET=<same as the server>                           # also runs S19
//
// No dependencies. Uses fresh sandbox keys per scenario; S11/S12 mint valid
// identity cookies when SESSION_SECRET is provided.

import { createCipheriv, createHash, createHmac, randomBytes } from 'node:crypto'

const BASE_URL = process.env.BASE_URL
if (!BASE_URL) {
  console.error('BASE_URL is required, e.g. BASE_URL=http://127.0.0.1:5173')
  process.exit(2)
}
const SESSION_SECRET = process.env.SESSION_SECRET ?? null
// The server may hold several tokens (one per Marketplace app, comma separated); the first is the main one.
const WEBHOOK_TOKEN = (process.env.ZOOM_WEBHOOK_SECRET_TOKEN ?? '').split(',')[0].trim() || null
// Optional: a second token the server was also given, to prove either app can verify.
const WEBHOOK_TOKEN_2 = process.env.WEBHOOK_TOKEN_2 ?? null
// The server may hold several Client Secrets (Development and Production apps, comma separated); the first is the main one.
const ZOOM_CLIENT_SECRET = (process.env.ZOOM_CLIENT_SECRET ?? '').split(',')[0].trim() || null
// Optional: another secret the server was also given, to prove either app's context is accepted.
const ZOOM_CLIENT_SECRET_2 = process.env.ZOOM_CLIENT_SECRET_2 ?? null

let failures = 0
const results = []

function b64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}
function key(prefix = 'race') {
  return `${prefix}-${randomBytes(6).toString('hex')}`
}
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}
function mintCookie(uid, mid, { expired = false, badSig = false } = {}) {
  const now = Date.now()
  const payload = b64url(JSON.stringify({ v: 1, uid, mid, iat: now, exp: expired ? now - 1000 : now + 3600e3 }))
  const sig = b64url(createHmac('sha256', badSig ? 'wrong' : SESSION_SECRET).update(payload).digest())
  return `gavel_ctx=${payload}.${sig}`
}
function meetingKey(mid) {
  return `mtg-${b64url(Buffer.from(mid, 'utf8'))}`
}

async function api(path, { method = 'GET', body, cookie } = {}) {
  const res = await fetch(`${BASE_URL}/api/session/${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(cookie ? { cookie } : {}),
    },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  })
  let json = null
  try {
    json = await res.json()
  } catch {
    /* non-JSON */
  }
  return { status: res.status, json }
}
const get = (k, cookie) => api(encodeURIComponent(k), { cookie })
const init = (k) => api(encodeURIComponent(k), { method: 'POST', body: { init: true, itemName: 'Race lot', openingBid: 100 } })
const bid = (k, amount, name, cookie) =>
  api(encodeURIComponent(k), { method: 'POST', body: { amount, bidderId: name }, cookie })
const post_bid = (k, amount, who, secret) => api(encodeURIComponent(k), { method: 'POST', body: { amount, bidderId: who, bidderSecret: secret } })
// The suite starts and stops lots far faster than any host would, so against a
// real deployment it can meet the per-IP limit on round actions. That is the
// limit working, not a failure: wait it out and ask again.
async function patient(call) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const res = await call()
    if (res.status !== 429 || res.json?.reason !== 'rate_limited') return res
    await sleep(Math.min(65, Number(res.json?.retryAfter ?? 5) + 1) * 1000)
  }
  return call()
}
const start = (k, opts = {}, cookie) =>
  patient(() =>
    api(`${encodeURIComponent(k)}/round`, {
      method: 'POST',
      cookie,
      body: { action: 'start', itemName: 'Race lot', openingBid: 100, reservePrice: null, seconds: 30, extendWindowSeconds: 10, extendBySeconds: 15, ...opts },
    }),
  )
const stop = (k, cookie) => patient(() => api(`${encodeURIComponent(k)}/round`, { method: 'POST', body: { action: 'stop' }, cookie }))

// Bid amounts are private, so scenarios read the public leaderboard: one
// entry per bidder with a bid count and last-bid time, amounts withheld.
const totalBids = (state) => state.leaderboard.reduce((sum, e) => sum + e.bids, 0)

function histogram(list) {
  return list.reduce((acc, r) => ((acc[r.status] = (acc[r.status] ?? 0) + 1), acc), {})
}

function check(name, cond, detail = '') {
  if (!cond) failures++
  results.push({ name, ok: Boolean(cond), detail })
}

async function scenario(id, title, fn) {
  const before = failures
  try {
    await fn()
  } catch (error) {
    failures++
    results.push({ name: `${id} threw`, ok: false, detail: String(error) })
  }
  console.log(`${failures === before ? 'PASS' : 'FAIL'}  ${id} ${title}`)
}

await scenario('S1', 'distinct-amount storm', async () => {
  const k = key()
  await init(k)
  await start(k)
  const rs = await Promise.all(Array.from({ length: 20 }, (_, i) => bid(k, 100 + 25 * i, `racer-${i}`)))
  const h = histogram(rs)
  const accepted = rs.filter((r) => r.status === 200).map((r) => r.json.state.session.currentBid)
  const { json } = await get(k)
  check('S1 all 200/409', (h[200] ?? 0) + (h[409] ?? 0) === 20, JSON.stringify(h))
  check('S1 rejections are too_low', rs.filter((r) => r.status === 409).every((r) => r.json.reason === 'too_low'))
  check('S1 currentBid is max accepted', json.session.currentBid === Math.max(...accepted))
  check('S1 bid count', totalBids(json) === (h[200] ?? 0), `${totalBids(json)} vs ${h[200]}`)
  check('S1 leader holds the current price', json.leaderboard[0]?.amount === json.session.currentBid)
  const order = json.leaderboard.map((e) => new Date(e.lastBidAt).getTime())
  check('S1 ranks follow bid order', order.every((v, i) => i === 0 || v < order[i - 1]), order.join(','))
  check('S1 other amounts withheld', json.leaderboard.slice(1).every((e) => e.amount === null))
})

await scenario('S2', 'identical amount collision', async () => {
  const k = key()
  await init(k)
  await start(k)
  const rs = await Promise.all(Array.from({ length: 10 }, (_, i) => bid(k, 200, `dup-${i}`)))
  const h = histogram(rs)
  const { json } = await get(k)
  check('S2 exactly one accepted', h[200] === 1 && h[409] === 9, JSON.stringify(h))
  check('S2 one bid row', totalBids(json) === 1)
})

await scenario('S3', 'bid after expiry', async () => {
  const k = key()
  await init(k)
  await start(k, { seconds: 5, extendWindowSeconds: 0 })
  await sleep(5600)
  const r = await bid(k, 150, 'late')
  const { json } = await get(k)
  check('S3 rejected as expired/not_open', r.status === 409 && ['expired', 'not_open'].includes(r.json.reason), JSON.stringify(r.json?.reason))
  check('S3 status closed', json.session.status === 'closed')
  check('S3 closedAt == endsAt', json.session.closedAt === json.session.endsAt, `${json.session.closedAt} vs ${json.session.endsAt}`)
})

await scenario('S4', 'bids at the expiry boundary', async () => {
  const k = key()
  await init(k)
  const s = await start(k, { seconds: 7, extendWindowSeconds: 0 })
  const endsAt = new Date(s.json.state.session.endsAt).getTime()
  const offset = new Date(s.json.state.serverNow).getTime() - Date.now()
  const fireAt = (deltaMs) => endsAt + deltaMs - offset
  // Verdicts are judged at arrival on the server, so "before" bids need a
  // margin larger than request latency (a bid is several database round trips,
  // over a slow link well past a second); the invariant under test is that
  // nothing accepted lands after endsAt and nothing after it is accepted.
  const plan = [
    [-2600, 150, 'b1'],
    [-2000, 175, 'b2'],
    [150, 200, 'b3'],
    [400, 225, 'b4'],
  ]
  const rs = await Promise.all(
    plan.map(async ([delta, amount, name]) => {
      await sleep(Math.max(0, fireAt(delta) - Date.now()))
      return bid(k, amount, name)
    }),
  )
  check('S4 pre-boundary bids not expired', rs.slice(0, 2).every((r) => r.status === 200 || r.json?.reason === 'too_low'), JSON.stringify(rs.slice(0, 2).map((r) => [r.status, r.json?.reason])))
  check('S4 post-boundary bids rejected', rs.slice(2).every((r) => r.status === 409 && ['expired', 'not_open'].includes(r.json.reason)), JSON.stringify(rs.slice(2).map((r) => [r.status, r.json?.reason])))
  const { json } = await get(k)
  check('S4 accepted bids before endsAt', json.leaderboard.every((e) => new Date(e.lastBidAt).getTime() <= new Date(json.session.endsAt).getTime() + 50))
})

await scenario('S5', 'anti-snipe extension', async () => {
  const k = key()
  await init(k)
  const s = await start(k, { seconds: 5, extendWindowSeconds: 10, extendBySeconds: 15 })
  await sleep(1000)
  const r = await bid(k, 150, 'sniper')
  check('S5 accepted and extended', r.status === 200 && r.json.extended === true, JSON.stringify(r.json?.extended))
  const serverNow = new Date(r.json.state.serverNow).getTime()
  const endsAt = new Date(r.json.state.session.endsAt).getTime()
  check('S5 endsAt pushed ~15s out', endsAt >= serverNow + 14_500, `${endsAt - serverNow}ms`)
  check('S5 endsAt moved forward', endsAt > new Date(s.json.state.session.endsAt).getTime())
})

await scenario('S6', 'colliding extensions', async () => {
  const k = key()
  await init(k)
  await start(k, { seconds: 5, extendWindowSeconds: 10, extendBySeconds: 15 })
  const rs = await Promise.all(Array.from({ length: 10 }, (_, i) => bid(k, 150 + 10 * i, `ext-${i}`)))
  const accepted = rs.filter((r) => r.status === 200)
  // Only bids that land inside the closing window extend; once the first
  // late bid pushes the deadline out, the rest are no longer late. So at
  // least one extension, never a regression of the deadline.
  check('S6 at least one extension', accepted.some((r) => r.json.extended === true), `${accepted.length} accepted`)
  const finalEnds = Math.max(...accepted.map((r) => new Date(r.json.state.session.endsAt).getTime()))
  const finalNow = Math.max(...accepted.map((r) => new Date(r.json.state.serverNow).getTime()))
  check('S6 deadline pushed ~15s', finalEnds >= finalNow + 10_000, `${finalEnds - finalNow}ms`)
  const ordered = accepted
    .map((r) => ({ amount: r.json.amount, endsAt: new Date(r.json.state.session.endsAt).getTime() }))
    .sort((a, b) => a.amount - b.amount)
  check('S6 endsAt non-decreasing', ordered.every((v, i) => i === 0 || v.endsAt >= ordered[i - 1].endsAt))
})

await scenario('S7', 'host stop vs in-flight bids', async () => {
  const k = key()
  await init(k)
  await start(k)
  const rs = await Promise.all([
    ...Array.from({ length: 10 }, (_, i) => bid(k, 150 + 10 * i, `inflight-${i}`)),
    stop(k),
  ])
  const bids = rs.slice(0, 10)
  const { json } = await get(k)
  check('S7 closed', json.session.status === 'closed')
  const acceptedAmounts = bids.filter((r) => r.status === 200).map((r) => r.json.state.session.currentBid)
  check('S7 accepted bids all recorded', totalBids(json) === acceptedAmounts.length, `${totalBids(json)} vs ${acceptedAmounts.length}`)
  check('S7 currentBid is max accepted', acceptedAmounts.length === 0 || json.session.currentBid === Math.max(...acceptedAmounts))
  check('S7 rejections are not_open/too_low', bids.filter((r) => r.status === 409).every((r) => ['not_open', 'too_low', 'expired'].includes(r.json.reason)))
  const closedAt = new Date(json.session.closedAt).getTime()
  // closedAt is the stop's transaction time, which can precede the lock it waits on by a few ms.
  check('S7 no bid after closedAt', json.leaderboard.every((e) => new Date(e.lastBidAt).getTime() <= closedAt + 250))
})

await scenario('S8', 'bid on idle session', async () => {
  const k = key()
  await init(k)
  const r = await bid(k, 150, 'early')
  check('S8 not_open', r.status === 409 && r.json.reason === 'not_open', JSON.stringify(r.json))
})

await scenario('S9', 'validation', async () => {
  const k = key()
  await init(k)
  await start(k)
  const r1 = await bid(k, 1_000_001, 'max')
  const r2 = await start(key(), { seconds: 4 })
  const r3 = await start(key(), { seconds: 3601 })
  const r4 = await api(encodeURIComponent(k), { method: 'POST', body: 'not json' })
  check('S9 over max 400', r1.status === 400, String(r1.status))
  check('S9 seconds 4 -> 400', r2.status === 400, String(r2.status))
  check('S9 seconds 3601 -> 400', r3.status === 400, String(r3.status))
  check('S9 non-JSON 400', r4.status === 400, String(r4.status))
})

await scenario('S10', 'start while open', async () => {
  const k = key()
  await init(k)
  await start(k)
  const r = await start(k)
  check('S10 round_open 409', r.status === 409 && r.json.reason === 'round_open', JSON.stringify(r.json?.reason))
})

if (SESSION_SECRET) {
  await scenario('S11', 'host rule on meeting sessions', async () => {
    const mid = `race-mid-${randomBytes(4).toString('hex')}`
    const k = meetingKey(mid)
    const cookieA = mintCookie('userA', mid)
    const cookieB = mintCookie('userB', mid)
    const cookieAOther = mintCookie('userA', 'other-meeting')
    const r1 = await start(k)
    check('S11a no cookie -> 401', r1.status === 401, String(r1.status))
    const r2 = await start(k, {}, cookieA)
    check('S11b host A starts', r2.status === 200 && r2.json.state.session.hostClaimed === true && r2.json.state.viewer.isHost === true, JSON.stringify([r2.status, r2.json?.state?.viewer]))
    const r3 = await stop(k, cookieB)
    check('S11c B cannot stop -> 403', r3.status === 403, String(r3.status))
    const r3b = await start(k, {}, cookieB)
    check('S11c B cannot start -> 403 or 409', [403, 409].includes(r3b.status), String(r3b.status))
    const r4 = await stop(k, cookieAOther)
    check('S11d A from other meeting -> 403', r4.status === 403, String(r4.status))
    const rb = await bid(k, 150, 'Bee', cookieB)
    check('S11 verified bid accepted', rb.status === 200 && rb.json.state.leaderboard[0].verified === true)
    const r5 = await stop(k, cookieA)
    check('S11e A stops', r5.status === 200 && r5.json.state.session.status === 'closed', String(r5.status))
  })

  await scenario('S12', 'forged or expired cookies', async () => {
    const mid = `race-mid-${randomBytes(4).toString('hex')}`
    const k = meetingKey(mid)
    const r1 = await start(k, {}, mintCookie('userA', mid, { badSig: true }))
    const r2 = await start(k, {}, mintCookie('userA', mid, { expired: true }))
    check('S12 bad signature -> 401', r1.status === 401, String(r1.status))
    check('S12 expired -> 401', r2.status === 401, String(r2.status))
  })
} else {
  console.log('SKIP  S11/S12 host rule (set SESSION_SECRET to run)')
}

await scenario('S13', 'rate limit on one bidder', async () => {
  const k = key()
  await init(k)
  await start(k)
  // Per-bidder bucket: 10 bids per 5s. 14 rapid bids from one name must
  // see at least one 429 with Retry-After, and the session stays sane.
  const rs = await Promise.all(Array.from({ length: 14 }, (_, i) => bid(k, 100 + 25 * i, 'spammer')))
  const h = histogram(rs)
  check('S13 some 429', (h[429] ?? 0) >= 1, JSON.stringify(h))
  check('S13 only 200/409/429', (h[200] ?? 0) + (h[409] ?? 0) + (h[429] ?? 0) === 14, JSON.stringify(h))
  const limited = rs.find((r) => r.status === 429)
  check('S13 429 carries retryAfter', !limited || (limited.json?.reason === 'rate_limited' && limited.json.retryAfter >= 1))
  const other = await bid(k, 5000, 'someone-else')
  check('S13 other bidder unaffected', other.status === 200, String(other.status))
})

// Reads SSE events until `want` returns true or timeout. Like EventSource,
// it reconnects once if the server ends a stream before sending anything.
async function readStream(k, options = {}, want) {
  const first = await readStreamOnce(k, options, want)
  if (first.status !== 200 || first.events.length > 0) return first
  await sleep(1000)
  return readStreamOnce(k, options, want)
}

async function readStreamOnce(k, { timeoutMs = 15000, cookie } = {}, want) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const events = []
  try {
    const res = await fetch(`${BASE_URL}/api/session/${encodeURIComponent(k)}/stream`, {
      headers: cookie ? { cookie } : {},
      signal: controller.signal,
    })
    if (!res.ok || !res.body) return { status: res.status, events }
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let idx
      while ((idx = buffer.indexOf('\n\n')) >= 0) {
        const block = buffer.slice(0, idx)
        buffer = buffer.slice(idx + 2)
        const name = /^event: (.*)$/m.exec(block)?.[1]
        const data = /^data: (.*)$/m.exec(block)?.[1]
        if (name) {
          events.push({ name, data: data ? JSON.parse(data) : null, at: Date.now() })
          if (want(events)) {
            controller.abort()
            return { status: res.status, events }
          }
        }
      }
    }
    return { status: res.status, events }
  } catch {
    return { status: 0, events }
  } finally {
    clearTimeout(timer)
  }
}

await scenario('S15', 'SSE stream pushes bids', async () => {
  const k = key()
  await init(k)
  await start(k)
  // Bid only once the snapshot has arrived, so the push is what we measure.
  let bidSentAt = 0
  let bidRequest = null
  const { status, events } = await readStream(k, { timeoutMs: 15000 }, (evts) => {
    if (!bidRequest && evts.some((e) => e.name === 'state')) {
      bidSentAt = Date.now()
      bidRequest = bid(k, 175, 'streamer')
    }
    return evts.some((e) => e.data?.session?.currentBid === 175)
  })
  const r = bidRequest ? await bidRequest : { status: 0 }
  const names = events.map((e) => e.name)
  check('S15 stream 200', status === 200, String(status))
  check('S15 snapshot first', names[0] === 'state' && events[0].data?.session?.uuid === k, names.join(','))
  check('S15 bid accepted', r.status === 200, String(r.status))
  // The bid reaches the stream as a pushed delta, or, when the channel was
  // cold and dropped it, in the catch-up snapshot the stream sends next.
  const pushed = events.find((e) => e.data?.session?.currentBid === 175)
  check('S15 bid reaches the stream', pushed?.data?.leaderboard?.length === 1 && pushed.data.leaderboard[0].bids === 1, JSON.stringify(pushed?.data?.leaderboard))
  check('S15 within 2.5s', pushed && pushed.at - bidSentAt < 2500, pushed ? `${pushed.at - bidSentAt}ms via ${pushed.name}` : 'none')
  if (pushed) console.log(`      S15 delivered by ${pushed.name === 'session' ? 'push' : 'catch-up snapshot'} in ${pushed.at - bidSentAt}ms`)
  check('S15 no host_key leak', !JSON.stringify(events).includes('host_key'))
  check('S15 no per-bid events', !events.some((e) => e.name === 'bid'))
  const bad = await fetch(`${BASE_URL}/api/session/${encodeURIComponent('bad key!')}/stream`)
  check('S15 invalid key 400', bad.status === 400, String(bad.status))
  const unknown = await fetch(`${BASE_URL}/api/session/${encodeURIComponent(key('nobody-made-this'))}/stream`)
  check('S15 a session nobody created gets no stream (404)', unknown.status === 404, String(unknown.status))
  const oddId = await api(`${encodeURIComponent(k)}/queue`, { method: 'POST', body: { action: 'remove', id: 1e300 } })
  check('S15 an absurd queue id is a 400, not a crash', oddId.status === 400, String(oddId.status))
})

await scenario('S26', 'a hand bid on a hidden max loses to it', async () => {
  const k = key()
  await init(k)
  await start(k, { seconds: 60 })
  const setCeiling = (who, amount) => api(`${encodeURIComponent(k)}/max`, { method: 'POST', body: { amount, bidderId: who } })
  const name = (state, i = 0) => state.leaderboard[i]?.name
  const a = await setCeiling('Ana', 500)
  check('S26a ceiling opens at the opening price', a.status === 200 && a.json.state.session.currentBid === 100, JSON.stringify([a.status, a.json?.state?.session?.currentBid]))
  const near = await bid(k, 499, 'Ben')
  check('S26b a bid just under the ceiling is countered up to it', near.status === 200 && near.json.state.session.currentBid === 500 && name(near.json.state) === 'Ana', JSON.stringify([near.json?.state?.session?.currentBid, name(near.json?.state ?? { leaderboard: [] })]))
  const k2 = key()
  await init(k2)
  await start(k2, { seconds: 60 })
  await api(`${encodeURIComponent(k2)}/max`, { method: 'POST', body: { amount: 500, bidderId: 'Ana' } })
  const tie = await bid(k2, 500, 'Ben')
  const state = tie.json?.state
  check('S26c a hand bid exactly on the ceiling is accepted', tie.status === 200, String(tie.status))
  check('S26d the ceiling takes the lead at the same price', state?.session.currentBid === 500 && state?.session.leader?.name === 'Ana' && name(state) === 'Ana', JSON.stringify([state?.session.currentBid, state?.session.leader?.name, name(state), name(state, 1)]))
  check('S26e the bidder who tied is second, not hidden', name(state, 1) === 'Ben')
  const over = await bid(k2, 501, 'Ben')
  check('S26f a bid one above the ceiling wins', over.status === 200 && over.json.state.session.currentBid === 501 && over.json.state.session.leader?.name === 'Ben', JSON.stringify([over.json?.state?.session?.currentBid, over.json?.state?.session?.leader?.name]))
  const k3 = key()
  await init(k3)
  await start(k3, { seconds: 60 })
  await api(`${encodeURIComponent(k3)}/max`, { method: 'POST', body: { amount: 500, bidderId: 'Ana' } })
  const rival = await api(`${encodeURIComponent(k3)}/max`, { method: 'POST', body: { amount: 500, bidderId: 'Ben' } })
  check('S26g two equal ceilings: the first one stands, at that price', rival.status === 200 && rival.json.state.session.currentBid === 500 && rival.json.state.session.leader?.name === 'Ana', JSON.stringify([rival.json?.state?.session?.currentBid, rival.json?.state?.session?.leader?.name]))
})

await scenario('S27', 'a guest cannot be impersonated by name', async () => {
  const k = key()
  await init(k)
  await start(k, { seconds: 60 })
  const s1 = randomBytes(12).toString('base64url')
  const s2 = randomBytes(12).toString('base64url')
  const post = (path, body) => api(`${encodeURIComponent(k)}${path}`, { method: 'POST', body })
  const entries = (state) => state.leaderboard.filter((e) => e.name === 'Ana')

  const own = await post('', { amount: 150, bidderId: 'Ana', bidderSecret: s1 })
  check('S27a a guest with a secret bids', own.status === 200, String(own.status))
  const ceiling = await post('/max', { amount: 400, bidderId: 'Ana', bidderSecret: s1 })
  check('S27b and sets a max bid', ceiling.status === 200 && ceiling.json.max === 400, JSON.stringify(ceiling.json?.max))

  // Someone who read the name off the leaderboard tries to act as her.
  const noSecret = await post('/max', { amount: null, bidderId: 'Ana' })
  const wrongSecret = await post('/max', { amount: 120, bidderId: 'Ana', bidderSecret: s2 })
  check('S27c clearing her max by name alone does nothing to hers', noSecret.status === 200 || noSecret.status === 409)
  check('S27d nor does another secret', wrongSecret.status === 200 || wrongSecret.status === 409)
  const rival = await post('', { amount: 200, bidderId: 'Ben', bidderSecret: randomBytes(12).toString('base64url') })
  check('S27e her max still answers a rival bid (so it was not cleared or lowered)', rival.status === 200 && rival.json.state.session.currentBid === 225 && rival.json.state.session.leader?.name === 'Ana', JSON.stringify([rival.json?.state?.session?.currentBid, rival.json?.state?.session?.leader?.name]))

  // The same name without her secret is a different bidder, not her.
  const imposter = await post('', { amount: 600, bidderId: 'Ana', bidderSecret: s2 })
  const state = (await get(k)).json
  check('S27f bidding as "Ana" with another secret makes a second, separate bidder', imposter.status === 200 && entries(state).length === 2 && new Set(entries(state).map((e) => e.bidderKey)).size === 2, JSON.stringify(entries(state).map((e) => e.bidderKey)))
  const sameAgain = await post('', { amount: 650, bidderId: 'Ana', bidderSecret: s2 })
  check('S27g the same secret is the same bidder again', sameAgain.status === 200 && entries((await get(k)).json).length === 2)

  const bad = await post('', { amount: 700, bidderId: 'Ana', bidderSecret: 'short' })
  check('S27h a malformed secret is a 400', bad.status === 400, String(bad.status))
  const badMax = await post('/max', { amount: 800, bidderId: 'Ana', bidderSecret: '!'.repeat(20) })
  check('S27i on the max route too', badMax.status === 400, String(badMax.status))
  const legacy = await post('', { amount: 750, bidderId: 'Ana' })
  check('S27j a client with no secret still works (as its own separate bidder)', legacy.status === 200 && entries((await get(k)).json).length === 3)
})

await scenario('S28', 'how winners pay', async () => {
  const k = key()
  await init(k)
  await start(k, { seconds: 30, reservePrice: 120 })
  const pay = (body, cookie) => api(`${encodeURIComponent(k)}/payment`, { method: 'POST', body, cookie })
  const mine = (who, secret) => pay({ action: 'mine', bidderId: who, bidderSecret: secret })
  const secretA = randomBytes(12).toString('base64url')
  const secretB = randomBytes(12).toString('base64url')
  const NOTE = 'Venmo @sam-the-host'

  const saved = await pay({ action: 'set', note: NOTE })
  check('S28a the host sets how winners pay', saved.status === 200 && saved.json.note === NOTE, JSON.stringify(saved.json))
  const peek = await api(`${encodeURIComponent(k)}/payment`)
  check('S28b the host can read it back', peek.status === 200 && peek.json.note === NOTE, JSON.stringify(peek.json))

  const w = await post_bid(k, 150, 'Ana', secretA)
  check('S28c0 the first guest bids', w.status === 200, String(w.status))
  const l = await post_bid(k, 175, 'Ben', secretB)
  check('S28c two guests bid', l.status === 200, String(l.status))
  // While the round is open nobody has won anything.
  check('S28d nobody sees the note during the round', (await mine('Ben', secretB)).json.note === null && (await mine('Ben', secretB)).json.wins.length === 0)
  await stop(k)
  const ben = await mine('Ben', secretB)
  check('S28e the winner sees what they owe', ben.status === 200 && ben.json.wins.length === 1 && ben.json.wins[0].finalBid === 175 && ben.json.wins[0].itemName === 'Race lot', JSON.stringify(ben.json))
  check('S28f and where to send it', ben.json.note === NOTE)
  const ana = await mine('Ana', secretA)
  check('S28g the loser sees nothing: no wins, no note', ana.status === 200 && ana.json.wins.length === 0 && ana.json.note === null, JSON.stringify(ana.json))
  const copycat = await mine('Ben', randomBytes(12).toString('base64url'))
  check('S28h someone using the winner\'s name with another secret sees nothing', copycat.json.wins.length === 0 && copycat.json.note === null, JSON.stringify(copycat.json))
  const bare = await mine('Ben', undefined)
  check('S28i nor does the bare name', bare.json.wins.length === 0 && bare.json.note === null)
  const stranger = await mine('Zed', randomBytes(12).toString('base64url'))
  check('S28j a stranger sees nothing', stranger.json.wins.length === 0 && stranger.json.note === null)
  check('S28k the note is not on the public session or leaderboard', !JSON.stringify((await get(k)).json).includes('Venmo'))

  const bad = await pay({ action: 'set', note: 'x'.repeat(301) })
  check('S28l a note over 300 characters is a 400', bad.status === 400, String(bad.status))
  const tidy = await pay({ action: 'set', note: 'Zelle:\n\tsam@example.com\u0007' })
  check('S28m control characters and newlines are flattened to spaces', tidy.status === 200 && !/[\u0000-\u001f]/.test(tidy.json.note) && tidy.json.note.includes('sam@example.com'), JSON.stringify(tidy.json))
  const cleared = await pay({ action: 'set', note: null })
  check('S28n the host clears it', cleared.status === 200 && cleared.json.note === null)
  check('S28o a winner then sees the lot but no payment details', (await mine('Ben', secretB)).json.wins.length === 1 && (await mine('Ben', secretB)).json.note === null)
  for (const bad of ['Card 4111 1111 1111 1111', 'acct 1234567890123', '4111-1111-1111-1111']) {
    const r = await pay({ action: 'set', note: bad })
    check(`S28o2 "${bad}" is refused: no card or bank numbers`, r.status === 400 && r.json?.reason === 'looks_like_account_number', String(r.status))
  }
  for (const fine of ['Venmo @sam', 'Zelle 480-555-0123', 'paypal.me/sam123', 'Cash App $sam']) {
    const r = await pay({ action: 'set', note: fine })
    check(`S28o3 "${fine}" is fine`, r.status === 200, String(r.status))
  }
  check('S28p an unknown action is a 400', (await pay({ action: 'nope' })).status === 400)
  check('S28q a malformed guest secret is a 400', (await pay({ action: 'mine', bidderId: 'Ben', bidderSecret: 'short' })).status === 400)
  const cross = await fetch(`${BASE_URL}/api/session/${encodeURIComponent(k)}/payment`, { method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://evil.example' }, body: JSON.stringify({ action: 'set', note: 'Send it to me' }) })
  check('S28r another site cannot set it (403)', cross.status === 403, String(cross.status))
})

await scenario('S29', 'a max bid that reaches the reserve makes the lot sell', async () => {
  const setCeiling = (k, who, amount) => api(`${encodeURIComponent(k)}/max`, { method: 'POST', body: { amount, bidderId: who, bidderSecret: 'reservesecret0123456789' } })
  // A lone ceiling above the reserve: the price rises to the reserve.
  let k = key(); await init(k); await start(k, { seconds: 30, openingBid: 100, reservePrice: 500 })
  let r = await setCeiling(k, 'Rich', 600)
  check('S29a a lone $600 ceiling on a $500 reserve lifts the price to the reserve', r.status === 200 && r.json.state.session.currentBid === 500 && r.json.state.session.reserveMet === true, JSON.stringify([r.status, r.json?.state?.session?.currentBid, r.json?.state?.session?.reserveMet]))
  let st = (await stop(k)).json?.state
  check('S29b and the round sells', st?.session.status === 'closed' && st.session.leader?.name === 'Rich', JSON.stringify([st?.session.status, st?.session.leader?.name]))
  const rounds = (await api(`${encodeURIComponent(k)}/results`)).json?.rounds ?? []
  check('S29c the results record it as sold at the reserve', rounds[0]?.outcome === 'sold' && rounds[0]?.finalBid === 500, JSON.stringify(rounds[0]))

  // A ceiling below the reserve changes nothing.
  k = key(); await init(k); await start(k, { seconds: 30, openingBid: 100, reservePrice: 500 })
  r = await setCeiling(k, 'Thrifty', 400)
  check('S29d a $400 ceiling on a $500 reserve stays at the opening price, reserve not met', r.json.state.session.currentBid === 100 && r.json.state.session.reserveMet === false, JSON.stringify([r.json?.state?.session?.currentBid, r.json?.state?.session?.reserveMet]))

  // Two ceilings: the winner pays one step over the other, but never less than the reserve.
  k = key(); await init(k); await start(k, { seconds: 30, openingBid: 100, reservePrice: 500 })
  await setCeiling(k, 'Low', 300)
  r = await setCeiling(k, 'High', 700)
  check('S29e the higher ceiling wins at the reserve, not at $325', r.json.state.session.currentBid === 500 && r.json.state.session.leader?.name === 'High', JSON.stringify([r.json?.state?.session?.currentBid, r.json?.state?.session?.leader?.name]))
  // The ceiling is never exceeded.
  k = key(); await init(k); await start(k, { seconds: 30, openingBid: 100, reservePrice: 500 })
  r = await setCeiling(k, 'Exact', 500)
  check('S29f a ceiling exactly at the reserve sells at the reserve', r.json.state.session.currentBid === 500 && r.json.state.session.reserveMet === true)
  // No reserve: behaviour is unchanged.
  k = key(); await init(k); await start(k, { seconds: 30, openingBid: 100 })
  r = await setCeiling(k, 'Plain', 600)
  check('S29g with no reserve a lone ceiling still opens at the opening price', r.json.state.session.currentBid === 100, String(r.json?.state?.session?.currentBid))
  // A bad name is a 400, not a 500.
  const nul = await api(encodeURIComponent(k), { method: 'POST', body: { amount: 150, bidderId: 'Bad\u0000Name' } })
  check('S29h a NUL character in a name is a 400', nul.status === 400, String(nul.status))
})

await scenario('S30', 'host analytics', async () => {
  const k = key()
  await init(k)
  const stats = () => api(`${encodeURIComponent(k)}/analytics`)
  const empty = await stats()
  check('S30a before any lot finishes there is nothing to count', empty.status === 200 && empty.json.rounds === 0 && empty.json.raised === 0, JSON.stringify(empty.json))

  // Lot 1: Ana and Ben, Ana wins. Lot 2: Ben alone, wins. Lot 3: reserve not met, Cy bids.
  await start(k, { seconds: 30, openingBid: 100 })
  await bid(k, 110, 'Ana'); await bid(k, 130, 'Ben'); await bid(k, 150, 'Ana')
  await stop(k)
  await start(k, { seconds: 30, openingBid: 100 })
  await bid(k, 100, 'Ben')
  await stop(k)
  await start(k, { seconds: 30, openingBid: 100, reservePrice: 500 })
  await bid(k, 120, 'Cy')
  await stop(k)
  const a = (await stats()).json
  check('S30b three lots finished, two sold', a.rounds === 3 && a.sold === 2, JSON.stringify([a.rounds, a.sold]))
  check('S30c raised is what the sold lots made (150 + 100)', a.raised === 250, String(a.raised))
  check('S30d the starting bids of the sold lots add to 200, so the uplift is real', a.openingTotal === 200, String(a.openingTotal))
  check('S30e five bids, none automatic', a.bids === 5 && a.autoBids === 0, JSON.stringify([a.bids, a.autoBids]))
  check('S30f three different bidders, one of them (Ben) on more than one lot', a.uniqueBidders === 3 && a.repeatBidders === 1, JSON.stringify([a.uniqueBidders, a.repeatBidders]))
  check('S30g on average 1.3 people per lot (2, 1 and 1)', Number(a.biddersPerRound) === 1.3, String(a.biddersPerRound))
  check('S30h every lot has its start time recorded', a.timedRounds === 3, String(a.timedRounds))
  const sum = (xs) => xs.reduce((n, x) => n + x, 0)
  check('S30i every bid is placed in some fifth of its lot', a.bidsByFifth.length === 5 && sum(a.bidsByFifth) === 5, JSON.stringify(a.bidsByFifth))
  check('S30j the people who did not win are Ben (lot 1) and Cy (lot 3)', a.dropOffByFifth.length === 5 && sum(a.dropOffByFifth) === 2, JSON.stringify(a.dropOffByFifth))
  const body = JSON.stringify(a)
  check('S30k the numbers name no one', !/Ana|Ben|Cy|bidder_key|bidderKey/.test(body))

  // A max bid counts as automatic.
  const k2 = key(); await init(k2); await start(k2, { seconds: 30, openingBid: 100 })
  await api(`${encodeURIComponent(k2)}/max`, { method: 'POST', body: { amount: 400, bidderId: 'Max', bidderSecret: 'analyticssecret012345' } })
  await api(encodeURIComponent(k2), { method: 'POST', body: { amount: 150, bidderId: 'Other', bidderSecret: 'analyticssecret999999' } })
  await stop(k2)
  const m = (await api(`${encodeURIComponent(k2)}/analytics`)).json
  check('S30l bids placed by a max bid are counted as such', m.autoBids >= 1 && m.bids >= 3, JSON.stringify([m.bids, m.autoBids]))
})

if (WEBHOOK_TOKEN && SESSION_SECRET) {
  const signed = (bodyObj, { token = WEBHOOK_TOKEN, ts = Math.floor(Date.now() / 1000) } = {}) => {
    const body = JSON.stringify(bodyObj)
    const sig = createHmac('sha256', token).update(`v0:${ts}:${body}`).digest('hex')
    return fetch(`${BASE_URL}/api/zoom/webhook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-zm-signature': `v0=${sig}`, 'x-zm-request-timestamp': String(ts) },
      body,
    })
  }

  await scenario('S14', 'webhook-verified host', async () => {
    const plainToken = randomBytes(8).toString('hex')
    const v = await signed({ event: 'endpoint.url_validation', payload: { plainToken } })
    const vj = await v.json()
    check('S14a url validation', v.status === 200 && vj.encryptedToken === createHmac('sha256', WEBHOOK_TOKEN).update(plainToken).digest('hex'))
    const forged = await signed({ event: 'endpoint.url_validation', payload: { plainToken } }, { token: 'wrong' })
    check('S14b forged signature -> 401', forged.status === 401, String(forged.status))
    // Zoom retries after 5, 20 and 60 minutes: a retry of an event we answered 500 must still verify.
    const retried = await signed({ event: 'endpoint.url_validation', payload: { plainToken } }, { ts: Math.floor(Date.now() / 1000) - 45 * 60 })
    check('S14c a 45 minute old signed event (a retry) is accepted', retried.status === 200, String(retried.status))
    const stale = await signed({ event: 'endpoint.url_validation', payload: { plainToken } }, { ts: Math.floor(Date.now() / 1000) - 2 * 3600 })
    check('S14c2 a 2 hour old event is refused (401)', stale.status === 401, String(stale.status))
    const burst = await Promise.all(Array.from({ length: 150 }, () => signed({ event: 'endpoint.url_validation', payload: { plainToken } })))
    check('S14c3 150 valid events in a burst are never throttled', burst.every((r) => r.status === 200), JSON.stringify(histogram(burst)))
    if (WEBHOOK_TOKEN_2) {
      const second = await signed({ event: 'endpoint.url_validation', payload: { plainToken } }, { token: WEBHOOK_TOKEN_2 })
      const sj = await second.json()
      check('S14c4 a second configured token verifies, and answers with itself', second.status === 200 && sj.encryptedToken === createHmac('sha256', WEBHOOK_TOKEN_2).update(plainToken).digest('hex'), String(second.status))
      const third = await signed({ event: 'endpoint.url_validation', payload: { plainToken } }, { token: `${WEBHOOK_TOKEN_2}-nope` })
      check('S14c5 a token that is in neither is refused', third.status === 401, String(third.status))
    }

    const mid = `race-mid-${randomBytes(4).toString('hex')}`
    const k = meetingKey(mid)
    // A participant claims host first, then Zoom reports the real host.
    const squatter = mintCookie('userSquat', mid)
    const host = mintCookie('userHost', mid)
    const r1 = await start(k, {}, squatter)
    check('S14d first claim works before webhook', r1.status === 200, String(r1.status))
    const w = await signed({ event: 'meeting.started', payload: { object: { uuid: mid, host_id: 'userHost', id: 1 } } })
    check('S14e meeting.started 200', w.status === 200, String(w.status))
    const r2 = await stop(k, squatter)
    check('S14f squatter loses control -> 403', r2.status === 403, String(r2.status))
    const r3 = await stop(k, host)
    check('S14g real host stops', r3.status === 200 && r3.json.state.viewer.isHost === true && r3.json.state.session.hostVerified === true, JSON.stringify([r3.status, r3.json?.state?.viewer]))
    const r4 = await start(k, {}, squatter)
    check('S14h squatter cannot restart -> 403', r4.status === 403, String(r4.status))
    const r5 = await start(k, {}, host)
    check('S14i real host restarts', r5.status === 200, String(r5.status))
  })

  await scenario('S24', 'app removal erases the person', async () => {
    const mid = `race-mid-${randomBytes(4).toString('hex')}`
    const k = meetingKey(mid)
    const leaver = mintCookie('userLeaver', mid)
    const stayer = mintCookie('userStayer', mid)
    const owner = mintCookie('userOwnerE', mid)
    check('S24a the host starts a round', (await start(k, {}, owner)).status === 200)
    const hand = await bid(k, 150, 'Leaver Name', leaver)
    const other = await bid(k, 175, 'Stayer Name', stayer)
    const ceiling = await api(`${encodeURIComponent(k)}/max`, { method: 'POST', body: { amount: 900, bidderId: 'Leaver Name' }, cookie: leaver })
    check('S24b bids and a max bid exist', hand.status === 200 && other.status === 200 && ceiling.status === 200, JSON.stringify([hand.status, other.status, ceiling.status]))
    const stopped = await stop(k, owner)
    const before = await api(`${encodeURIComponent(k)}/results`, { cookie: owner })
    check('S24c the sale names the winner before removal', stopped.status === 200 && JSON.stringify(before.json).includes('Leaver Name'), JSON.stringify(before.json).slice(0, 200))

    const noUser = await signed({ event: 'app_deauthorized', payload: {} })
    check('S24d a notice without a user is a 400', noUser.status === 400, String(noUser.status))
    const forged = await signed({ event: 'app_deauthorized', payload: { user_id: 'userLeaver' } }, { token: 'wrong' })
    check('S24e a forged notice is a 401 and removes nothing', forged.status === 401, String(forged.status))
    const still = await api(`${encodeURIComponent(k)}/results`, { cookie: owner })
    check('S24f nothing was removed by the forged notice', JSON.stringify(still.json).includes('Leaver Name'))

    if (process.env.VERIFICATION_TOKEN) {
      // Zoom's docs do not say how this one event is signed; the legacy scheme is a bare Authorization header.
      const wrongAuth = await fetch(`${BASE_URL}/api/zoom/webhook`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'not-the-token' }, body: JSON.stringify({ event: 'app_deauthorized', payload: { user_id: 'userLeaver' } }) })
      check('S24d2 a removal notice with the wrong Authorization header is refused (401)', wrongAuth.status === 401, String(wrongAuth.status))
      const rightAuth = await fetch(`${BASE_URL}/api/zoom/webhook`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: process.env.VERIFICATION_TOKEN }, body: JSON.stringify({ event: 'app_deauthorized', payload: { user_id: 'userLeaver', account_id: 'acct', client_id: 'cid' } }) })
      check('S24d3 and with the right verification token it erases the person', rightAuth.status === 200, String(rightAuth.status))
      const otherEvent = await fetch(`${BASE_URL}/api/zoom/webhook`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: process.env.VERIFICATION_TOKEN }, body: JSON.stringify({ event: 'meeting.started', payload: { object: { uuid: 'x', host_id: 'y' } } }) })
      check('S24d4 the verification token is accepted for no other event', otherEvent.status === 401, String(otherEvent.status))
    }
    const gone = await signed({ event: 'app_deauthorized', payload: { user_id: 'userLeaver', account_id: 'acct', client_id: 'cid' } })
    check('S24g a signed notice is accepted', gone.status === 200, String(gone.status))
    // The round is over, so its leaderboard is still the live state: the
    // leaver is erased from it and the other bidder is not.
    const state = await get(k, stayer)
    check('S24h the name is gone from the live state', !JSON.stringify(state.json).includes('Leaver Name'))
    check('S24i the other bidder is untouched', JSON.stringify(state.json).includes('Stayer Name'))
    // The host is someone else, so their claim is untouched.
    const claim = await get(k, owner)
    check('S24j the host is still the host', claim.json.viewer.isHost === true, JSON.stringify(claim.json.viewer))
    const after = await api(`${encodeURIComponent(k)}/results`, { cookie: owner })
    const text = JSON.stringify(after.json)
    check('S24k the name is gone from the results', after.status === 200 && !text.includes('Leaver Name'), text.slice(0, 240))
    // The leaver's max bid (900) answered the other bid (175) with 200, and won.
    check('S24l the sale is still on record, with no name on it', after.json?.rounds?.length === 1 && after.json.rounds[0].finalBid === 200 && after.json.rounds[0].winner?.name === 'Removed bidder', text.slice(0, 240))
    const again = await signed({ event: 'app_deauthorized', payload: { user_id: 'userLeaver' } })
    check('S24m the notice is safe to repeat', again.status === 200, String(again.status))
    // When the person who removes the app is the host, the claim goes with them.
    const mid2 = `race-mid-${randomBytes(4).toString('hex')}`
    const k2 = meetingKey(mid2)
    const hostLeaver = mintCookie('userHostLeaver', mid2)
    const heir = mintCookie('userHeir', mid2)
    check('S24n a host runs a round', (await start(k2, {}, hostLeaver)).status === 200 && (await stop(k2, hostLeaver)).status === 200)
    await signed({ event: 'app_deauthorized', payload: { user_id: 'userHostLeaver', account_id: 'acct', client_id: 'cid' } })
    const claimed = await start(k2, {}, heir)
    check('S24o nobody else can claim an auction with results on record', claimed.status === 403, String(claimed.status))
    const peek = await api(`${encodeURIComponent(k2)}/results`, { cookie: heir })
    check('S24p nor read them', peek.status === 403, String(peek.status))
  })
  await scenario('S25', 'co-hosts named by Zoom run the meeting', async () => {
    const mid = `race-mid-${randomBytes(4).toString('hex')}`
    const k = meetingKey(mid)
    const host = mintCookie('userHostC', mid)
    const cohost = mintCookie('userCohostC', mid)
    const attendee = mintCookie('userAttendeeC', mid)
    const role = (userId, newRole, oldRole = 'attendee', opts) =>
      signed({ event: 'meeting.participant_role_changed', event_ts: opts?.eventTs ?? Date.now(), payload: { object: { uuid: mid, host_id: 'userHostC', participant: { participant_user_id: userId, user_name: 'x', old_role: oldRole, new_role: newRole } } } }, opts)
    check('S25a the host is verified by the meeting.started notice', (await signed({ event: 'meeting.started', payload: { object: { uuid: mid, host_id: 'userHostC', id: 1 } } })).status === 200)
    const first = await start(k, {}, host)
    check('S25b the host starts a round', first.status === 200 && first.json.state.viewer.isHost === true && first.json.state.viewer.isCohost === false, JSON.stringify([first.status, first.json?.state?.viewer]))

    const before = await stop(k, cohost)
    check('S25c before any notice, an attendee cannot stop it (403)', before.status === 403, String(before.status))
    const forged = await role('userCohostC', 'co-host', 'attendee', { token: 'wrong' })
    check('S25d a forged role notice is a 401', forged.status === 401, String(forged.status))
    check('S25e and changes nothing', (await stop(k, cohost)).status === 403)
    const guest = await signed({ event: 'meeting.participant_role_changed', payload: { object: { uuid: mid, participant: { participant_user_id: '', new_role: 'co-host' } } } })
    check('S25f a guest with no user id is ignored cleanly', guest.status === 200)
    check('S25g a notice with no role is a 400', (await signed({ event: 'meeting.participant_role_changed', payload: { object: { uuid: mid, participant: { participant_user_id: 'x' } } } })).status === 400)

    const promoted = await role('userCohostC', 'co-host')
    check('S25h Zoom names the co-host', promoted.status === 200, String(promoted.status))
    const view = await get(k, cohost)
    check('S25i the co-host sees host powers, labelled as a co-host', view.json.viewer.isHost === true && view.json.viewer.isCohost === true && view.json.viewer.canControl === true, JSON.stringify(view.json.viewer))
    const asAttendee = await get(k, attendee)
    check('S25j an attendee still has none', asAttendee.json.viewer.isHost === false && asAttendee.json.viewer.canControl === false)
    check('S25k an attendee still cannot start or stop', (await stop(k, attendee)).status === 403 && (await start(k, {}, attendee)).status === 403)

    const stopped = await stop(k, cohost)
    check('S25l the co-host stops the round', stopped.status === 200, JSON.stringify([stopped.status, stopped.json]))
    const queued = await api(`${encodeURIComponent(k)}/queue`, { method: 'POST', cookie: cohost, body: { action: 'add', itemName: 'Queued', openingBid: 50, reservePrice: null, buyNowPrice: null, seconds: 30 } })
    check('S25m the co-host queues a lot', queued.status === 200, String(queued.status))
    const next = await api(`${encodeURIComponent(k)}/queue`, { method: 'POST', cookie: cohost, body: { action: 'start' } })
    check('S25n and starts it', next.status === 200, JSON.stringify([next.status, next.json]))
    const results = await api(`${encodeURIComponent(k)}/results`, { cookie: cohost })
    check('S25o the co-host reads the results', results.status === 200, String(results.status))

    // The co-host started that round, yet the real host's claim must be intact.
    const hostView = await get(k, host)
    check('S25p the host is still the host after a co-host starts a round', hostView.json.viewer.isHost === true && hostView.json.viewer.isCohost === false && hostView.json.session.hostVerified === true, JSON.stringify(hostView.json.viewer))
    check('S25q the host can still stop it', (await stop(k, host)).status === 200)
    const statsAs = (cookie) => api(`${encodeURIComponent(k)}/analytics`, { cookie })
    check('S25p2 an attendee cannot read the host\'s numbers (403)', (await statsAs(attendee)).status === 403)
    check('S25p3 nor a visitor with no identity (401)', (await api(`${encodeURIComponent(k)}/analytics`)).status === 401)
    check('S25p4 the host can', (await statsAs(host)).status === 200)
    check('S25p5 and so can the co-host', (await statsAs(cohost)).status === 200)
    const payAs = (cookie, note) => api(`${encodeURIComponent(k)}/payment`, { method: 'POST', cookie, body: { action: 'set', note } })
    check('S25q2 the host sets how winners pay', (await payAs(host, 'Venmo @host')).status === 200)
    check('S25q3 an attendee cannot change it (403)', (await payAs(attendee, 'Send it to me')).status === 403)
    check('S25q4 and cannot read it', (await api(`${encodeURIComponent(k)}/payment`, { cookie: attendee })).status === 403)

    check('S25r0 a co-host can change how winners pay', (await payAs(cohost, 'Venmo @cohost-edit')).status === 200 && (await api(`${encodeURIComponent(k)}/payment`, { cookie: host })).json.note === 'Venmo @cohost-edit')
    const demoted = await role('userCohostC', 'attendee', 'co-host')
    check('S25r Zoom demotes the co-host', demoted.status === 200)
    const after = await start(k, {}, cohost)
    check('S25s a demoted co-host is refused again', after.status === 403, String(after.status))
    check('S25t a repeat of the same notice is harmless', (await role('userCohostC', 'attendee', 'co-host')).status === 200)

    // Zoom retries, so an old notice can arrive after a newer one.
    const base = Date.now()
    await role('userLateC', 'co-host', 'attendee', { eventTs: base + 2000 })
    const late = mintCookie('userLateC', mid)
    check('S25u a co-host named at time 2000 has the controls', (await get(k, late)).json.viewer.isHost === true)
    await role('userLateC', 'attendee', 'co-host', { eventTs: base + 1000 })
    check('S25v an older "attendee" notice that arrives late changes nothing', (await get(k, late)).json.viewer.isHost === true)
    await role('userLateC', 'attendee', 'co-host', { eventTs: base + 3000 })
    check('S25w a newer "attendee" notice removes them', (await get(k, late)).json.viewer.isHost === false)
    await role('userLateC', 'co-host', 'attendee', { eventTs: base + 2500 })
    check('S25x an older "co-host" notice that arrives late does not bring them back', (await get(k, late)).json.viewer.isHost === false)
  })

  await scenario('S31', 'hosts and co-hosts do not bid in their own meeting', async () => {
    const mid = `race-mid-${randomBytes(4).toString('hex')}`
    const k = meetingKey(mid)
    const host = mintCookie('userHostD', mid)
    const cohost = mintCookie('userCohostD', mid)
    const attendee = mintCookie('userAttendeeD', mid)
    await signed({ event: 'meeting.started', payload: { object: { uuid: mid, host_id: 'userHostD', id: 1 } } })
    await signed({ event: 'meeting.participant_role_changed', event_ts: Date.now(), payload: { object: { uuid: mid, host_id: 'userHostD', participant: { participant_user_id: 'userCohostD', user_name: 'x', old_role: 'attendee', new_role: 'co-host' } } } })
    const opened = await start(k, { openingBid: 100 }, host)
    check('S31a the host opens a lot', opened.status === 200, String(opened.status))
    const maxCall = (cookie, amount) => api(`${encodeURIComponent(k)}/max`, { method: 'POST', cookie, body: { amount, bidderId: 'x' } })

    const hostBid = await bid(k, 150, 'Host', host)
    check('S31b the host cannot bid', hostBid.status === 409 && hostBid.json.reason === 'host_cannot_bid', JSON.stringify([hostBid.status, hostBid.json?.reason]))
    const coBid = await bid(k, 150, 'Cohost', cohost)
    check('S31c nor can a co-host', coBid.status === 409 && coBid.json.reason === 'host_cannot_bid', JSON.stringify([coBid.status, coBid.json?.reason]))
    const hostMax = await maxCall(host, 300)
    check('S31d the host cannot set a max bid', hostMax.status === 409 && hostMax.json.reason === 'host_cannot_bid', JSON.stringify([hostMax.status, hostMax.json?.reason]))
    const coMax = await maxCall(cohost, 300)
    check('S31e nor can a co-host', coMax.status === 409 && coMax.json.reason === 'host_cannot_bid', JSON.stringify([coMax.status, coMax.json?.reason]))
    const mid1 = await get(k, attendee)
    check('S31f nothing was recorded from them', totalBids(mid1.json) === 0 && mid1.json.session.leader === null, JSON.stringify([totalBids(mid1.json), mid1.json.session.leader]))

    const real = await bid(k, 150, 'Real bidder', attendee)
    check('S31g an attendee still bids', real.status === 200 && real.json.accepted === true, JSON.stringify([real.status, real.json?.reason]))
    check('S31h and can set a max bid', (await maxCall(attendee, 400)).status === 200)

    const demoted = await signed({ event: 'meeting.participant_role_changed', event_ts: Date.now() + 5000, payload: { object: { uuid: mid, host_id: 'userHostD', participant: { participant_user_id: 'userCohostD', user_name: 'x', old_role: 'co-host', new_role: 'attendee' } } } })
    check('S31i Zoom demotes the co-host', demoted.status === 200)
    const nowBids = await bid(k, 1000, 'Cohost', cohost)
    check('S31j a demoted co-host may bid like anyone', nowBids.status === 200 || (nowBids.status === 409 && nowBids.json.reason !== 'host_cannot_bid'), JSON.stringify([nowBids.status, nowBids.json?.reason]))

    // Practice rooms have no host, so everyone there bids, whoever opened it.
    const practice = key()
    await init(practice)
    await start(practice, { openingBid: 100 })
    const practiceBid = await bid(practice, 150, 'Practice host')
    check('S31k practice rooms stay open to everyone', practiceBid.status === 200, String(practiceBid.status))
  })

  await scenario('S32', "a winner's private page, and the host ticking off payments", async () => {
    const mid = `race-mid-${randomBytes(4).toString('hex')}`
    const k = meetingKey(mid)
    const host = mintCookie('userHostF', mid)
    const winner = mintCookie('userWinnerF', mid)
    const other = mintCookie('userOtherF', mid)
    const cohost = mintCookie('userCohostF', mid)
    await signed({ event: 'meeting.started', payload: { object: { uuid: mid, host_id: 'userHostF', id: 1 } } })
    await signed({ event: 'meeting.participant_role_changed', event_ts: Date.now(), payload: { object: { uuid: mid, host_id: 'userHostF', participant: { participant_user_id: 'userCohostF', user_name: 'x', old_role: 'attendee', new_role: 'co-host' } } } })
    const enc = encodeURIComponent(k)
    const mine = (cookie) => api(`${enc}/payment`, { method: 'POST', cookie, body: { action: 'mine', bidderId: 'x' } })
    const pay = (cookie, note) => api(`${enc}/payment`, { method: 'POST', cookie, body: { action: 'set', note } })
    const tick = (cookie, roundNo, paid) => api(`${enc}/paid`, { method: 'POST', cookie, body: { roundNo, paid } })
    const page = async (token) => {
      const res = await fetch(`${BASE_URL}/p/${token}`)
      return { status: res.status, text: await res.text(), cache: res.headers.get('cache-control') ?? '' }
    }

    await start(k, { openingBid: 100, itemName: 'Glass horse' }, host)
    await bid(k, 150, 'Winner Name', winner)
    await bid(k, 120, 'Other Name', other)
    await stop(k, host)
    const first = await mine(winner)
    const token = first.json?.pageToken
    check('S32b the first ask returns a long random token', first.status === 200 && typeof token === 'string' && token.length >= 24, JSON.stringify(first.json)?.slice(0, 200))
    check('S32c asking again returns the same token', (await mine(winner)).json?.pageToken === token)
    const loser = await mine(other)
    check('S32d someone who did not win gets no page', loser.json?.wins?.length === 0 && !loser.json?.pageToken, JSON.stringify(loser.json))

    check('S32e the host sets how to pay with a Venmo link', (await pay(host, 'https://venmo.com/u/sam-hosts')).status === 200)
    const shown = await page(token)
    check('S32f the page shows the lot, the amount and the host\'s line', shown.status === 200 && shown.text.includes('Glass horse') && shown.text.includes('$150') && shown.text.includes('venmo.com/u/sam-hosts'), String(shown.status))
    check('S32g it offers a button that names Venmo', /Pay\s*(<!-- -->)?\s*\$150\s*(<!-- -->)?\s*with\s*(<!-- -->)?\s*Venmo/.test(shown.text) || (shown.text.includes('Venmo') && shown.text.includes('wp-go')))
    check('S32h it is never cached or indexed', /no-store|no-cache|private/.test(shown.cache) && shown.text.includes('noindex'), shown.cache)
    check('S32i it never names another bidder', !shown.text.includes('Other Name'))

    check('S32j a made-up token is a 404', (await page('A'.repeat(32))).status === 404)
    check('S32k a malformed token is a 404', (await page('short')).status === 404)

    await pay(host, 'https://venmo.com.evil.example/steal')
    const fake = await page(token)
    check('S32l a look-alike link is shown as text, with no button', fake.status === 200 && !fake.text.includes('wp-go'), 'button present')
    await pay(host, 'Zelle to sam@example.com')
    const plain = await page(token)
    check('S32m a plain handle is shown as text', plain.text.includes('Zelle to sam@example.com') && !plain.text.includes('wp-go'))

    // The host's tally.
    const asWinner = await tick(winner, 1, true)
    check('S32n a bidder cannot mark anything paid (403)', asWinner.status === 403, String(asWinner.status))
    check('S32o a visitor with no identity cannot (401)', (await api(`${enc}/paid`, { method: 'POST', body: { roundNo: 1, paid: true } })).status === 401)
    check('S32p an unknown lot is a 404', (await tick(host, 99, true)).status === 404)
    check('S32q a bad body is a 400', (await api(`${enc}/paid`, { method: 'POST', cookie: host, body: { roundNo: 'x', paid: 'yes' } })).status === 400)
    check('S32r the host marks it paid', (await tick(host, 1, true)).status === 200)
    const results = await api(`${enc}/results`, { cookie: host })
    check('S32s the results say paid', results.json?.rounds?.[0]?.paid === true, JSON.stringify(results.json?.rounds?.[0]))
    const csv = await fetch(`${BASE_URL}/api/session/${enc}/results?format=csv`, { headers: { cookie: host } })
    const csvText = await csv.text()
    const header = csvText.split('\r\n')[0].split(',')
    const row = csvText.split('\r\n')[1]
    check('S32t the CSV has a Paid column that says yes', header.includes('Paid') && row.split(',')[header.indexOf('Paid')] === 'yes', csvText.slice(0, 300))
    const paidPage = await page(token)
    check('S32u the winner\'s page now says it is paid', paidPage.text.includes('marked this as paid'), 'not shown')
    check('S32v the winner\'s panel data shows it too', (await mine(winner)).json?.wins?.[0]?.paid === true)
    check('S32w a co-host can take the tick back', (await tick(cohost, 1, false)).status === 200 && (await api(`${enc}/results`, { cookie: host })).json.rounds[0].paid === false)
    check('S32x marking twice is harmless', (await tick(host, 1, true)).status === 200 && (await tick(host, 1, true)).status === 200)

    // Removing the app erases the page along with the person.
    const gone = await signed({ event: 'app_deauthorized', payload: { user_id: 'userWinnerF', account_id: 'acct', client_id: 'cid' } })
    check('S32y Zoom reports the winner removed the app', gone.status === 200, String(gone.status))
    check('S32z their private page is gone (404)', (await page(token)).status === 404)

    // Practice rooms: a guest winner gets a page too.
    const sk = key()
    await init(sk)
    await start(sk, { openingBid: 100, itemName: 'Practice lot' })
    await post_bid(sk, 130, 'Guest Winner', 'a'.repeat(32))
    await stop(sk)
    const g = await api(`${encodeURIComponent(sk)}/payment`, { method: 'POST', body: { action: 'mine', bidderId: 'Guest Winner', bidderSecret: 'a'.repeat(32) } })
    check('S32zz a guest winner in a practice room gets a page', typeof g.json?.pageToken === 'string' && (await page(g.json.pageToken)).text.includes('Practice lot'), JSON.stringify(g.json)?.slice(0, 160))
  })

  await scenario('S33', 'lot photos: only the host adds one, and it follows its lot', async () => {
    const mid = `race-mid-${randomBytes(4).toString('hex')}`
    const k = meetingKey(mid)
    const enc = encodeURIComponent(k)
    const host = mintCookie('userHostG', mid)
    const attendee = mintCookie('userAttendeeG', mid)
    await signed({ event: 'meeting.started', payload: { object: { uuid: mid, host_id: 'userHostG', id: 1 } } })
    const jpeg = (n, fill) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(n, fill)])
    const upload = (cookie, bytes, type = 'image/jpeg') =>
      fetch(`${BASE_URL}/api/session/${enc}/photo`, { method: 'POST', headers: { 'content-type': type, ...(cookie ? { cookie } : {}) }, body: bytes }).then(async (r) => ({ status: r.status, json: await r.json().catch(() => null) }))
    const fetchPhoto = (id) => fetch(`${BASE_URL}/api/photo/${id}`)

    check('S33a a visitor with no identity cannot upload (401)', (await upload(null, jpeg(400, 1))).status === 401)
    await start(k, { openingBid: 100 }, host)
    check('S33b an attendee cannot upload (403)', (await upload(attendee, jpeg(400, 1))).status === 403)
    const notImage = await upload(host, Buffer.from('<script>alert(1)</script>'.repeat(20)), 'image/jpeg')
    check('S33c something that is not an image is refused (415)', notImage.status === 415, String(notImage.status))
    const big = await upload(host, jpeg(260 * 1024, 2))
    check('S33d a photo over the size limit is refused (413)', big.status === 413, String(big.status))
    const tiny = await upload(host, jpeg(10, 3))
    check('S33e a fragment too small to be a photo is refused', tiny.status === 415 || tiny.status === 400, String(tiny.status))

    const one = await upload(host, jpeg(900, 4))
    check('S33f the host uploads a photo and gets an id', one.status === 200 && typeof one.json?.id === 'string', JSON.stringify(one.json))
    const served = await fetchPhoto(one.json.id)
    const servedBytes = Buffer.from(await served.arrayBuffer())
    check('S33g the photo is served as an image with the same bytes', served.status === 200 && served.headers.get('content-type') === 'image/jpeg' && servedBytes.equals(jpeg(900, 4)), String(served.status))
    check('S33h it is served with nosniff', served.headers.get('x-content-type-options') === 'nosniff')
    check('S33i an unknown id is a 404', (await fetchPhoto('00000000-0000-4000-8000-000000000000')).status === 404)
    check('S33j a malformed id is a 404', (await fetchPhoto('not-an-id')).status === 404)

    // A queued lot carries its photo until it starts.
    const queued = await api(`${enc}/queue`, { method: 'POST', cookie: host, body: { action: 'add', itemName: 'Queued with photo', openingBid: 50, reservePrice: null, buyNowPrice: null, seconds: 30, photoId: one.json.id } })
    check('S33k a lot is queued with its photo', queued.status === 200 && queued.json.queue?.[0]?.photoId === one.json.id, JSON.stringify(queued.json?.queue?.[0]))
    const queuedBad = await api(`${enc}/queue`, { method: 'POST', cookie: host, body: { action: 'add', itemName: 'Bad id', openingBid: 50, reservePrice: null, buyNowPrice: null, seconds: 30, photoId: 'nope' } })
    check('S33l a malformed photo id is a 400', queuedBad.status === 400, String(queuedBad.status))
    const liveNow = await get(k, attendee)
    check('S33m the waiting photo is not shown on the live lot', liveNow.json.session.photoId === null, JSON.stringify(liveNow.json.session.photoId))
    await stop(k, host)
    const next = await api(`${enc}/queue`, { method: 'POST', cookie: host, body: { action: 'start' } })
    check('S33n starting the queued lot makes its photo the live one', next.status === 200 && next.json.state.session.photoId === one.json.id, JSON.stringify(next.json?.state?.session?.photoId))
    check('S33o an attendee sees the photo id on the live lot', (await get(k, attendee)).json.session.photoId === one.json.id)

    // The next lot has no photo unless it brings one.
    await stop(k, host)
    const plain = await start(k, { openingBid: 70, itemName: 'No photo lot' }, host)
    check('S33p a lot started without a photo carries none', plain.status === 200 && plain.json.state.session.photoId === null, JSON.stringify(plain.json?.state?.session?.photoId))
    await stop(k, host)
    const direct = await start(k, { openingBid: 80, itemName: 'Direct with photo', photoId: one.json.id }, host)
    check('S33q a lot started directly takes the photo it names', direct.status === 200 && direct.json.state.session.photoId === one.json.id, JSON.stringify(direct.json?.state?.session?.photoId))
    check('S33r an attendee cannot hand a photo to a lot (403)', (await api(`${enc}/round`, { method: 'POST', cookie: attendee, body: { action: 'start', itemName: 'x', openingBid: 1, seconds: 30, photoId: one.json.id } })).status === 403)

    // A photo from one auction cannot be attached to another.
    const mid2 = `race-mid-${randomBytes(4).toString('hex')}`
    const k2 = meetingKey(mid2)
    const host2 = mintCookie('userHostH', mid2)
    await signed({ event: 'meeting.started', payload: { object: { uuid: mid2, host_id: 'userHostH', id: 2 } } })
    const stolen = await start(k2, { openingBid: 10, itemName: 'Borrowed', photoId: one.json.id }, host2)
    check('S33s another auction cannot use this photo', stolen.status === 200 && stolen.json.state.session.photoId === null, JSON.stringify(stolen.json?.state?.session?.photoId))

    // The winner's page shows the photo of the lot they won.
    await bid(k, 200, 'Photo Winner', attendee)
    await stop(k, host)
    const mine = await api(`${enc}/payment`, { method: 'POST', cookie: attendee, body: { action: 'mine', bidderId: 'x' } })
    const pageHtml = await (await fetch(`${BASE_URL}/p/${mine.json.pageToken}`)).text()
    check('S33t the winner page shows the lot photo', pageHtml.includes(`/api/photo/${one.json.id}`), 'no photo on the page')

    // Removing the host's app erases their photos.
    await signed({ event: 'app_deauthorized', payload: { user_id: 'userHostG', account_id: 'acct', client_id: 'cid' } })
    check('S33u the host removed the app and their photos are gone (404)', (await fetchPhoto(one.json.id)).status === 404)
  })

  await scenario('S34', 'security review: takeover, browser sign-in bidding, uploads, numbers', async () => {
    const mid = `race-mid-${randomBytes(4).toString('hex')}`
    const k = meetingKey(mid)
    const enc = encodeURIComponent(k)
    const host = mintCookie('userHostS', mid)
    const thief = mintCookie('userThiefS', mid)
    const helper = mintCookie('userHelperS', mid)
    await signed({ event: 'meeting.started', payload: { object: { uuid: mid, host_id: 'userHostS', id: 1 } } })
    const pay = (cookie, note) => api(`${enc}/payment`, { method: 'POST', cookie, body: { action: 'set', note } })
    await start(k, { openingBid: 100 }, host)

    // The same person signed in from a browser carries no meeting id.
    const browserHost = mintCookie('userHostS', null)
    const sneaky = await bid(k, 150, 'Host', browserHost)
    check('S34a the host cannot bid after signing in from a browser', sneaky.status === 409 && sneaky.json.reason === 'host_cannot_bid', JSON.stringify([sneaky.status, sneaky.json?.reason]))
    const sneakyMax = await api(`${enc}/max`, { method: 'POST', cookie: browserHost, body: { amount: 900, bidderId: 'Host' } })
    check('S34b nor set a max bid that way', sneakyMax.status === 409 && sneakyMax.json.reason === 'host_cannot_bid', JSON.stringify([sneakyMax.status, sneakyMax.json?.reason]))

    // A max bid set before being named co-host stops bidding.
    await api(`${enc}/max`, { method: 'POST', cookie: helper, body: { amount: 900, bidderId: 'Helper' } })
    await signed({ event: 'meeting.participant_role_changed', event_ts: Date.now(), payload: { object: { uuid: mid, host_id: 'userHostS', participant: { participant_user_id: 'userHelperS', user_name: 'x', old_role: 'attendee', new_role: 'co-host' } } } })
    const rival = await bid(k, 500, 'Rival', thief)
    check('S34c a new co-host\'s earlier max bid no longer answers', rival.status === 200 && rival.json.state.session.currentBid === 500, JSON.stringify([rival.status, rival.json?.state?.session?.currentBid]))
    await stop(k, host)
    await pay(host, 'Venmo @real-host')

    const dotted = await pay(host, 'card 4111.1111.1111.1111')
    check('S34d a card number written with dots is refused', dotted.status === 400, String(dotted.status))
    const spaced = await pay(host, 'card 4111  1111 _ 1111 - 1111')
    check('S34e or spread out', spaced.status === 400, String(spaced.status))
    check('S34f a phone number for Zelle is still fine', (await pay(host, 'Zelle +1 (480) 555-0142')).status === 200)
    await pay(host, 'Venmo @real-host')

    // Two idle hours later, a participant tries to take over.
    if (process.env.SUPABASE_ACCESS_TOKEN && process.env.SUPABASE_PROJECT_REF) {
      const age = async (key) => {
        const res = await fetch(`https://api.supabase.com/v1/projects/${process.env.SUPABASE_PROJECT_REF}/database/query`, { method: 'POST', headers: { authorization: `Bearer ${process.env.SUPABASE_ACCESS_TOKEN}`, 'content-type': 'application/json' }, body: JSON.stringify({ query: `update public.auction_sessions set updated_at = now() - interval '3 hours' where uuid = '${key}'` }) })
        return res.ok
      }
      check('S34g (the session is made to look idle for 3 hours)', await age(k))
      const steal = await pay(thief, 'Venmo @thief')
      check('S34h waiting does not let a participant change the payment line', steal.status === 403, String(steal.status))
      check('S34i or tick lots as paid', (await api(`${enc}/paid`, { method: 'POST', cookie: thief, body: { roundNo: 1, paid: true } })).status === 403)
      check('S34j or start a lot', (await start(k, {}, thief)).status === 403)
      check('S34k or read the results', (await api(`${enc}/results`, { cookie: thief })).status === 403)
      check('S34l and the real host still has control', (await api(`${enc}/payment`, { cookie: host })).json?.note === 'Venmo @real-host')

      // With nothing on record, an idle claim still passes to whoever runs the meeting.
      const mid2 = `race-mid-${randomBytes(4).toString('hex')}`
      const k2 = meetingKey(mid2)
      await signed({ event: 'meeting.started', payload: { object: { uuid: mid2, host_id: 'userOwnerS', id: 2 } } })
      await age(k2)
      const alternate = await start(k2, {}, mintCookie('userAlternateS', mid2))
      check('S34m an alternative host can still start the first lot after two idle hours', alternate.status === 200, JSON.stringify([alternate.status, alternate.json?.reason]))
    } else {
      console.log('      S34g-m skipped (set SUPABASE_ACCESS_TOKEN and SUPABASE_PROJECT_REF to age a session)')
    }

    // Practice rooms: no anonymous storage, no pay button.
    const sk = key()
    await init(sk)
    const anon = await fetch(`${BASE_URL}/api/session/${encodeURIComponent(sk)}/photo`, { method: 'POST', headers: { 'content-type': 'image/jpeg' }, body: Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(500, 1)]) })
    check('S34n nobody anonymous can store a picture (401)', anon.status === 401, String(anon.status))
    await start(sk, { openingBid: 10, itemName: 'Practice' })
    await post_bid(sk, 20, 'Guest', 'b'.repeat(32))
    await stop(sk)
    await api(`${encodeURIComponent(sk)}/payment`, { method: 'POST', body: { action: 'set', note: 'https://venmo.com/u/anyone' } })
    const mine = await api(`${encodeURIComponent(sk)}/payment`, { method: 'POST', body: { action: 'mine', bidderId: 'Guest', bidderSecret: 'b'.repeat(32) } })
    const res = await fetch(`${BASE_URL}/p/${mine.json.pageToken}`)
    const html = await res.text()
    check('S34o a practice winner page warns and offers no pay button', html.includes('practice room') && !html.includes('wp-go'))
    check('S34p winner pages send no referrer and are not cached', res.headers.get('referrer-policy') === 'no-referrer' && /no-store/.test(res.headers.get('cache-control') ?? ''), `${res.headers.get('referrer-policy')} ${res.headers.get('cache-control')}`)
  })

} else {
  console.log('SKIP  S14 and S24 webhook scenarios (set ZOOM_WEBHOOK_SECRET_TOKEN and SESSION_SECRET to run)')
}

await scenario('S17', 'buy now race', async () => {
  const bad1 = await start(key(), { openingBid: 100, buyNowPrice: 100 })
  const bad2 = await start(key(), { openingBid: 100, reservePrice: 400, buyNowPrice: 300 })
  check('S17 buy now at opening -> 400', bad1.status === 400, String(bad1.status))
  check('S17 buy now under reserve -> 400', bad2.status === 400, String(bad2.status))

  const k = key()
  await init(k)
  const s = await start(k, { openingBid: 100, buyNowPrice: 500 })
  check('S17 round carries buy now', s.status === 200 && s.json.state.session.buyNowPrice === 500, JSON.stringify(s.json?.state?.session?.buyNowPrice))
  const normal = await bid(k, 150, 'steady')
  check('S17 bid under buy now stays open', normal.status === 200 && normal.json.bought === false && normal.json.state.session.status === 'open')
  // Ten buyers in the same instant, at and above the price: one wins, at
  // exactly the Buy Now price, and the round is closed for everyone else.
  const rs = await Promise.all(Array.from({ length: 10 }, (_, i) => bid(k, 500 + 100 * i, `buyer-${i}`)))
  const h = histogram(rs)
  const winners = rs.filter((r) => r.status === 200)
  check('S17 exactly one buyer', winners.length === 1 && h[409] === 9, JSON.stringify(h))
  check('S17 sold at the buy now price', winners[0]?.json.bought === true && winners[0].json.amount === 500, JSON.stringify([winners[0]?.json.bought, winners[0]?.json.amount]))
  check('S17 losers see the round closed', rs.filter((r) => r.status === 409).every((r) => r.json.reason === 'not_open'), JSON.stringify(rs.map((r) => r.json?.reason)))
  const { json } = await get(k)
  check('S17 closed as bought', json.session.status === 'closed' && json.session.boughtNow === true && json.session.currentBid === 500)
  check('S17 two bids on record', totalBids(json) === 2, String(totalBids(json)))
  const late = await bid(k, 900, 'late')
  check('S17 no bids after buy now', late.status === 409 && late.json.reason === 'not_open')
})

await scenario('S18', 'results and CSV export', async () => {
  const k = key()
  await init(k)
  await start(k, { itemName: '=HYPERLINK("http://x","Lot, one")', openingBid: 100 })
  await bid(k, 150, 'Winner One')
  await stop(k)
  await start(k, { itemName: 'No takers', openingBid: 100 })
  await stop(k)
  await start(k, { itemName: 'Under reserve', openingBid: 100, reservePrice: 500 })
  await bid(k, 200, 'Too low')
  await stop(k)
  await start(k, { itemName: 'Instant', openingBid: 100, buyNowPrice: 300 })
  await bid(k, 300, 'Buyer')
  // Round 5 expires with nobody reading the session, then round 6 starts
  // straight over it: the unclosed round must still be recorded.
  await start(k, { itemName: 'Expired quietly', openingBid: 100, seconds: 5, extendWindowSeconds: 0 })
  await bid(k, 120, 'Quiet')
  await sleep(5600)
  await start(k, { itemName: 'Last lot', openingBid: 100 })
  await stop(k)

  const res = await fetch(`${BASE_URL}/api/session/${encodeURIComponent(k)}/results`)
  const rounds = (await res.json()).rounds
  check('S18 results 200', res.status === 200, String(res.status))
  check('S18 every finished round listed', rounds.length === 6, String(rounds.length))
  check('S18 outcomes', JSON.stringify(rounds.map((r) => r.outcome)) === JSON.stringify(['sold', 'no_bids', 'reserve_not_met', 'sold', 'sold', 'no_bids']), JSON.stringify(rounds.map((r) => r.outcome)))
  check('S18 winner and price', rounds[0].winner?.name === 'Winner One' && rounds[0].finalBid === 150 && rounds[0].bidCount === 1)
  check('S18 buy now flagged', rounds[3].boughtNow === true && rounds[3].finalBid === 300)
  check('S18 expired round recorded', rounds[4].winner?.name === 'Quiet' && rounds[4].finalBid === 120)

  const csvRes = await fetch(`${BASE_URL}/api/session/${encodeURIComponent(k)}/results?format=csv`)
  const csv = await csvRes.text()
  const lines = csv.trim().split('\r\n')
  check('S18 csv headers', csvRes.headers.get('content-type')?.startsWith('text/csv') && (csvRes.headers.get('content-disposition') ?? '').includes('attachment'))
  check('S18 csv has a row per round', lines.length === 7, String(lines.length))
  check('S18 csv neutralizes formulas', lines[1].startsWith(`1,"'=HYPERLINK(""http://x"",""Lot, one"")",Sold,150,Winner One,`), lines[1])
  check('S18 unsold rows carry no winner', lines[2].startsWith('2,No takers,Not sold (no bids),,,'), lines[2])
  const missing = await fetch(`${BASE_URL}/api/session/${encodeURIComponent(key())}/results`)
  check('S18 unknown session 404', missing.status === 404, String(missing.status))
})

if (SESSION_SECRET) {
  await scenario('S16', 'bid amounts stay private', async () => {
    const mid = `race-mid-${randomBytes(4).toString('hex')}`
    const k = meetingKey(mid)
    const host = mintCookie('userHost', mid)
    const alice = mintCookie('userAlice', mid)
    const bob = mintCookie('userBob', mid)
    await start(k, {}, host)
    await bid(k, 150, 'Alice', alice)
    await bid(k, 200, 'Bob', bob)
    const top = await bid(k, 250, 'Guest')
    check('S16 three bidders ranked', top.status === 200 && top.json.state.leaderboard.length === 3, JSON.stringify(top.json?.state?.leaderboard?.length))

    const byName = (state) => Object.fromEntries(state.leaderboard.map((e) => [e.name, e.amount]))
    const asAlice = byName((await get(k, alice)).json)
    const asBob = byName((await get(k, bob)).json)
    const asHost = byName((await get(k, host)).json)
    const asAnon = byName((await get(k)).json)
    check('S16 leader amount is the public price', [asAlice, asBob, asHost, asAnon].every((v) => v.Guest === 250))
    check('S16 alice sees only her own', asAlice.Alice === 150 && asAlice.Bob === null, JSON.stringify(asAlice))
    check('S16 bob sees only his own', asBob.Bob === 200 && asBob.Alice === null, JSON.stringify(asBob))
    check('S16 host sees every amount', asHost.Alice === 150 && asHost.Bob === 200, JSON.stringify(asHost))
    check('S16 anonymous sees none', asAnon.Alice === null && asAnon.Bob === null, JSON.stringify(asAnon))
    const ranks = (await get(k)).json.leaderboard.map((e) => [e.rank, e.name])
    check('S16 ranks are public', JSON.stringify(ranks) === JSON.stringify([[1, 'Guest'], [2, 'Bob'], [3, 'Alice']]), JSON.stringify(ranks))

    // The push path must not carry them either, for anyone.
    let nudge = null
    const { events } = await readStream(k, { timeoutMs: 15000, cookie: alice }, (evts) => {
      if (!nudge && evts.some((e) => e.name === 'state')) nudge = bid(k, 300, 'Guest')
      return evts.some((e) => e.name === 'session' && e.data?.session?.currentBid === 300)
    })
    await nudge
    const pushed = events.find((e) => e.name === 'session')
    check('S16 push carries ranks without amounts', pushed?.data?.leaderboard?.length === 3 && pushed.data.leaderboard.slice(1).every((e) => e.amount === null), JSON.stringify(pushed?.data?.leaderboard))
    check('S16 push never names 150 or 200', !/"amount":(150|200)\b/.test(JSON.stringify(events.filter((e) => e.name === 'session'))))

    const anonResults = await fetch(`${BASE_URL}/api/session/${encodeURIComponent(k)}/results`)
    const aliceResults = await fetch(`${BASE_URL}/api/session/${encodeURIComponent(k)}/results`, { headers: { cookie: alice } })
    const hostResults = await fetch(`${BASE_URL}/api/session/${encodeURIComponent(k)}/results?format=csv`, { headers: { cookie: host } })
    check('S16 results need an identity -> 401', anonResults.status === 401, String(anonResults.status))
    check('S16 results refuse non-hosts -> 403', aliceResults.status === 403, String(aliceResults.status))
    check('S16 host can export', hostResults.status === 200, String(hostResults.status))
    await stop(k, host)
  })
} else {
  console.log('SKIP  S16 bid privacy (set SESSION_SECRET to run)')
}

const setMax = (k, amount, name, cookie) =>
  api(`${encodeURIComponent(k)}/max`, { method: 'POST', body: { amount, bidderId: name }, cookie })
const queue = (k, body, cookie) => patient(() => api(`${encodeURIComponent(k)}/queue`, { method: 'POST', body, cookie }))
const leaderOf = (state) => state.session.leader?.name ?? null

await scenario('S20', 'max bids', async () => {
  const k = key()
  await init(k)
  await start(k, { openingBid: 100, seconds: 120 })
  // With nobody bidding yet, a max bid opens at the opening price.
  const a = await setMax(k, 500, 'Ana')
  check('S20a max opens at the opening bid', a.status === 200 && a.json.state.session.currentBid === 100 && leaderOf(a.json.state) === 'Ana', JSON.stringify([a.status, a.json?.state?.session?.currentBid]))
  // A hand bid is answered at once, one step above it.
  const b = await bid(k, 150, 'Leo')
  check('S20b hand bid is countered one step up', b.status === 200 && b.json.state.session.currentBid === 175 && leaderOf(b.json.state) === 'Ana', JSON.stringify([b.json?.state?.session?.currentBid, leaderOf(b.json.state)]))
  // A lower max loses to the leader's, who pays one step over it.
  const c = await setMax(k, 400, 'Leo')
  check('S20c lower max pushes the leader up', c.status === 200 && c.json.state.session.currentBid === 425 && leaderOf(c.json.state) === 'Ana', JSON.stringify([c.json?.state?.session?.currentBid, leaderOf(c.json.state)]))
  // A higher max takes the lead at one step over the old ceiling.
  const d = await setMax(k, 600, 'Maya')
  check('S20d higher max takes the lead', d.status === 200 && d.json.state.session.currentBid === 525 && leaderOf(d.json.state) === 'Maya', JSON.stringify([d.json?.state?.session?.currentBid, leaderOf(d.json.state)]))
  // A tie goes to whoever already leads, at the shared ceiling.
  const e = await setMax(k, 600, 'Ana')
  check('S20e a tie stays with the leader', e.status === 200 && e.json.state.session.currentBid === 600 && leaderOf(e.json.state) === 'Maya', JSON.stringify([e.json?.state?.session?.currentBid, leaderOf(e.json.state)]))
  const low = await setMax(k, 600, 'Zed')
  check('S20f a max that cannot lead is refused', low.status === 409 && low.json.reason === 'too_low' && low.json.minAmount === 601, JSON.stringify([low.status, low.json?.reason, low.json?.minAmount]))
  const seen = await get(k)
  check('S20g nobody is handed a max', seen.json.viewer.maxBid === null && !JSON.stringify(seen.json).includes('max_amount'))
  check('S20g hidden amounts stay hidden', seen.json.leaderboard.slice(1).every((x) => x.amount === null))

  // Removing a max stops the auto-bidding.
  const k2 = key()
  await init(k2)
  await start(k2, { openingBid: 100, seconds: 120 })
  await setMax(k2, 500, 'Ana')
  const cleared = await setMax(k2, null, 'Ana')
  const after = await bid(k2, 150, 'Leo')
  check('S20h a removed max no longer bids', cleared.status === 200 && after.json.state.session.currentBid === 150 && leaderOf(after.json.state) === 'Leo', JSON.stringify([cleared.status, after.json?.state?.session?.currentBid]))

  // A max at the Buy Now price would be a purchase, so it is refused.
  const k3 = key()
  await init(k3)
  await start(k3, { openingBid: 100, buyNowPrice: 300, seconds: 120 })
  const over = await setMax(k3, 300, 'Ana')
  check('S20i a max at Buy Now is refused', over.status === 409 && over.json.reason === 'over_buy_now' && over.json.maxAllowed === 299, JSON.stringify([over.status, over.json?.reason, over.json?.maxAllowed]))

  // Ten max bids land at once, in any order: the highest must lead, at one
  // step over the second highest, whatever order they arrived in.
  const k4 = key()
  await init(k4)
  await start(k4, { openingBid: 100, seconds: 120 })
  const rs = await Promise.all(Array.from({ length: 10 }, (_, i) => setMax(k4, 200 + 100 * i, `auto-${i}`)))
  const end = (await get(k4)).json
  check('S20j every max resolved', rs.every((r) => r.status === 200 || r.json?.reason === 'too_low'), JSON.stringify(histogram(rs)))
  check('S20j highest max leads', leaderOf(end) === 'auto-9', String(leaderOf(end)))
  check('S20j price is one step over the runner-up', end.session.currentBid === 1025, String(end.session.currentBid))
  check('S20j round still open', end.session.status === 'open')
})

await scenario('S21', 'lot queue', async () => {
  const k = key()
  await init(k)
  const bad = await queue(k, { action: 'add', itemName: 'Bad', openingBid: 100, buyNowPrice: 100, seconds: 60 })
  check('S21 bad lot refused', bad.status === 400, String(bad.status))
  await queue(k, { action: 'add', itemName: 'First lot', openingBid: 100, reservePrice: 150, buyNowPrice: 400, seconds: 45 })
  await queue(k, { action: 'add', itemName: 'Second lot', openingBid: 200, seconds: 60 })
  const third = await queue(k, { action: 'add', itemName: 'Third lot', openingBid: 300, seconds: 60 })
  check('S21 three lots queued in order', third.status === 200 && third.json.queue.map((q) => q.itemName).join('|') === 'First lot|Second lot|Third lot', JSON.stringify(third.json?.queue?.map((q) => q.itemName)))
  check('S21 everyone sees what is next', third.json.state.session.queuedCount === 3 && third.json.state.session.upNext === 'First lot')

  const s1 = await queue(k, { action: 'start' })
  const lot = s1.json?.state?.session
  check('S21 next lot starts with its own settings', s1.status === 200 && lot.status === 'open' && lot.itemName === 'First lot' && lot.openingBid === 100 && lot.reservePrice === 150 && lot.buyNowPrice === 400, JSON.stringify([s1.status, lot?.itemName, lot?.buyNowPrice]))
  check('S21 it left the queue', s1.json.queue.length === 2 && lot.queuedCount === 2 && lot.upNext === 'Second lot')
  const busy = await queue(k, { action: 'start' })
  check('S21 cannot start over a live round', busy.status === 409 && busy.json.reason === 'round_open' && busy.json.state.session.queuedCount === 2, JSON.stringify([busy.status, busy.json?.reason]))
  await stop(k)

  // Two taps at once: one lot starts, none is skipped.
  const both = await Promise.all([queue(k, { action: 'start' }), queue(k, { action: 'start' })])
  const h = histogram(both)
  const now = (await get(k)).json.session
  check('S21 a double tap starts one lot', h[200] === 1 && h[409] === 1, JSON.stringify(h))
  check('S21 and skips none', now.itemName === 'Second lot' && now.queuedCount === 1 && now.upNext === 'Third lot', JSON.stringify([now.itemName, now.queuedCount]))
  await stop(k)

  const list = await fetch(`${BASE_URL}/api/session/${encodeURIComponent(k)}/queue`)
  const items = (await list.json()).queue
  const gone = await queue(k, { action: 'remove', id: items[0].id })
  check('S21 a lot can be removed', gone.status === 200 && gone.json.queue.length === 0 && gone.json.state.session.upNext === null)
  const empty = await queue(k, { action: 'start' })
  check('S21 empty queue', empty.status === 409 && empty.json.reason === 'queue_empty', JSON.stringify([empty.status, empty.json?.reason]))
})

if (SESSION_SECRET) {
  await scenario('S22', 'queue and max bids follow identity', async () => {
    const mid = `race-mid-${randomBytes(4).toString('hex')}`
    const k = meetingKey(mid)
    const host = mintCookie('userHost', mid)
    const alice = mintCookie('userAlice', mid)
    const anon = await queue(k, { action: 'add', itemName: 'Lot', openingBid: 100, seconds: 60 })
    check('S22 queue needs an identity -> 401', anon.status === 401, String(anon.status))
    const added = await queue(k, { action: 'add', itemName: 'Lot', openingBid: 100, seconds: 60 }, host)
    check('S22 host queues a lot', added.status === 200 && added.json.queue.length === 1, String(added.status))
    const intruder = await queue(k, { action: 'start' }, alice)
    check('S22 a participant cannot start it -> 403', intruder.status === 403, String(intruder.status))
    const peek = await fetch(`${BASE_URL}/api/session/${encodeURIComponent(k)}/queue`, { headers: { cookie: alice } })
    check('S22 a participant cannot read the queue -> 403', peek.status === 403, String(peek.status))
    const started = await queue(k, { action: 'start' }, host)
    check('S22 host starts it', started.status === 200 && started.json.state.session.status === 'open', String(started.status))

    await setMax(k, 400, 'Alice', alice)
    const mine = (await get(k, alice)).json
    const theirs = (await get(k, host)).json
    check('S22 your max comes back to you', mine.viewer.maxBid === 400, String(mine.viewer?.maxBid))
    // 400 as a JSON value anywhere, not as digits inside a timestamp.
    check('S22 and to nobody else, the host included', theirs.viewer.maxBid === null && !/[:,[]400[,\]}]/.test(JSON.stringify(theirs)), JSON.stringify(theirs.viewer))
    await stop(k, host)
  })
} else {
  console.log('SKIP  S22 queue and max identity (set SESSION_SECRET to run)')
}

if (ZOOM_CLIENT_SECRET) {
  // A Zoom app-context token, sealed the way the Zoom client seals it:
  // base64 of [ivLen][iv][aadLen LE16][aad][cipherLen LE32][cipher][tag].
  const zoomContext = (payload, secret = ZOOM_CLIENT_SECRET) => {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', createHash('sha256').update(secret).digest(), iv)
    const sealed = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()])
    const head = Buffer.alloc(1 + 12 + 2 + 4)
    head.writeUInt8(12, 0); iv.copy(head, 1); head.writeUInt16LE(0, 13); head.writeUInt32LE(sealed.length, 15)
    return Buffer.concat([head, sealed, cipher.getAuthTag()]).toString('base64')
  }
  const identity = (context) =>
    fetch(`${BASE_URL}/api/identity`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ context }) })

  await scenario('S19', 'identity from the SDK app-context token', async () => {
    const mid = `race-mid-${randomBytes(4).toString('hex')}`
    const k = meetingKey(mid)
    const token = zoomContext({ typ: 'meeting', uid: 'sdkUser', mid, ts: Date.now(), exp: Date.now() + 120_000 })
    const ok = await identity(token)
    const cookie = (ok.headers.get('set-cookie') ?? '').split(';')[0]
    check('S19 token accepted', ok.status === 200 && cookie.startsWith('gavel_ctx='), String(ok.status))
    check('S19 cookie is locked down', /HttpOnly/i.test(ok.headers.get('set-cookie') ?? '') && /SameSite=None/i.test(ok.headers.get('set-cookie') ?? ''))
    const started = await start(k, {}, cookie)
    check('S19 that identity can run its meeting', started.status === 200 && started.json.state.viewer.verified === true && started.json.state.viewer.isHost === true, JSON.stringify([started.status, started.json?.state?.viewer]))
    await stop(k, cookie)

    const flipped = Buffer.from(token, 'base64'); flipped[flipped.length - 1] ^= 1
    const forged = await identity(flipped.toString('base64'))
    const expired = await identity(zoomContext({ typ: 'meeting', uid: 'sdkUser', mid, ts: Date.now() - 600_000, exp: Date.now() - 1000 }))
    const empty = await identity('')
    check('S19 tampered token -> 401, no cookie', forged.status === 401 && !forged.headers.get('set-cookie'), String(forged.status))
    check('S19 expired token -> 401', expired.status === 401, String(expired.status))
    check('S19 missing token -> 400', empty.status === 400, String(empty.status))
    const cross = await fetch(`${BASE_URL}/api/identity`, { method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://evil.example' }, body: JSON.stringify({ context: token }) })
    check('S19 cross-site post -> 403', cross.status === 403, String(cross.status))
    // Breakout room: mid is the room, pid the main meeting. The auction belongs to the main one.
    const roomMid = `race-room-${randomBytes(4).toString('hex')}`
    const mainMid = `race-main-${randomBytes(4).toString('hex')}`
    const inRoom = await identity(zoomContext({ typ: 'meeting', uid: 'roomUser', mid: roomMid, pid: mainMid, ts: Date.now(), exp: Date.now() + 120_000 }))
    const roomCookie = (inRoom.headers.get('set-cookie') ?? '').split(';')[0]
    const mainState = await get(meetingKey(mainMid), roomCookie)
    check('S19 a context from a breakout room counts as being in the main meeting', mainState.status === 200 || mainState.status === 404, String(mainState.status))
    const startedMain = await start(meetingKey(mainMid), {}, roomCookie)
    check('S19 and can use the main meeting\'s auction', startedMain.status === 200 && startedMain.json.state.viewer.inThisMeeting === true, JSON.stringify([startedMain.status, startedMain.json?.state?.viewer]))
    await stop(meetingKey(mainMid), roomCookie)
    const roomKeyState = await start(meetingKey(roomMid), {}, roomCookie)
    check('S19 and is not treated as being in the room\'s own separate auction', roomKeyState.status === 403, String(roomKeyState.status))
    if (ZOOM_CLIENT_SECRET_2) {
      const second = await identity(zoomContext({ typ: 'meeting', uid: 'sdkUser2', mid, ts: Date.now(), exp: Date.now() + 120_000 }, ZOOM_CLIENT_SECRET_2))
      check('S19 a context sealed with the other configured secret is accepted too', second.status === 200, String(second.status))
      const stranger = await identity(zoomContext({ typ: 'meeting', uid: 'sdkUser3', mid, ts: Date.now(), exp: Date.now() + 120_000 }, `${ZOOM_CLIENT_SECRET_2}-not-configured`))
      check('S19 one sealed with a secret that is in neither is refused', stranger.status === 401, String(stranger.status))
    }
  })
} else {
  console.log('SKIP  S19 SDK identity (set ZOOM_CLIENT_SECRET to run)')
}

console.log('')
for (const r of results) {
  if (!r.ok) console.log(`  ✗ ${r.name}${r.detail ? `: ${r.detail}` : ''}`)
}
console.log(`${results.filter((r) => r.ok).length}/${results.length} assertions passed`)
process.exit(failures === 0 ? 0 : 1)
