import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  EuiButton,
  EuiCallOut,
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
const TRANSPORT_PATH = '_nodes/stats/transport'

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
const formatRate = (bytesPerSec) => (bytesPerSec == null ? '-' : `${formatBytes(bytesPerSec)}/s`)

// _nodes/stats/transport -> rows, one per node
function flattenTransport(response, previous) {
  const rows = []
  Object.entries((response && response.nodes) || {}).forEach(([id, n]) => {
    const t = n.transport || {}
    const prev = previous && previous.stats[id]
    const seconds = previous ? (previous.time ? (Date.now() - previous.time) / 1000 : 0) : 0
    const rate = (cur, old) =>
      prev && seconds > 0 && cur != null && old != null && cur >= old ? (cur - old) / seconds : null
    rows.push({
      id,
      node: n.name || id,
      ip: n.ip || n.host || '',
      serverOpen: t.server_open,
      outbound: t.total_outbound_connections,
      rxCount: t.rx_count,
      rxSize: t.rx_size_in_bytes,
      txCount: t.tx_count,
      txSize: t.tx_size_in_bytes,
      rxRate: prev ? rate(t.rx_size_in_bytes, prev.rxSize) : null,
      txRate: prev ? rate(t.tx_size_in_bytes, prev.txSize) : null
    })
  })
  return rows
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

// Line charts of the throughput per node (one chart per node, shared scale) collected while auto refresh is enabled
function NodeThroughput({ node, history, max, width, height, pad }) {
  const x = (i) => pad + (history.length > 1 ? (i / (history.length - 1)) * (width - 2 * pad) : 0)
  const y = (v) => height - pad - (v / max) * (height - 2 * pad)
  const line = (field) => {
    let d = ''
    let gap = true
    history.forEach((p, i) => {
      const s = p.nodes[node.id]
      if (!s) {
        gap = true
        return
      }
      d += `${gap ? 'M' : 'L'}${x(i).toFixed(1)},${y(s[field]).toFixed(1)} `
      gap = false
    })
    return d
  }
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
            <span style={{ color: '#54B399' }}>■</span> {formatRate(last ? last.rx : null)} &nbsp;
            <span style={{ color: '#6092C0' }}>■</span> {formatRate(last ? last.tx : null)}
          </EuiText>
        </EuiFlexItem>
      </EuiFlexGroup>
      <svg viewBox={`0 0 ${width} ${height}`} width="100%" height={height} preserveAspectRatio="none" role="img">
        <title>{`Transport throughput of ${node.node}`}</title>
        <line x1={pad} x2={width - pad} y1={height - pad} y2={height - pad} stroke="rgba(128,128,128,0.4)" />
        <path d={line('rx')} fill="none" stroke="#54B399" strokeWidth="2" vectorEffect="non-scaling-stroke" />
        <path d={line('tx')} fill="none" stroke="#6092C0" strokeWidth="2" vectorEffect="non-scaling-stroke" />
      </svg>
    </EuiPanel>
  )
}

