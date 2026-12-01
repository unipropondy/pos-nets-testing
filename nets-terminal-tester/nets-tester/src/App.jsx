import { useEffect, useRef, useState } from 'react'
import { api } from './api.js'

const OUTCOME_CLASS = {
  APPROVED: 'ok',
  DECLINED: 'warn',
  UNKNOWN: 'unknown',
  ERROR: 'bad'
}

function stamp() {
  return new Date().toLocaleTimeString('en-GB', { hour12: false })
}

export default function App() {
  const [bridge, setBridge] = useState(null)
  const [bridgeError, setBridgeError] = useState('')
  const [busy, setBusy] = useState('')
  const [result, setResult] = useState(null)
  const [log, setLog] = useState([])
  const [amount, setAmount] = useState('1.00')
  const [reference, setReference] = useState('')
  const [msgCode, setMsgCode] = useState('')
  const [txnType, setTxnType] = useState('')
  const logEnd = useRef(null)

  // Is the bridge up? Re-checked whenever it is not, so starting the exe
  // after the page is already open just works.
  useEffect(() => {
    let alive = true
    const ping = async () => {
      try {
        const h = await api.health()
        if (alive) { setBridge(h); setBridgeError('') }
      } catch (e) {
        if (alive) { setBridge(null); setBridgeError(e.message) }
      }
    }
    ping()
    const t = setInterval(() => { if (!bridge) ping() }, 3000)
    return () => { alive = false; clearInterval(t) }
  }, [bridge])

  useEffect(() => {
    logEnd.current?.scrollIntoView({ behavior: 'smooth' })
  }, [log])

  const addLog = entry => setLog(l => [...l, { at: stamp(), ...entry }].slice(-200))

  async function run(name, label, fn) {
    if (busy) return
    setBusy(name)
    setResult(null)
    addLog({ kind: 'sent', text: `${label} …` })
    try {
      const r = await fn()
      setResult(r)
      addLog({
        kind: r.outcome === 'APPROVED' ? 'ok' : r.outcome === 'ERROR' ? 'bad' : 'warn',
        text: `${label} → ${r.outcome || (r.ok ? 'OK' : 'FAILED')}${r.message ? ' — ' + r.message : ''}`,
        ms: r.elapsedMs ?? r.roundTripMs
      })
    } catch (e) {
      setResult({ outcome: 'ERROR', operation: name, message: e.message })
      addLog({ kind: 'bad', text: `${label} → ${e.message}` })
    } finally {
      setBusy('')
    }
  }

  const amt = () => {
    const n = Number(amount)
    return Number.isFinite(n) ? n : 0
  }

  // Only sent when filled in; blank means the bridge uses its own table.
  const adv = () => {
    const a = {}
    if (msgCode.trim()) a.messageCode = Number(msgCode)
    if (txnType.trim()) a.transactionType = txnType.trim()
    return a
  }

  const actions = [
    { id: 'logon',   label: 'Connect',    hint: 'Logon to the terminal',        go: () => api.logon() },
    { id: 'reset',   label: 'Reset',      hint: 'Reset the sequence number',    go: () => api.reset() },
    { id: 'payment', label: 'NETS',       hint: 'NETS debit for the amount',    go: () => api.payment(amt(), reference, adv()) },
    { id: 'qr',      label: 'NETS QR',    hint: 'QR payment for the amount',    go: () => api.qr(amt(), reference, adv()) }
  ]

  return (
    <div className="page">
      <header>
        <div>
          <h1>NETS terminal tester</h1>
          <p className="sub">ECR3 · drives the same DLL the kiosk uses</p>
        </div>
        <div className={`bridge ${bridge ? 'up' : 'down'}`}>
          {bridge ? (
            <>
              <strong>Bridge up</strong>
              <span>port {bridge.port} · {bridge.bits}-bit · ECR3 {bridge.ecr3}</span>
            </>
          ) : (
            <>
              <strong>Bridge not running</strong>
              <span>Start NetsEcrBridge.exe{bridgeError ? ` — ${bridgeError}` : ''}</span>
            </>
          )}
        </div>
      </header>

      <section className="inputs">
        <label>
          Amount
          <input
            value={amount}
            onChange={e => setAmount(e.target.value)}
            inputMode="decimal"
            placeholder="1.00"
          />
        </label>
        <label>
          Reference <span className="opt">optional, max 12</span>
          <input
            value={reference}
            onChange={e => setReference(e.target.value.slice(0, 12))}
            placeholder="auto"
          />
        </label>
      </section>

      <details className="advanced">
        <summary>Advanced — override the ECR message</summary>
        <p>
          NETS QR is the ordinary payment message with
          <code>TransactionType = NETSQr</code>; there is no separate QR
          message code. Leave both blank to use the built-in table
          (both NETS and NETS&nbsp;QR use message code&nbsp;2; the transaction
          type is what selects QR). Click
          “What does this SDK expose?” below for the real numbers.
        </p>
        <div className="advgrid">
          <label>
            Message code
            <input value={msgCode} onChange={e => setMsgCode(e.target.value)}
                   inputMode="numeric" placeholder="table" />
          </label>
          <label>
            Transaction type
            <input value={txnType} onChange={e => setTxnType(e.target.value)}
                   placeholder="NETSQR" />
          </label>
        </div>
      </details>

      <section className="actions">
        {actions.map(a => (
          <button
            key={a.id}
            className={`action ${busy === a.id ? 'running' : ''}`}
            disabled={!!busy || !bridge}
            onClick={() => run(a.id, a.label, a.go)}
          >
            <span className="label">{busy === a.id ? 'Waiting…' : a.label}</span>
            <span className="hint">{a.hint}</span>
          </button>
        ))}
      </section>

      {busy && (
        <p className="waiting">
          Waiting on the terminal. Do not start another test — the terminal
          handles one conversation at a time.
        </p>
      )}

      {result && <Result r={result} />}

      <section className="log">
        <h2>Activity</h2>
        <div className="lines">
          {log.length === 0 && <p className="empty">Nothing yet.</p>}
          {log.map((l, i) => (
            <div key={i} className={`line ${l.kind}`}>
              <span className="at">{l.at}</span>
              <span className="text">{l.text}</span>
              {l.ms != null && <span className="ms">{l.ms} ms</span>}
            </div>
          ))}
          <div ref={logEnd} />
        </div>
      </section>

      <footer>
        <button className="link" onClick={() => run('describe', 'Describe SDK', () => api.describe())}>
          What does this SDK expose?
        </button>
      </footer>
    </div>
  )
}

