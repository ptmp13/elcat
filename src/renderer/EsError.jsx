import React from 'react'

const DECIDER = '(?:YES|NO|THROTTLE|NOT_PREFERRED)'
const DECIDERS_START = new RegExp(`,?\\s*reason:\\s*(?=\\[${DECIDER}\\()`)
const DECIDER_ITEM = new RegExp(`\\[(${DECIDER})\\(([\\s\\S]*?)\\)\\](?=\\[${DECIDER}\\(|\\s*$)`, 'g')

// "{name}{id}{host}{ip}{ip:port}{roles}" node descriptions -> "name"
const shortNodes = (text) => text.replace(/\{([^{}]*)\}(?:\{[^{}]*\})+/g, '$1')

// "HTTP 400 Bad Request: [move_allocation] can't move ..., reason: [YES(..)][NO(..)]"
// -> { status, summary, blockers: [{ decision, text }], passed }
export function parseEsError(message) {
  const text = String(message || '')
  const http = /^HTTP (\d{3})\s*([^:]*):\s*([\s\S]*)$/.exec(text)
  const status = http ? `${http[1]} ${http[2]}`.trim() : ''
  const reason = http ? http[3] : text
  const split = DECIDERS_START.exec(reason)
  const summary = shortNodes((split ? reason.slice(0, split.index) : reason).trim())
  const blockers = []
  let passed = 0
  if (split) {
    const tail = reason.slice(split.index + split[0].length)
    for (const m of tail.matchAll(DECIDER_ITEM)) {
      if (m[1] === 'YES') passed += 1
      else blockers.push({ decision: m[1], text: shortNodes(m[2]).trim() })
    }
  }
  return { status, summary, blockers, passed }
}

// Readable rendering of an error message returned by the cluster (use as toast text or in a callout).
export function EsError({ message }) {
  const { status, summary, blockers, passed } = parseEsError(message)
  return (
    <div style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
      {status && (
        <p>
          <strong>HTTP {status}</strong>
        </p>
      )}
      <p>{summary}</p>
      {blockers.length > 0 && (
        <>
          <p>
            <strong>Blocked by:</strong>
          </p>
          <ul style={{ margin: 0, paddingLeft: 18 }}>
            {blockers.map((b, i) => (
              <li key={i}>
                <code>{b.decision}</code> {b.text}
              </li>
            ))}
          </ul>
        </>
      )}
      {passed > 0 && blockers.length > 0 && (
        <p style={{ opacity: 0.7 }}>
          {passed} other allocation check{passed === 1 ? '' : 's'} passed.
        </p>
      )}
    </div>
  )
}
