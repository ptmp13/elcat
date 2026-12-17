import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  EuiButton,
  EuiBadge,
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
  EuiIcon,
  EuiInMemoryTable,
  EuiPageTemplate,
  EuiPanel,
  EuiProgress,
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
const HIDE_EMPTY_KEY = 'elcat.nodes.hideEmpty'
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
// all metrics of the nodes stats API (https://www.elastic.co/docs/api/elasticsearch/operation/operation-nodes-stats)
const NODES_STATS_PATH = '_nodes/stats'

const MASTER_PATH = '_cat/master?format=json'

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
const formatPercent = (p) => (p == null || Number.isNaN(p) ? '-' : `${p}%`)
const formatLoad = (v) => (v == null ? '-' : v.toFixed(2))

function formatDuration(ms) {
  if (ms == null || Number.isNaN(ms)) return '-'
  const totalSeconds = Math.floor(ms / 1000)
  const days = Math.floor(totalSeconds / 86400)
  const hours = Math.floor((totalSeconds % 86400) / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  if (days > 0) return `${days}d ${hours}h`
  if (hours > 0) return `${hours}h ${minutes}m`
  if (minutes > 0) return `${minutes}m ${totalSeconds % 60}s`
  return `${totalSeconds}s`
}

const formatMillis = (ms) => (ms == null ? '-' : formatDuration(ms))

const sumObject = (obj, field) =>
  Object.values(obj || {}).reduce((acc, v) => acc + ((v && v[field]) || 0), 0)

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

// _nodes/stats -> rows, one per node
function flattenDiscovery(response, previous, masterId) {
  const rows = []
  Object.entries((response && response.nodes) || {}).forEach(([id, n]) => {
    const d = n.discovery || {}
    const jvm = n.jvm || {}
    const heap = jvm.mem || {}
    const gc = (jvm.gc && jvm.gc.collectors) || {}
    const os = n.os || {}
    const cpu = os.cpu || {}
    const fs = (n.fs && n.fs.total) || {}
    const idx = n.indices || {}
    const proc = n.process || {}
    const http = n.http || {}
    const transport = n.transport || {}
    const roles = n.roles || []
    const pub = d.published_cluster_states || {}
    const ser = d.serialized_cluster_states || {}
    const full = ser.full_states || {}
    const diff = ser.diffs || {}
    const row = {
      id,
      node: n.name || id,
      isMaster: masterId != null && id === masterId,
      masterEligible: roles.includes('master'),
      host: n.host,
      ip: n.ip,
      roles,
      rolesText: roles.join(', '),
      uptime: jvm.uptime_in_millis,
      heapPercent: heap.heap_used_percent,
      heapUsed: heap.heap_used_in_bytes,
      heapMax: heap.heap_max_in_bytes,
      cpuPercent: cpu.percent,
      load1m: cpu.load_average && cpu.load_average['1m'],
      load5m: cpu.load_average && cpu.load_average['5m'],
      load15m: cpu.load_average && cpu.load_average['15m'],
      memPercent: os.mem && os.mem.used_percent,
      diskTotal: fs.total_in_bytes,
      diskAvailable: fs.available_in_bytes,
      docs: idx.docs && idx.docs.count,
      storeSize: idx.store && idx.store.size_in_bytes,
      openFiles: proc.open_file_descriptors,
      threads: jvm.threads && jvm.threads.count,
      gcYoung: gc.young && gc.young.collection_count,
      gcOld: gc.old && gc.old.collection_count,
      httpOpen: http.current_open,
      transportOpen: transport.server_open,
      rejected: sumObject(n.thread_pool, 'rejected'),
      breakersTripped: sumObject(n.breakers, 'tripped'),
      stats: n,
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

// the table only shows the main info; everything else is in the expanded row (see NodeDetails)
const columns = [
  {
    field: 'node',
    name: 'Node',
    sortable: true,
    render: (name, row) => (
      <EuiFlexGroup gutterSize="xs" responsive={false} wrap={false} alignItems="center">
        <EuiFlexItem grow={false}>
          <strong>{name}</strong>
        </EuiFlexItem>
        {row.isMaster && (
          <EuiFlexItem grow={false}>
            <EuiBadge color="success" iconType="starFilled">
              master
            </EuiBadge>
          </EuiFlexItem>
        )}
      </EuiFlexGroup>
    )
  },
  {
    field: 'rolesText',
    name: 'Roles',
    sortable: true,
    render: (text, row) => (
      <EuiFlexGroup gutterSize="xs" responsive={false} wrap alignItems="center">
        {(row.roles || []).map((r) => (
          <EuiFlexItem grow={false} key={r}>
            <EuiBadge color="hollow">{r}</EuiBadge>
          </EuiFlexItem>
        ))}
      </EuiFlexGroup>
    )
  },
  { field: 'host', name: 'Host', sortable: true },
  { field: 'uptime', name: 'JVM uptime', sortable: true, dataType: 'number', render: formatMillis },
  { field: 'load1m', name: 'Load 1m', sortable: true, dataType: 'number', render: formatLoad },
  { field: 'shards', name: 'Total shards', sortable: true, dataType: 'number', render: formatNumber }
]

const sum = (rows, field) => rows.reduce((acc, r) => acc + (r[field] || 0), 0)

const isObject = (v) => v != null && typeof v === 'object' && !Array.isArray(v)

// nested stats object -> [[ 'a.b.c', value ], ...]; arrays of objects (e.g. fs.data) become 'a.b[0].c'
function flattenObject(obj, prefix = '') {
  const out = []
  Object.entries(obj || {}).forEach(([k, v]) => {
    const path = prefix ? `${prefix}.${k}` : k
    if (isObject(v)) out.push(...flattenObject(v, path))
    else if (Array.isArray(v) && v.some(isObject)) {
      v.forEach((item, i) => {
        if (isObject(item)) out.push(...flattenObject(item, `${path}[${i}]`))
        else out.push([`${path}[${i}]`, item])
      })
    } else out.push([path, v])
  })
  return out
}

function formatStatValue(path, v) {
  if (v == null) return '-'
  if (Array.isArray(v)) return v.length ? v.join(', ') : '-'
  if (typeof v === 'number') {
    if (/_in_bytes$|\.bytes$/.test(path)) return `${formatBytes(v)} (${v.toLocaleString()})`
    if (/_kilobytes$/.test(path)) return `${formatBytes(v * 1024)} (${v.toLocaleString()} KB)`
    if (/_in_millis$/.test(path)) return `${formatMillis(v)} (${v.toLocaleString()} ms)`
    return v.toLocaleString()
  }
  return String(v)
}

const cap = (s) => String(s).replace(/_/g, ' ')

// null, empty string, empty array and zero carry no information in the stats view
const isEmptyValue = (v) => v == null || v === '' || v === 0 || (Array.isArray(v) && v.length === 0)

function StatSection({ title, entries }) {
  return (
    <EuiPanel hasShadow={false} hasBorder paddingSize="s" style={{ breakInside: 'avoid', marginBottom: 12 }}>
      <EuiTitle size="xxs">
        <h5>{cap(title)}</h5>
      </EuiTitle>
      <EuiSpacer size="xs" />
      <table style={{ width: '100%', fontSize: 12, borderCollapse: 'collapse' }}>
        <tbody>
          {entries.map(([path, v]) => (
            <tr key={path} style={{ borderTop: '1px solid rgba(128,128,128,0.2)' }}>
              <td style={{ padding: '3px 8px 3px 0', wordBreak: 'break-all', opacity: 0.8 }}>{path}</td>
              <td style={{ padding: '3px 0', textAlign: 'right', wordBreak: 'break-word' }}>
                {formatStatValue(path, v)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </EuiPanel>
  )
}

// sections of the node stats response that are not shown in the expanded row (they have their own pages or are too noisy)
const HIDDEN_SECTIONS = ['http', 'transport', 'indices']

// the expanded table row: the sections of the node stats response, plus the derived shard and rate values
function NodeDetails({ row, hideEmpty }) {
  const stats = row.stats || {}
  const keep = ([, v]) => !hideEmpty || !isEmptyValue(v)
  const general = Object.entries(stats).filter(([, v]) => !isObject(v)).filter(keep)
  const sections = Object.entries(stats)
    .filter(([key, v]) => isObject(v) && !HIDDEN_SECTIONS.includes(key))
    .map(([key, value]) => ({ key, entries: flattenObject(value).filter(keep) }))
    .filter((s) => s.entries.length > 0)
  const shards = [
    ['primary_shards', row.primaries],
    ['replica_shards', row.replicas],
    ['total_shards', row.shards]
  ].filter(([, v]) => v != null)
  const rates = [
    ['published_cluster_states_per_min', row.publishedRate],
    ['serialized_cluster_states_per_min', row.serializedRate]
  ]
    .filter(([, v]) => v != null)
    .map(([k, v]) => [k, formatRate(v)])
  return (
    <div style={{ width: '100%', padding: '8px 0', columnWidth: 420, columnGap: 12 }}>
      <StatSection title="node" entries={[['id', row.id], ...general]} />
      {shards.length > 0 && <StatSection title="shards (routing table)" entries={shards} />}
      {rates.length > 0 && <StatSection title="cluster state rates" entries={rates} />}
      {sections.map((s) => (
        <StatSection key={s.key} title={s.key} entries={s.entries} />
      ))}
    </div>
  )
}

const loadColor = (p) => (p >= 85 ? 'danger' : p >= 70 ? 'warning' : 'success')

function MasterMetric({ label, value, percent }) {
  return (
    <EuiPanel hasShadow={false} hasBorder paddingSize="m" style={{ minWidth: 150 }}>
      <EuiText size="xs" color="subdued">
        {label}
      </EuiText>
      <EuiTitle size="s">
        <p>{value}</p>
      </EuiTitle>
      {percent != null && (
        <>
          <EuiSpacer size="xs" />
          <EuiProgress value={percent} max={100} size="s" color={loadColor(percent)} />
        </>
      )}
    </EuiPanel>
  )
}

function MasterPanel({ master, row, eligible, loading }) {
  if (!master) {
    return (
      <EuiPanel hasShadow={false} hasBorder>
        <EuiTitle size="xxs">
          <h4>Current master node</h4>
        </EuiTitle>
        <EuiSpacer size="s" />
        <EuiText size="s" color="subdued">
          {loading ? 'Loading…' : 'No elected master node (or it could not be determined)'}
        </EuiText>
      </EuiPanel>
    )
  }
  return (
    <EuiPanel color="success" hasShadow={false} hasBorder={false} paddingSize="l">
      <EuiFlexGroup alignItems="center" gutterSize="m" responsive={false} wrap>
        <EuiFlexItem grow={false}>
          <EuiIcon type="starFilled" size="xl" color="success" />
        </EuiFlexItem>
        <EuiFlexItem>
          <EuiText size="xs" color="subdued">
            Current master node
          </EuiText>
          <EuiTitle size="m">
            <h3>{master.node}</h3>
          </EuiTitle>
          <EuiText size="xs" color="subdued">
            {[master.ip, master.host].filter(Boolean).join(' · ') || '-'} · {master.id}
          </EuiText>
        </EuiFlexItem>
        {row && row.roles && row.roles.length > 0 && (
          <EuiFlexItem grow={false}>
            <EuiFlexGroup gutterSize="xs" responsive={false} wrap>
              {row.roles.map((r) => (
                <EuiFlexItem grow={false} key={r}>
                  <EuiBadge color="hollow">{r}</EuiBadge>
                </EuiFlexItem>
              ))}
            </EuiFlexGroup>
          </EuiFlexItem>
        )}
      </EuiFlexGroup>
      <EuiSpacer size="m" />
      <EuiFlexGroup gutterSize="m" wrap responsive={false}>
        {row && (
          <>
            <EuiFlexItem>
              <MasterMetric label="JVM uptime" value={formatMillis(row.uptime)} />
            </EuiFlexItem>
            <EuiFlexItem>
              <MasterMetric label="Heap used" value={formatPercent(row.heapPercent)} percent={row.heapPercent} />
            </EuiFlexItem>
            <EuiFlexItem>
              <MasterMetric label="CPU" value={formatPercent(row.cpuPercent)} percent={row.cpuPercent} />
            </EuiFlexItem>
            <EuiFlexItem>
              <MasterMetric label="Load 1m" value={formatLoad(row.load1m)} />
            </EuiFlexItem>
            <EuiFlexItem>
              <MasterMetric label="Shards" value={formatNumber(row.shards)} />
            </EuiFlexItem>
          </>
        )}
        <EuiFlexItem>
          <MasterMetric label="Master-eligible nodes" value={formatNumber(eligible)} />
        </EuiFlexItem>
      </EuiFlexGroup>
    </EuiPanel>
  )
}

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
            The page shows <code>_nodes/stats</code> (the elected master comes from <code>_cat/master</code>; expand a
            table row to see all of that node's stats). The discovery counters below are cumulative since the node started, so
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
  const [masterId, setMasterId] = useState(null)
  const [expanded, setExpanded] = useState({})
  const [hideEmpty, setHideEmpty] = useState(() => localStorage.getItem(HIDE_EMPTY_KEY) === 'true')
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
      const [res, routing, master] = await Promise.all([
        window.elcat.get(cluster.name, NODES_STATS_PATH),
        // shard counts are optional: a failure here must not hide the node stats
        window.elcat.get(cluster.name, ROUTING_PATH).catch(() => null),
        // the master lookup is optional too (there is no master during an election)
        window.elcat.get(cluster.name, MASTER_PATH).catch(() => null)
      ])
      const currentMasterId = Array.isArray(master) && master.length > 0 ? master[0].id : null
      setMasterId(currentMasterId)
      const next = flattenDiscovery(res, previous.current, currentMasterId)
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
  const masterRow = rows.find((r) => r.id === masterId) || null
  const master = masterId ? masterRow || { id: masterId, node: masterId } : null
  const eligible = rows.filter((r) => r.masterEligible).length
  const toggleRow = (id) => setExpanded((e) => ({ ...e, [id]: !e[id] }))
  const expandedRows = useMemo(() => {
    const map = {}
    rows.forEach((r) => {
      if (expanded[r.id]) map[r.id] = <NodeDetails row={r} hideEmpty={hideEmpty} />
    })
    return map
  }, [rows, expanded, hideEmpty])
  const changeHideEmpty = (checked) => {
    setHideEmpty(checked)
    try {
      localStorage.setItem(HIDE_EMPTY_KEY, String(checked))
    } catch (e) {
      // the preference just is not persisted
    }
  }

  return (
    <>
      <EuiPageTemplate.Header
        pageTitle="Nodes"
        description={`GET ${NODES_STATS_PATH} + GET ${MASTER_PATH} + GET ${ROUTING_PATH} · ${cluster.name} (${cluster.address})`}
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
        <MasterPanel master={master} row={masterRow} eligible={eligible} loading={initial} />
        <EuiSpacer />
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
          <h3>Stats per node</h3>
        </EuiTitle>
        <EuiSpacer size="s" />
        <EuiSwitch
          label="Hide empty values in expanded rows (null, empty, 0) - applies to all nodes"
          checked={hideEmpty}
          onChange={(e) => changeHideEmpty(e.target.checked)}
        />
        <EuiSpacer size="s" />
        <EuiInMemoryTable
          tableCaption="Statistics per node"
          items={applyExclude(rows)}
          itemId="id"
          columns={[
            {
              isExpander: true,
              align: 'right',
              width: '40px',
              name: '',
              render: (item) => (
                <EuiButtonIcon
                  onClick={() => toggleRow(item.id)}
                  aria-label={expanded[item.id] ? 'Collapse' : 'Expand'}
                  iconType={expanded[item.id] ? 'chevronSingleDown' : 'chevronSingleRight'}
                />
              )
            },
            ...visibleColumns
          ]}
          itemIdToExpandedRowMap={expandedRows}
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
