import React, { useCallback, useEffect, useMemo, useState } from 'react'
import {
  EuiButton,
  EuiBadge,
  EuiButtonEmpty,
  EuiButtonGroup,
  EuiButtonIcon,
  EuiCallOut,
  EuiFieldSearch,
  EuiFlexGrid,
  EuiFlexGroup,
  EuiFlexItem,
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

const REFRESH_INTERVAL_MS = 5000
const HTTP_PATH = '_nodes/stats/http?pretty'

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
const formatDate = (ms) => (ms == null || ms <= 0 ? '-' : new Date(ms).toLocaleString())
const formatMs = (ms) => (ms == null ? '-' : ms >= 1000 ? `${+(ms / 1000).toFixed(2)} s` : `${ms} ms`)

// _nodes/stats/http -> rows, one per node
function flattenHttp(response) {
  const rows = []
  Object.entries((response && response.nodes) || {}).forEach(([id, n]) => {
    const h = n.http || {}
    const routes = h.routes || {}
    let requests = 0
    let responses = 0
    Object.values(routes).forEach((r) => {
      requests += (r.requests && r.requests.count) || 0
      responses += (r.responses && r.responses.count) || 0
    })
    rows.push({
      id,
      node: n.name || id,
      ip: n.ip || n.host || '',
      currentOpen: h.current_open,
      totalOpened: h.total_opened,
      clients: Array.isArray(h.clients) ? h.clients.length : null,
      requests: Object.keys(routes).length ? requests : null,
      responses: Object.keys(routes).length ? responses : null,
      routes,
      clientList: Array.isArray(h.clients) ? h.clients : []
    })
  })
  return rows
}

// http.clients of all nodes -> one row per client connection
function flattenClients(rows) {
  const out = []
  rows.forEach((row) => {
    row.clientList.forEach((c, i) => {
      out.push({
        id: `${row.id}/${c.id != null ? c.id : i}`,
        node: row.node,
        clientId: c.id,
        status: c.closed_time_millis ? 'closed' : 'open',
        remote: c.remote_address || '',
        local: c.local_address || '',
        agent: c.agent || '',
        lastUri: c.last_uri || '',
        opaqueId: c.x_opaque_id || '',
        forwardedFor: c.forwarded_for || '',
        opened: c.opened_time_millis,
        lastRequest: c.last_request_time_millis,
        closed: c.closed_time_millis,
        requestCount: c.request_count,
        requestSize: c.request_size_bytes
      })
    })
  })
  return out
}

function mergeHistogram(target, histogram) {
  ;(histogram || []).forEach((b) => {
    const key = `${b.ge_millis != null ? b.ge_millis : b.ge_bytes != null ? b.ge_bytes : ''}-${
      b.lt_millis != null ? b.lt_millis : b.lt_bytes != null ? b.lt_bytes : ''
    }`
    if (!target[key]) target[key] = { ...b, count: 0 }
    target[key].count += b.count || 0
  })
}

const histogramList = (map, unit) =>
  Object.values(map).sort((a, b) => (a[`ge_${unit}`] || 0) - (b[`ge_${unit}`] || 0))

// Approximate percentile (upper bound of the bucket) of a handling time histogram
function percentile(buckets, p) {
  const total = buckets.reduce((acc, b) => acc + b.count, 0)
  if (!total) return null
  let cum = 0
  for (const b of buckets) {
    cum += b.count
    if (cum >= total * p) return b.lt_millis != null ? b.lt_millis : b.ge_millis
  }
  return null
}

// Aggregates http.routes of all nodes into one row per route
function flattenRoutes(rows) {
  const byRoute = {}
  rows.forEach((row) => {
    Object.entries(row.routes || {}).forEach(([route, r]) => {
      const agg = (byRoute[route] = byRoute[route] || {
        id: route,
        route,
        requests: 0,
        requestSize: 0,
        responses: 0,
        responseSize: 0,
        timeMap: {},
        reqSizeMap: {},
        respSizeMap: {}
      })
      agg.requests += (r.requests && r.requests.count) || 0
      agg.requestSize += (r.requests && r.requests.total_size_in_bytes) || 0
      agg.responses += (r.responses && r.responses.count) || 0
      agg.responseSize += (r.responses && r.responses.total_size_in_bytes) || 0
      mergeHistogram(agg.timeMap, r.responses && r.responses.handling_time_histogram)
      mergeHistogram(agg.reqSizeMap, r.requests && r.requests.size_histogram)
      mergeHistogram(agg.respSizeMap, r.responses && r.responses.size_histogram)
    })
  })
  return Object.values(byRoute).map((r) => {
    const timeHistogram = histogramList(r.timeMap, 'millis')
    return {
      ...r,
      timeHistogram,
      reqSizeHistogram: histogramList(r.reqSizeMap, 'bytes'),
      respSizeHistogram: histogramList(r.respSizeMap, 'bytes'),
      p50: percentile(timeHistogram, 0.5),
      p95: percentile(timeHistogram, 0.95),
      p99: percentile(timeHistogram, 0.99)
    }
  })
}

const bucketLabel = (b, unit, fmt) => {
  const ge = b[`ge_${unit}`]
  const lt = b[`lt_${unit}`]
  if (ge != null && lt != null) return `${fmt(ge)} – ${fmt(lt)}`
  if (lt != null) return `< ${fmt(lt)}`
  if (ge != null) return `≥ ${fmt(ge)}`
  return 'all'
}

// Horizontal bars, one per histogram bucket
function HistogramChart({ title, buckets, unit, fmt, color }) {
  const max = Math.max(1, ...buckets.map((b) => b.count))
  const total = buckets.reduce((acc, b) => acc + b.count, 0)
  return (
    <EuiPanel hasShadow={false} hasBorder paddingSize="s">
      <EuiTitle size="xxs">
        <h5>{title}</h5>
      </EuiTitle>
      <EuiSpacer size="s" />
      {buckets.length === 0 && <EuiText size="s" color="subdued">No data</EuiText>}
      {buckets.map((b, i) => {
        const label = bucketLabel(b, unit, fmt)
        return (
          <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
            <div style={{ width: 120, flex: 'none', textAlign: 'right' }}>
              <EuiText size="xs">{label}</EuiText>
            </div>
            <EuiToolTip
              content={`${label}: ${formatNumber(b.count)} (${total ? ((b.count / total) * 100).toFixed(2) : 0}%)`}
              display="block"
              anchorProps={{ style: { flex: 1 } }}
            >
              <div style={{ background: 'rgba(128,128,128,0.15)', borderRadius: 3, height: 14 }}>
                <div
                  style={{
                    width: `${(b.count / max) * 100}%`,
                    minWidth: b.count > 0 ? 2 : 0,
                    height: '100%',
                    borderRadius: 3,
                    background: color
                  }}
                />
              </div>
            </EuiToolTip>
            <div style={{ width: 90, flex: 'none', textAlign: 'right' }}>
              <EuiText size="xs">{formatNumber(b.count)}</EuiText>
            </div>
          </div>
        )
      })}
    </EuiPanel>
  )
}

const stripPort = (addr) => String(addr || '').replace(/:\d+$/, '') || 'unknown'

// client IP -> node, summed request counts of http.clients
function flattenFlows(clients, limit) {
  const byPair = {}
  clients.forEach((c) => {
    const from = stripPort(c.remote)
    const key = `${from}\u0000${c.node}`
    byPair[key] = byPair[key] || { from, to: c.node, count: 0, connections: 0 }
    byPair[key].count += c.requestCount || 0
    byPair[key].connections += 1
  })
  const links = Object.values(byPair)
  const fromTotals = {}
  links.forEach((l) => {
    fromTotals[l.from] = (fromTotals[l.from] || 0) + l.count
  })
  const top = Object.keys(fromTotals)
    .sort((a, b) => fromTotals[b] - fromTotals[a])
    .slice(0, limit)
  return links.filter((l) => top.includes(l.from) && l.count > 0)
}

const truncate = (text, n) => (text.length > n ? `${text.slice(0, n - 1)}…` : text)

// Sankey like diagram: clients (from) -> nodes (to), link width is the request counter
function FlowChart({ title, links, color, selectedClient, selectedNode, onSelectClient, onSelectNode }) {
  const total = links.reduce((acc, l) => acc + l.count, 0)
  const sumBy = (field) => {
    const m = {}
    links.forEach((l) => {
      m[l[field]] = (m[l[field]] || 0) + l.count
    })
    return Object.entries(m)
      .map(([name, value]) => ({ name, value }))
      .sort((a, b) => b.value - a.value)
  }
  const left = sumBy('from')
  const right = sumBy('to')
  const gap = 16
  const minH = 8
  const rows = Math.max(left.length, right.length, 1)
  const height = rows * 34 + 10
  const k = total ? (height - gap * (rows - 1)) / total : 0
  const xl = 230
  const xr = 570
  const barW = 10
  const rightLabelChars = Math.max(0, ...right.map((n) => `${n.name} · ${formatNumber(n.value)}`.length))
  const width = Math.max(800, xr + barW + 6 + Math.ceil(rightLabelChars * 7.5) + 10)

  const layout = (nodes) => {
    let y = 5
    const pos = {}
    nodes.forEach((n) => {
      const h = Math.max(minH, n.value * k)
      pos[n.name] = { y, h, cursor: y }
      y += h + gap
    })
    return pos
  }
  const lp = layout(left)
  const rp = layout(right)
  const sorted = [...links].sort((a, b) => b.count - a.count)
  const drawn = sorted.map((l) => {
    const t = Math.max(1, l.count * k)
    const a = lp[l.from]
    const b = rp[l.to]
    const y1 = a.cursor + t / 2
    const y2 = b.cursor + t / 2
    a.cursor += t
    b.cursor += t
    const mid = (xl + barW + xr) / 2
    return { ...l, t, d: `M${xl + barW},${y1} C${mid},${y1} ${mid},${y2} ${xr},${y2}` }
  })
  const svgHeight = Math.max(
    height,
    ...left.map((n) => lp[n.name].y + lp[n.name].h + 5),
    ...right.map((n) => rp[n.name].y + rp[n.name].h + 5)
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
            {left.length} clients → {right.length} nodes · {formatNumber(total)} requests
          </EuiText>
        </EuiFlexItem>
      </EuiFlexGroup>
      <EuiSpacer size="s" />
      {links.length === 0 ? (
        <EuiText size="s" color="subdued">No data</EuiText>
      ) : (
        <svg viewBox={`0 0 ${width} ${svgHeight}`} width="100%" role="img" style={{ maxHeight: 700 }}>
          <title>{title}</title>
          {drawn.map((l, i) => (
            <path key={i} d={l.d} fill="none" stroke={color} strokeOpacity="0.4" strokeWidth={l.t}>
              <title>{`${l.from} → ${l.to}: ${formatNumber(l.count)} requests, ${l.connections} connection(s)`}</title>
            </path>
          ))}
          {left.map((n) => (
            <g
              key={`l-${n.name}`}
              style={{ cursor: onSelectClient ? 'pointer' : undefined }}
              onClick={onSelectClient ? () => onSelectClient(n.name) : undefined}
            >
              <rect x={xl} y={lp[n.name].y} width={barW} height={lp[n.name].h} fill={color}>
                <title>{`${n.name}: ${formatNumber(n.value)} requests\nClick to filter by this client`}</title>
              </rect>
              <text
                x={xl - 6}
                y={lp[n.name].y + lp[n.name].h / 2}
                textAnchor="end"
                dominantBaseline="middle"
                fontSize="12"
                fontWeight={selectedClient === n.name ? 'bold' : undefined}
                textDecoration={selectedClient === n.name ? 'underline' : undefined}
                fill="currentColor"
              >
                {truncate(n.name, 24)} · {formatNumber(n.value)}
              </text>
            </g>
          ))}
          {right.map((n) => (
            <g
              key={`r-${n.name}`}
              style={{ cursor: onSelectNode ? 'pointer' : undefined }}
              onClick={onSelectNode ? () => onSelectNode(n.name) : undefined}
            >
              <rect x={xr} y={rp[n.name].y} width={barW} height={rp[n.name].h} fill="#6092C0">
                <title>{`${n.name}: ${formatNumber(n.value)} requests\nClick to filter by this node`}</title>
              </rect>
              <text
                x={xr + barW + 6}
                y={rp[n.name].y + rp[n.name].h / 2}
                dominantBaseline="middle"
                fontSize="12"
                fontWeight={selectedNode === n.name ? 'bold' : undefined}
                textDecoration={selectedNode === n.name ? 'underline' : undefined}
                fill="currentColor"
              >
                {n.name} · {formatNumber(n.value)}
              </text>
            </g>
          ))}
        </svg>
      )}
    </EuiPanel>
  )
}

const TOP_OPTIONS = [5, 10, 20, 50].map((n) => ({ id: `top${n}`, label: `Top ${n}` }))
const topValue = (id) => Number(id.replace('top', ''))
const ROUTE_FILTERS = [
  { id: 'all', label: 'All' },
  { id: 'api', label: 'Without internal (/_…)' },
  { id: 'internal', label: 'Internal only (/_…)' },
  { id: 'busy', label: 'With slow requests (≥ 100 ms)' }
]
const isInternalRoute = (route) => /^\/?_/.test(route) || /\/_/.test(route)
const hasSlow = (r) => r.timeHistogram.some((b) => (b.ge_millis || 0) >= 100 && b.count > 0)

function RouteDetails({ route }) {
  return (
    <EuiFlexGroup gutterSize="m" responsive style={{ width: '100%' }}>
      <EuiFlexItem>
        <HistogramChart title="Response handling time" buckets={route.timeHistogram} unit="millis" fmt={formatMs} color="#D36086" />
      </EuiFlexItem>
      <EuiFlexItem>
        <HistogramChart title="Request size" buckets={route.reqSizeHistogram} unit="bytes" fmt={formatBytes} color="#54B399" />
      </EuiFlexItem>
      <EuiFlexItem>
        <HistogramChart title="Response size" buckets={route.respSizeHistogram} unit="bytes" fmt={formatBytes} color="#6092C0" />
      </EuiFlexItem>
    </EuiFlexGroup>
  )
}

function BarChart({ title, rows, valueField, format, color, onRowClick, rowClickHint }) {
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
              style={{
                width: 160,
                flex: 'none',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
                cursor: onRowClick ? 'pointer' : undefined
              }}
              title={onRowClick && rowClickHint ? `${r.node}\n${rowClickHint}` : r.node}
              role={onRowClick ? 'button' : undefined}
              tabIndex={onRowClick ? 0 : undefined}
              onClick={onRowClick ? () => onRowClick(r) : undefined}
              onKeyDown={
                onRowClick
                  ? (e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault()
                        onRowClick(r)
                      }
                    }
                  : undefined
              }
            >
              <EuiText size="xs">{r.node}</EuiText>
            </div>
            <EuiToolTip content={`${r.node}: ${format(value)}`} display="block" anchorProps={{ style: { flex: 1 } }}>
              <div style={{ background: 'rgba(128,128,128,0.15)', borderRadius: 3, height: 16 }}>
                <div
                  style={{
                    width: `${(value / max) * 100}%`,
                    minWidth: value > 0 ? 2 : 0,
                    height: '100%',
                    borderRadius: 3,
                    background: color
                  }}
                />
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

// Line chart of the open HTTP connections of a single node (shared scale between nodes)
function NodeConnections({ node, history, max, width, height, pad }) {
  const x = (i) => pad + (history.length > 1 ? (i / (history.length - 1)) * (width - 2 * pad) : 0)
  const y = (v) => height - pad - (v / max) * (height - 2 * pad)
  let d = ''
  let gap = true
  history.forEach((p, i) => {
    const v = p.nodes[node.id]
    if (v == null) {
      gap = true
      return
    }
    d += `${gap ? 'M' : 'L'}${x(i).toFixed(1)},${y(v).toFixed(1)} `
    gap = false
  })
  const last = history.length ? history[history.length - 1].nodes[node.id] : null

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
            <span style={{ color: '#54B399' }}>■</span> {formatNumber(last)}
          </EuiText>
        </EuiFlexItem>
      </EuiFlexGroup>
      <svg viewBox={`0 0 ${width} ${height}`} width="100%" height={height} preserveAspectRatio="none" role="img">
        <title>{`Open HTTP connections of ${node.node}`}</title>
        <line x1={pad} x2={width - pad} y1={height - pad} y2={height - pad} stroke="rgba(128,128,128,0.4)" />
        <path d={d} fill="none" stroke="#54B399" strokeWidth="2" vectorEffect="non-scaling-stroke" />
      </svg>
    </EuiPanel>
  )
}

