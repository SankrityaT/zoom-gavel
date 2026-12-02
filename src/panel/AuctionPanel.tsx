'use client'

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import Image from 'next/image'
import {
  fetchAnalytics,
  fetchMyPayment,
  markPaid,
  photoUrl,
  uploadPhoto,
  fetchPaymentNote,
  fetchQueue,
  fetchResults,
  savePaymentNote,
  type MyPayment,
  queueAdd,
  queueRemove,
  queueStartNext,
  resultsUrl,
  type QueueLot,
} from '@/lib/gavel/client-api'
import { BID_STEP, MAX_BID, formatUsd } from '@/lib/gavel/demo'
import { payLinkFrom } from '@/lib/gavel/paylink'
import { outcomeLabel } from '@/lib/gavel/results'
import type { Analytics, LeaderEntry, QueueItem, RoundResult as RoundRecord, SessionState } from '@/lib/gavel/types'
import logo from '@/marketing/assets/logo.png'
import { playCue, setCuesDefaultMuted, useCues, useMuted, type Alert } from './cues'
import { SUPPORT_EMAIL } from '@/legal/contact'
import { copyText, hasCents, parseDollars } from './money'
import { shrinkPhoto } from './photo'
import { RollingNumber, useFlip } from './motion'
import { useAuctionSession, type AuctionSessionHook } from './useAuctionSession'
import './panel.css'

type Props = {
  sessionKey: string
  bidderName: string
  /** Inside the Zoom client: push arrives over our own SSE stream. */
  inZoom: boolean
  /** Client-side role from the Zoom SDK. A hint for copy only; the server decides. */
  roleHint: string | null
  /** Opens the app for everyone in the meeting (Zoom Collaborate). In-meeting hosts only. */
  onInviteMeeting?: () => Promise<void>
}

const EXTENSION_TOAST_MS = 2500
const BUY_NOW_CONFIRM_MS = 4000
// A double-click or touch bounce must not count as the confirming tap.
const BUY_NOW_ARM_MS = 500
const ROUND_LENGTHS = [
  { seconds: 30, label: '30 sec' },
  { seconds: 60, label: '1 min' },
  { seconds: 120, label: '2 min' },
  { seconds: 300, label: '5 min' },
]
// The last seconds of a round each get a tick.
const TICK_FROM_SEC = 5
const PAYMENT_NOTE_MAX = 300
const QUEUE_READ_RETRIES = 3
const AVATAR_TINTS = ['coral', 'sage', 'sand', 'sky', 'plum']

// Names are client-chosen even for verified bidders, so every name other
// than the viewer's own carries a short server-derived key suffix: two
// people called Alice are visibly different.
// The stored name may carry a " · id" tail that keeps unverified bidders
// with the same screen name apart; it is not for display.
function displayName(name: string) {
  return name.split(' · ')[0] || name
}

function nameParts(name: string, bidderKey: string, selfKey: string | null) {
  if (selfKey !== null && bidderKey === selfKey) return { name: 'You', suffix: null, self: true }
  return { name: displayName(name), suffix: `#${bidderKey.slice(-4)}`, self: false }
}

function tintFor(bidderKey: string) {
  let sum = 0
  for (const ch of bidderKey) sum += ch.charCodeAt(0)
  return AVATAR_TINTS[sum % AVATAR_TINTS.length]
}

function clockText(remainingSec: number) {
  const minutes = Math.floor(remainingSec / 60)
  return `${minutes}:${String(remainingSec % 60).padStart(2, '0')}`
}

export default function AuctionPanel({ sessionKey, bidderName, inZoom, roleHint, onInviteMeeting }: Props) {
  const auction = useAuctionSession(sessionKey, bidderName, inZoom)
  const { sync } = auction
  const { alert, dismiss } = useCues(sync.phase === 'live' ? sync.state : null, auction.selfKey)
  useEffect(() => {
    setCuesDefaultMuted(inZoom)
  }, [inZoom])

  return (
    <section className="gv" aria-label="Live auction">
      <Header auction={auction} />
      {alert && <Toast key={alert.id} alert={alert} onDismiss={dismiss} />}
      {sync.phase === 'unconfigured' && (
        <p className="gv-note">The auction service is not set up yet.</p>
      )}
      {sync.phase === 'connecting' && <p className="gv-note">Connecting…</p>}
      {sync.phase === 'error' && (
        <p className="gv-note" role="alert">
          Could not reach the auction. {sync.message}
        </p>
      )}
      {sync.phase === 'live' && (
        <LivePanel
          state={sync.state}
          auction={auction}
          inZoom={inZoom}
          roleHint={roleHint}
          sessionKey={sessionKey}
          bidderName={bidderName}
          onInviteMeeting={onInviteMeeting}
        />
      )}
    </section>
  )
}

function Header({ auction }: { auction: AuctionSessionHook }) {
  const state = auction.sync.phase === 'live' ? auction.sync.state : null
  const [muted, toggleMuted] = useMuted()
  let status = ''
  let tone = ''
  if (state) {
    const { session, viewer, leaderboard } = state
    if (session.status === 'open') {
      status = leaderboard.length === 0 ? 'Bidding is open' : `${leaderboard.length} bidding`
      tone = 'live'
    } else if (viewer.isHost || (session.sandbox && viewer.canControl)) {
      status = viewer.isCohost ? "You're co-hosting" : "You're hosting"
      tone = 'host'
    } else if (session.status === 'closed') {
      status = 'Round over'
    }
  }
  return (
    <header className="gv-head">
      <span className="gv-brand">
        <Image src={logo} alt="" width={28} height={28} />
        Gavel
      </span>
      <span className="gv-head-side">
        {status && (
          <span className={tone ? `gv-status gv-status--${tone}` : 'gv-status'}>
            {tone === 'live' && <i aria-hidden="true" />}
            {status}
          </span>
        )}
        <button
          className="gv-mute"
          type="button"
          aria-pressed={!muted}
          aria-label="Sounds"
          title={muted ? 'Turn sounds on' : 'Mute sounds'}
          onClick={toggleMuted}
        >
          <svg viewBox="0 0 20 20" width="18" height="18" fill="none" aria-hidden="true">
            <path d="M3 8h3l4-3.5v11L6 12H3z" fill="currentColor" />
            {muted ? (
              <path d="M13 7.5l5 5m0-5l-5 5" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
            ) : (
              <path
                d="M13 7.2a4 4 0 0 1 0 5.6M15.2 5a7 7 0 0 1 0 10"
                stroke="currentColor"
                strokeWidth="1.7"
                strokeLinecap="round"
              />
            )}
          </svg>
        </button>
      </span>
    </header>
  )
}

// The alert for a moment that must not be missed. Tapping it puts it away.
export function Toast({ alert, onDismiss }: { alert: Alert; onDismiss: () => void }) {
  return (
    <div className="gv-toast-slot" role={alert.tone === 'outbid' ? 'alert' : 'status'}>
      <button className={`gv-toast gv-toast--${alert.tone}`} type="button" onClick={onDismiss}>
        <strong>{alert.title}</strong>
        {alert.detail && <span>{alert.detail}</span>}
      </button>
    </div>
  )
}

