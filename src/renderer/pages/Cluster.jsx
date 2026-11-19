import React, { useCallback, useEffect, useRef, useState } from 'react'
import {
  EuiBadge,
  EuiButton,
  EuiCallOut,
  EuiDescriptionList,
  EuiFlexGroup,
  EuiFlexItem,
  EuiHealth,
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
import AnimatedProgress from '../AnimatedProgress'
import TimeSeriesChart from '../TimeSeriesChart'

const REFRESH_INTERVAL_MS = 5000
const STATS_PATH = '_cluster/stats'
const HISTORY_LIMIT = 60

const STATUS_COLORS = { green: 'success', yellow: 'warning', red: 'danger' }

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

const formatNumber = (n) => (n == null || Number.isNaN(n) ? '-' : Number(n).toLocaleString())
const formatPercent = (n) => (n == null || Number.isNaN(n) ? '-' : `${Math.round(n)}%`)
const formatMillis = (ms) => {
  if (ms == null) return '-'
  const s = Math.floor(ms / 1000)
  const d = Math.floor(s / 86400)
  const h = Math.floor((s % 86400) / 3600)
  const m = Math.floor((s % 3600) / 60)
  if (d > 0) return `${d}d ${h}h`
  if (h > 0) return `${h}h ${m}m`
  return `${m}m ${s % 60}s`
}
const formatCount = (n) => (n == null ? '-' : String(Math.round(n * 10) / 10))
const formatTook = (ms) => (ms == null ? '-' : ms < 1000 ? `${Math.round(ms * 10) / 10} ms` : formatMillis(ms))

// _cluster/stats reports the CPU percent as a sum over all nodes, so it is divided by the node count
const avgCpu = (nodes) =>
  nodes && nodes.process && nodes.process.cpu && nodes.process.cpu.percent != null
    ? nodes.process.cpu.percent / Math.max(1, (nodes.count && nodes.count.total) || 1)
    : null

// Sorted [{ name, count }] from an object of { name: count } or { name: { count } }
function countsOf(obj) {
  return Object.entries(obj || {})
    .map(([name, v]) => ({ name, count: v && typeof v === 'object' ? v.count || 0 : v || 0 }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
}

// "a (1), b (2)" from an object of { name: count }
function joinCounts(obj) {
  const text = Object.entries(obj || {})
    .map(([k, v]) => `${k} (${v && typeof v === 'object' ? (v.total ?? v.count ?? JSON.stringify(v)) : v})`)
    .join(', ')
  return text || '-'
}

const tookText = (t) => (t ? `${formatTook(t.avg)} / ${formatTook(t.p90)} / ${formatTook(t.max)}` : '-')


function Stat({ title, description, loading }) {
  return (
    <EuiPanel hasShadow={false} hasBorder>
      <EuiStat title={title} description={description} titleSize="s" isLoading={loading} />
    </EuiPanel>
  )
}

function InfoPanel({ title, items, children }) {
  return (
    <EuiPanel hasShadow={false} hasBorder>
      <EuiTitle size="xxs">
        <h4>{title}</h4>
      </EuiTitle>
      <EuiSpacer size="s" />
      <EuiDescriptionList type="column" compressed listItems={items} />
      {children}
    </EuiPanel>
  )
}

function BarList({ title, items, color, format = formatNumber, emptyText = 'No data' }) {
  const max = Math.max(1, ...items.map((i) => i.count))
  return (
    <EuiPanel hasShadow={false} hasBorder>
      <EuiTitle size="xxs">
        <h4>{title}</h4>
      </EuiTitle>
      <EuiSpacer size="s" />
      {items.length === 0 && (
        <EuiText size="s" color="subdued">
          {emptyText}
        </EuiText>
      )}
      {items.map((i) => (
        <div key={i.name} style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}>
          <div
            style={{ width: 160, flex: 'none', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
            title={i.name}
          >
            <EuiText size="xs">{i.name}</EuiText>
          </div>
          <EuiToolTip content={`${i.name}: ${format(i.count)}`} display="block" anchorProps={{ style: { flex: 1 } }}>
            <div>
              <AnimatedProgress value={i.count} max={max} size="m" color={color} aria-label={i.name} />
            </div>
          </EuiToolTip>
          <div style={{ width: 90, flex: 'none', textAlign: 'right' }}>
            <EuiText size="xs">{format(i.count)}</EuiText>
          </div>
        </div>
      ))}
    </EuiPanel>
  )
}

function UsageBar({ title, value, max, label, color }) {
  return (
    <EuiPanel hasShadow={false} hasBorder>
      <EuiTitle size="xxs">
        <h4>{title}</h4>
      </EuiTitle>
      <EuiSpacer size="s" />
      <AnimatedProgress value={value} max={max || 1} size="m" color={color} aria-label={title} />
      <EuiSpacer size="xs" />
      <EuiText size="xs" color="subdued">
        {label}
      </EuiText>
    </EuiPanel>
  )
}

const usageColor = (pct) => (pct >= 85 ? 'danger' : pct >= 70 ? 'warning' : 'success')

const versionColumns = [
  { field: 'name', name: 'Version', sortable: true },
  { field: 'count', name: 'Nodes', sortable: true, dataType: 'number' }
]
const pluginColumns = [
  { field: 'name', name: 'Plugin', sortable: true },
  { field: 'version', name: 'Version', sortable: true },
  { field: 'description', name: 'Description' }
]
const processorColumns = [
  { field: 'name', name: 'Processor', sortable: true },
  { field: 'count', name: 'Count', sortable: true, dataType: 'number', render: formatNumber },
  { field: 'failed', name: 'Failed', sortable: true, dataType: 'number', render: formatNumber },
  { field: 'current', name: 'Current', sortable: true, dataType: 'number', render: formatNumber },
  { field: 'timeMs', name: 'Total time', sortable: true, dataType: 'number', render: formatTook },
  { field: 'avgMs', name: 'Avg time', sortable: true, dataType: 'number', render: formatTook }
]
const jvmColumns = [
  { field: 'version', name: 'JVM version', sortable: true },
  { field: 'vmName', name: 'VM', sortable: true },
  { field: 'vmVendor', name: 'Vendor', sortable: true },
  { field: 'bundled', name: 'Bundled JDK', sortable: true, render: (v) => (v == null ? '-' : String(v)) },
  { field: 'usingBundled', name: 'Using bundled', sortable: true, render: (v) => (v == null ? '-' : String(v)) },
  { field: 'count', name: 'Nodes', sortable: true, dataType: 'number' }
]
const fieldTypeColumns = [
  { field: 'name', name: 'Field type', sortable: true },
  { field: 'count', name: 'Fields', sortable: true, dataType: 'number', render: formatNumber },
  { field: 'indexCount', name: 'Indices', sortable: true, dataType: 'number', render: formatNumber },
  { field: 'scriptCount', name: 'Scripted', sortable: true, dataType: 'number', render: formatNumber }
]
const indexVersionColumns = [
  { field: 'version', name: 'Index version', sortable: true },
  { field: 'indexCount', name: 'Indices', sortable: true, dataType: 'number', render: formatNumber },
  { field: 'primaryShards', name: 'Primary shards', sortable: true, dataType: 'number', render: formatNumber },
  { field: 'primaryBytes', name: 'Primary size', sortable: true, dataType: 'number', render: formatBytes }
]
const analysisColumns = [
  { field: 'kind', name: 'Kind', sortable: true },
  { field: 'name', name: 'Name', sortable: true },
  { field: 'count', name: 'Usages', sortable: true, dataType: 'number', render: formatNumber },
  { field: 'indexCount', name: 'Indices', sortable: true, dataType: 'number', render: formatNumber }
]
const repositoryColumns = [
  { field: 'name', name: 'Repository type', sortable: true },
  { field: 'count', name: 'Count', sortable: true, dataType: 'number', render: formatNumber },
  { field: 'readWrite', name: 'Read/write', sortable: true, dataType: 'number', render: formatNumber },
  { field: 'readOnly', name: 'Read-only', sortable: true, dataType: 'number', render: formatNumber }
]

export default function Cluster({ cluster }) {
  const [stats, setStats] = useState(null)
  const [history, setHistory] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [autoRefresh, setAutoRefresh] = useState(false)
  const previous = useRef(null)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const res = await window.elcat.get(cluster.name, STATS_PATH)
      const now = Date.now()
      const idx = res.indices || {}
      const nodes = res.nodes || {}
      const prev = previous.current
      const seconds = prev ? (now - prev.time) / 1000 : 0
      const rate = (cur, old) => (prev && seconds > 0 && cur != null && old != null && cur >= old ? (cur - old) / seconds : null)
      const docs = idx.docs ? idx.docs.count : null
      const queryTotal = idx.search ? (idx.search.query_total ?? idx.search.total ?? null) : null
      const indexTotal = idx.indexing ? idx.indexing.index_total : null
      const point = {
        time: now,
        docs,
        storeBytes: idx.store ? idx.store.size_in_bytes : null,
        heapUsed: nodes.jvm && nodes.jvm.mem ? nodes.jvm.mem.heap_used_in_bytes : null,
        cpu: avgCpu(nodes),
        shards: idx.shards ? idx.shards.total : null,
        docsRate: prev ? rate(docs, prev.docs) : null,
        queryRate: prev ? rate(queryTotal, prev.queryTotal) : null
      }
      previous.current = { time: now, docs, queryTotal, indexTotal }
      setStats(res)
      setHistory((h) => [...h, point].slice(-HISTORY_LIMIT))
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

  const idx = (stats && stats.indices) || {}
  const nodes = (stats && stats.nodes) || {}
  const waiting = loading && !stats
  const status = stats && stats.status
  const times = history.map((p) => p.time)
  const col = (field) => history.map((p) => p[field])

  const shardsIdx = idx.shards && idx.shards.index
  const heapUsed = nodes.jvm && nodes.jvm.mem ? nodes.jvm.mem.heap_used_in_bytes : null
  const heapMax = nodes.jvm && nodes.jvm.mem ? nodes.jvm.mem.heap_max_in_bytes : null
  const heapPct = heapUsed != null && heapMax ? (heapUsed / heapMax) * 100 : null
  const fs = nodes.fs || {}
  const fsUsed = fs.total_in_bytes != null && fs.available_in_bytes != null ? fs.total_in_bytes - fs.available_in_bytes : null
  const fsPct = fsUsed != null && fs.total_in_bytes ? (fsUsed / fs.total_in_bytes) * 100 : null
  const os = nodes.os || {}
  const osMem = os.mem || {}
  const osUsedPct = osMem.used_percent
  const cpuTotal = nodes.process && nodes.process.cpu ? nodes.process.cpu.percent : null
  const cpuPct = avgCpu(nodes)
  const fds = (nodes.process && nodes.process.open_file_descriptors) || {}

  const qc = idx.query_cache || {}
  const qcLookups = (qc.hit_count || 0) + (qc.miss_count || 0)
  const qcHitPct = qcLookups ? ((qc.hit_count || 0) / qcLookups) * 100 : null
  const search = idx.search || {}
  const seg = idx.segments || {}
  const segMemoryItems = [
    ['Terms', seg.terms_memory_in_bytes],
    ['Stored fields', seg.stored_fields_memory_in_bytes],
    ['Term vectors', seg.term_vectors_memory_in_bytes],
    ['Norms', seg.norms_memory_in_bytes],
    ['Points', seg.points_memory_in_bytes],
    ['Doc values', seg.doc_values_memory_in_bytes],
    ['Index writer', seg.index_writer_memory_in_bytes],
    ['Version map', seg.version_map_memory_in_bytes],
    ['Fixed bit set', seg.fixed_bit_set_memory_in_bytes]
  ]
    .filter(([, v]) => v != null)
    .map(([name, count]) => ({ name, count }))
  const segFileItems = Object.entries(seg.file_sizes || {})
    .map(([ext, f]) => ({ name: f.description ? `${ext} (${f.description})` : ext, count: f.size_in_bytes || 0 }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 10)
  const pressure = (nodes.indexing_pressure && nodes.indexing_pressure.memory) || null
  const pressureCur = (pressure && pressure.current) || {}
  const pressureTotal = (pressure && pressure.total) || {}
  const pressureLimit = pressure ? pressure.limit_in_bytes : null
  const pressureAll = pressureCur.all_in_bytes
  const pressurePct = pressureAll != null && pressureLimit ? (pressureAll / pressureLimit) * 100 : null
  const pressureItems = pressure
    ? [
        { name: 'Coordinating', count: pressureCur.coordinating_in_bytes || 0 },
        { name: 'Primary', count: pressureCur.primary_in_bytes || 0 },
        { name: 'Replica', count: pressureCur.replica_in_bytes || 0 }
      ]
    : []
  const ingest = nodes.ingest || {}
  const processorRows = Object.entries(ingest.processor_stats || {}).map(([name, p]) => ({
    name,
    count: p.count || 0,
    failed: p.failed || 0,
    current: p.current || 0,
    timeMs: p.time_in_millis,
    avgMs: p.count ? (p.time_in_millis || 0) / p.count : null
  }))
  const ingestCount = processorRows.reduce((acc, p) => acc + p.count, 0)
  const ingestFailed = processorRows.reduce((acc, p) => acc + p.failed, 0)
  const fieldTypeItems = ((idx.mappings && idx.mappings.field_types) || [])
    .map((f) => ({ name: f.name, count: f.count || 0 }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 12)
  const osItems = (os.names || []).map((o) => ({ name: o.name, count: o.count }))
  const versionItems = (nodes.versions || []).map((v) => ({ name: v, count: nodes.count ? nodes.count.total : 0 }))
  const jvmRows = (nodes.jvm && nodes.jvm.versions ? nodes.jvm.versions : []).map((j, i) => ({
    id: i,
    version: j.version,
    vmName: j.vm_name,
    vmVendor: j.vm_vendor,
    bundled: j.bundled_jdk,
    usingBundled: j.using_bundled_jdk,
    count: j.count
  }))
  const pluginRows = (nodes.plugins || []).map((p) => ({
    name: p.name,
    version: p.version,
    description: p.description
  }))

  const analysis = idx.analysis || {}
  const analysisKinds = [
    ['analyzer_types', 'Analyzer type'],
    ['built_in_analyzers', 'Built-in analyzer'],
    ['tokenizer_types', 'Tokenizer type'],
    ['built_in_tokenizers', 'Built-in tokenizer'],
    ['filter_types', 'Filter type'],
    ['built_in_filters', 'Built-in filter'],
    ['char_filter_types', 'Char filter type'],
    ['built_in_char_filters', 'Built-in char filter']
  ]
  const analysisRows = [
    ...analysisKinds.flatMap(([key, kind]) =>
      (analysis[key] || []).map((a) => ({
        id: `${key}/${a.name}`,
        kind,
        name: a.name,
        count: a.count || 0,
        indexCount: a.index_count
      }))
    ),
    ...Object.entries(analysis.synonyms || {}).map(([name, s]) => ({
      id: `synonyms/${name}`,
      kind: 'Synonyms',
      name,
      count: (s && s.count) || 0,
      indexCount: s && s.index_count
    }))
  ]

  const mappings = idx.mappings || {}
  const toFieldRows = (list) =>
    (list || []).map((f) => ({
      name: f.name,
      count: f.count || 0,
      indexCount: f.index_count,
      scriptCount: f.script_count
    }))
  const fieldTypeRows = toFieldRows(mappings.field_types)
  const runtimeFieldRows = toFieldRows(mappings.runtime_field_types)
  const indexVersionRows = (idx.versions || []).map((v) => ({
    version: v.version,
    indexCount: v.index_count,
    primaryShards: v.primary_shard_count,
    primaryBytes: v.total_primary_bytes
  }))
  const repositoryRows = Object.entries((stats && stats.repositories) || {}).map(([name, r]) => ({
    name,
    count: r.count,
    readWrite: r.read_write,
    readOnly: r.read_only
  }))
  const ccsEntries = Object.entries((stats && stats.ccs) || {})
  const searchUsage = [
    ['Query types used', countsOf(search.queries)],
    ['Search sections used', countsOf(search.sections)],
    [
      'Extended search features',
      Object.entries((search.extended && search.extended.section) || {}).flatMap(([section, features]) =>
        countsOf(features).map((f) => ({ name: `${section}: ${f.name}`, count: f.count }))
      )
    ],
    ['Rescorers used', countsOf(search.rescorers)],
    ['Retrievers used', countsOf(search.retrievers)]
  ].filter(([, items]) => items.length > 0)
  const nodeStatus = (stats && stats._nodes) || null

  return (
    <>
      <EuiPageTemplate.Header
        pageTitle="Cluster"
        description={`GET ${STATS_PATH} · ${cluster.name} (${cluster.address})`}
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
          label={`Auto refresh (${REFRESH_INTERVAL_MS / 1000}s) - also records history graphs`}
          checked={autoRefresh}
          onChange={(e) => setAutoRefresh(e.target.checked)}
        />
        <EuiSpacer />
        <EuiFlexGroup gutterSize="m" wrap>
          <EuiFlexItem style={{ minWidth: 180 }}>
            <EuiPanel hasShadow={false} hasBorder>
              <EuiStat
                title={status ? status.toUpperCase() : '-'}
                titleColor={STATUS_COLORS[status] || 'default'}
                description={stats && stats.cluster_name ? `Status · ${stats.cluster_name}` : 'Status'}
                titleSize="s"
                isLoading={waiting}
              />
            </EuiPanel>
          </EuiFlexItem>
          <EuiFlexItem style={{ minWidth: 150 }}>
            <Stat title={formatNumber(nodes.count && nodes.count.total)} description="Nodes" loading={waiting} />
          </EuiFlexItem>
          <EuiFlexItem style={{ minWidth: 150 }}>
            <Stat title={formatNumber(idx.count)} description="Indices" loading={waiting} />
          </EuiFlexItem>
          <EuiFlexItem style={{ minWidth: 150 }}>
            <Stat title={formatNumber(idx.shards && idx.shards.total)} description="Shards" loading={waiting} />
          </EuiFlexItem>
          <EuiFlexItem style={{ minWidth: 150 }}>
            <Stat title={formatNumber(idx.docs && idx.docs.count)} description="Documents" loading={waiting} />
          </EuiFlexItem>
          <EuiFlexItem style={{ minWidth: 150 }}>
            <Stat title={formatBytes(idx.store && idx.store.size_in_bytes)} description="Primary + replica size" loading={waiting} />
          </EuiFlexItem>
        </EuiFlexGroup>
        <EuiSpacer />
        <EuiFlexGroup gutterSize="m" responsive wrap>
          <EuiFlexItem style={{ minWidth: 240 }}>
            <UsageBar
              title="JVM heap"
              value={heapPct}
              max={100}
              color={usageColor(heapPct)}
              label={`${formatBytes(heapUsed)} of ${formatBytes(heapMax)} (${formatPercent(heapPct)})`}
            />
          </EuiFlexItem>
          <EuiFlexItem style={{ minWidth: 240 }}>
            <UsageBar
              title="Disk"
              value={fsPct}
              max={100}
              color={usageColor(fsPct)}
              label={`${formatBytes(fsUsed)} used of ${formatBytes(fs.total_in_bytes)} (${formatPercent(fsPct)})`}
            />
          </EuiFlexItem>
          <EuiFlexItem style={{ minWidth: 240 }}>
            <UsageBar
              title="OS memory"
              value={osUsedPct}
              max={100}
              color={usageColor(osUsedPct)}
              label={`${formatBytes(osMem.used_in_bytes)} of ${formatBytes(osMem.total_in_bytes)} (${formatPercent(osUsedPct)})`}
            />
          </EuiFlexItem>
          <EuiFlexItem style={{ minWidth: 240 }}>
            <UsageBar
              title="CPU (cluster average)"
              value={cpuPct}
              max={100}
              color={usageColor(cpuPct)}
              label={`${formatPercent(cpuPct)} per node · ${formatPercent(cpuTotal)} total over ${formatNumber(nodes.count && nodes.count.total)} nodes · ${formatNumber(os.allocated_processors)} processors`}
            />
          </EuiFlexItem>
        </EuiFlexGroup>
        <EuiSpacer />
        {nodeStatus && nodeStatus.failed > 0 && (
          <>
            <EuiCallOut title="Some nodes did not respond" color="warning" iconType="warning">
              <p>
                {nodeStatus.successful} of {nodeStatus.total} nodes responded, {nodeStatus.failed} failed. The statistics are
                incomplete.
              </p>
            </EuiCallOut>
            <EuiSpacer />
          </>
        )}
        <BarList title="Field types in mappings (top 12)" items={fieldTypeItems} color="#6092C0" />
        <EuiSpacer />
        <EuiFlexGroup gutterSize="m" responsive>
          <EuiFlexItem>
            <EuiPanel hasShadow={false} hasBorder>
              <EuiTitle size="xxs">
                <h4>Shards</h4>
              </EuiTitle>
              <EuiSpacer size="s" />
              <EuiDescriptionList
                type="column"
                compressed
                listItems={[
                  { title: 'Total', description: formatNumber(idx.shards && idx.shards.total) },
                  { title: 'Primaries', description: formatNumber(idx.shards && idx.shards.primaries) },
                  { title: 'Replication', description: formatCount(idx.shards && idx.shards.replication) },
                  {
                    title: 'Per index (min / avg / max)',
                    description: shardsIdx && shardsIdx.shards
                      ? `${formatCount(shardsIdx.shards.min)} / ${formatCount(shardsIdx.shards.avg)} / ${formatCount(shardsIdx.shards.max)}`
                      : '-'
                  },
                  {
                    title: 'Primaries per index (min / avg / max)',
                    description: shardsIdx && shardsIdx.primaries
                      ? `${formatCount(shardsIdx.primaries.min)} / ${formatCount(shardsIdx.primaries.avg)} / ${formatCount(shardsIdx.primaries.max)}`
                      : '-'
                  }
                ]}
              />
            </EuiPanel>
          </EuiFlexItem>
          <EuiFlexItem>
            <EuiPanel hasShadow={false} hasBorder>
              <EuiTitle size="xxs">
                <h4>Index activity (since node start)</h4>
              </EuiTitle>
              <EuiSpacer size="s" />
              <EuiDescriptionList
                type="column"
                compressed
                listItems={[
                  { title: 'Indexed docs', description: formatNumber(idx.indexing && idx.indexing.index_total) },
                  { title: 'Fielddata memory', description: formatBytes(idx.fielddata && idx.fielddata.memory_size_in_bytes) },
                  { title: 'Fielddata evictions', description: formatNumber(idx.fielddata && idx.fielddata.evictions) },
                  { title: 'Completion size', description: formatBytes(idx.completion && idx.completion.size_in_bytes) }
                ]}
              />
            </EuiPanel>
          </EuiFlexItem>
          <EuiFlexItem>
            <EuiPanel hasShadow={false} hasBorder>
              <EuiTitle size="xxs">
                <h4>Nodes</h4>
              </EuiTitle>
              <EuiSpacer size="s" />
              <EuiDescriptionList
                type="column"
                compressed
                listItems={[
                  { title: 'Versions', description: (nodes.versions || []).join(', ') || '-' },
                  {
                    title: 'Operating systems',
                    description: osItems.length ? osItems.map((o) => `${o.name} (${o.count})`).join(', ') : '-'
                  },
                  {
                    title: 'Architectures',
                    description: (os.architectures || []).length
                      ? os.architectures.map((a) => `${a.arch} (${a.count})`).join(', ')
                      : '-'
                  },
                  {
                    title: 'OS names',
                    description: (os.pretty_names || []).length
                      ? os.pretty_names.map((o) => `${o.pretty_name} (${o.count})`).join(', ')
                      : '-'
                  },
                  { title: 'Available processors', description: formatNumber(os.available_processors) },
                  { title: 'Max uptime', description: formatMillis(nodes.jvm && nodes.jvm.max_uptime_in_millis) },
                  {
                    title: 'Packaging',
                    description: (nodes.packaging_types || []).length
                      ? nodes.packaging_types.map((p) => `${p.type}/${p.flavor} (${p.count})`).join(', ')
                      : '-'
                  },
                  { title: 'Discovery types', description: joinCounts(nodes.discovery_types) },
                  { title: 'HTTP types', description: joinCounts(nodes.network_types && nodes.network_types.http_types) },
                  { title: 'Transport types', description: joinCounts(nodes.network_types && nodes.network_types.transport_types) }
                ]}
              />
            </EuiPanel>
          </EuiFlexItem>
        </EuiFlexGroup>
        <EuiSpacer />
        <EuiFlexGroup gutterSize="m" responsive>
          <EuiFlexItem>
            <InfoPanel
              title="Resources (all nodes)"
              items={[
                { title: 'Heap used', description: formatBytes(heapUsed) },
                { title: 'Heap max', description: formatBytes(heapMax) },
                { title: 'JVM threads', description: formatNumber(nodes.jvm && nodes.jvm.threads) },
                { title: 'Disk total', description: formatBytes(fs.total_in_bytes) },
                { title: 'Disk available', description: formatBytes(fs.available_in_bytes) },
                { title: 'Disk free', description: formatBytes(fs.free_in_bytes) },
                { title: 'OS memory used', description: formatBytes(osMem.used_in_bytes) },
                { title: 'OS memory free', description: `${formatBytes(osMem.free_in_bytes)} (${formatPercent(osMem.free_percent)})` },
                { title: 'Allocated processors', description: formatNumber(os.allocated_processors) },
                { title: 'CPU (sum over nodes)', description: formatPercent(cpuTotal) },
                {
                  title: 'Open file descriptors (min / avg / max)',
                  description: `${formatNumber(fds.min)} / ${formatNumber(fds.avg)} / ${formatNumber(fds.max)}`
                }
              ]}
            />
          </EuiFlexItem>
          <EuiFlexItem>
            <InfoPanel
              title="Storage and mappings"
              items={[
                { title: 'Documents', description: formatNumber(idx.docs && idx.docs.count) },
                { title: 'Deleted documents', description: formatNumber(idx.docs && idx.docs.deleted) },
                { title: 'Docs size (total)', description: formatBytes(idx.docs && idx.docs.total_size_in_bytes) },
                { title: 'Store size', description: formatBytes(idx.store && idx.store.size_in_bytes) },
                { title: 'Total data set size', description: formatBytes(idx.store && idx.store.total_data_set_size_in_bytes) },
                { title: 'Reserved', description: formatBytes(idx.store && idx.store.reserved_in_bytes) },
                { title: 'Total fields', description: formatNumber(mappings.total_field_count) },
                { title: 'Deduplicated fields', description: formatNumber(mappings.total_deduplicated_field_count) },
                { title: 'Deduplicated mapping size', description: formatBytes(mappings.total_deduplicated_mapping_size_in_bytes) },
                { title: 'Source modes', description: joinCounts(mappings.source_modes) },
                { title: 'Dense vectors', description: formatNumber(idx.dense_vector && idx.dense_vector.value_count) },
                { title: 'Sparse vectors', description: formatNumber(idx.sparse_vector && idx.sparse_vector.value_count) },
                {
                  title: 'Global ordinals build time',
                  description: formatTook(idx.fielddata && idx.fielddata.global_ordinals && idx.fielddata.global_ordinals.build_time_in_millis)
                }
              ]}
            />
          </EuiFlexItem>
        </EuiFlexGroup>
        <EuiSpacer />
        <EuiFlexGroup gutterSize="m" responsive>
          <EuiFlexItem>
            <InfoPanel
              title="Query cache"
              items={[
                { title: 'Memory size', description: formatBytes(qc.memory_size_in_bytes) },
                { title: 'Cached queries', description: formatNumber(qc.cache_size) },
                { title: 'Total cached (ever)', description: formatNumber(qc.cache_count) },
                { title: 'Lookups', description: formatNumber(qc.total_count) },
                { title: 'Hits', description: formatNumber(qc.hit_count) },
                { title: 'Misses', description: formatNumber(qc.miss_count) },
                { title: 'Evictions', description: formatNumber(qc.evictions) }
              ]}
            >
              <EuiSpacer size="s" />
              <AnimatedProgress
                value={qcHitPct}
                max={100}
                size="m"
                color={qcHitPct == null ? 'subdued' : qcHitPct >= 50 ? 'success' : qcHitPct >= 20 ? 'warning' : 'danger'}
                aria-label="Query cache hit ratio"
              />
              <EuiSpacer size="xs" />
              <EuiText size="xs" color="subdued">
                Hit ratio: {formatPercent(qcHitPct)}
              </EuiText>
            </InfoPanel>
          </EuiFlexItem>
          <EuiFlexItem>
            <InfoPanel
              title="Search"
              items={[
                // newer versions report search usage counters, older ones report query/fetch timings
                ...(search.total != null ? [{ title: 'Search requests (usage)', description: formatNumber(search.total) }] : []),
                ...(search.query_total != null || search.open_contexts != null
                  ? [
                      { title: 'Open contexts', description: formatNumber(search.open_contexts) },
                      { title: 'Query total', description: formatNumber(search.query_total) },
                      { title: 'Query time', description: formatTook(search.query_time_in_millis) },
                      {
                        title: 'Avg query time',
                        description: formatTook(search.query_total ? (search.query_time_in_millis || 0) / search.query_total : null)
                      },
                      { title: 'Query current', description: formatNumber(search.query_current) },
                      { title: 'Fetch total', description: formatNumber(search.fetch_total) },
                      { title: 'Fetch time', description: formatTook(search.fetch_time_in_millis) },
                      { title: 'Fetch current', description: formatNumber(search.fetch_current) },
                      { title: 'Scroll total', description: formatNumber(search.scroll_total) },
                      { title: 'Scroll time', description: formatTook(search.scroll_time_in_millis) },
                      { title: 'Scroll current', description: formatNumber(search.scroll_current) },
                      { title: 'Suggest total', description: formatNumber(search.suggest_total) },
                      { title: 'Suggest time', description: formatTook(search.suggest_time_in_millis) }
                    ]
                  : []),
                ...(search.total == null && search.query_total == null
                  ? [{ title: 'Search stats', description: 'not reported by this cluster' }]
                  : [])
              ]}
            />
          </EuiFlexItem>
          <EuiFlexItem>
            <InfoPanel
              title="Segments"
              items={[
                { title: 'Count', description: formatNumber(seg.count) },
                { title: 'Memory', description: formatBytes(seg.memory_in_bytes) },
                { title: 'Index writer memory', description: formatBytes(seg.index_writer_memory_in_bytes) },
                { title: 'Version map memory', description: formatBytes(seg.version_map_memory_in_bytes) },
                { title: 'Fixed bit set', description: formatBytes(seg.fixed_bit_set_memory_in_bytes) }
              ]}
            />
          </EuiFlexItem>
        </EuiFlexGroup>
        <EuiSpacer />
        <EuiFlexGroup gutterSize="m" responsive>
          <EuiFlexItem>
            <BarList title="Segments memory by component" items={segMemoryItems} color="#54B399" format={formatBytes} />
          </EuiFlexItem>
          <EuiFlexItem>
            <BarList title="Segment files by size (top 10)" items={segFileItems} color="#6092C0" format={formatBytes} />
          </EuiFlexItem>
        </EuiFlexGroup>
        <EuiSpacer />
        {searchUsage.length > 0 && (
          <>
            <EuiFlexGroup gutterSize="m" responsive wrap>
              {searchUsage.map(([title, items], i) => (
                <EuiFlexItem key={title} style={{ minWidth: 320 }}>
                  <BarList title={title} items={items} color={['#9170B8', '#6092C0', '#54B399', '#D6BF57', '#D36086'][i % 5]} />
                </EuiFlexItem>
              ))}
            </EuiFlexGroup>
            <EuiSpacer />
          </>
        )}
        <EuiFlexGroup gutterSize="m" responsive>
          <EuiFlexItem>
            <InfoPanel
              title="Indexing pressure"
              items={[
                { title: 'Current (all)', description: formatBytes(pressureAll) },
                { title: 'Current (combined coordinating + primary)', description: formatBytes(pressureCur.combined_coordinating_and_primary_in_bytes) },
                { title: 'Limit', description: formatBytes(pressureLimit) },
                { title: 'Total (all)', description: formatBytes(pressureTotal.all_in_bytes) },
                { title: 'Coordinating rejections', description: formatNumber(pressureTotal.coordinating_rejections) },
                { title: 'Primary rejections', description: formatNumber(pressureTotal.primary_rejections) },
                { title: 'Replica rejections', description: formatNumber(pressureTotal.replica_rejections) }
              ]}
            >
              <EuiSpacer size="s" />
              <AnimatedProgress
                value={pressurePct}
                max={100}
                size="m"
                color={pressurePct == null ? 'subdued' : usageColor(pressurePct)}
                aria-label="Indexing pressure"
              />
              <EuiSpacer size="xs" />
              <EuiText size="xs" color="subdued">
                {formatBytes(pressureAll)} of {formatBytes(pressureLimit)} limit ({formatPercent(pressurePct)})
              </EuiText>
            </InfoPanel>
          </EuiFlexItem>
          <EuiFlexItem>
            <BarList
              title="Indexing pressure in flight by stage"
              items={pressureItems}
              color="#D36086"
              format={formatBytes}
              emptyText="No indexing pressure stats"
            />
          </EuiFlexItem>
        </EuiFlexGroup>
        <EuiSpacer />
        <EuiPanel hasShadow={false} hasBorder>
          <EuiTitle size="xxs">
            <h4>Ingest</h4>
          </EuiTitle>
          <EuiSpacer size="s" />
          <EuiFlexGroup gutterSize="m" wrap>
            <EuiFlexItem style={{ minWidth: 150 }}>
              <Stat title={formatNumber(ingest.number_of_pipelines)} description="Pipelines" loading={waiting} />
            </EuiFlexItem>
            <EuiFlexItem style={{ minWidth: 150 }}>
              <Stat title={formatNumber(ingestCount)} description="Processor executions" loading={waiting} />
            </EuiFlexItem>
            <EuiFlexItem style={{ minWidth: 150 }}>
              <Stat title={formatNumber(ingestFailed)} description="Failed" loading={waiting} />
            </EuiFlexItem>
          </EuiFlexGroup>
          <EuiSpacer size="m" />
          <EuiInMemoryTable
            tableCaption="Ingest processor statistics"
            items={processorRows}
            itemId="name"
            columns={processorColumns}
            sorting={{ sort: { field: 'count', direction: 'desc' } }}
            message="No ingest processors have run"
          />
        </EuiPanel>
        <EuiSpacer />
        <TimeSeriesChart
          title="Documents"
          series={[{ label: 'docs', color: '#54B399', values: col('docs') }]}
          times={times}
          max={Math.max(1, ...col('docs').filter((v) => v != null))}
          format={(v) => (v == null ? '-' : formatNumber(Math.round(v)))}
          emptyText="Enable auto refresh to collect samples."
        />
        <EuiSpacer size="s" />
        <TimeSeriesChart
          title="Indexed data size"
          series={[{ label: 'store', color: '#6092C0', values: col('storeBytes') }]}
          times={times}
          max={Math.max(1, ...col('storeBytes').filter((v) => v != null))}
          format={formatBytes}
          emptyText="Enable auto refresh to collect samples."
        />
        <EuiSpacer size="s" />
        <TimeSeriesChart
          title="JVM heap used (all nodes)"
          series={[{ label: 'heap', color: '#D36086', values: col('heapUsed') }]}
          times={times}
          max={Math.max(1, heapMax || 0, ...col('heapUsed').filter((v) => v != null))}
          format={formatBytes}
          emptyText="Enable auto refresh to collect samples."
        />
        <EuiSpacer size="s" />
        <TimeSeriesChart
          title="CPU usage (cluster average)"
          series={[{ label: 'cpu', color: '#D6BF57', values: col('cpu') }]}
          times={times}
          max={100}
          format={(v) => (v == null ? '-' : `${Math.round(v)}%`)}
          emptyText="Enable auto refresh to collect samples."
        />
        <EuiSpacer size="s" />
        <TimeSeriesChart
          title="Indexing and search rate"
          series={[
            { label: 'docs/s', color: '#54B399', values: col('docsRate') },
            { label: 'queries/s', color: '#9170B8', values: col('queryRate') }
          ]}
          times={times}
          max={Math.max(1, ...col('docsRate').concat(col('queryRate')).filter((v) => v != null))}
          format={(v) => (v == null ? '-' : `${formatCount(v)}/s`)}
          emptyText="Enable auto refresh to collect samples."
        />
        {ccsEntries.length > 0 && (
          <>
            <EuiSpacer />
            <EuiFlexGroup gutterSize="m" responsive wrap>
              {ccsEntries.map(([name, c]) => (
                <EuiFlexItem key={name} style={{ minWidth: 360 }}>
                  <InfoPanel
                    title={`Cross-cluster ${name.replace(/^_/, '')}`}
                    items={[
                      { title: 'Total', description: formatNumber(c.total) },
                      { title: 'Success', description: formatNumber(c.success) },
                      { title: 'Skipped', description: formatNumber(c.skipped) },
                      { title: 'Took (avg / p90 / max)', description: tookText(c.took) },
                      { title: 'Took, minimize roundtrips (avg / p90 / max)', description: tookText(c.took_mrt_true) },
                      { title: 'Took, no minimize roundtrips (avg / p90 / max)', description: tookText(c.took_mrt_false) },
                      {
                        title: 'Remotes per search (avg / max)',
                        description: `${formatCount(c.remotes_per_search_avg)} / ${formatCount(c.remotes_per_search_max)}`
                      },
                      { title: 'Clients', description: joinCounts(c.clients) },
                      { title: 'Clusters', description: joinCounts(c.clusters) },
                      { title: 'Features', description: joinCounts(c.features) },
                      { title: 'Failure reasons', description: joinCounts(c.failure_reasons) }
                    ]}
                  />
                </EuiFlexItem>
              ))}
            </EuiFlexGroup>
          </>
        )}
        <EuiSpacer size="xl" />
        <EuiTitle size="s">
          <h3>
            Field types <EuiBadge color="hollow">{fieldTypeRows.length}</EuiBadge>
          </h3>
        </EuiTitle>
        <EuiSpacer size="s" />
        <EuiInMemoryTable
          tableCaption="Mapping field types"
          items={fieldTypeRows}
          itemId="name"
          columns={fieldTypeColumns}
          search={{ box: { incremental: true, placeholder: 'Search field types…' } }}
          sorting={{ sort: { field: 'count', direction: 'desc' } }}
          loading={waiting}
          message={loading ? 'Loading…' : 'No field types'}
        />
        {runtimeFieldRows.length > 0 && (
          <>
            <EuiSpacer />
            <EuiTitle size="s">
              <h3>Runtime field types</h3>
            </EuiTitle>
            <EuiSpacer size="s" />
            <EuiInMemoryTable
              tableCaption="Runtime field types"
              items={runtimeFieldRows}
              itemId="name"
              columns={fieldTypeColumns}
              sorting={{ sort: { field: 'count', direction: 'desc' } }}
            />
          </>
        )}
        <EuiSpacer />
        <EuiFlexGroup gutterSize="l" responsive alignItems="flexStart">
          <EuiFlexItem>
            <EuiTitle size="s">
              <h3>Index versions</h3>
            </EuiTitle>
            <EuiSpacer size="s" />
            <EuiInMemoryTable
              tableCaption="Index versions"
              items={indexVersionRows}
              itemId="version"
              columns={indexVersionColumns}
              sorting={{ sort: { field: 'version', direction: 'asc' } }}
              loading={waiting}
              message={loading ? 'Loading…' : 'No data'}
            />
          </EuiFlexItem>
          {repositoryRows.length > 0 && (
            <EuiFlexItem>
              <EuiTitle size="s">
                <h3>Snapshot repositories</h3>
              </EuiTitle>
              <EuiSpacer size="s" />
              <EuiInMemoryTable
                tableCaption="Snapshot repositories"
                items={repositoryRows}
                itemId="name"
                columns={repositoryColumns}
                sorting={{ sort: { field: 'name', direction: 'asc' } }}
              />
            </EuiFlexItem>
          )}
        </EuiFlexGroup>
        <EuiSpacer />
        <EuiTitle size="s">
          <h3>
            Analysis components <EuiBadge color="hollow">{analysisRows.length}</EuiBadge>
          </h3>
        </EuiTitle>
        <EuiSpacer size="s" />
        <EuiInMemoryTable
          tableCaption="Analysis components in use"
          items={analysisRows}
          itemId="id"
          columns={analysisColumns}
          search={{ box: { incremental: true, placeholder: 'Search analysis components…' } }}
          sorting={{ sort: { field: 'count', direction: 'desc' } }}
          pagination={{ initialPageSize: 10, pageSizeOptions: [10, 25, 50] }}
          loading={waiting}
          message={loading ? 'Loading…' : 'No analysis components in use'}
        />
        <EuiSpacer size="xl" />
        <EuiFlexGroup gutterSize="l" responsive alignItems="flexStart">
          <EuiFlexItem>
            <EuiTitle size="s">
              <h3>JVM versions</h3>
            </EuiTitle>
            <EuiSpacer size="s" />
            <EuiInMemoryTable
              tableCaption="JVM versions"
              items={jvmRows}
              itemId="id"
              columns={jvmColumns}
              loading={waiting}
              message={loading ? 'Loading…' : 'No data'}
            />
          </EuiFlexItem>
          <EuiFlexItem>
            <EuiTitle size="s">
              <h3>Node versions</h3>
            </EuiTitle>
            <EuiSpacer size="s" />
            <EuiInMemoryTable
              tableCaption="Node versions"
              items={versionItems}
              itemId="name"
              columns={versionColumns}
              loading={waiting}
              message={loading ? 'Loading…' : 'No data'}
            />
          </EuiFlexItem>
        </EuiFlexGroup>
        <EuiSpacer />
        <EuiTitle size="s">
          <h3>
            Plugins <EuiBadge color="hollow">{pluginRows.length}</EuiBadge>
          </h3>
        </EuiTitle>
        <EuiSpacer size="s" />
        <EuiInMemoryTable
          tableCaption="Installed plugins"
          items={pluginRows}
          itemId="name"
          columns={pluginColumns}
          search={{ box: { incremental: true, placeholder: 'Search plugins…' } }}
          sorting={{ sort: { field: 'name', direction: 'asc' } }}
          loading={waiting}
          message={loading ? 'Loading…' : 'No plugins installed'}
        />
        {status && (
          <>
            <EuiSpacer />
            <EuiHealth color={STATUS_COLORS[status] || 'subdued'}>
              Cluster {stats.cluster_name} ({stats.cluster_uuid}) is {status}
            </EuiHealth>
          </>
        )}
      </EuiPageTemplate.Section>
    </>
  )
}