function ConnectionsChart({ history, rows }) {
  const width = 400
  const height = 100
  const pad = 4
  const nodes = [...rows].sort((a, b) => a.node.localeCompare(b.node))
  const max = Math.max(1, ...history.flatMap((p) => Object.values(p.nodes)))

  return (
    <EuiPanel hasShadow={false} hasBorder>
      <EuiFlexGroup alignItems="center" gutterSize="m" responsive={false}>
        <EuiFlexItem>
          <EuiTitle size="xxs">
            <h4>Open HTTP connections by node</h4>
          </EuiTitle>
        </EuiFlexItem>
        <EuiFlexItem grow={false}>
          <EuiText size="xs">max {formatNumber(max)}</EuiText>
        </EuiFlexItem>
      </EuiFlexGroup>
      <EuiSpacer size="s" />
      {history.length < 2 ? (
        <EuiText size="s" color="subdued">
          Enable auto refresh to collect samples.
        </EuiText>
      ) : (
        <EuiFlexGrid columns={2} gutterSize="s">
          {nodes.map((n) => (
            <EuiFlexItem key={n.id}>
              <NodeConnections node={n} history={history} max={max} width={width} height={height} pad={pad} />
            </EuiFlexItem>
          ))}
        </EuiFlexGrid>
      )}
    </EuiPanel>
  )
}