function LivePanel({
  state,
  auction,
  inZoom,
  roleHint,
  sessionKey,
  bidderName,
  onInviteMeeting,
}: {
  state: SessionState
  auction: AuctionSessionHook
  inZoom: boolean
  roleHint: string | null
  sessionKey: string
  bidderName: string
  onInviteMeeting?: () => Promise<void>
}) {
  const { session, viewer } = state
  const isOpen = session.status === 'open'
  // Before anyone is the host (the meeting started before the app was added),
  // the server lets the first verified person claim it. Zoom's own role hint
  // keeps a plain attendee from being offered that by accident. It is only a
  // hint: with no hint at all, nothing changes.
  const roleKnownNotHost = roleHint !== null && roleHint !== 'host' && roleHint !== 'coHost'
  const awaitingHost = !session.sandbox && !session.hostClaimed && roleKnownNotHost
  const canHost = viewer.canControl && !awaitingHost
  // Zoom says this person is the host, but the server has not confirmed it.
  const hostUnconfirmed =
    !canHost && !session.sandbox && (roleHint === 'host' || roleHint === 'coHost') && !session.hostVerified

  return (
    <>
      {session.status === 'idle' ? (
        !canHost && <Waiting hostUnconfirmed={hostUnconfirmed} upNext={session.upNext} />
      ) : (
        <>
          <LotTag state={state} auction={auction} />
          <Bidders state={state} selfKey={auction.selfKey} />
        </>
      )}

      {/* Keyed by round so an armed Buy Now or a typed amount never carries
          into the next lot. */}
      {isOpen &&
        (viewer.isHost && !session.sandbox ? (
          <p className="gv-after">Hosts and co-hosts watch the bids and do not place them.</p>
        ) : (
          <BidDock key={session.roundNo} state={state} auction={auction} />
        ))}
      {isOpen && canHost && <EndRound auction={auction} upNext={session.upNext} />}

      {session.status !== 'idle' && (
        <PayCard state={state} auction={auction} sessionKey={sessionKey} bidderName={bidderName} inZoom={inZoom} />
      )}

      {session.status === 'closed' && !canHost && (
        <p className="gv-after">
          {session.upNext === null ? (
            'The next lot starts when the host is ready.'
          ) : (
            <>
              Up next: <b>{session.upNext}</b>
            </>
          )}
        </p>
      )}

      {!isOpen && canHost && (
        <>
          <HostDesk key={session.roundNo} state={state} auction={auction} sessionKey={sessionKey} />
          <PaySetup sessionKey={sessionKey} practice={session.sandbox} />
          <Invite sessionKey={sessionKey} onInviteMeeting={onInviteMeeting} />
        </>
      )}
      {canHost && <Receipt state={state} sessionKey={sessionKey} />}
      {canHost && <Insights state={state} sessionKey={sessionKey} />}
      <p className="gv-report">
        Something wrong with this auction? Tell us at <a href={`mailto:${SUPPORT_EMAIL}?subject=Gavel%20report`}>{SUPPORT_EMAIL}</a>
      </p>
    </>
  )
}

function Waiting({ hostUnconfirmed, upNext }: { hostUnconfirmed: boolean; upNext: string | null }) {
  return (
    <div className="gv-waiting">
      <p className="gv-waiting-title">Nothing on the block yet.</p>
      <p className="gv-waiting-body">
        {hostUnconfirmed
          ? 'Zoom has not confirmed you as the host or a co-host. Close Gavel and open it again from Apps.'
          : 'The host starts each lot. Bidding opens here the moment they do.'}
      </p>
      {upNext !== null && !hostUnconfirmed && (
        <p className="gv-waiting-body">
          Up first: <b>{upNext}</b>
        </p>
      )}
    </div>
  )
}

// Ticking clock as state, so render stays pure: the interval samples the
// server-synced time and the deadline ratio, and components just read them.
type Clock = { nowMs: number; wallMs: number; ratio: number }

function useRoundClock(auction: AuctionSessionHook, endsAt: string | null, roundNo: number): Clock {
  // auction is a new object on every render; its clock function is stable, and
  // depending on the whole object re-based the progress bar to full on every
  // push, so it never visibly drained.
  const { now } = auction
  const [clock, setClock] = useState<Clock>(() => ({ nowMs: 0, wallMs: 0, ratio: 0 }))
  const maxRemaining = useRef(0)

  useEffect(() => {
    maxRemaining.current = 0
    const endsAtMs = endsAt ? new Date(endsAt).getTime() : null

    function sample() {
      const nowMs = now()
      const remaining = endsAtMs === null ? 0 : Math.max(0, endsAtMs - nowMs)
      if (remaining > maxRemaining.current) maxRemaining.current = remaining
      const ratio = maxRemaining.current > 0 ? remaining / maxRemaining.current : 0
      setClock({ nowMs, wallMs: Date.now(), ratio })
    }

    sample()
    const id = setInterval(sample, 250)
    return () => clearInterval(id)
  }, [now, endsAt, roundNo])

  return clock
}

// The lot, drawn as a price tag: item, the price, who holds it, and the
// clock along the tear line.
// The host's photo of the lot. If it cannot be loaded the lot simply has none.
function LotPhoto({ id, name, className = 'gv-photo' }: { id: string; name: string; className?: string }) {
  const [failed, setFailed] = useState(false)
  if (failed) return null
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img className={className} src={photoUrl(id)} alt={`Photo of ${name}`} onError={() => setFailed(true)} />
  )
}

export function LotTag({ state, auction }: { state: SessionState; auction: AuctionSessionHook }) {
  const { session } = state
  const isOpen = session.status === 'open'
  const sold = session.status === 'closed' && session.leader !== null && session.reserveMet
  const youLead = auction.selfKey !== null && session.leader?.bidderKey === auction.selfKey

  let line: ReactNode
  let tone = ''
  if (session.leader === null) {
    line = isOpen ? 'No bids yet. The opening bid is yours to take.' : 'Not sold. Nobody bid.'
  } else if (isOpen) {
    tone = youLead ? 'good' : ''
    line = youLead ? (
      <b>You&apos;re winning</b>
    ) : (
      <>
        <b>{displayName(session.leader.name)}</b> is winning
      </>
    )
  } else if (sold) {
    tone = youLead ? 'good' : 'done'
    line = (
      <>
        <b>{youLead ? 'You won it' : `${displayName(session.leader.name)} won it`}</b>
        {session.boughtNow ? ' with Buy Now' : ''}
      </>
    )
  } else {
    line = 'Not sold. The reserve was not met.'
  }

  return (
    <div className="gv-tagwrap">
      <svg className="gv-string" viewBox="0 0 74 50" fill="none" aria-hidden="true">
        <path
          d="M17 46C10 26 26 6 46 10c15 3 15 22 2 24-9 1-13-10-4-14"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
        />
      </svg>
      <div className="gv-tagshadow">
      <div className={isOpen ? 'gv-tag' : 'gv-tag gv-tag--closed'}>
        <span className="gv-hole" aria-hidden="true" />
        <div className="gv-lotline">
          <span>Lot {session.roundNo}</span>
          {session.reservePrice !== null &&
            !sold &&
            (session.reserveMet ? (
              <span className="gv-chip gv-chip--met">Reserve met</span>
            ) : (
              <span className="gv-chip">Reserve {formatUsd(session.reservePrice)}</span>
            ))}
        </div>
        {session.photoId && <LotPhoto id={session.photoId} name={session.itemName} />}
        <h2 className="gv-item">{session.itemName}</h2>
        <p className="gv-price">
          <sup>$</sup>
          <RollingNumber text={session.currentBid.toLocaleString('en-US')} />
        </p>
        <p className={tone ? `gv-who gv-who--${tone}` : 'gv-who'}>{line}</p>
        {isOpen && <TagClock state={state} auction={auction} />}
      </div>
      </div>
      {sold && <span className="gv-stamp">Sold</span>}
    </div>
  )
}

