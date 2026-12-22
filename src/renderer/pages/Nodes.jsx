import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  EuiAccordion,
  EuiButton,
  EuiBadge,
  EuiBasicTable,
  EuiButtonEmpty,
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
  EuiFormRow,
  EuiGlobalToastList,
  EuiIcon,
  EuiInMemoryTable,
  EuiPageTemplate,
  EuiPanel,
  EuiProgress,
  EuiSelect,
  EuiSpacer,
  EuiStat,
  EuiSwitch,
  EuiText,
  EuiTitle,
  EuiToolTip
} from '@elastic/eui'
import { useColumnsPicker } from '../ColumnsPicker'
import { EsError } from '../EsError'
import AnimatedProgress from '../AnimatedProgress'

const REFRESH_INTERVAL_MS = 5000
const HISTORY_LIMIT = 60
const COLUMNS_KEY = 'elcat.nodes.columns'
const HIDE_EMPTY_KEY = 'elcat.nodes.hideEmpty'
// all metrics of the nodes stats API (https://www.elastic.co/docs/api/elasticsearch/operation/operation-nodes-stats)
const NODES_STATS_PATH = '_nodes/stats'

const MASTER_PATH = '_cat/master?format=json'

const ATTRS_PATH = '_cat/nodeattrs?format=json&h=node,id,host,ip,port,attr,value'

const ROUTING_PATH =
  '_cluster/state/routing_table?filter_path=routing_table.indices.*.shards.*.node,routing_table.indices.*.shards.*.primary'

const SHARDS_PATH = '_cat/shards?format=json&bytes=b&h=index,shard,prirep,state,store,id,node'

const DATA_STREAMS_PATH = '_data_stream?filter_path=data_streams.name,data_streams.indices.index_name'

const REROUTE_PATH = '_cluster/reroute'