const columns = [
  { field: 'node', name: 'Node', sortable: true },
  { field: 'ip', name: 'IP', sortable: true },
  { field: 'currentOpen', name: 'Current open', sortable: true, dataType: 'number', render: formatNumber },
  { field: 'totalOpened', name: 'Total opened', sortable: true, dataType: 'number', render: formatNumber },
  { field: 'clients', name: 'Clients', sortable: true, dataType: 'number', render: formatNumber },
  { field: 'requests', name: 'Requests', sortable: true, dataType: 'number', render: formatNumber },
  { field: 'responses', name: 'Responses', sortable: true, dataType: 'number', render: formatNumber }
]

const clientColumns = [
  { field: 'node', name: 'Node', sortable: true },
  { field: 'clientId', name: 'Id', sortable: true },
  { field: 'status', name: 'Status', sortable: true },
  { field: 'remote', name: 'Remote address', sortable: true },
  { field: 'local', name: 'Local address', sortable: true },
  { field: 'agent', name: 'Agent', sortable: true, truncateText: true },
  { field: 'lastUri', name: 'Last URI', sortable: true, truncateText: true },
  { field: 'requestCount', name: 'Requests', sortable: true, dataType: 'number', render: formatNumber },
  { field: 'requestSize', name: 'Request size', sortable: true, dataType: 'number', render: formatBytes },
  { field: 'opened', name: 'Opened', sortable: true, render: formatDate },
  { field: 'lastRequest', name: 'Last request', sortable: true, render: formatDate },
  { field: 'closed', name: 'Closed', sortable: true, render: formatDate },
  { field: 'opaqueId', name: 'X-Opaque-Id', sortable: true },
  { field: 'forwardedFor', name: 'Forwarded for', sortable: true }
]