function TagClock({ state, auction }: { state: SessionState; auction: AuctionSessionHook }) {
  const { session } = state
  const { nowMs, wallMs, ratio } = useRoundClock(auction, session.endsAt, session.roundNo)
  const endsAtMs = session.endsAt ? new Date(session.endsAt).getTime() : nowMs
  const remainingMs = nowMs === 0 ? 0 : Math.max(0, endsAtMs - nowMs)
  const remainingSec = Math.ceil(remainingMs / 1000)
  const low = nowMs !== 0 && remainingSec <= session.extendWindowSeconds
  const extended = auction.extendedAt !== null && wallMs - auction.extendedAt < EXTENSION_TOAST_MS

  // The server closes the round; ask it as soon as the clock runs out.
  const zeroFired = useRef(false)
  useEffect(() => {
    if (nowMs === 0) return
    if (remainingMs > 0) {
      zeroFired.current = false
      return
    }
    if (!zeroFired.current) {
      zeroFired.current = true
      void auction.refresh()
    }
  }, [remainingMs, nowMs, auction])

  // A double beep when the clock enters its last stretch, then a tick for
  // each of the final seconds. Nothing sounds for the second the panel
  // opens on, or when an extension pushes the clock back up.
  const lastSec = useRef<number | null>(null)
  useEffect(() => {
    if (nowMs === 0) return
    const before = lastSec.current
    lastSec.current = remainingSec
    if (before === null || remainingSec >= before || remainingSec <= 0) return
    if (remainingSec <= TICK_FROM_SEC) playCue('tick')
    else if (before > session.extendWindowSeconds && remainingSec <= session.extendWindowSeconds) playCue('low')
  }, [remainingSec, nowMs, session.extendWindowSeconds])

  return (
    <div className={low ? 'gv-clock gv-clock--low' : 'gv-clock'} aria-label={`${remainingSec} seconds left`}>
      <span className="gv-clock-time">{nowMs === 0 ? '' : clockText(remainingSec)}</span>
      <span className="gv-clock-bar" aria-hidden="true">
        <i style={{ transform: `scaleX(${ratio})` }} />
      </span>
      <span className="gv-clock-note">{extended ? 'Time added' : 'left'}</span>
    </div>
  )
}

// One entry per bidder, best bid first. Everyone sees the ranking; an amount
// shows only where the server (or this browser's own bid) supplied one. The
// leader's row is a card; everyone else carries a rank badge. It is one list
// so a row can glide from one place to another when the order changes.
export function Bidders({ state, selfKey }: { state: SessionState; selfKey: string | null }) {
  const { leaderboard, session } = state
  const closed = session.status === 'closed'
  const bidCount = leaderboard.reduce((sum, entry) => sum + entry.bids, 0)
  const anyHidden = leaderboard.some((entry) => entry.amount === null)
  const listRef = useRef<HTMLOListElement>(null)
  useFlip(listRef, leaderboard.map((entry) => entry.bidderKey).join(','))

  return (
    <div className="gv-bidders">
      <div className="gv-sect">
        <h3>Bidders</h3>
        <span>
          {bidCount} {bidCount === 1 ? 'bid' : 'bids'}
        </span>
      </div>
      {leaderboard.length === 0 ? (
        <p className="gv-empty">Nobody has bid yet.</p>
      ) : (
        <>
          <ol className="gv-rows" ref={listRef}>
            {leaderboard.map((entry) => (
              <BidderRow
                key={entry.bidderKey}
                entry={entry}
                selfKey={selfKey}
                closed={closed}
                sold={closed && session.reserveMet}
                leading={session.currentBid}
              />
            ))}
          </ol>
          {anyHidden && <p className="gv-legend">Only you and the host can see your amount.</p>}
        </>
      )}
    </div>
  )
}

function bidsText(count: number) {
  return `${count} ${count === 1 ? 'bid' : 'bids'}`
}

function BidderRow({
  entry,
  selfKey,
  closed,
  sold,
  leading,
}: {
  entry: LeaderEntry
  selfKey: string | null
  closed: boolean
  sold: boolean
  leading: number
}) {
  const { name, suffix, self } = nameParts(entry.name, entry.bidderKey, selfKey)
  const lead = entry.rank === 1
  const behind = !lead && self && entry.amount !== null && !closed ? leading - entry.amount : null
  const guest = !entry.verified && !self && name !== 'Guest'

  const detail = [
    lead ? (closed ? (sold ? 'Winner' : 'Highest bid') : 'Leading') : null,
    behind !== null && behind > 0 ? `${formatUsd(behind)} behind` : null,
    bidsText(entry.bids),
    guest ? 'Guest' : null,
  ]
    .filter(Boolean)
    .join(' · ')

  const classes = ['gv-row']
  if (lead) classes.push('gv-row--lead')
  if (self) classes.push('gv-row--self')

  return (
    <li className={classes.join(' ')} data-key={entry.bidderKey}>
      <span className={self ? 'gv-avatar gv-avatar--self' : `gv-avatar gv-avatar--${tintFor(entry.bidderKey)}`} aria-hidden="true">
        {name.charAt(0).toUpperCase()}
        {!lead && <i>{entry.rank}</i>}
      </span>
      <span className="gv-name">
        <strong>
          {name}
          {suffix && <small>{suffix}</small>}
        </strong>
        <span>{detail}</span>
      </span>
      {entry.amount !== null ? (
        <span className="gv-amount">
          <RollingNumber text={formatUsd(entry.amount)} />
        </span>
      ) : (
        <span className="gv-lock" role="img" aria-label="Amount hidden">
          <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true">
            <rect x="3" y="7" width="10" height="7" rx="2" fill="currentColor" />
            <path d="M5.2 7V5a2.8 2.8 0 0 1 5.6 0v2" fill="none" stroke="currentColor" strokeWidth="1.6" />
          </svg>
        </span>
      )}
    </li>
  )
}