const STATE_COLORS = {
  STARTED: 'success',
  INITIALIZING: 'warning',
  RELOCATING: 'primary',
  UNASSIGNED: 'danger'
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
      diskUsed: fs.total_in_bytes != null && fs.available_in_bytes != null ? fs.total_in_bytes - fs.available_in_bytes : null,
      diskPercent:
        fs.total_in_bytes > 0 && fs.available_in_bytes != null
          ? Math.round(((fs.total_in_bytes - fs.available_in_bytes) / fs.total_in_bytes) * 100)
          : null,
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

// backing index of a data stream: .ds-<name>-<yyyy.MM.dd>-<generation> (.fs- for the failure store)
const BACKING_INDEX = /^\.(?:ds|fs)-(.+)-\d{4}\.\d{2}\.\d{2}-\d+$/

// _data_stream -> { <backing index>: <data stream> }
function mapDataStreams(response) {
  const map = {}
  ;((response && response.data_streams) || []).forEach((ds) => {
    ;(ds.indices || []).forEach((i) => {
      map[i.index_name] = ds.name
    })
  })
  return map
}

const dataStreamOf = (index, map) => map[index] || (BACKING_INDEX.exec(index) || [])[1] || null

const isDataNode = (n) => (n.roles || []).some((r) => r === 'data' || r.startsWith('data_'))

const moveBody = (item, fromNode, toNode) => ({
  commands: [{ move: { index: item.index, shard: item.shard, from_node: fromNode, to_node: toNode } }]
})

function DiskUsage({ cluster, row, nodeRows }) {
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(null)
  const [shards, setShards] = useState(null)
  const [grouped, setGrouped] = useState(false)
  const [moving, setMoving] = useState(null) // the shard item to move
  const [toNode, setToNode] = useState('')
  const [applying, setApplying] = useState(false)
  const [toasts, setToasts] = useState([])

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const [res, streams] = await Promise.all([
        window.elcat.get(cluster.name, SHARDS_PATH),
        // data streams are optional: without them the name is derived from the backing index name
        window.elcat.get(cluster.name, DATA_STREAMS_PATH).catch(() => null)
      ])
      const map = mapDataStreams(streams)
      const all = Array.isArray(res) ? res : []
      // every copy (primary and replicas) of a shard, to see where the shard can be moved
      const copiesOf = {}
      all.forEach((s) => {
        const k = `${s.index}/${s.shard}`
        ;(copiesOf[k] || (copiesOf[k] = [])).push(s)
      })
      const items = all
        .filter((s) => s.id === row.id)
        .map((s) => {
          const store = s.store == null || s.store === '' ? null : Number(s.store)
          const copies = (copiesOf[`${s.index}/${s.shard}`] || [])
            .filter((c) => c !== s)
            .map((c) => ({
              id: c.id || null,
              node: c.node || null,
              type: c.prirep === 'p' ? 'primary' : 'replica',
              state: c.state
            }))
            .sort((a, b) => (a.type === b.type ? 0 : a.type === 'primary' ? -1 : 1))
          return {
            key: `${s.index}:${s.shard}:${s.prirep}`,
            dataStream: dataStreamOf(s.index, map),
            index: s.index,
            shard: Number(s.shard),
            type: s.prirep === 'p' ? 'primary' : s.prirep === 'r' ? 'replica' : s.prirep,
            state: s.state,
            size: Number.isNaN(store) ? null : store,
            indices: 1,
            copies,
            copiesText: copies.map((c) => `${c.node || 'unassigned'} ${c.type} ${c.state}`).join(', ')
          }
        })
      setShards(items)
      setError(null)
    } catch (e) {
      setError(e.message)
    } finally {
      setLoading(false)
    }
  }, [cluster.name, row.id])

  const onToggle = (isOpen) => {
    if (isOpen) load()
  }

  const addToast = (color, title, text, toastLifeTimeMs) =>
    setToasts((t) => [...t, { id: `${Date.now()}-${t.length}`, color, title, text, toastLifeTimeMs }])

  const moveShard = async () => {
    const body = moveBody(moving, row.node, toNode)
    setApplying(true)
    try {
      await window.elcat.post(cluster.name, REROUTE_PATH, body)
      addToast('success', 'Shard move scheduled', `${moving.index} [${moving.shard}]: ${row.node} → ${toNode}`)
    } catch (e) {
      addToast('danger', 'Failed to move shard', <EsError message={e.message} />, 30000)
    } finally {
      setApplying(false)
      setMoving(null)
      load()
    }
  }

  // all other nodes with the info that decides whether the shard can go there
  const candidates = useMemo(() => {
    if (!moving) return []
    const copyByNode = {}
    moving.copies.forEach((c) => {
      if (c.id) copyByNode[c.id] = c
    })
    const others = (nodeRows || []).filter((n) => n.id !== row.id)
    const data = others.filter(isDataNode)
    return (data.length ? data : others)
      .map((n) => {
        const copy = copyByNode[n.id] || null
        return {
          id: n.id,
          node: n.node,
          copy,
          diskAvailable: n.diskAvailable,
          diskPercent: n.diskPercent,
          enoughSpace: n.diskAvailable == null || moving.size == null ? null : n.diskAvailable > moving.size,
          canMove: !copy
        }
      })
      .sort((a, b) => Number(b.canMove) - Number(a.canMove) || (b.diskAvailable || 0) - (a.diskAvailable || 0))
  }, [moving, nodeRows, row.id])

  const openMove = (item) => {
    setMoving(item)
    setToNode('')
  }

  // preselect the node with the most free disk space among the ones without a copy of the shard
  useEffect(() => {
    if (!moving) return
    const first = candidates.find((c) => c.canMove)
    setToNode(first ? first.node : '')
  }, [moving, candidates])

  const items = useMemo(() => {
    if (!shards) return []
    if (!grouped) return shards
    // data stream + shard number: the backing indices are summed up
    const groups = {}
    shards.forEach((s) => {
      const name = s.dataStream || s.index
      const key = `${name}:${s.shard}:${s.type}`
      const g = groups[key] || (groups[key] = { key, dataStream: s.dataStream, index: name, shard: s.shard, type: s.type, state: s.state, size: 0, indices: 0 })
      g.size += s.size || 0
      g.indices += 1
    })
    return Object.values(groups)
  }, [shards, grouped])

  const total = useMemo(() => (shards || []).reduce((acc, s) => acc + (s.size || 0), 0), [shards])

  const tableColumns = [
    {
      field: 'dataStream',
      name: 'Data stream',
      sortable: true,
      render: (v, item) => v || <EuiText size="xs" color="subdued">{item.index} (not a data stream)</EuiText>
    },
    grouped
      ? { field: 'indices', name: 'Backing indices', sortable: true, dataType: 'number' }
      : { field: 'index', name: 'Index', sortable: true },
    { field: 'shard', name: 'Shard', sortable: true, dataType: 'number' },
    {
      field: 'type',
      name: 'P/R',
      width: '50px',
      sortable: true,
      render: (v) => (
        <EuiToolTip content={v}>
          <EuiBadge color={v === 'primary' ? 'primary' : 'hollow'}>{v === 'primary' ? 'P' : v === 'replica' ? 'R' : v}</EuiBadge>
        </EuiToolTip>
      )
    },
    {
      field: 'size',
      name: 'Size',
      sortable: true,
      dataType: 'number',
      render: (size) =>
        size == null ? (
          '-'
        ) : (
          <div style={{ minWidth: 140 }}>
            <div>{formatBytes(size)}</div>
            <EuiProgress value={size} max={Math.max(1, total)} size="xs" color="primary" aria-label="Share of the node shards size" />
          </div>
        )
    },
    {
      name: '% of node shards',
      render: (item) => (item.size == null || total === 0 ? '-' : `${((item.size / total) * 100).toFixed(1)}%`)
    },
    ...(grouped
      ? []
      : [
          {
            field: 'state',
            name: 'State',
            sortable: true,
            render: (v) => <EuiBadge color={STATE_COLORS[v] || 'default'}>{v}</EuiBadge>
          },
          {
            field: 'copiesText',
            name: 'Other copies',
            render: (text, item) =>
              item.copies.length === 0 ? (
                <EuiBadge color="warning">no other copy</EuiBadge>
              ) : (
                <EuiFlexGroup direction="column" gutterSize="xs" responsive={false}>
                  {item.copies.map((c, i) => (
                    <EuiFlexItem grow={false} key={`${c.id || 'unassigned'}-${i}`}>
                      <EuiToolTip content={`${c.type} on ${c.node || 'unassigned'} (${c.state})`}>
                        <EuiFlexGroup gutterSize="xs" alignItems="center" responsive={false} wrap={false}>
                          <EuiFlexItem grow={false}>
                            <EuiBadge color={STATE_COLORS[c.state] || 'default'}>{c.type === 'primary' ? 'P' : 'R'}</EuiBadge>
                          </EuiFlexItem>
                          <EuiFlexItem grow={false}>
                            <EuiText size="xs">
                              {c.node || 'unassigned'}
                              {c.state !== 'STARTED' ? ` (${c.state})` : ''}
                            </EuiText>
                          </EuiFlexItem>
                        </EuiFlexGroup>
                      </EuiToolTip>
                    </EuiFlexItem>
                  ))}
                </EuiFlexGroup>
              )
          },
          {
            name: 'Actions',
            width: '90px',
            render: (item) =>
              item.state === 'STARTED' ? (
                <EuiButtonEmpty
                  size="xs"
                  iconType="merge"
                  data-test-subj="moveShardButton"
                  aria-label={`Move shard ${item.shard} of ${item.index} to another node`}
                  onClick={() => openMove(item)}
                >
                  Move
                </EuiButtonEmpty>
              ) : null
          }
        ])
  ]

  const candidateColumns = [
    { field: 'node', name: 'Node' },
    {
      name: 'Copy of this shard',
      render: (c) =>
        c.copy ? (
          <EuiBadge color="danger">
            has {c.copy.type} ({c.copy.state})
          </EuiBadge>
        ) : (
          <EuiBadge color="success">none</EuiBadge>
        )
    },
    {
      name: 'Disk free',
      render: (c) =>
        c.diskAvailable == null ? (
          '-'
        ) : (
          <span>
            {formatBytes(c.diskAvailable)}
            {c.diskPercent != null ? ` (${c.diskPercent}% used)` : ''}
            {c.enoughSpace === false && <EuiBadge color="warning">too small</EuiBadge>}
          </span>
        )
    },
    {
      name: 'Can move here',
      render: (c) => (c.canMove ? 'yes' : 'no (node already holds a copy)')
    }
  ]

  return (
    <EuiPanel hasShadow={false} hasBorder paddingSize="s" style={{ marginBottom: 12 }}>
      <EuiAccordion id={`disk-usage-${row.id}`} buttonContent="Disk usage" onToggle={onToggle} paddingSize="s">
        {loading && !shards && <EuiText size="s" color="subdued">Loading…</EuiText>}
        {error && (
          <EuiCallOut title="Request failed" color="danger" iconType="warning" size="s">
            <p>{error}</p>
          </EuiCallOut>
        )}
        {shards && (
          <>
            <EuiFlexGroup alignItems="center" gutterSize="m" responsive={false} wrap>
              <EuiFlexItem grow={false}>
                <EuiText size="xs" color="subdued">
                  {shards.length} shards on this node · {formatBytes(total)} total · GET {SHARDS_PATH}
                </EuiText>
              </EuiFlexItem>
              <EuiFlexItem grow={false}>
                <EuiSwitch compressed label="Group by data stream + shard" checked={grouped} onChange={(e) => setGrouped(e.target.checked)} />
              </EuiFlexItem>
              <EuiFlexItem grow={false}>
                <EuiButtonIcon iconType="refresh" aria-label="Reload disk usage" onClick={load} isDisabled={loading} />
              </EuiFlexItem>
            </EuiFlexGroup>
            <EuiSpacer size="s" />
            <EuiInMemoryTable
              tableCaption={`Disk usage of ${row.node} per data stream and shard`}
              items={items}
              itemId="key"
              columns={tableColumns}
              search={{ box: { incremental: true, placeholder: 'Search data streams…' } }}
              pagination={{ initialPageSize: 10, pageSizeOptions: [10, 20, 50, 100] }}
              sorting={{ sort: { field: 'size', direction: 'desc' } }}
              loading={loading}
              message="No shards found on this node"
            />
          </>
        )}
      </EuiAccordion>
      {moving && (
        <EuiConfirmModal
          title={`Move shard ${moving.shard} of ${moving.index}?`}
          onCancel={() => setMoving(null)}
          onConfirm={moveShard}
          cancelButtonText="Cancel"
          confirmButtonText="Move"
          buttonColor="warning"
          isLoading={applying}
          confirmButtonDisabled={!toNode}
          style={{ width: 800 }}
        >
          <p>
            {moving.type} shard, {formatBytes(moving.size)} on <strong>{row.node}</strong>
          </p>
          <EuiSpacer size="s" />
          <EuiBasicTable
            tableCaption="Nodes the shard can be moved to"
            items={candidates}
            itemId="id"
            columns={candidateColumns}
            rowProps={(c) => ({ style: c.canMove ? undefined : { opacity: 0.55 } })}
          />
          <EuiSpacer size="s" />
          <EuiFormRow label="Target node" fullWidth>
            <EuiSelect
              fullWidth
              options={candidates.map((c) => ({
                value: c.node,
                text: c.canMove ? c.node : `${c.node} (already holds a copy)`,
                disabled: !c.canMove
              }))}
              value={toNode}
              onChange={(e) => setToNode(e.target.value)}
              hasNoInitialSelection={!toNode}
            />
          </EuiFormRow>
          <EuiSpacer size="s" />
          <p>
            <code>POST {REROUTE_PATH}</code> on {cluster.name} ({cluster.address}) with:
          </p>
          <EuiCodeBlock language="json" fontSize="s" isCopyable>
            {JSON.stringify(moveBody(moving, row.node, toNode), null, 2)}
          </EuiCodeBlock>
        </EuiConfirmModal>
      )}
      <EuiGlobalToastList
        toasts={toasts}
        dismissToast={(toast) => setToasts((t) => t.filter((x) => x.id !== toast.id))}
        toastLifeTimeMs={6000}
      />
    </EuiPanel>
  )
}