function ThroughputChart({ history, rows }) {
  const width = 400
  const height = 100
  const pad = 4
  const nodes = [...rows].sort((a, b) => a.node.localeCompare(b.node))
  const max = Math.max(
    1,
    ...history.flatMap((p) => Object.values(p.nodes).map((s) => Math.max(s.rx, s.tx)))
  )

  return (
    <EuiPanel hasShadow={false} hasBorder>
      <EuiFlexGroup alignItems="center" gutterSize="m" responsive={false}>
        <EuiFlexItem>
          <EuiTitle size="xxs">
            <h4>Transport throughput by node</h4>
          </EuiTitle>
        </EuiFlexItem>
        <EuiFlexItem grow={false}>
          <EuiText size="xs">
            <span style={{ color: '#54B399' }}>■</span> received &nbsp;
            <span style={{ color: '#6092C0' }}>■</span> sent &nbsp; max {formatRate(max)}
          </EuiText>
        </EuiFlexItem>
      </EuiFlexGroup>
      <EuiSpacer size="s" />
      {history.length < 2 ? (
        <EuiText size="s" color="subdued">
          Enable auto refresh to collect throughput samples.
        </EuiText>
      ) : (
        <EuiFlexGrid columns={2} gutterSize="s">
          {nodes.map((n) => (
            <EuiFlexItem key={n.id}>
              <NodeThroughput node={n} history={history} max={max} width={width} height={height} pad={pad} />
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
  { field: 'serverOpen', name: 'Server open', sortable: true, dataType: 'number', render: formatNumber },
  { field: 'outbound', name: 'Outbound conns', sortable: true, dataType: 'number', render: formatNumber },
  { field: 'rxCount', name: 'Rx count', sortable: true, dataType: 'number', render: formatNumber },
  { field: 'rxSize', name: 'Rx size', sortable: true, dataType: 'number', render: formatBytes },
  { field: 'rxRate', name: 'Rx rate', sortable: true, dataType: 'number', render: formatRate },
  { field: 'txCount', name: 'Tx count', sortable: true, dataType: 'number', render: formatNumber },
  { field: 'txSize', name: 'Tx size', sortable: true, dataType: 'number', render: formatBytes },
  { field: 'txRate', name: 'Tx rate', sortable: true, dataType: 'number', render: formatRate }
]

const sum = (rows, field) => rows.reduce((acc, r) => acc + (r[field] || 0), 0)

export default function Transport({ cluster }) {
  const [rows, setRows] = useState([])
  const [history, setHistory] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [autoRefresh, setAutoRefresh] = useState(false)
  const previous = useRef(null)
  const { visibleColumns, tools, applyExclude } = useColumnsPicker('elcat.transport.columns', columns, ['node'])

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const res = await window.elcat.get(cluster.name, TRANSPORT_PATH)
      const next = flattenTransport(res, previous.current)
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
          if (r.rxRate != null || r.txRate != null) point[r.id] = { rx: r.rxRate || 0, tx: r.txRate || 0 }
        })
        setHistory((h) => [...h, { nodes: point }].slice(-60))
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
      serverOpen: sum(rows, 'serverOpen'),
      outbound: sum(rows, 'outbound'),
      rxSize: sum(rows, 'rxSize'),
      txSize: sum(rows, 'txSize')
    }),
    [rows]
  )

  return (
    <>
      <EuiPageTemplate.Header
        pageTitle="Transport"
        description={`GET ${TRANSPORT_PATH} · ${cluster.name} (${cluster.address})`}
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
          label={`Auto refresh (${REFRESH_INTERVAL_MS / 1000}s) - also records throughput rates`}
          checked={autoRefresh}
          onChange={(e) => setAutoRefresh(e.target.checked)}
        />
        <EuiSpacer />
        <EuiFlexGroup gutterSize="m">
          <EuiFlexItem>
            <EuiPanel hasShadow={false} hasBorder>
              <EuiStat title={formatNumber(totals.nodes)} description="Nodes" titleSize="s" isLoading={loading && rows.length === 0} />
            </EuiPanel>
          </EuiFlexItem>
          <EuiFlexItem>
            <EuiPanel hasShadow={false} hasBorder>
              <EuiStat title={formatNumber(totals.serverOpen)} description="Server connections open" titleSize="s" isLoading={loading && rows.length === 0} />
            </EuiPanel>
          </EuiFlexItem>
          <EuiFlexItem>
            <EuiPanel hasShadow={false} hasBorder>
              <EuiStat title={formatNumber(totals.outbound)} description="Outbound connections" titleSize="s" isLoading={loading && rows.length === 0} />
            </EuiPanel>
          </EuiFlexItem>
          <EuiFlexItem>
            <EuiPanel hasShadow={false} hasBorder>
              <EuiStat title={formatBytes(totals.rxSize)} description="Received" titleSize="s" isLoading={loading && rows.length === 0} />
            </EuiPanel>
          </EuiFlexItem>
          <EuiFlexItem>
            <EuiPanel hasShadow={false} hasBorder>
              <EuiStat title={formatBytes(totals.txSize)} description="Sent" titleSize="s" isLoading={loading && rows.length === 0} />
            </EuiPanel>
          </EuiFlexItem>
        </EuiFlexGroup>
        <EuiSpacer />
        <EuiFlexGroup gutterSize="m" responsive>
          <EuiFlexItem>
            <BarChart title="Received per node" rows={rows} valueField="rxSize" format={formatBytes} color="#54B399" />
          </EuiFlexItem>
          <EuiFlexItem>
            <BarChart title="Sent per node" rows={rows} valueField="txSize" format={formatBytes} color="#6092C0" />
          </EuiFlexItem>
        </EuiFlexGroup>
        <EuiSpacer />
        <ThroughputChart history={history} rows={rows} />
        <EuiSpacer size="xl" />
        <EuiTitle size="s">
          <h3>Transport stats per node</h3>
        </EuiTitle>
        <EuiSpacer size="s" />
        <EuiInMemoryTable
          tableCaption="Transport statistics per node"
          items={applyExclude(rows)}
          itemId="id"
          columns={visibleColumns}
          search={{ box: { incremental: true, placeholder: 'Search nodes…' }, toolsRight: tools }}
          sorting={{ sort: { field: 'node', direction: 'asc' } }}
          loading={loading && rows.length === 0}
          message={loading ? 'Loading…' : 'No nodes found'}
        />
      </EuiPageTemplate.Section>
    </>
  )
}
