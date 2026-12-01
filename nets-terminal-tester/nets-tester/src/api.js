// Every call to the bridge goes through here.
//
// No timeout is set on purpose: a payment holds the HTTP request open for
// as long as the customer takes to tap, and aborting the fetch would leave
// the terminal mid-transaction with the page thinking nothing happened -
// exactly the failure this tool exists to investigate.

async function call(path, body) {
  const started = performance.now()
  const res = await fetch(path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  })
  const text = await res.text()
  let data
  try {
    data = JSON.parse(text)
  } catch {
    throw new Error(`Bridge replied with non-JSON (HTTP ${res.status}): ${text.slice(0, 300)}`)
  }
  if (!res.ok && data.error) throw new Error(data.error)
  data.roundTripMs = Math.round(performance.now() - started)
  return data
}

export const api = {
  health:   ()                 => call('/api/health'),
  describe: ()                 => call('/api/describe'),
  logon:    ()                 => call('/api/logon', {}),
  reset:    ()                 => call('/api/reset', {}),
  payment:  (amount, reference, adv = {}) =>
              call('/api/payment', { amount, reference, paymode: 'NETS', ...adv }),
  qr:       (amount, reference, adv = {}) =>
              call('/api/qr', { amount, reference, ...adv })
}