export function BidDock({ state, auction }: { state: SessionState; auction: AuctionSessionHook }) {
  const { session } = state
  // A bid at or above the Buy Now price buys the lot, so ordinary bids stop
  // one short of it and the Buy Now control is the only way to that price.
  const buyNow = session.buyNowPrice
  const bidCeiling = buyNow === null ? MAX_BID : buyNow - 1
  const minBid = session.leader === null ? session.currentBid : session.currentBid + 1
  const stepBid = session.leader === null ? session.currentBid : session.currentBid + BID_STEP
  const suggested = Math.max(minBid, Math.min(stepBid, bidCeiling))
  const canBid = minBid <= bidCeiling

  // What the person has dialled in above the suggestion; cleared whenever
  // the price moves past it.
  const [dialled, setDialled] = useState<number | null>(null)
  const amount = dialled !== null && dialled >= minBid && dialled <= bidCeiling ? dialled : suggested
  const [typing, setTyping] = useState(false)
  const [typed, setTyped] = useState('')
  const [placing, setPlacing] = useState(false)
  const [message, setMessage] = useState('')
  const [confirmingBuy, setConfirmingBuy] = useState(false)
  const armedAt = useRef(0)

  // The max bid: the most this bidder will pay. The server bids for them.
  const youLead = auction.selfKey !== null && session.leader?.bidderKey === auction.selfKey
  const maxBid = auction.maxBid
  const maxFloor = Math.max(1, youLead ? session.currentBid : minBid)
  const [settingMax, setSettingMax] = useState(false)
  const [maxTyped, setMaxTyped] = useState('')
  const [savingMax, setSavingMax] = useState(false)
  const maxValue = parseDollars(maxTyped)
  const maxValid = maxValue !== null && maxValue >= maxFloor && maxValue <= bidCeiling
  const maxPassed = maxBid !== null && !youLead && session.currentBid >= maxBid

  async function saveMax(value: number | null) {
    if (savingMax) return
    setSavingMax(true)
    setMessage('')
    try {
      const result = await auction.setMaxBid(value)
      if (result.ok) {
        setSettingMax(false)
        setMaxTyped('')
      } else {
        setMessage(
          result.reason === 'too_low'
            ? `Your max has to be at least ${formatUsd(result.minAmount ?? maxFloor)}.`
            : result.reason === 'over_buy_now'
              ? `Your max has to stay under the Buy Now price. The most you can set is ${formatUsd(result.maxAllowed ?? bidCeiling)}.`
              : result.reason === 'host_cannot_bid'
                ? 'Hosts and co-hosts do not bid in their own auction.'
                : result.reason === 'expired' || result.reason === 'not_open'
                  ? 'The round closed before your max was set.'
                  : result.reason === 'rate_limited'
                    ? 'Too many changes at once. Try again in a moment.'
                    : 'Your max was not saved. Try again.',
        )
      }
    } catch {
      setMessage('Your max did not reach the auction. Check your connection and try again.')
    } finally {
      setSavingMax(false)
    }
  }

  useEffect(() => {
    if (!confirmingBuy) return
    const id = setTimeout(() => setConfirmingBuy(false), BUY_NOW_CONFIRM_MS)
    return () => clearTimeout(id)
  }, [confirmingBuy])

  async function bid(value: number) {
    if (placing) return
    setPlacing(true)
    setMessage('')
    try {
      const result = await auction.placeBid(value)
      if (result.accepted) {
        setDialled(null)
        setTyping(false)
        setTyped('')
        // The bid landed and was answered at once, usually by a max bid.
        const after = result.state.session
        if (after.status === 'open' && auction.selfKey !== null && after.leader?.bidderKey !== auction.selfKey) {
          setMessage(`You were outbid straight away. The price is now ${formatUsd(after.currentBid)}.`)
        }
      } else {
        setMessage(
          result.reason === 'too_low'
            ? `Someone got there first. The lowest bid is now ${formatUsd(result.minAmount ?? suggested)}.`
            : result.reason === 'host_cannot_bid'
              ? 'Hosts and co-hosts do not bid in their own auction.'
              : result.reason === 'expired' || result.reason === 'not_open'
                ? 'The round closed before your bid arrived.'
                : result.reason === 'rate_limited'
                  ? 'Too many bids at once. Try again in a moment.'
                  : 'That bid was not accepted. Try again.',
        )
      }
    } catch {
      setMessage('Your bid did not reach the auction. Check your connection and try again.')
    } finally {
      setPlacing(false)
    }
  }

  const typedValue = parseDollars(typed)
  const typedValid = typedValue !== null && typedValue >= minBid && typedValue <= bidCeiling
  // Why Bid is greyed out, when a number has been typed.
  const typedProblem =
    typed.trim() === ''
      ? ''
      : hasCents(typed)
        ? 'Whole dollars only, such as 250.'
        : typedValue === null
          ? 'Type a whole number of dollars, such as 250.'
          : typedValue < minBid
            ? `The lowest bid is now ${formatUsd(minBid)}.`
            : typedValue > bidCeiling
              ? `The most you can bid is ${formatUsd(bidCeiling)}.`
              : ''
  const maxProblem =
    maxTyped.trim() === ''
      ? ''
      : hasCents(maxTyped)
        ? 'Whole dollars only, such as 400.'
        : maxValue === null
          ? 'Type a whole number of dollars, such as 400.'
          : maxValue < maxFloor
            ? `Your max has to be at least ${formatUsd(maxFloor)}.`
            : maxValue > bidCeiling
              ? `Your max has to stay under ${formatUsd(bidCeiling + 1)}.`
              : ''

  return (
    <div className="gv-dock">
      {canBid ? (
        typing ? (
          <form
            className="gv-type"
            onSubmit={(event) => {
              event.preventDefault()
              if (typedValid && typedValue !== null) void bid(typedValue)
            }}
          >
            <label className="gv-type-field">
              <span>$</span>
              <input
                inputMode="numeric"
                autoFocus
                value={typed}
                onChange={(event) => setTyped(event.target.value)}
                placeholder={minBid.toLocaleString('en-US')}
                aria-label="Your bid in dollars"
              />
            </label>
            <button className="gv-bid" type="submit" disabled={!typedValid || placing}>
              {placing ? (
                'Placing…'
              ) : typedValid && typedValue !== null ? (
                <>
                  Bid <b>{formatUsd(typedValue)}</b>
                </>
              ) : (
                'Bid'
              )}
            </button>
          </form>
        ) : (
          <div className="gv-bidrow">
            <button
              className="gv-step"
              type="button"
              aria-label={`Lower my bid by ${formatUsd(BID_STEP)}`}
              disabled={placing || amount - BID_STEP < minBid}
              onClick={() => setDialled(amount - BID_STEP)}
            >
              −
            </button>
            <button className="gv-bid" type="button" disabled={placing} onClick={() => void bid(amount)}>
              {placing ? (
                'Placing…'
              ) : (
                <>
                  Bid{' '}
                  <b>
                    <RollingNumber text={formatUsd(amount)} />
                  </b>
                </>
              )}
            </button>
            <button
              className="gv-step"
              type="button"
              aria-label={`Raise my bid by ${formatUsd(BID_STEP)}`}
              disabled={placing || amount + BID_STEP > bidCeiling}
              onClick={() => setDialled(amount + BID_STEP)}
            >
              +
            </button>
          </div>
        )
      ) : (
        <p className="gv-dock-note">The next bid reaches the Buy Now price.</p>
      )}

      {typing && typedProblem && (
        <p className="gv-message gv-message--calm" role="status">
          {typedProblem}
        </p>
      )}

      {settingMax && (
        <form
          className="gv-max-form"
          onSubmit={(event) => {
            event.preventDefault()
            if (maxValid && maxValue !== null) void saveMax(maxValue)
          }}
        >
          <p>
            What is the most you would pay? Gavel bids for you, {formatUsd(BID_STEP)} at a time, and only as far as it
            takes to stay ahead.
          </p>
          <div className="gv-type">
            <label className="gv-type-field">
              <span>$</span>
              <input
                inputMode="numeric"
                autoFocus
                value={maxTyped}
                onChange={(event) => setMaxTyped(event.target.value)}
                placeholder={maxFloor.toLocaleString('en-US')}
                aria-label="Your max bid in dollars"
              />
            </label>
            <button className="gv-bid" type="submit" disabled={!maxValid || savingMax}>
              {savingMax ? 'Saving…' : 'Set max'}
            </button>
          </div>
          {maxProblem && (
            <p className="gv-message gv-message--calm" role="status">
              {maxProblem}
            </p>
          )}
        </form>
      )}

      {maxBid !== null && !settingMax && (
        <p className={maxPassed ? 'gv-max gv-max--passed' : 'gv-max'}>
          {maxPassed ? (
            <>
              The bidding passed your max of <b>{formatUsd(maxBid)}</b>.
            </>
          ) : (
            <>
              Your max is <b>{formatUsd(maxBid)}</b>. Gavel is bidding for you.
            </>
          )}
        </p>
      )}

      <div className="gv-dock-links">
        {canBid && (
          <button className="gv-link" type="button" onClick={() => setTyping((on) => !on)}>
            {typing ? 'Use the quick bid' : 'Enter an amount'}
          </button>
        )}
        {(canBid || settingMax) && (
          <button className="gv-link" type="button" onClick={() => setSettingMax((on) => !on)}>
            {settingMax ? 'Cancel' : maxBid === null ? 'Set a max bid' : maxPassed ? 'Raise my max' : 'Change my max'}
          </button>
        )}
        {maxBid !== null && !settingMax && (
          <button className="gv-link" type="button" disabled={savingMax} onClick={() => void saveMax(null)}>
            Remove my max
          </button>
        )}
        {buyNow !== null && (
          <button
            className={confirmingBuy ? 'gv-buy gv-buy--confirm' : 'gv-buy'}
            type="button"
            disabled={placing}
            onClick={() => {
              if (!confirmingBuy) {
                armedAt.current = Date.now()
                setConfirmingBuy(true)
                return
              }
              if (Date.now() - armedAt.current < BUY_NOW_ARM_MS) return
              setConfirmingBuy(false)
              void bid(buyNow)
            }}
          >
            {confirmingBuy ? `Tap again to buy for ${formatUsd(buyNow)}` : `Buy it now for ${formatUsd(buyNow)}`}
          </button>
        )}
      </div>

      {message && (
        <p className="gv-message" role="status">
          {message}
        </p>
      )}
    </div>
  )
}

