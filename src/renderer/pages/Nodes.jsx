import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  EuiButton,
  EuiButtonIcon,
  EuiCallOut,
  EuiCodeBlock,
  EuiConfirmModal,
  EuiFlexGrid,
  EuiFlexGroup,
  EuiFlexItem,
  EuiFlyout,
  EuiFlyoutBody,
  EuiFlyoutHeader,
  EuiInMemoryTable,
  EuiPageTemplate,
  EuiPanel,
  EuiSpacer,
  EuiStat,
  EuiSwitch,
  EuiText,
  EuiTitle,
  EuiToolTip
} from '@elastic/eui'
import { useColumnsPicker } from '../ColumnsPicker'
import AnimatedProgress from '../AnimatedProgress'

const REFRESH_INTERVAL_MS = 5000
const HISTORY_LIMIT = 60
const COLUMNS_KEY = 'elcat.nodes.columns'
const SETTINGS_PATH = '_cluster/settings'
const LOCK_SETTINGS = {
  transient: {
    'cluster.routing.allocation.enable': 'none',
    'cluster.routing.rebalance.enable': 'none'
  }
}
const UNLOCK_SETTINGS = {
  transient: {
    cluster: {
      routing: {
        'allocation.cluster_concurrent_rebalance': 10,
        'allocation.node_concurrent_recoveries': 10,
        'allocation.enable': 'all',
        'rebalance.enable': 'primaries'
      }
    },
    indices: {
      breaker: {
        'total.limit': '95%'
      }
    }
  }
}
const DISCOVERY_PATH =
  '_nodes/stats/discovery?pretty&filter_path=nodes.*.name,nodes.*.discovery.serialized_cluster_states,nodes.*.discovery.published_cluster_states'

const ROUTING_PATH =
  '_cluster/state/routing_table?filter_path=routing_table.indices.*.shards.*.node,routing_table.indices.*.shards.*.primary'


const shellQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`

// credentials are not available in the renderer, so the command has none; add -u / -H 'Authorization: ...' if needed
function buildCurl(cluster, body) {
  const base = cluster.address.replace(/\/+$/, '')
  const insecure = cluster.insecure && /^https:/i.test(base) ? ' -k' : ''
  return (
    `curl${insecure} -X PUT ${shellQuote(`${base}/${SETTINGS_PATH}`)}` +
    ` -H 'Content-Type: application/json' -d ${shellQuote(JSON.stringify(body, null, 2))}`
  )
}

function formatBytes(bytes) {
  if (bytes == null || Number.isNaN(bytes)) return '-'
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB']
  let value = Math.abs(bytes)
  let i = 0
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024
    i += 1
  }
  const text = i === 0 ? String(Math.round(value)) : value.toFixed(value >= 100 ? 0 : value >= 10 ? 1 : 2)
  return `${bytes < 0 ? '-' : ''}${text} ${units[i]}`
}

const formatNumber = (n) => (n == null ? '-' : n.toLocaleString())
const formatRate = (perMinute) =>
  perMinute == null ? '-' : `${perMinute >= 100 ? Math.round(perMinute) : perMinute.toFixed(1)}/min`
const formatBytesRate = (bytesPerMin) => (bytesPerMin == null ? '-' : `${formatBytes(bytesPerMin)}/min`)

// counters that are cumulative since node start; the rate is computed from consecutive samples
const COUNTERS = [
  'publishedFull',
  'publishedIncompatible',
  'publishedCompatible',
  'serFullCount',
  'serFullBytes',
  'serFullCompressed',
  'serDiffCount',
  'serDiffBytes',
  'serDiffCompressed'
]

// _nodes/stats/discovery -> rows, one per node
function flattenDiscovery(response, previous) {
  const rows = []
  Object.entries((response && response.nodes) || {}).forEach(([id, n]) => {
    const d = n.discovery || {}
    const pub = d.published_cluster_states || {}
    const ser = d.serialized_cluster_states || {}
    const full = ser.full_states || {}
    const diff = ser.diffs || {}
    const row = {
      id,
      node: n.name || id,
      publishedFull: pub.full_states,
      publishedIncompatible: pub.incompatible_diffs,
      publishedCompatible: pub.compatible_diffs,
      serFullCount: full.count,
      serFullBytes: full.uncompressed_size_in_bytes,
      serFullCompressed: full.compressed_size_in_bytes,
      serDiffCount: diff.count,
      serDiffBytes: diff.uncompressed_size_in_bytes,
      serDiffCompressed: diff.compressed_size_in_bytes
    }
    const prev = previous && previous.stats[id]
    const seconds = previous && previous.time ? (Date.now() - previous.time) / 1000 : 0
    // a counter that went down means the node was restarted, so there is no meaningful rate
    row.rates = {}
    COUNTERS.forEach((c) => {
      const cur = row[c]
      const old = prev && prev[c]
      row.rates[c] =
        prev && seconds > 0 && cur != null && old != null && cur >= old ? ((cur - old) / seconds) * 60 : null
    })
    row.publishedRate = sumRates(row.rates, ['publishedFull', 'publishedIncompatible', 'publishedCompatible'])
    row.serializedRate = sumRates(row.rates, ['serFullCount', 'serDiffCount'])
    rows.push(row)
  })
  return rows
}

// _cluster/state/routing_table -> { <nodeId>: { primaries, replicas, total } }; unassigned shards have no node and are skipped
function countShards(response) {
  const counts = {}
  const indices = (response && response.routing_table && response.routing_table.indices) || {}
  Object.values(indices).forEach((index) => {
    Object.values(index.shards || {}).forEach((copies) => {
      copies.forEach((s) => {
        if (!s.node) return
        const c = counts[s.node] || (counts[s.node] = { primaries: 0, replicas: 0, total: 0 })
        if (s.primary) c.primaries += 1
        else c.replicas += 1
        c.total += 1
      })
    })
  })
  return counts
}

function sumRates(rates, fields) {
  if (fields.every((f) => rates[f] == null)) return null
  return fields.reduce((acc, f) => acc + (rates[f] || 0), 0)
}

function BarChart({ title, rows, valueField, format, color }) {
  const sorted = [...rows].sort((a, b) => (b[valueField] || 0) - (a[valueField] || 0))
  const max = Math.max(1, ...sorted.map((r) => r[valueField] || 0))
  return (
    <EuiPanel hasShadow={false} hasBorder>
      <EuiTitle size="xxs">
        <h4>{title}</h4>
      </EuiTitle>
      <EuiSpacer size="s" />
      {sorted.length === 0 && <EuiText size="s" color="subdued">No data</EuiText>}
      {sorted.map((r) => {
        const value = r[valueField] || 0
        return (
          <div key={r.id} style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}>
            <div
              style={{ width: 160, flex: 'none', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
              title={r.node}
            >
              <EuiText size="xs">{r.node}</EuiText>
            </div>
            <EuiToolTip content={`${r.node}: ${format(value)}`} display="block" anchorProps={{ style: { flex: 1 } }}>
              <div>
                <AnimatedProgress value={value} max={max} size="m" color={color} aria-label={r.node} />
              </div>
            </EuiToolTip>
            <div style={{ width: 90, flex: 'none', textAlign: 'right' }}>
              <EuiText size="xs">{format(value)}</EuiText>
            </div>
          </div>
        )
      })}
    </EuiPanel>
  )
}

// One line chart per node (shared scale); `series` = [{ field, label, color }], history points = { nodes: { id: { field: rate } } }
function NodeSeries({ node, history, series, max, format, width, height, pad }) {
  const [hover, setHover] = useState(null) // { index, fx } fx = horizontal fraction of the chart under the mouse
  const x = (i) => pad + (history.length > 1 ? (i / (history.length - 1)) * (width - 2 * pad) : 0)
  const y = (v) => height - pad - (v / max) * (height - 2 * pad)
  const line = (field) => {
    let d = ''
    let gap = true
    history.forEach((p, i) => {
      const s = p.nodes[node.id]
      if (!s || s[field] == null) {
        gap = true
        return
      }
      d += `${gap ? 'M' : 'L'}${x(i).toFixed(1)},${y(s[field]).toFixed(1)} `
      gap = false
    })
    return d
  }
  const last = history.length ? history[history.length - 1].nodes[node.id] : null

  const onMove = (e) => {
    const rect = e.currentTarget.getBoundingClientRect()
    if (rect.width <= 0 || history.length === 0) return
    const fx = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width))
    const vx = fx * width
    const index = history.length > 1
      ? Math.min(history.length - 1, Math.max(0, Math.round(((vx - pad) / (width - 2 * pad)) * (history.length - 1))))
      : 0
    setHover({ index, fx: x(index) / width })
  }
  const hoverPoint = hover && history[hover.index]
  const hoverValues = hoverPoint && hoverPoint.nodes[node.id]

  return (
    <EuiPanel hasShadow={false} hasBorder paddingSize="s">
      <EuiFlexGroup alignItems="center" gutterSize="m" responsive={false}>
        <EuiFlexItem>
          <EuiText size="xs">
            <strong>{node.node}</strong>
          </EuiText>
        </EuiFlexItem>
        <EuiFlexItem grow={false}>
          <EuiText size="xs">
            {series.map((s) => (
              <span key={s.field}>
                <span style={{ color: s.color }}>■</span> {format(last ? last[s.field] : null)} &nbsp;
              </span>
            ))}
          </EuiText>
        </EuiFlexItem>
      </EuiFlexGroup>
      <div
        style={{ position: 'relative', height }}
        onMouseMove={onMove}
        onMouseLeave={() => setHover(null)}
      >
        <svg viewBox={`0 0 ${width} ${height}`} width="100%" height={height} preserveAspectRatio="none" role="img">
          <title>{`Rate of ${node.node}`}</title>
          <line x1={pad} x2={width - pad} y1={height - pad} y2={height - pad} stroke="rgba(128,128,128,0.4)" />
          {series.map((s) => (
            <path key={s.field} d={line(s.field)} fill="none" stroke={s.color} strokeWidth="2" vectorEffect="non-scaling-stroke" />
          ))}
          {hover && (
            <line
              x1={hover.fx * width}
              x2={hover.fx * width}
              y1={0}
              y2={height}
              stroke="rgba(128,128,128,0.6)"
              vectorEffect="non-scaling-stroke"
            />
          )}
        </svg>
        {hover &&
          hoverValues &&
          series.map(
            (s) =>
              hoverValues[s.field] != null && (
                <div
                  key={s.field}
                  style={{
                    position: 'absolute',
                    left: `${hover.fx * 100}%`,
                    top: y(hoverValues[s.field]),
                    width: 8,
                    height: 8,
                    marginLeft: -4,
                    marginTop: -4,
                    borderRadius: '50%',
                    background: s.color,
                    pointerEvents: 'none'
                  }}
                />
              )
          )}
        {hover && (
          <div
            style={{
              position: 'absolute',
              top: 0,
              ...(hover.fx > 0.55 ? { right: `${(1 - hover.fx) * 100}%`, marginRight: 8 } : { left: `${hover.fx * 100}%`, marginLeft: 8 }),
              padding: '4px 8px',
              borderRadius: 4,
              background: 'rgba(40,40,40,0.92)',
              color: '#fff',
              fontSize: 12,
              whiteSpace: 'nowrap',
              pointerEvents: 'none',
              zIndex: 1
            }}
          >
            <div style={{ opacity: 0.7 }}>
              {node.node}
              {hoverPoint && hoverPoint.time ? ` · ${new Date(hoverPoint.time).toLocaleTimeString()}` : ''}
            </div>
            {series.map((s) => (
              <div key={s.field}>
                <span style={{ color: s.color }}>■</span> {s.label}: {format(hoverValues ? hoverValues[s.field] : null)}
              </div>
            ))}
          </div>
        )}
      </div>
    </EuiPanel>
  )
}

function RateChart({ title, history, rows, series, format }) {
  const width = 400
  const height = 100
  const pad = 4
  const nodes = [...rows].sort((a, b) => a.node.localeCompare(b.node))
  const max = Math.max(
    1,
    ...history.flatMap((p) => Object.values(p.nodes).flatMap((s) => series.map((x) => s[x.field] || 0)))
  )

  return (
    <EuiPanel hasShadow={false} hasBorder>
      <EuiFlexGroup alignItems="center" gutterSize="m" responsive={false}>
        <EuiFlexItem>
          <EuiTitle size="xxs">
            <h4>{title}</h4>
          </EuiTitle>
        </EuiFlexItem>
        <EuiFlexItem grow={false}>
          <EuiText size="xs">
            {series.map((s) => (
              <span key={s.field}>
                <span style={{ color: s.color }}>■</span> {s.label} &nbsp;
              </span>
            ))}
            max {format(max)}
          </EuiText>
        </EuiFlexItem>
      </EuiFlexGroup>
      <EuiSpacer size="s" />
      {history.length < 2 ? (
        <EuiText size="s" color="subdued">
          The counters only grow from the node start. Enable auto refresh to collect samples and see their rate of change.
        </EuiText>
      ) : (
        <EuiFlexGrid columns={2} gutterSize="s">
          {nodes.map((n) => (
            <EuiFlexItem key={n.id}>
              <NodeSeries node={n} history={history} series={series} max={max} format={format} width={width} height={height} pad={pad} />
            </EuiFlexItem>
          ))}
        </EuiFlexGrid>
      )}
    </EuiPanel>
  )
}

const PUBLISHED_SERIES = [
  { field: 'publishedFull', label: 'full states', color: '#D36086' },
  { field: 'publishedCompatible', label: 'compatible diffs', color: '#54B399' },
  { field: 'publishedIncompatible', label: 'incompatible diffs', color: '#E7664C' }
]
const SERIALIZED_SERIES = [
  { field: 'serFullCount', label: 'full states', color: '#D36086' },
  { field: 'serDiffCount', label: 'diffs', color: '#6092C0' }
]
const SERIALIZED_BYTES_SERIES = [
  { field: 'serFullBytes', label: 'full states', color: '#D36086' },
  { field: 'serDiffBytes', label: 'diffs', color: '#6092C0' }
]

const columns = [
  { field: 'node', name: 'Node', sortable: true },
  { field: 'primaries', name: 'Primary shards', sortable: true, dataType: 'number', render: formatNumber },
  { field: 'replicas', name: 'Replica shards', sortable: true, dataType: 'number', render: formatNumber },
  { field: 'shards', name: 'Total shards', sortable: true, dataType: 'number', render: formatNumber },
  { field: 'publishedFull', name: 'Published full', sortable: true, dataType: 'number', render: formatNumber },
  { field: 'publishedCompatible', name: 'Published compatible diffs', sortable: true, dataType: 'number', render: formatNumber },
  { field: 'publishedIncompatible', name: 'Published incompatible diffs', sortable: true, dataType: 'number', render: formatNumber },
  { field: 'publishedRate', name: 'Published rate', sortable: true, dataType: 'number', render: formatRate },
  { field: 'serFullCount', name: 'Serialized full', sortable: true, dataType: 'number', render: formatNumber },
  { field: 'serFullBytes', name: 'Full size', sortable: true, dataType: 'number', render: formatBytes },
  { field: 'serFullCompressed', name: 'Full compressed', sortable: true, dataType: 'number', render: formatBytes },
  { field: 'serDiffCount', name: 'Serialized diffs', sortable: true, dataType: 'number', render: formatNumber },
  { field: 'serDiffBytes', name: 'Diffs size', sortable: true, dataType: 'number', render: formatBytes },
  { field: 'serDiffCompressed', name: 'Diffs compressed', sortable: true, dataType: 'number', render: formatBytes },
  { field: 'serializedRate', name: 'Serialized rate', sortable: true, dataType: 'number', render: formatRate }
]

const sum = (rows, field) => rows.reduce((acc, r) => acc + (r[field] || 0), 0)

function ReadmeFlyout({ onClose }) {
  return (
    <EuiFlyout onClose={onClose} size="m" aria-labelledby="nodes-readme-title">
      <EuiFlyoutHeader hasBorder>
        <EuiTitle size="m">
          <h2 id="nodes-readme-title">Nodes page - readme</h2>
        </EuiTitle>
      </EuiFlyoutHeader>
      <EuiFlyoutBody>
        <EuiText size="s">
          <p>
            The page shows <code>_nodes/stats/discovery</code>. All counters are cumulative since the node started, so
            they only grow (and drop to zero when a node restarts). Enable auto refresh to see their rate of change.
          </p>
          <h3>serialized_cluster_states</h3>
          <p>
            For the <code>serialized_cluster_states</code> object, each node reports the following cumulative counters:
          </p>
          <ul>
            <li>
              <strong>Cumulative Volume</strong> (<code>uncompressed_size_in_bytes</code> and{' '}
              <code>compressed_size_in_bytes</code>). Shows the total size in bytes of all full cluster states serialized
              by the node since startup, both before and after compression. These are cumulative totals over the node's
              uptime, not the current state size.
            </li>
            <li>
              <strong>Serialization Count</strong> (<code>count</code>). Tracks the total number of full cluster state
              serializations performed by the node.
            </li>
            <li>
              <strong>Differential Updates</strong> (<code>diff_...</code>). Separate counters (when present in your
              version) track the byte volume and count of partial updates (diffs) sent instead of full states during
              minor changes.
            </li>
          </ul>
          <h3>published_cluster_states</h3>
          <p>
            For the <code>published_cluster_states</code> object, each node reports three cumulative counters since
            startup:
          </p>
          <ul>
            <li>
              <strong>Full States</strong> (<code>full_states</code>). Tracks the number of complete cluster state
              copies sent or received by the node. Full states are transmitted when a new node joins, when the master
              changes, or when an incremental update cannot be applied.
            </li>
            <li>
              <strong>Compatible Diffs</strong> (<code>compatible_diffs</code>). Counts the incremental updates (diffs)
              sent during routine cluster changes. Sending only the delta significantly reduces network traffic and CPU
              overhead.
            </li>
            <li>
              <strong>Incompatible Diffs</strong> (<code>incompatible_diffs</code>). Records the number of diffs that the
              node could not apply on top of its current state version. A rising count indicates node lag or
              synchronization issues, forcing the master to send a full cluster state instead.
            </li>
          </ul>
        </EuiText>
      </EuiFlyoutBody>
    </EuiFlyout>
  )
}

export default function Nodes({ cluster, refreshRouting }) {
  const [rows, setRows] = useState([])
  const [history, setHistory] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [autoRefresh, setAutoRefresh] = useState(false)
  const [showReadme, setShowReadme] = useState(false)
  const [pendingAction, setPendingAction] = useState(null) // 'lock' | 'unlock'
  const [applying, setApplying] = useState(false)
  const [actionResult, setActionResult] = useState(null) // { color, title, text }
  const [copied, setCopied] = useState(null) // 'lock' | 'unlock'
  const previous = useRef(null)

  const copyCurl = async (action) => {
    try {
      await navigator.clipboard.writeText(buildCurl(cluster, action === 'lock' ? LOCK_SETTINGS : UNLOCK_SETTINGS))
      setCopied(action)
      setTimeout(() => setCopied((c) => (c === action ? null : c)), 1500)
    } catch (e) {
      setActionResult({ color: 'danger', title: 'Failed to copy curl command', text: e.message })
    }
  }

  const applyAllocation = async () => {
    const lock = pendingAction === 'lock'
    setApplying(true)
    try {
      await window.elcat.put(cluster.name, SETTINGS_PATH, lock ? LOCK_SETTINGS : UNLOCK_SETTINGS)
      setActionResult({
        color: 'success',
        title: lock ? 'Shard allocation locked' : 'Shard allocation unlocked',
        text: `PUT ${SETTINGS_PATH} succeeded.`
      })
    } catch (e) {
      setActionResult({ color: 'danger', title: `Failed to ${lock ? 'lock' : 'unlock'} shard allocation`, text: e.message })
    } finally {
      setApplying(false)
      setPendingAction(null)
      if (refreshRouting) refreshRouting()
    }
  }

  const { visibleColumns, tools, applyExclude } = useColumnsPicker(COLUMNS_KEY, columns, ['node'])

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const [res, routing] = await Promise.all([
        window.elcat.get(cluster.name, DISCOVERY_PATH),
        // shard counts are optional: a failure here must not hide the discovery stats
        window.elcat.get(cluster.name, ROUTING_PATH).catch(() => null)
      ])
      const next = flattenDiscovery(res, previous.current)
      const shardCounts = routing ? countShards(routing) : null
      next.forEach((r) => {
        const c = shardCounts && (shardCounts[r.id] || { primaries: 0, replicas: 0, total: 0 })
        r.primaries = c ? c.primaries : null
        r.replicas = c ? c.replicas : null
        r.shards = c ? c.total : null
      })
      const stats = {}
      next.forEach((r) => {
        stats[r.id] = r
      })
      const hadPrevious = previous.current !== null
      previous.current = { time: Date.now(), stats }
      setRows(next)
      if (hadPrevious) {
        const point = {}
        next.forEach((r) => {
          if (COUNTERS.some((c) => r.rates[c] != null)) point[r.id] = r.rates
        })
        setHistory((h) => [...h, { time: Date.now(), nodes: point }].slice(-HISTORY_LIMIT))
      }
      setError(null)
    } catch (e) {
      setError(e.message)
    } finally {
      setLoading(false)
    }
  }, [cluster.name])

  useEffect(() => {
    load()
  }, [load])

  useEffect(() => {
    if (!autoRefresh) return undefined
    const timer = setInterval(load, REFRESH_INTERVAL_MS)
    return () => clearInterval(timer)
  }, [autoRefresh, load])

  const totals = useMemo(
    () => ({
      nodes: rows.length,
      shards: sum(rows, 'shards'),
      publishedFull: sum(rows, 'publishedFull'),
      publishedDiffs: sum(rows, 'publishedCompatible') + sum(rows, 'publishedIncompatible'),
      serFullBytes: sum(rows, 'serFullBytes'),
      serDiffBytes: sum(rows, 'serDiffBytes')
    }),
    [rows]
  )
  const initial = loading && rows.length === 0

  return (
    <>
      <EuiPageTemplate.Header
        pageTitle="Nodes"
        description={`GET ${DISCOVERY_PATH} + GET ${ROUTING_PATH} · ${cluster.name} (${cluster.address})`}
      >
        <div>
        <EuiFlexGroup gutterSize="s" responsive={false} wrap={false} alignItems="center" style={{ overflowX: 'auto' }}>
          <EuiFlexItem grow={false}>
            <EuiButton size="s" iconType="refresh" onClick={load} isLoading={loading}>
              Refresh
            </EuiButton>
          </EuiFlexItem>
          <EuiFlexItem grow={false}>
            <EuiFlexGroup gutterSize="xs" responsive={false} wrap={false} alignItems="center">
              <EuiFlexItem grow={false}>
                <EuiButton size="s" iconType="lock" color="warning" onClick={() => setPendingAction('lock')}>
                  Lock shard allocation
                </EuiButton>
              </EuiFlexItem>
              <EuiFlexItem grow={false}>
                <EuiToolTip content={copied === 'lock' ? 'Copied!' : 'Copy curl command (lock)'}>
                  <EuiButtonIcon
                    iconType={copied === 'lock' ? 'check' : 'copy'}
                    size="s"
                    color="warning"
                    display="base"
                    aria-label="Copy curl command to lock shard allocation"
                    onClick={() => copyCurl('lock')}
                  />
                </EuiToolTip>
              </EuiFlexItem>
            </EuiFlexGroup>
          </EuiFlexItem>
          <EuiFlexItem grow={false}>
            <EuiFlexGroup gutterSize="xs" responsive={false} wrap={false} alignItems="center">
              <EuiFlexItem grow={false}>
                <EuiButton size="s" iconType="lockOpen" color="success" onClick={() => setPendingAction('unlock')}>
                  Unlock shard allocation
                </EuiButton>
              </EuiFlexItem>
              <EuiFlexItem grow={false}>
                <EuiToolTip content={copied === 'unlock' ? 'Copied!' : 'Copy curl command (unlock)'}>
                  <EuiButtonIcon
                    iconType={copied === 'unlock' ? 'check' : 'copy'}
                    size="s"
                    color="success"
                    display="base"
                    aria-label="Copy curl command to unlock shard allocation"
                    onClick={() => copyCurl('unlock')}
                  />
                </EuiToolTip>
              </EuiFlexItem>
            </EuiFlexGroup>
          </EuiFlexItem>
          <EuiFlexItem grow={false}>
            <EuiButton size="s" iconType="documentation" onClick={() => setShowReadme(true)}>
              Readme
            </EuiButton>
          </EuiFlexItem>
        </EuiFlexGroup>
        </div>
      </EuiPageTemplate.Header>
      {showReadme && <ReadmeFlyout onClose={() => setShowReadme(false)} />}
      {pendingAction && (
        <EuiConfirmModal
          title={pendingAction === 'lock' ? 'Lock shard allocation?' : 'Unlock shard allocation?'}
          onCancel={() => setPendingAction(null)}
          onConfirm={applyAllocation}
          cancelButtonText="Cancel"
          confirmButtonText={pendingAction === 'lock' ? 'Lock' : 'Unlock'}
          buttonColor={pendingAction === 'lock' ? 'warning' : 'success'}
          isLoading={applying}
        >
          <p>
            <code>PUT {SETTINGS_PATH}</code> on {cluster.name} ({cluster.address}) with:
          </p>
          <EuiCodeBlock language="json" fontSize="s" isCopyable>
            {JSON.stringify(pendingAction === 'lock' ? LOCK_SETTINGS : UNLOCK_SETTINGS, null, 2)}
          </EuiCodeBlock>
        </EuiConfirmModal>
      )}
      <EuiPageTemplate.Section>
        {actionResult && (
          <>
            <EuiCallOut
              title={actionResult.title}
              color={actionResult.color}
              iconType={actionResult.color === 'success' ? 'check' : 'warning'}
              onDismiss={() => setActionResult(null)}
            >
              <p>{actionResult.text}</p>
            </EuiCallOut>
            <EuiSpacer />
          </>
        )}
        {error && (
          <>
            <EuiCallOut title="Request failed" color="danger" iconType="warning">
              <p>{error}</p>
            </EuiCallOut>
            <EuiSpacer />
          </>
        )}
        <EuiSwitch
          label={`Auto refresh (${REFRESH_INTERVAL_MS / 1000}s) - also records cluster state rates`}
          checked={autoRefresh}
          onChange={(e) => setAutoRefresh(e.target.checked)}
        />
        <EuiSpacer />
        <EuiFlexGroup gutterSize="m">
          <EuiFlexItem>
            <EuiPanel hasShadow={false} hasBorder>
              <EuiStat title={formatNumber(totals.nodes)} description="Nodes" titleSize="s" isLoading={initial} />
            </EuiPanel>
          </EuiFlexItem>
          <EuiFlexItem>
            <EuiPanel hasShadow={false} hasBorder>
              <EuiStat title={formatNumber(totals.shards)} description="Assigned shards" titleSize="s" isLoading={initial} />
            </EuiPanel>
          </EuiFlexItem>
          <EuiFlexItem>
            <EuiPanel hasShadow={false} hasBorder>
              <EuiStat title={formatNumber(totals.publishedFull)} description="Published full states" titleSize="s" isLoading={initial} />
            </EuiPanel>
          </EuiFlexItem>
          <EuiFlexItem>
            <EuiPanel hasShadow={false} hasBorder>
              <EuiStat title={formatNumber(totals.publishedDiffs)} description="Published diffs" titleSize="s" isLoading={initial} />
            </EuiPanel>
          </EuiFlexItem>
          <EuiFlexItem>
            <EuiPanel hasShadow={false} hasBorder>
              <EuiStat title={formatBytes(totals.serFullBytes)} description="Serialized full states" titleSize="s" isLoading={initial} />
            </EuiPanel>
          </EuiFlexItem>
          <EuiFlexItem>
            <EuiPanel hasShadow={false} hasBorder>
              <EuiStat title={formatBytes(totals.serDiffBytes)} description="Serialized diffs" titleSize="s" isLoading={initial} />
            </EuiPanel>
          </EuiFlexItem>
        </EuiFlexGroup>
        <EuiSpacer />
        <EuiFlexGroup gutterSize="m" responsive>
          <EuiFlexItem>
            <BarChart title="Serialized full states size per node (since start)" rows={rows} valueField="serFullBytes" format={formatBytes} color="#D36086" />
          </EuiFlexItem>
          <EuiFlexItem>
            <BarChart title="Serialized diffs size per node (since start)" rows={rows} valueField="serDiffBytes" format={formatBytes} color="#6092C0" />
          </EuiFlexItem>
        </EuiFlexGroup>
        <EuiSpacer />
        <BarChart title="Shards per node" rows={rows} valueField="shards" format={formatNumber} color="#54B399" />
        <EuiSpacer />
        <RateChart title="Published cluster states per minute" history={history} rows={rows} series={PUBLISHED_SERIES} format={formatRate} />
        <EuiSpacer />
        <RateChart title="Serialized cluster states per minute" history={history} rows={rows} series={SERIALIZED_SERIES} format={formatRate} />
        <EuiSpacer />
        <RateChart title="Serialized cluster states size per minute" history={history} rows={rows} series={SERIALIZED_BYTES_SERIES} format={formatBytesRate} />
        <EuiSpacer size="xl" />
        <EuiTitle size="s">
          <h3>Discovery stats per node</h3>
        </EuiTitle>
        <EuiSpacer size="s" />
        <EuiInMemoryTable
          tableCaption="Discovery statistics per node"
          items={applyExclude(rows)}
          itemId="id"
          columns={visibleColumns}
          search={{
            box: { incremental: true, placeholder: 'Search nodes…' },
            toolsRight: tools
          }}
          sorting={{ sort: { field: 'node', direction: 'asc' } }}
          loading={initial}
          message={loading ? 'Loading…' : 'No nodes found'}
        />
      </EuiPageTemplate.Section>
    </>
  )
}
