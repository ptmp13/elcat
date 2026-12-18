import React, { useCallback, useEffect, useMemo, useState } from 'react'
import {
  EuiButton,
  EuiButtonIcon,
  EuiCallOut,
  EuiAccordion,
  EuiBadge,
  EuiCodeBlock,
  EuiDescriptionList,
  EuiFlexGroup,
  EuiFlexItem,
  EuiInMemoryTable,
  EuiPageTemplate,
  EuiPanel,
  EuiSelect,
  EuiSpacer,
  EuiSuperDatePicker,
  EuiText,
  EuiTitle
} from '@elastic/eui'

const DEFAULT_REFRESH_INTERVAL_MS = 10000

const DATA_STREAM = 'elk-clusters-slowlogs'
const DATA_STREAM_PATH = `_data_stream/${encodeURIComponent(DATA_STREAM)}`
const SEARCH_PATH = `${encodeURIComponent(DATA_STREAM)}/_search`

const DEFAULT_START = 'now-24h'
const DEFAULT_END = 'now'

const LIMIT_OPTIONS = [100, 500, 1000, 5000].map((n) => ({ value: n, text: `Last ${n}` }))

// Columns of the table: [field of the index, column title]
const COLUMNS = [
  ['elasticsearch.node.name', 'Node'],
  ['elasticsearch.slowlog.message', 'Message'],
  ['elasticsearch.slowlog.took', 'Took'],
  ['elasticsearch.slowlog.total_hits', 'Total hits'],
  ['elasticsearch.slowlog.total_shards', 'Total shards'],
  ['user.name', 'User']
]

// _source can be stored with dotted keys or as nested objects: both are turned into dotted keys
function flatten(obj, prefix = '', out = {}) {
  Object.entries(obj || {}).forEach(([k, v]) => {
    const key = prefix ? `${prefix}.${k}` : k
    if (v && typeof v === 'object' && !Array.isArray(v)) flatten(v, key, out)
    else out[key] = v
  })
  return out
}

const text = (v) => (v === undefined || v === null ? '' : Array.isArray(v) ? v.join(', ') : String(v))

function buildRows(res) {
  const hits = (res && res.hits && res.hits.hits) || []
  return hits.map((hit) => {
    const doc = flatten(hit._source)
    const row = { id: `${hit._index}/${hit._id}`, doc }
    COLUMNS.forEach(([field]) => {
      row[field] = text(doc[field])
    })
    return row
  })
}

// all fields of the document, sorted by name, as pretty-printed JSON
function docJson(doc) {
  const sorted = {}
  Object.keys(doc)
    .sort()
    .forEach((k) => {
      sorted[k] = doc[k]
    })
  return JSON.stringify(sorted, null, 2)
}

const SOURCE_FIELD = 'elasticsearch.slowlog.source'

// groups of the expanded view: [title, test of the field name]
const GROUPS = [
  ['Slow log', (k) => k.startsWith('elasticsearch.slowlog.') && k !== SOURCE_FIELD],
  ['Cluster & node', (k) => k.startsWith('elasticsearch.')],
  ['User', (k) => k.startsWith('user.') || k.startsWith('auth.')],
  ['Log & process', (k) => /^(log|process|service|event|fileset|ecs|host|agent)\./.test(k)]
]

const LEVEL_COLORS = { ERROR: 'danger', WARN: 'warning', INFO: 'primary', DEBUG: 'default', TRACE: 'hollow' }

function formatValue(v) {
  if (v === undefined || v === null || v === '') return '—'
  if (typeof v === 'object') return JSON.stringify(v)
  return String(v)
}

function formatTime(v) {
  const d = new Date(v)
  return Number.isNaN(d.getTime()) ? formatValue(v) : `${d.toLocaleString()} (${d.toISOString()})`
}

function tryParse(s) {
  try {
    return { ok: true, value: JSON.parse(s) }
  } catch (e) {
    return { ok: false }
  }
}