function Result({ r }) {
  const cls = OUTCOME_CLASS[r.outcome] || 'unknown'
  const rows = [
    ['Approval code', r.approvalCode],
    ['Host response', r.hostCode],
    ['RRN', r.rrn],
    ['STAN', r.stan],
    ['Batch', r.batch],
    ['TID', r.tid],
    ['MID', r.mid],
    ['Card', r.cardName],
    ['Merchant ref', r.merchantRef],
    ['Message code', r.messageCode ? String(r.messageCode) : ''],
    ['Txn type', r.transactionType]
  ].filter(([, v]) => v)

  return (
    <section className={`result ${cls}`}>
      <div className="headline">
        <span className="chip">{r.outcome}</span>
        <span className="op">{r.operation}</span>
        {r.elapsedMs != null && <span className="ms">{r.elapsedMs} ms</span>}
      </div>

      {r.message && <p className="msg">{r.message}</p>}

      {r.outcome === 'UNKNOWN' && (
        <p className="caution">
          No readable answer. This is not a decline — the terminal may have
          taken the money. Check the terminal slip before retrying.
        </p>
      )}

      {rows.length > 0 && (
        <dl>
          {rows.map(([k, v]) => (
            <div key={k}>
              <dt>{k}</dt>
              <dd>{v}</dd>
            </div>
          ))}
        </dl>
      )}

      {r.sentJson && <Json title="Sent" text={r.sentJson} />}
      {r.replyJson && <Json title="Reply" text={r.replyJson} />}
      {!r.sentJson && !r.replyJson && (
        <Json title="Raw" text={JSON.stringify(r, null, 2)} />
      )}
    </section>
  )
}

function Json({ title, text }) {
  let pretty = text
  try {
    pretty = JSON.stringify(JSON.parse(text), null, 2)
  } catch {
    /* not JSON, show as-is */
  }
  return (
    <details className="json">
      <summary>{title}</summary>
      <pre>{pretty}</pre>
    </details>
  )
}