function EndRound({ auction, upNext }: { auction: AuctionSessionHook; upNext: string | null }) {
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  async function stop() {
    if (busy) return
    setBusy(true)
    setMessage('')
    try {
      const result = await auction.stopRound()
      if (!result.ok) setMessage(result.error === 'internal error' || !result.error ? 'Could not end the round. Try again.' : result.error)
    } catch {
      setMessage('That did not reach the auction. Check your connection and try again.')
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="gv-end">
      <button className="gv-link" type="button" disabled={busy} onClick={() => void stop()}>
        {busy ? 'Ending…' : 'End this round now'}
      </button>
      {upNext !== null && (
        <p className="gv-end-next">
          Up next: <b>{upNext}</b>
        </p>
      )}
      {message && (
        <p className="gv-message" role="alert">
          {message}
        </p>
      )}
    </div>
  )
}

// A money field inside the setup sentence: digits only, sized to its text.
function Slot({
  value,
  onChange,
  placeholder,
  label,
  money,
  optional,
}: {
  value: string
  onChange: (next: string) => void
  placeholder: string
  label: string
  money?: boolean
  optional?: boolean
}) {
  const empty = value.trim() === ''
  // Money is kept as bare digits and shown with thousands separators.
  const display = money && !empty ? Number(value).toLocaleString('en-US') : value
  const shown = display || placeholder
  const classes = ['gv-slot']
  if (money) classes.push('gv-slot--money')
  if (optional && empty) classes.push('gv-slot--empty')
  return (
    <label className={classes.join(' ')}>
      {money && !empty && <span aria-hidden="true">$</span>}
      <input
        value={display}
        onChange={(event) => onChange(money ? event.target.value.replace(/[^0-9]/g, '') : event.target.value)}
        placeholder={placeholder}
        inputMode={money ? 'numeric' : 'text'}
        maxLength={money ? 7 : 120}
        size={Math.max(shown.length, money ? 2 : 6)}
        aria-label={label}
      />
    </label>
  )
}

function lengthLabel(seconds: number) {
  return ROUND_LENGTHS.find((option) => option.seconds === seconds)?.label ?? `${seconds} sec`
}

function hostRefusal(status: number) {
  if (status === 401) return 'Zoom has not confirmed who you are. Close Gavel and open it again from Apps.'
  if (status === 403) return 'Only the meeting host can do that.'
  if (status === 429) return 'Too many requests. Try again in a moment.'
  return null
}

// The host's side of the table between rounds: the lots lined up, and the
// form that starts one now or adds it to the line.
function HostDesk({
  state,
  auction,
  sessionKey,
}: {
  state: SessionState
  auction: AuctionSessionHook
  sessionKey: string
}) {
  const { session } = state
  const [queue, setQueue] = useState<QueueItem[]>([])
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    let active = true
    let retry: ReturnType<typeof setTimeout> | undefined
    fetchQueue(sessionKey)
      .then((next) => {
        if (active && next) setQueue(next)
      })
      .catch(() => {
        // Without the list the host has no way to start the next lot.
        if (active && attempt < QUEUE_READ_RETRIES) retry = setTimeout(() => setAttempt((n) => n + 1), 1500)
      })
    return () => {
      active = false
      clearTimeout(retry)
    }
  }, [sessionKey, session.queuedCount, session.upNext, attempt])

  // One queue request at a time, so the list always shows the latest answer.
  async function run(request: () => ReturnType<typeof queueAdd>, fallback: string) {
    if (busy) return 'Still working on the last change. Try again in a moment.'
    setBusy(true)
    setMessage('')
    try {
      const result = await request()
      if (result.state) auction.absorb(result.state)
      if (result.ok) {
        setQueue(result.queue)
        return null
      }
      return (
        hostRefusal(result.status) ??
        (result.reason === 'queue_full'
          ? 'The queue is full. Start or remove a lot first.'
          : result.reason === 'round_open'
            ? 'A round is already running.'
            : result.reason === 'queue_empty'
              ? 'There is nothing left in the queue.'
              : fallback)
      )
    } catch {
      return fallback
    } finally {
      setBusy(false)
    }
  }

  async function startNext() {
    if (busy) return
    const error = await run(() => queueStartNext(sessionKey), 'Could not start the next lot. Try again.')
    if (error) setMessage(error)
  }

  async function remove(id: number) {
    if (busy) return
    const error = await run(() => queueRemove(sessionKey, id), 'Could not remove that lot. Try again.')
    if (error) setMessage(error)
  }

  return (
    <>
      {queue.length > 0 && (
        <div className="gv-queue">
          <div className="gv-sect">
            <h3>Up next</h3>
            <span>
              {queue.length} {queue.length === 1 ? 'lot' : 'lots'} lined up
            </span>
          </div>
          <ol className="gv-queue-list">
            {queue.map((lot, index) => (
              <li key={lot.id}>
                <span className="gv-queue-no" aria-hidden="true">
                  {index + 1}
                </span>
                {lot.photoId && <LotPhoto id={lot.photoId} name={lot.itemName} className="gv-thumb" />}
                <span className="gv-name">
                  <strong>{lot.itemName}</strong>
                  <span>
                    {[
                      `Starts at ${formatUsd(lot.openingBid)}`,
                      lot.reservePrice !== null ? `Reserve ${formatUsd(lot.reservePrice)}` : null,
                      lot.buyNowPrice !== null ? `Buy Now ${formatUsd(lot.buyNowPrice)}` : null,
                      lengthLabel(lot.seconds),
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </span>
                </span>
                <button
                  className="gv-queue-remove"
                  type="button"
                  disabled={busy}
                  aria-label={`Remove ${lot.itemName} from the queue`}
                  onClick={() => void remove(lot.id)}
                >
                  Remove
                </button>
              </li>
            ))}
          </ol>
          <button className="gv-start" type="button" disabled={busy} onClick={() => void startNext()}>
            {busy ? 'Working…' : `Start ${queue[0].itemName}`}
          </button>
          {message && (
            <p className="gv-message" role="alert">
              {message}
            </p>
          )}
        </div>
      )}
      <HostSetup
        sessionKey={sessionKey}
        state={state}
        auction={auction}
        queued={queue.length}
        queueBusy={busy}
        onQueue={(lot) => run(() => queueAdd(sessionKey, lot), 'Could not add the lot. Try again.')}
      />
    </>
  )
}

// The host sets a lot up the way they would say it out loud.
function HostSetup({
  sessionKey,
  state,
  auction,
  queued,
  queueBusy,
  onQueue,
}: {
  sessionKey: string
  state: SessionState
  auction: AuctionSessionHook
  queued: number
  queueBusy: boolean
  /** Adds the lot to the queue; resolves to an error message, or null. */
  onQueue: (lot: QueueLot) => Promise<string | null>
}) {
  const { session } = state
  const first = session.roundNo === 0
  const [itemName, setItemName] = useState('')
  const [opening, setOpening] = useState('')
  const [reserve, setReserve] = useState('')
  const [buyNow, setBuyNow] = useState('')
  const [seconds, setSeconds] = useState(60)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [photoId, setPhotoId] = useState<string | null>(null)
  const [photoBusy, setPhotoBusy] = useState(false)
  const [photoError, setPhotoError] = useState('')
  const photoInput = useRef<HTMLInputElement>(null)

  // Shrinks the picked picture in the browser, then sends it.
  async function pickPhoto(file: File | undefined) {
    if (!file) return
    setPhotoBusy(true)
    setPhotoError('')
    try {
      const small = await shrinkPhoto(file)
      if (!small) {
        setPhotoError('That file could not be used as a photo. Try a JPEG or PNG.')
        return
      }
      const result = await uploadPhoto(sessionKey, small)
      if (result.ok) setPhotoId(result.id)
      else setPhotoError(result.error)
    } catch {
      setPhotoError('The photo did not reach the auction. Check your connection and try again.')
    } finally {
      setPhotoBusy(false)
      if (photoInput.current) photoInput.current.value = ''
    }
  }

  const openingValue = Number.parseInt(opening, 10)
  const reserveValue = reserve === '' ? null : Number.parseInt(reserve, 10)
  const buyNowValue = buyNow === '' ? null : Number.parseInt(buyNow, 10)
  const openingOk = Number.isInteger(openingValue) && openingValue >= 0 && openingValue <= MAX_BID
  const reserveOk = reserveValue === null || (Number.isInteger(reserveValue) && reserveValue <= MAX_BID)
  const buyNowOk =
    buyNowValue === null ||
    (Number.isInteger(buyNowValue) &&
      openingOk &&
      buyNowValue > openingValue &&
      buyNowValue <= MAX_BID &&
      (reserveValue === null || buyNowValue >= reserveValue))
  const ready = itemName.trim().length > 0 && openingOk && reserveOk && buyNowOk

  let hint = ''
  if (!buyNowOk) hint = 'Buy Now has to be above the starting bid, and not below the reserve.'

  async function start() {
    if (!ready || busy) return
    setBusy(true)
    setMessage('')
    try {
      const result = await auction.startRound({
        itemName: itemName.trim(),
        openingBid: openingValue,
        reservePrice: reserveValue,
        buyNowPrice: buyNowValue,
        seconds,
        photoId,
      })
      if (result.ok) {
        setPhotoId(null)
      } else {
        setMessage(
          result.reason === 'round_open'
            ? 'A round is already running.'
            : result.status === 401
              ? 'Zoom has not confirmed who you are. Close Gavel and open it again from Apps.'
              : result.status === 403
                ? 'Only the meeting host can start a lot.'
                : result.error && result.error !== 'internal error'
                  ? result.error
                  : 'Could not start the lot. Try again.',
        )
      }
    } catch {
      setMessage('That did not reach the auction. Check your connection and try again.')
    } finally {
      setBusy(false)
    }
  }

  async function addToQueue() {
    if (!ready || busy || queueBusy) return
    setBusy(true)
    setMessage('')
    const error = await onQueue({
      itemName: itemName.trim(),
      openingBid: openingValue,
      reservePrice: reserveValue,
      buyNowPrice: buyNowValue,
      seconds,
      photoId,
    })
    if (error) {
      setMessage(error)
    } else {
      // Ready for the next one; the round length usually stays the same.
      setPhotoId(null)
      setItemName('')
      setOpening('')
      setReserve('')
      setBuyNow('')
    }
    setBusy(false)
  }

  return (
    <form
      className="gv-setup"
      onSubmit={(event) => {
        event.preventDefault()
        // Return does what the heading says: with lots lined up, it adds.
        void (queued > 0 ? addToQueue() : start())
      }}
    >
      <p className="gv-setup-kicker">
        {queued > 0 ? 'Add another lot' : first ? 'Your first lot' : `Lot ${session.roundNo + 1}`}
      </p>
      {/* Each field travels with its punctuation, so a comma never starts a line. */}
      <p className="gv-sentence">
        Sell <Slot value={itemName} onChange={setItemName} placeholder="an item" label="Item name" /> starting at{' '}
        <span className="gv-keep">
          <Slot value={opening} onChange={setOpening} placeholder="$0" label="Starting bid in dollars" money />,
        </span>{' '}
        reserve{' '}
        <span className="gv-keep">
          <Slot value={reserve} onChange={setReserve} placeholder="None" label="Reserve price in dollars, optional" money optional />,
        </span>{' '}
        Buy Now{' '}
        <span className="gv-keep">
          <Slot value={buyNow} onChange={setBuyNow} placeholder="None" label="Buy Now price in dollars, optional" money optional />.
        </span>
      </p>
      {state.viewer.verified && (
      <div className="gv-photo-pick">
        <input
          ref={photoInput}
          type="file"
          accept="image/*"
          hidden
          onChange={(event) => void pickPhoto(event.target.files?.[0])}
        />
        {photoId ? (
          <>
            <LotPhoto id={photoId} name={itemName.trim() || 'this lot'} className="gv-thumb gv-thumb--lg" />
            <span className="gv-photo-text">
              <strong>Photo added</strong>
              <span>Bidders and the winner will see it.</span>
            </span>
            <button className="gv-queue-remove" type="button" onClick={() => setPhotoId(null)}>
              Remove
            </button>
          </>
        ) : (
          <button className="gv-photo-add" type="button" disabled={photoBusy} onClick={() => photoInput.current?.click()}>
            <span className="gv-photo-icon" aria-hidden="true">
              <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                <path d="M4 8h3l1.5-2h7L17 8h3v11H4z" />
                <circle cx="12" cy="13" r="3.5" />
              </svg>
            </span>
            <span className="gv-photo-text">
              <strong>{photoBusy ? 'Adding the photo…' : 'Add a photo'}</strong>
              <span>Optional. Bidders and the winner see it.</span>
            </span>
          </button>
        )}
      </div>
      )}
      {photoError && (
        <p className="gv-message" role="alert">
          {photoError}
        </p>
      )}
      <div className="gv-lengths" role="radiogroup" aria-label="Round length">
        {ROUND_LENGTHS.map((option) => (
          <button
            key={option.seconds}
            type="button"
            role="radio"
            aria-checked={seconds === option.seconds}
            className={seconds === option.seconds ? 'gv-length gv-length--on' : 'gv-length'}
            onClick={() => setSeconds(option.seconds)}
          >
            {option.label}
          </button>
        ))}
      </div>
      {hint && <p className="gv-message">{hint}</p>}
      <div className="gv-setup-actions">
        <button
          className="gv-start gv-start--quiet"
          type={queued > 0 ? 'submit' : 'button'}
          disabled={!ready || busy || queueBusy}
          onClick={queued > 0 ? undefined : () => void addToQueue()}
        >
          Add to queue
        </button>
        <button
          className="gv-start"
          type={queued > 0 ? 'button' : 'submit'}
          disabled={!ready || busy}
          onClick={queued > 0 ? () => void start() : undefined}
        >
          {busy ? 'Working…' : queued > 0 ? 'Start this now' : 'Start bidding'}
        </button>
      </div>
      {message && (
        <p className="gv-message" role="alert">
          {message}
        </p>
      )}
    </form>
  )
}

// Where winners should send payment, in the host's own words. Gavel never
// takes money: this only tells the winner what the host asked for.
function PaySetup({ sessionKey, practice }: { sessionKey: string; practice: boolean }) {
  const [saved, setSaved] = useState<string | null | undefined>(undefined)
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')

  useEffect(() => {
    let active = true
    fetchPaymentNote(sessionKey)
      .then((note) => {
        if (!active || note === undefined) return
        setSaved(note)
        setDraft(note ?? '')
      })
      .catch(() => {
        // Transient; the host can still type and save.
      })
    return () => {
      active = false
    }
  }, [sessionKey])

  async function save(next: string | null) {
    if (busy) return
    setBusy(true)
    setMessage('')
    try {
      const result = await savePaymentNote(sessionKey, next)
      if (result.ok) {
        setSaved(result.note)
        setDraft(result.note ?? '')
        setMessage(result.note ? 'Saved. Winners see this after a lot sells.' : 'Removed.')
      } else {
        setMessage(result.error)
      }
    } catch {
      setMessage('Could not save that. Check your connection and try again.')
    } finally {
      setBusy(false)
    }
  }

  const trimmed = draft.trim()
  const changed = trimmed !== (saved ?? '')
  return (
    <form
      className="gv-pay-setup"
      onSubmit={(event) => {
        event.preventDefault()
        if (changed) void save(trimmed === '' ? null : trimmed)
      }}
    >
      <p className="gv-pay-title">
        How winners pay
        <span>
          {practice
            ? 'This is a practice room: anyone with its link can read and change this. Do not enter real payment details.'
            : 'Only winners see this. Gavel never takes the money, so never put in a card or bank number.'}
        </span>
      </p>
      <div className="gv-pay-row">
        <input
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          maxLength={PAYMENT_NOTE_MAX}
          placeholder="For example: Venmo @yourname"
          aria-label="How winners should pay you"
        />
        <button className="gv-pill" type="submit" disabled={busy || !changed}>
          {busy ? 'Saving…' : 'Save'}
        </button>
      </div>
      {message && (
        <p className="gv-message gv-message--calm" role="status">
          {message}
        </p>
      )}
    </form>
  )
}

// What a winner owes and where to send it. Shown only to the person who won
// the lot that just sold; nobody else is told anything.
function PayCard({
  state,
  auction,
  sessionKey,
  bidderName,
  inZoom,
}: {
  state: SessionState
  auction: AuctionSessionHook
  sessionKey: string
  bidderName: string
  inZoom: boolean
}) {
  const { session } = state
  const sold = session.status === 'closed' && session.leader !== null && session.reserveMet
  const youWon = sold && auction.selfKey !== null && session.leader?.bidderKey === auction.selfKey
  const [mine, setMine] = useState<MyPayment | null>(null)
  const [copied, setCopied] = useState<'yes' | 'no' | 'link' | 'linkno' | null>(null)
  const needsNote = mine !== null && mine.wins.length > 0 && !mine.note
  // Until the host has ticked everything off, keep the card current.
  const awaitingPaid = mine !== null && mine.wins.some((win) => !win.paid)

  // Ask on opening the panel (a winner who reloads still sees what they owe),
  // each time they win another lot, and, while the host has not yet said how to
  // pay, whenever the panel comes back into view or every 15 seconds.
  const load = useCallback(() => {
    return fetchMyPayment(sessionKey, bidderName)
      .then((next) => (next ? setMine(next) : undefined))
      .catch(() => {
        // Transient; the next ask will catch up.
      })
  }, [sessionKey, bidderName])

  useEffect(() => {
    void load()
  }, [load, youWon, session.roundNo])

  useEffect(() => {
    if (!needsNote && !awaitingPaid) return
    const id = setInterval(() => {
      if (document.visibilityState === 'visible') void load()
    }, needsNote ? 15_000 : 30_000)
    const onVisible = () => {
      if (document.visibilityState === 'visible') void load()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      clearInterval(id)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [needsNote, awaitingPaid, load])

  if (!mine || mine.wins.length === 0) return null
  const owed = mine.wins.reduce((sum, win) => sum + win.finalBid, 0)
  const allPaid = mine.wins.every((win) => win.paid)

  // Inside Zoom a link to another site may not open, so the winner copies
  // their private page address and opens it in a browser. A practice room has
  // no host, so its payment line never becomes a button.
  const payLink = inZoom || session.sandbox ? null : payLinkFrom(mine.note)
  const pageUrl = mine.pageToken ? `${window.location.origin}/p/${mine.pageToken}` : null

  async function copyPage() {
    if (!pageUrl) return
    const ok = await copyText(pageUrl)
    setCopied(ok ? 'link' : 'linkno')
    if (ok) setTimeout(() => setCopied(null), 2000)
  }

  async function copy() {
    if (!mine?.note) return
    const ok = await copyText(mine.note)
    setCopied(ok ? 'yes' : 'no')
    if (ok) setTimeout(() => setCopied(null), 2000)
  }

  return (
    <div className="gv-paycard">
      <p className="gv-paycard-title">
        {mine.wins.length === 1 ? (youWon ? 'You won it' : 'You won a lot') : `You have won ${mine.wins.length} lots`}
        <span>
          {mine.wins.length === 1
            ? `${mine.wins[0].itemName} for ${formatUsd(mine.wins[0].finalBid)}`
            : `${formatUsd(owed)} in all`}
        </span>
      </p>
      {mine.wins.length > 1 && (
        <ul className="gv-paycard-wins">
          {mine.wins.map((win) => (
            <li key={win.roundNo}>
              <span>
                {win.itemName}
                {win.paid ? ' (paid)' : ''}
              </span>
              <span>{formatUsd(win.finalBid)}</span>
            </li>
          ))}
        </ul>
      )}
      {allPaid ? (
        <p className="gv-paycard-label">The host has marked this as paid.</p>
      ) : mine.note ? (
        <>
          <p className="gv-paycard-label">Pay the host here</p>
          <div className="gv-paycard-note">
            <span>{mine.note}</span>
            <button className="gv-pill" type="button" onClick={() => void copy()}>
              {copied === 'yes' ? 'Copied' : 'Copy'}
            </button>
          </div>
          {copied === 'no' && <p className="gv-paycard-fine">Copying is blocked here. Select the text above to copy it.</p>}
          {payLink && (
            <a className="gv-paycard-go" href={payLink.url} target="_blank" rel="noopener noreferrer nofollow">
              Pay with {payLink.service}
            </a>
          )}
          <p className="gv-paycard-fine">Gavel does not take payment. Check it is the person you expect before you send anything.</p>
        </>
      ) : (
        <p className="gv-paycard-fine">The host will tell you how to pay.</p>
      )}
      {pageUrl && (
        <>
          <p className="gv-paycard-label">Keep this link to pay later</p>
          <div className="gv-paycard-note gv-paycard-keep">
            <span>{pageUrl}</span>
            <button className="gv-pill" type="button" onClick={() => void copyPage()}>
              {copied === 'link' ? 'Copied' : 'Copy'}
            </button>
          </div>
          {copied === 'linkno' && <p className="gv-paycard-fine">Copying is blocked here. Select the address above to copy it.</p>}
          <p className="gv-paycard-fine">Only you have this address. It works in any browser until the auction is cleared away.</p>
        </>
      )}
    </div>
  )
}

function Invite({ sessionKey, onInviteMeeting }: { sessionKey: string; onInviteMeeting?: () => Promise<void> }) {
  const [copied, setCopied] = useState(false)
  const [showLink, setShowLink] = useState(false)
  const [inviting, setInviting] = useState('')
  const shareUrl =
    typeof window === 'undefined'
      ? ''
      : `${window.location.origin}/zoom-test?session=${encodeURIComponent(sessionKey)}`

  async function copy() {
    if (await copyText(shareUrl)) {
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } else {
      // The Zoom client blocks the clipboard: show the link to select by hand.
      setShowLink(true)
    }
  }

  async function inviteMeeting() {
    if (!onInviteMeeting) return
    setInviting('Opening Gavel for everyone…')
    try {
      await onInviteMeeting()
      setInviting('Everyone in the meeting has been invited.')
    } catch {
      setInviting('Could not invite the meeting. Share the link instead.')
    }
  }

  return (
    <div className="gv-invite">
      <div className="gv-invite-row">
        <p>
          Bring people in
          <span>Anyone with the link can bid from a browser.</span>
        </p>
        <button className="gv-pill" type="button" onClick={() => void copy()}>
          {copied ? 'Copied' : 'Copy link'}
        </button>
      </div>
      {showLink && (
        <input
          className="gv-invite-link"
          type="text"
          readOnly
          value={shareUrl}
          aria-label="Join link. Select it and copy."
          onFocus={(event) => event.currentTarget.select()}
          onClick={(event) => event.currentTarget.select()}
        />
      )}
      {onInviteMeeting && (
        <div className="gv-invite-row">
          <p>
            Open it for the meeting
            <span>Everyone here gets a prompt to join.</span>
          </p>
          <button className="gv-pill" type="button" onClick={() => void inviteMeeting()}>
            Invite all
          </button>
        </div>
      )}
      {inviting && (
        <p className="gv-message" role="status">
          {inviting}
        </p>
      )}
    </div>
  )
}

const FIFTHS = ['first fifth', 'second fifth', 'middle fifth', 'fourth fifth', 'last fifth']

// The one fifth with the most, or null when nothing stands out (no data, or a tie).
function busiest(counts: number[]) {
  const total = counts.reduce((sum, n) => sum + n, 0)
  if (total === 0) return null
  const peak = Math.max(...counts)
  return counts.filter((n) => n === peak).length === 1 ? counts.indexOf(peak) : null
}

// A row of five bars, one per fifth of a lot's running time.
function Fifths({ counts, label }: { counts: number[]; label: string }) {
  const peak = Math.max(1, ...counts)
  return (
    <div className="gv-fifths" role="img" aria-label={`${label}: ${counts.map((n, i) => `${FIFTHS[i]} ${n}`).join(', ')}`}>
      {counts.map((n, i) => (
        <div key={i} className="gv-fifth">
          <span className="gv-fifth-n">{n}</span>
          <i style={{ height: `${Math.max(4, Math.round((n / peak) * 56))}px` }} />
        </div>
      ))}
      <p className="gv-fifths-axis" aria-hidden="true">
        <span>Start of the lot</span>
        <span>Close</span>
      </p>
    </div>
  )
}

// The host's numbers for the night, from finished lots: what was raised, how
// many different people bid, and where in a lot bidders drop out. Counts only.
function Insights({ state, sessionKey }: { state: SessionState; sessionKey: string }) {
  const { session } = state
  const [data, setData] = useState<Analytics | null>(null)

  useEffect(() => {
    let active = true
    fetchAnalytics(sessionKey)
      .then((next) => {
        if (active) setData(next)
      })
      .catch(() => {
        // Transient; the next round change asks again.
      })
    return () => {
      active = false
    }
  }, [sessionKey, session.status, session.roundNo])

  if (!data || data.rounds === 0) return null
  const uplift = data.openingTotal > 0 ? Math.round(((data.raised - data.openingTotal) / data.openingTotal) * 100) : 0
  const mostBids = busiest(data.bidsByFifth)
  const dropTotal = data.dropOffByFifth.reduce((sum, n) => sum + n, 0)
  const mostDrops = busiest(data.dropOffByFifth)

  return (
    <div className="gv-insights">
      <div className="gv-sect">
        <h3>The night in numbers</h3>
        <span>
          {data.rounds} {data.rounds === 1 ? 'lot' : 'lots'} finished
        </span>
      </div>
      <div className="gv-tiles-row">
        <p>
          <b>{formatUsd(data.raised)}</b>
          <span>raised</span>
        </p>
        <p>
          <b>
            {data.sold} of {data.rounds}
          </b>
          <span>sold</span>
        </p>
        <p>
          <b>{data.uniqueBidders}</b>
          <span>{data.uniqueBidders === 1 ? 'bidder' : 'bidders'}</span>
        </p>
        <p>
          <b>{data.bids}</b>
          <span>bids</span>
        </p>
      </div>
      <ul className="gv-insights-lines">
        {data.biddersPerRound > 0 && (
          <li>
            On average {data.biddersPerRound} {data.biddersPerRound === 1 ? 'person' : 'people'} bid on each lot.
          </li>
        )}
        {data.repeatBidders > 0 && (
          <li>
            {data.repeatBidders} {data.repeatBidders === 1 ? 'person bid' : 'people bid'} on more than one lot.
          </li>
        )}
        {data.autoBids > 0 && (
          <li>
            {data.autoBids} {data.autoBids === 1 ? 'bid was' : 'bids were'} placed by max bids.
          </li>
        )}
        {uplift > 0 && <li>Lots that sold went for {uplift}% above their starting bids.</li>}
      </ul>

      {data.timedRounds > 0 ? (
        <>
          <h4>When bids come in</h4>
          <Fifths counts={data.bidsByFifth} label="Bids by fifth of the lot" />
          <p className="gv-insights-note">
            {mostBids !== null
              ? `Most bids came in the ${FIFTHS[mostBids]} of a lot.`
              : 'No part of a lot stands out yet: bids came in at different points.'}
          </p>

          <h4>When people dropped out</h4>
          {dropTotal > 0 ? (
            <>
              <Fifths counts={data.dropOffByFifth} label="Last bid of people who did not win, by fifth of the lot" />
              <p className="gv-insights-note">
                {mostDrops !== null
                  ? `Most people who did not win made their last bid in the ${FIFTHS[mostDrops]} of the lot.`
                  : 'No single point stands out yet: people dropped out at different times.'}
              </p>
            </>
          ) : (
            <p className="gv-insights-note">Nobody dropped out yet: everyone who bid won their lot.</p>
          )}
          {data.timedRounds < data.rounds && (
            <p className="gv-insights-note">
              Timing covers {data.timedRounds} of {data.rounds} lots; earlier ones were started before it was recorded.
            </p>
          )}
        </>
      ) : (
        <p className="gv-insights-note">Timing appears once a lot has finished.</p>
      )}
    </div>
  )
}

// Finished lots as a receipt, with a CSV for collecting payment outside the
// app. The server refuses this to non-hosts on meeting sessions, in which
// case nothing renders.
function Receipt({ state, sessionKey }: { state: SessionState; sessionKey: string }) {
  const { session } = state
  const [rounds, setRounds] = useState<RoundRecord[] | null>(null)
  const [csvCopied, setCsvCopied] = useState(false)
  const [csvText, setCsvText] = useState<string | null>(null)
  const [payError, setPayError] = useState('')

  useEffect(() => {
    let active = true
    fetchResults(sessionKey)
      .then((next) => {
        if (active) setRounds(next)
      })
      .catch(() => {
        // Transient; the next round change refetches.
      })
    return () => {
      active = false
    }
  }, [sessionKey, session.status, session.roundNo])

  // The host's own tally of who has paid. The tick shows at once and is put
  // back if the server did not take it.
  async function togglePaid(round: RoundRecord) {
    const next = !round.paid
    setPayError('')
    const apply = (paid: boolean) =>
      setRounds((current) => current && current.map((r) => (r.roundNo === round.roundNo ? { ...r, paid } : r)))
    apply(next)
    try {
      const result = await markPaid(sessionKey, round.roundNo, next)
      if (!result.ok) {
        apply(!next)
        setPayError(result.error)
      }
    } catch {
      apply(!next)
      setPayError('Could not save that. Check your connection and try again.')
    }
  }

  async function copyCsv() {
    try {
      const res = await fetch(resultsUrl(sessionKey, 'csv'), { cache: 'no-store' })
      if (!res.ok) return
      const text = await res.text()
      if (await copyText(text)) {
        setCsvCopied(true)
        setTimeout(() => setCsvCopied(false), 2000)
      } else {
        // Neither the download nor the clipboard works here: show it to select by hand.
        setCsvText(text)
      }
    } catch {
      // The download link is still there.
    }
  }

  if (!rounds || rounds.length === 0) return null
  const sold = rounds.filter((round) => round.outcome === 'sold')
  const total = sold.reduce((sum, round) => sum + round.finalBid, 0)
  const toCollect = sold.filter((round) => !round.paid).reduce((sum, round) => sum + round.finalBid, 0)

  return (
    <div className="gv-receipt-wrap">
      <div className="gv-receipt">
        <h3>So far</h3>
        <ol>
          {rounds.map((round) => (
            <li key={round.roundNo}>
              {round.outcome === 'sold' ? (
                <button
                  className="gv-tick"
                  type="button"
                  role="checkbox"
                  aria-checked={round.paid}
                  aria-label={`${round.itemName}: ${round.paid ? 'paid' : 'not paid yet'}`}
                  onClick={() => void togglePaid(round)}
                >
                  {round.paid && (
                    <svg width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="m4 10.5 4 4 8-9" />
                    </svg>
                  )}
                </button>
              ) : (
                <span className="gv-tick-gap" aria-hidden="true" />
              )}
              <span className="gv-receipt-main">
                {round.itemName}
                <em>
                  {round.outcome === 'sold' && round.winner
                    ? `${displayName(round.winner.name)}${round.boughtNow ? ', Buy Now' : ''}`
                    : outcomeLabel(round)}
                </em>
              </span>
              <span>{round.outcome === 'sold' ? formatUsd(round.finalBid) : ''}</span>
            </li>
          ))}
        </ol>
        <p className="gv-receipt-total">
          <span>Raised</span>
          <span>{formatUsd(total)}</span>
        </p>
        {sold.length > 0 && (
          <p className="gv-receipt-collect">
            {toCollect === 0 ? 'All paid' : `${formatUsd(toCollect)} of ${formatUsd(total)} still to collect`}
          </p>
        )}
      </div>
      {payError && <p className="gv-paycard-fine">{payError}</p>}
      <div className="gv-receipt-foot">
        <span className="gv-receipt-actions">
          <a href={resultsUrl(sessionKey, 'csv')} download="gavel-results.csv">
            Download CSV
          </a>
          <button className="gv-link" type="button" onClick={() => void copyCsv()}>
            {csvCopied ? 'Copied' : 'Copy as text'}
          </button>
        </span>
        <span>
          {sold.length} of {rounds.length} sold
        </span>
      </div>
      {csvText !== null && (
        <textarea
          className="gv-csv-text"
          readOnly
          value={csvText}
          aria-label="Results as comma separated text. Select it and copy."
          onFocus={(event) => event.currentTarget.select()}
          onClick={(event) => event.currentTarget.select()}
        />
      )}
    </div>
  )
}