// formats JSON-like text by characters (works for truncated or invalid JSON as well)
function indentJson(s) {
  let out = ''
  let depth = 0
  let inString = false
  const nl = () => `\n${'  '.repeat(Math.max(depth, 0))}`
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (inString) {
      out += c
      if (c === '\\' && i + 1 < s.length) out += s[++i]
      else if (c === '"') inString = false
      continue
    }
    if (c === '"') {
      inString = true
      out += c
    } else if (c === '{' || c === '[') {
      const close = c === '{' ? '}' : ']'
      if (s[i + 1] === close) {
        out += c + close
        i++
      } else {
        depth++
        out += c + nl()
      }
    } else if (c === '}' || c === ']') {
      depth--
      out += nl() + c
    } else if (c === ',') {
      out += c + nl()
    } else if (c === ':') {
      out += ': '
    } else if (!/\s/.test(c)) {
      out += c
    }
  }
  return out
}

// the slow log source is a JSON string (sometimes escaped twice, sometimes truncated):
// show it pretty-printed whenever possible
function prettySource(v) {
  if (v === undefined || v === null || v === '') return null
  if (typeof v !== 'string') return JSON.stringify(v, null, 2)
  let text = v.trim()
  for (let i = 0; i < 3; i++) {
    const r = tryParse(text)
    if (r.ok && typeof r.value === 'object' && r.value !== null) return JSON.stringify(r.value, null, 2)
    if (r.ok && typeof r.value === 'string') {
      text = r.value.trim() // the JSON was stored as a JSON string: unwrap it
      continue
    }
    if (text.includes('\\"')) {
      text = text.replace(/\\"/g, '"').replace(/\\\\/g, '\\') // quotes escaped as text
      continue
    }
    break
  }
  const r = tryParse(text)
  if (r.ok && typeof r.value === 'object' && r.value !== null) return JSON.stringify(r.value, null, 2)
  return /^[{[]/.test(text) ? indentJson(text) : text
}

function SlowlogDetails({ id, doc }) {
  const keys = Object.keys(doc).sort()
  const used = new Set(['@timestamp', SOURCE_FIELD])
  const sections = GROUPS.map(([title, test]) => {
    const items = keys
      .filter((k) => !used.has(k) && test(k))
      .map((k) => {
        used.add(k)
        return { title: k, description: formatValue(doc[k]) }
      })
    return { title, items }
  })
  const other = keys.filter((k) => !used.has(k)).map((k) => ({ title: k, description: formatValue(doc[k]) }))
  sections.push({ title: 'Other', items: other })

  const level = doc['log.level']
  const source = prettySource(doc[SOURCE_FIELD])

  return (
    <div style={{ width: '100%', padding: '8px 0' }}>
      <EuiFlexGroup alignItems="center" gutterSize="m" wrap responsive={false}>
        {level && (
          <EuiFlexItem grow={false}>
            <EuiBadge color={LEVEL_COLORS[String(level).toUpperCase()] || 'default'}>{String(level)}</EuiBadge>
          </EuiFlexItem>
        )}
        <EuiFlexItem grow={false}>
          <EuiText size="s">
            <strong>{doc['elasticsearch.slowlog.message'] || 'Slow log entry'}</strong>
          </EuiText>
        </EuiFlexItem>
        {doc['elasticsearch.slowlog.took'] && (
          <EuiFlexItem grow={false}>
            <EuiBadge color="accent" iconType="clock">
              {doc['elasticsearch.slowlog.took']}
            </EuiBadge>
          </EuiFlexItem>
        )}
        {doc['elasticsearch.slowlog.total_hits'] && (
          <EuiFlexItem grow={false}>
            <EuiBadge color="hollow">{doc['elasticsearch.slowlog.total_hits']}</EuiBadge>
          </EuiFlexItem>
        )}
        <EuiFlexItem />
        {doc['@timestamp'] && (
          <EuiFlexItem grow={false}>
            <EuiText size="xs" color="subdued">
              {formatTime(doc['@timestamp'])}
            </EuiText>
          </EuiFlexItem>
        )}
      </EuiFlexGroup>

      {source && (
        <>
          <EuiSpacer size="m" />
          <EuiAccordion
            id={`source-${id.replace(/[^a-zA-Z0-9_-]/g, '_')}`}
            buttonContent="Query source"
            paddingSize="s"
          >
            <EuiCodeBlock language="json" fontSize="s" paddingSize="m" isCopyable overflowHeight={300}>
              {source}
            </EuiCodeBlock>
          </EuiAccordion>
        </>
      )}

      <EuiSpacer size="m" />
      <EuiFlexGroup gutterSize="m" wrap responsive={false}>
        {sections
          .filter((s) => s.items.length > 0)
          .map((s) => (
            <EuiFlexItem key={s.title} style={{ minWidth: 280 }}>
              <EuiPanel hasShadow={false} hasBorder paddingSize="m">
                <EuiTitle size="xxs">
                  <h4>{s.title}</h4>
                </EuiTitle>
                <EuiSpacer size="s" />
                <EuiDescriptionList
                  type="column"
                  compressed
                  listItems={s.items}
                  style={{ wordBreak: 'break-word' }}
                />
              </EuiPanel>
            </EuiFlexItem>
          ))}
      </EuiFlexGroup>

      <EuiSpacer size="m" />
      <EuiAccordion id={`raw-${id.replace(/[^a-zA-Z0-9_-]/g, '_')}`} buttonContent="Raw JSON (all fields)" paddingSize="s">
        <EuiCodeBlock language="json" fontSize="s" paddingSize="m" isCopyable overflowHeight={400}>
          {docJson(doc)}
        </EuiCodeBlock>
      </EuiAccordion>
    </div>
  )
}

const isNotFound = (e) => /^HTTP 404/.test((e && e.message) || '')

export default function Slowlog({ cluster }) {
  const [rows, setRows] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [missing, setMissing] = useState(false)
  const [isPaused, setIsPaused] = useState(true)
  const [refreshInterval, setRefreshInterval] = useState(DEFAULT_REFRESH_INTERVAL_MS)
  const [limit, setLimit] = useState(100)
  const [expanded, setExpanded] = useState({})
  const [start, setStart] = useState(DEFAULT_START)
  const [end, setEnd] = useState(DEFAULT_END)
  const [recentlyUsed, setRecentlyUsed] = useState([])

  const load = useCallback(async () => {
    setLoading(true)
    try {
      try {
        await window.elcat.get(cluster.name, DATA_STREAM_PATH)
      } catch (e) {
        if (isNotFound(e)) {
          setMissing(true)
          setRows([])
          setError(null)
          return
        }
        throw e
      }
      setMissing(false)
      const res = await window.elcat.post(cluster.name, SEARCH_PATH, {
        size: limit,
        // start / end are ISO dates or date math (now-15m, now/d, ...) understood by Elasticsearch
        query: { range: { '@timestamp': { gte: start, lte: end } } },
        sort: [{ '@timestamp': { order: 'desc', unmapped_type: 'date' } }],
        track_total_hits: false
      })
      setRows(buildRows(res))
      setError(null)
    } catch (e) {
      setError(e.message)
    } finally {
      setLoading(false)
    }
  }, [cluster.name, limit, start, end])

  const onTimeChange = ({ start: s, end: e }) => {
    setRecentlyUsed((prev) => [{ start: s, end: e }, ...prev.filter((r) => r.start !== s || r.end !== e)].slice(0, 5))
    setStart(s)
    setEnd(e)
  }

  const onRefreshChange = ({ isPaused: paused, refreshInterval: interval }) => {
    setIsPaused(paused)
    setRefreshInterval(interval)
  }

  useEffect(() => {
    load()
  }, [load])

  useEffect(() => {
    if (isPaused || !refreshInterval) return undefined
    const timer = setInterval(load, refreshInterval)
    return () => clearInterval(timer)
  }, [isPaused, refreshInterval, load])

  const toggle = (id) =>
    setExpanded((prev) => {
      const next = { ...prev }
      if (next[id]) delete next[id]
      else next[id] = true
      return next
    })

  const expandedMap = useMemo(() => {
    const map = {}
    rows.forEach((row) => {
      if (expanded[row.id]) {
        map[row.id] = <SlowlogDetails id={row.id} doc={row.doc} />
      }
    })
    return map
  }, [rows, expanded])

  const columns = [
    {
      width: '40px',
      isExpander: true,
      name: '',
      render: (row) => (
        <EuiButtonIcon
          onClick={() => toggle(row.id)}
          aria-label={expanded[row.id] ? 'Collapse' : 'Expand'}
          iconType={expanded[row.id] ? 'chevronSingleDown' : 'chevronSingleRight'}
        />
      )
    },
    ...COLUMNS.map(([field, name]) => ({
      field,
      name,
      sortable: true,
      truncateText: false
    }))
  ]

  return (
    <>
      <EuiPageTemplate.Header
        pageTitle="Slowlog"
        description={`POST ${SEARCH_PATH} · expand a row to see all fields · ${cluster.name} (${cluster.address})`}
        rightSideItems={[
          <EuiButton key="refresh" iconType="refresh" onClick={load} isLoading={loading}>
            Refresh
          </EuiButton>
        ]}
      />
      <EuiPageTemplate.Section>
        {error && (
          <>
            <EuiCallOut title="Request failed" color="danger" iconType="warning">
              <p>{error}</p>
            </EuiCallOut>
            <br />
          </>
        )}
        {missing ? (
          <EuiCallOut title={`Data stream ${DATA_STREAM} not found`} color="warning" iconType="warning">
            <p>
              GET {DATA_STREAM_PATH} returned 404. The slowlog page is available only when the data stream exists in
              the cluster.
            </p>
          </EuiCallOut>
        ) : (
          <>
            <EuiFlexGroup gutterSize="m" alignItems="center" wrap responsive={false}>
              <EuiFlexItem grow={false}>
                <EuiSelect
                  compressed
                  prepend="Show"
                  aria-label="Number of latest documents"
                  options={LIMIT_OPTIONS}
                  value={limit}
                  onChange={(e) => setLimit(Number(e.target.value))}
                />
              </EuiFlexItem>
              <EuiFlexItem grow={false}>
                <EuiText size="xs" color="subdued">
                  {rows.length} documents in the selected range, newest first
                </EuiText>
              </EuiFlexItem>
              <EuiFlexItem />
              <EuiFlexItem grow={false}>
                <EuiSuperDatePicker
                  start={start}
                  end={end}
                  onTimeChange={onTimeChange}
                  onRefresh={load}
                  isPaused={isPaused}
                  refreshInterval={refreshInterval}
                  onRefreshChange={onRefreshChange}
                  recentlyUsedRanges={recentlyUsed}
                  isLoading={loading}
                  updateButtonProps={{ fill: true }}
                />
              </EuiFlexItem>
            </EuiFlexGroup>
            <br />
            <EuiInMemoryTable
              tableCaption="Slow log"
              items={rows}
              itemId="id"
              columns={columns}
              itemIdToExpandedRowMap={expandedMap}
              search={{ box: { incremental: true, placeholder: 'Search slow log…' } }}
              sorting
              pagination={{ initialPageSize: 25, pageSizeOptions: [10, 25, 50, 100] }}
              loading={loading && rows.length === 0}
              message={loading ? 'Loading slow log…' : 'No slow log documents'}
            />
          </>
        )}
      </EuiPageTemplate.Section>
    </>
  )
}