const diskColor = (p) => (p >= 90 ? 'danger' : p >= 80 ? 'warning' : 'success')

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
  {
    field: 'diskPercent',
    name: 'Disk used',
    sortable: true,
    dataType: 'number',
    render: (percent, row) =>
      percent == null ? (
        '-'
      ) : (
        <div style={{ minWidth: 140 }}>
          <div>
            {formatBytes(row.diskUsed)} ({percent}%)
          </div>
          <EuiProgress value={percent} max={100} size="s" color={diskColor(percent)} aria-label={`Disk used ${percent}%`} />
        </div>
      )
  },
  { field: 'diskAvailable', name: 'Disk available', sortable: true, dataType: 'number', render: formatBytes },
  { field: 'diskTotal', name: 'Disk total', sortable: true, dataType: 'number', render: formatBytes },
  { field: 'shards', name: 'Total shards', sortable: true, dataType: 'number', render: formatNumber }
]

const attributeColumns = [
  { field: 'node', name: 'Node', sortable: true, render: (name) => <strong>{name}</strong> },
  { field: 'attr', name: 'Attribute', sortable: true },
  { field: 'value', name: 'Value', sortable: true },
  { field: 'host', name: 'Host', sortable: true },
  { field: 'ip', name: 'IP', sortable: true },
  { field: 'port', name: 'Port', sortable: true },
  { field: 'id', name: 'Node ID', sortable: true }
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
function NodeDetails({ row, hideEmpty, cluster, nodeRows }) {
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
    <div style={{ width: '100%', padding: '8px 0' }}>
      <DiskUsage cluster={cluster} row={row} nodeRows={nodeRows} />
      <div style={{ columnWidth: 420, columnGap: 12 }}>
      <StatSection title="node" entries={[['id', row.id], ...general]} />
      {shards.length > 0 && <StatSection title="shards (routing table)" entries={shards} />}
      {rates.length > 0 && <StatSection title="cluster state rates" entries={rates} />}
      {sections.map((s) => (
        <StatSection key={s.key} title={s.key} entries={s.entries} />
      ))}
      </div>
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

export default function Nodes({ cluster }) {
  const [rows, setRows] = useState([])
  const [history, setHistory] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [autoRefresh, setAutoRefresh] = useState(false)
  const [showReadme, setShowReadme] = useState(false)
  const [masterId, setMasterId] = useState(null)
  const [expanded, setExpanded] = useState({})
  const [attributes, setAttributes] = useState([])
  const [hideEmpty, setHideEmpty] = useState(() => localStorage.getItem(HIDE_EMPTY_KEY) === 'true')
  const previous = useRef(null)


  const { visibleColumns, tools, applyExclude } = useColumnsPicker(COLUMNS_KEY, columns, ['node'])

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const [res, routing, master, attrs] = await Promise.all([
        window.elcat.get(cluster.name, NODES_STATS_PATH),
        // shard counts are optional: a failure here must not hide the node stats
        window.elcat.get(cluster.name, ROUTING_PATH).catch(() => null),
        // the master lookup is optional too (there is no master during an election)
        window.elcat.get(cluster.name, MASTER_PATH).catch(() => null),
        // node attributes are optional as well
        window.elcat.get(cluster.name, ATTRS_PATH).catch(() => null)
      ])
      setAttributes(Array.isArray(attrs) ? attrs : [])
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
      if (expanded[r.id]) map[r.id] = <NodeDetails row={r} hideEmpty={hideEmpty} cluster={cluster} nodeRows={rows} />
    })
    return map
  }, [rows, expanded, hideEmpty, cluster])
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
        description={`GET ${NODES_STATS_PATH} + GET ${MASTER_PATH} + GET ${ROUTING_PATH} + GET ${ATTRS_PATH} · ${cluster.name} (${cluster.address})`}
      >
        <div>
        <EuiFlexGroup gutterSize="s" responsive={false} wrap={false} alignItems="center" style={{ overflowX: 'auto' }}>
          <EuiFlexItem grow={false}>
            <EuiButton size="s" iconType="refresh" onClick={load} isLoading={loading}>
              Refresh
            </EuiButton>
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
      <EuiPageTemplate.Section>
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
        <EuiSpacer size="xl" />
        <EuiTitle size="s">
          <h3>Node attributes</h3>
        </EuiTitle>
        <EuiSpacer size="s" />
        <EuiInMemoryTable
          tableCaption="Node attributes"
          items={attributes}
          itemId={(item) => `${item.id}:${item.attr}`}
          columns={attributeColumns}
          search={{ box: { incremental: true, placeholder: 'Search attributes…' } }}
          pagination={{ initialPageSize: 20, pageSizeOptions: [10, 20, 50, 100] }}
          sorting={{ sort: { field: 'node', direction: 'asc' } }}
          loading={initial}
          message={loading ? 'Loading…' : 'No node attributes found'}
        />
      </EuiPageTemplate.Section>
    </>
  )
}