const routeColumns = [
  { field: 'route', name: 'Route', sortable: true },
  { field: 'requests', name: 'Requests', sortable: true, dataType: 'number', render: formatNumber },
  { field: 'requestSize', name: 'Request size', sortable: true, dataType: 'number', render: formatBytes },
  { field: 'responses', name: 'Responses', sortable: true, dataType: 'number', render: formatNumber },
  { field: 'responseSize', name: 'Response size', sortable: true, dataType: 'number', render: formatBytes },
  { field: 'p50', name: 'p50 time', sortable: true, dataType: 'number', render: (v) => (v == null ? '-' : `< ${formatMs(v)}`) },
  { field: 'p95', name: 'p95 time', sortable: true, dataType: 'number', render: (v) => (v == null ? '-' : `< ${formatMs(v)}`) },
  { field: 'p99', name: 'p99 time', sortable: true, dataType: 'number', render: (v) => (v == null ? '-' : `< ${formatMs(v)}`) }
]

const sum = (rows, field) => rows.reduce((acc, r) => acc + (r[field] || 0), 0)

export default function Http({ cluster }) {
  const [rows, setRows] = useState([])
  const [history, setHistory] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [autoRefresh, setAutoRefresh] = useState(false)
  const [expanded, setExpanded] = useState({})
  const [clientsTop, setClientsTop] = useState('top10')
  const [routesTop, setRoutesTop] = useState('top10')
  const [routeFilter, setRouteFilter] = useState('all')
  const [hiddenRoutes, setHiddenRoutes] = useState([])
  const [flowClient, setFlowClient] = useState(null)
  const [flowNode, setFlowNode] = useState(null)
  const [flowText, setFlowText] = useState('')
  const nodeCols = useColumnsPicker('elcat.http.nodeColumns', columns, ['node'])
  const clientCols = useColumnsPicker('elcat.http.clientColumns', clientColumns, ['node'])
  const routeCols = useColumnsPicker('elcat.http.routeColumns', routeColumns, ['route'])

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const res = await window.elcat.get(cluster.name, HTTP_PATH)
      const next = flattenHttp(res)
      setRows(next)
      const point = {}
      next.forEach((r) => {
        if (r.currentOpen != null) point[r.id] = r.currentOpen
      })
      setHistory((h) => [...h, { nodes: point }].slice(-60))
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

  const routes = useMemo(() => flattenRoutes(rows), [rows])
  const clients = useMemo(() => flattenClients(rows), [rows])
  const flowClients = useMemo(() => {
    const text = flowText.trim().toLowerCase()
    return clients.filter((c) => {
      const from = stripPort(c.remote)
      if (flowClient && from !== flowClient) return false
      if (flowNode && c.node !== flowNode) return false
      if (text && !from.toLowerCase().includes(text) && !String(c.node).toLowerCase().includes(text)) return false
      return true
    })
  }, [clients, flowClient, flowNode, flowText])
  const flows = useMemo(() => flattenFlows(flowClients, topValue(clientsTop)), [flowClients, clientsTop])
  const toggleFlowClient = (name) => setFlowClient((c) => (c === name ? null : name))
  const toggleFlowNode = (name) => setFlowNode((n) => (n === name ? null : name))
  const clearFlowFilters = () => {
    setFlowClient(null)
    setFlowNode(null)
    setFlowText('')
  }
  const flowFiltered = Boolean(flowClient || flowNode || flowText.trim())
  const filteredRoutes = useMemo(
    () =>
      routes.filter((r) => {
        if (routeFilter === 'api') return !isInternalRoute(r.route)
        if (routeFilter === 'internal') return isInternalRoute(r.route)
        if (routeFilter === 'busy') return hasSlow(r)
        return true
      }),
    [routes, routeFilter]
  )
  const topRoutes = useMemo(
    () =>
      filteredRoutes
        .filter((r) => !hiddenRoutes.includes(r.route))
        .sort((a, b) => b.requests - a.requests)
        .slice(0, topValue(routesTop))
        .map((r) => ({ id: r.id, node: r.route, requests: r.requests })),
    [filteredRoutes, routesTop, hiddenRoutes]
  )
  const expandedRows = useMemo(() => {
    const map = {}
    routes.forEach((r) => {
      if (expanded[r.id]) map[r.id] = <RouteDetails route={r} />
    })
    return map
  }, [routes, expanded])
  const toggleRoute = (id) => setExpanded((e) => ({ ...e, [id]: !e[id] }))
  const totals = useMemo(
    () => ({
      nodes: rows.length,
      currentOpen: sum(rows, 'currentOpen'),
      totalOpened: sum(rows, 'totalOpened'),
      requests: sum(routes, 'requests'),
      responses: sum(routes, 'responses')
    }),
    [rows, routes]
  )
  const initialLoading = loading && rows.length === 0

  return (
    <>
      <EuiPageTemplate.Header
        pageTitle="HTTP"
        description={`GET ${HTTP_PATH} · ${cluster.name} (${cluster.address})`}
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
            <EuiSpacer />
          </>
        )}
        <EuiSwitch
          label={`Auto refresh (${REFRESH_INTERVAL_MS / 1000}s) - also records open connections over time`}
          checked={autoRefresh}
          onChange={(e) => setAutoRefresh(e.target.checked)}
        />
        <EuiSpacer />
        <EuiFlexGroup gutterSize="m">
          <EuiFlexItem>
            <EuiPanel hasShadow={false} hasBorder>
              <EuiStat title={formatNumber(totals.nodes)} description="Nodes" titleSize="s" isLoading={initialLoading} />
            </EuiPanel>
          </EuiFlexItem>
          <EuiFlexItem>
            <EuiPanel hasShadow={false} hasBorder>
              <EuiStat title={formatNumber(totals.currentOpen)} description="Current open connections" titleSize="s" isLoading={initialLoading} />
            </EuiPanel>
          </EuiFlexItem>
          <EuiFlexItem>
            <EuiPanel hasShadow={false} hasBorder>
              <EuiStat title={formatNumber(totals.totalOpened)} description="Total opened" titleSize="s" isLoading={initialLoading} />
            </EuiPanel>
          </EuiFlexItem>
          {routes.length > 0 && (
            <>
              <EuiFlexItem>
                <EuiPanel hasShadow={false} hasBorder>
                  <EuiStat title={formatNumber(totals.requests)} description="Requests" titleSize="s" isLoading={initialLoading} />
                </EuiPanel>
              </EuiFlexItem>
              <EuiFlexItem>
                <EuiPanel hasShadow={false} hasBorder>
                  <EuiStat title={formatNumber(totals.responses)} description="Responses" titleSize="s" isLoading={initialLoading} />
                </EuiPanel>
              </EuiFlexItem>
            </>
          )}
        </EuiFlexGroup>
        <EuiSpacer />
        <EuiFlexGroup gutterSize="m" responsive>
          <EuiFlexItem>
            <BarChart title="Current open connections per node" rows={rows} valueField="currentOpen" format={formatNumber} color="#54B399" />
          </EuiFlexItem>
          <EuiFlexItem>
            <BarChart title="Total opened connections per node" rows={rows} valueField="totalOpened" format={formatNumber} color="#6092C0" />
          </EuiFlexItem>
        </EuiFlexGroup>
        <EuiSpacer />
        <ConnectionsChart history={history} rows={rows} />
        <EuiSpacer size="xl" />
        <EuiTitle size="s">
          <h3>HTTP stats per node</h3>
        </EuiTitle>
        <EuiSpacer size="s" />
        <EuiInMemoryTable
          tableCaption="HTTP statistics per node"
          items={nodeCols.applyExclude(rows)}
          itemId="id"
          columns={nodeCols.visibleColumns}
          search={{ box: { incremental: true, placeholder: 'Search nodes…' }, toolsRight: nodeCols.tools }}
          sorting={{ sort: { field: 'node', direction: 'asc' } }}
          loading={initialLoading}
          message={loading ? 'Loading…' : 'No nodes found'}
        />
        {clients.length > 0 && (
          <>
            <EuiSpacer size="xl" />
            <EuiTitle size="s">
              <h3>HTTP clients ({clients.length})</h3>
            </EuiTitle>
            <EuiSpacer size="s" />
            <EuiButtonGroup
              legend="Number of clients in the chart"
              buttonSize="compressed"
              options={TOP_OPTIONS}
              idSelected={clientsTop}
              onChange={setClientsTop}
            />
            <EuiSpacer size="s" />
            <EuiFlexGroup gutterSize="s" alignItems="center" wrap responsive={false}>
              <EuiFlexItem grow={false} style={{ minWidth: 280 }}>
                <EuiFieldSearch
                  compressed
                  incremental
                  placeholder="Filter by client IP or node…"
                  aria-label="Filter clients and nodes"
                  value={flowText}
                  onChange={(e) => setFlowText(e.target.value)}
                />
              </EuiFlexItem>
              {flowClient && (
                <EuiFlexItem grow={false}>
                  <EuiBadge
                    color="hollow"
                    iconType="cross"
                    iconSide="right"
                    onClick={() => setFlowClient(null)}
                    onClickAriaLabel={`Remove client filter ${flowClient}`}
                  >
                    Client: {flowClient}
                  </EuiBadge>
                </EuiFlexItem>
              )}
              {flowNode && (
                <EuiFlexItem grow={false}>
                  <EuiBadge
                    color="hollow"
                    iconType="cross"
                    iconSide="right"
                    onClick={() => setFlowNode(null)}
                    onClickAriaLabel={`Remove node filter ${flowNode}`}
                  >
                    Node: {flowNode}
                  </EuiBadge>
                </EuiFlexItem>
              )}
              {flowFiltered && (
                <EuiFlexItem grow={false}>
                  <EuiButtonEmpty size="xs" onClick={clearFlowFilters}>
                    Clear filters
                  </EuiButtonEmpty>
                </EuiFlexItem>
              )}
              <EuiFlexItem grow={false}>
                <EuiText size="xs" color="subdued">
                  {flowFiltered
                    ? `${flowClients.length} of ${clients.length} connections`
                    : 'Click a client or node in the diagram to filter'}
                </EuiText>
              </EuiFlexItem>
            </EuiFlexGroup>
            <EuiSpacer size="s" />
            <FlowChart
              title="Top clients by request count (client → node)"
              links={flows}
              color="#9170B8"
              selectedClient={flowClient}
              selectedNode={flowNode}
              onSelectClient={toggleFlowClient}
              onSelectNode={toggleFlowNode}
            />
            <EuiSpacer size="s" />
            <EuiInMemoryTable
              tableCaption="HTTP clients"
              items={clientCols.applyExclude(flowClients)}
              itemId="id"
              columns={clientCols.visibleColumns}
              search={{ box: { incremental: true, placeholder: 'Search clients…' }, toolsRight: clientCols.tools }}
              sorting={{ sort: { field: 'requestCount', direction: 'desc' } }}
              pagination={{ initialPageSize: 20, pageSizeOptions: [20, 50, 100] }}
            />
          </>
        )}
        {routes.length > 0 && (
          <>
            <EuiSpacer size="xl" />
            <EuiTitle size="s">
              <h3>HTTP routes (all nodes)</h3>
            </EuiTitle>
            <EuiSpacer size="s" />
            <EuiFlexGroup gutterSize="m" alignItems="center" wrap responsive={false}>
              <EuiFlexItem grow={false}>
                <EuiButtonGroup
                  legend="Number of routes in the chart"
                  buttonSize="compressed"
                  options={TOP_OPTIONS}
                  idSelected={routesTop}
                  onChange={setRoutesTop}
                />
              </EuiFlexItem>
              <EuiFlexItem grow={false}>
                <EuiButtonGroup
                  legend="Route filter"
                  buttonSize="compressed"
                  options={ROUTE_FILTERS}
                  idSelected={routeFilter}
                  onChange={setRouteFilter}
                />
              </EuiFlexItem>
              <EuiFlexItem grow={false}>
                <EuiText size="xs" color="subdued">
                  {filteredRoutes.length} of {routes.length} routes
                </EuiText>
              </EuiFlexItem>
            </EuiFlexGroup>
            <EuiSpacer size="s" />
            {hiddenRoutes.length > 0 && (
              <>
                <EuiFlexGroup gutterSize="xs" alignItems="center" wrap responsive={false}>
                  <EuiFlexItem grow={false}>
                    <EuiText size="xs" color="subdued">Hidden from chart (click to show):</EuiText>
                  </EuiFlexItem>
                  {hiddenRoutes.map((route) => (
                    <EuiFlexItem grow={false} key={route}>
                      <EuiBadge
                        iconType="eyeSlash"
                        onClick={() => setHiddenRoutes((h) => h.filter((x) => x !== route))}
                        onClickAriaLabel={`Show route ${route}`}
                      >
                        {route}
                      </EuiBadge>
                    </EuiFlexItem>
                  ))}
                  <EuiFlexItem grow={false}>
                    <EuiButtonEmpty size="xs" onClick={() => setHiddenRoutes([])}>
                      Show all
                    </EuiButtonEmpty>
                  </EuiFlexItem>
                </EuiFlexGroup>
                <EuiSpacer size="s" />
              </>
            )}
            <BarChart
              title="Top routes by request count"
              rows={topRoutes}
              valueField="requests"
              format={formatNumber}
              color="#54B399"
              rowClickHint="Click to hide this route"
              onRowClick={(r) => setHiddenRoutes((h) => (h.includes(r.node) ? h : [...h, r.node]))}
            />
            <EuiSpacer size="s" />
            <EuiText size="xs" color="subdued">
              Expand a route to see its handling time and size histograms. Percentiles are upper bounds of the histogram buckets.
            </EuiText>
            <EuiSpacer size="s" />
            <EuiInMemoryTable
              tableCaption="HTTP route statistics"
              items={routeCols.applyExclude(filteredRoutes)}
              itemId="id"
              columns={[
                ...routeCols.visibleColumns,
                {
                  isExpander: true,
                  align: 'right',
                  width: '40px',
                  name: '',
                  render: (item) => (
                    <EuiButtonIcon
                      onClick={() => toggleRoute(item.id)}
                      aria-label={expanded[item.id] ? 'Collapse' : 'Expand'}
                      iconType={expanded[item.id] ? 'chevronSingleDown' : 'chevronSingleRight'}
                    />
                  )
                }
              ]}
              itemIdToExpandedRowMap={expandedRows}
              search={{ box: { incremental: true, placeholder: 'Search routes…' }, toolsRight: routeCols.tools }}
              sorting={{ sort: { field: 'requests', direction: 'desc' } }}
              pagination={{ initialPageSize: 20, pageSizeOptions: [20, 50, 100] }}
            />
          </>
        )}
      </EuiPageTemplate.Section>
    </>
  )
}
