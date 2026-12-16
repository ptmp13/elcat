import React, { useCallback, useEffect, useMemo, useState } from 'react'
import {
  EuiAccordion,
  EuiBadge,
  EuiBasicTable,
  EuiButton,
  EuiButtonIcon,
  EuiCallOut,
  EuiCodeBlock,
  EuiFieldSearch,
  EuiFlexGrid,
  EuiFlexGroup,
  EuiFlexItem,
  EuiHealth,
  EuiIcon,
  EuiLoadingSpinner,
  EuiPageTemplate,
  EuiPanel,
  EuiSpacer,
  EuiStat,
  EuiSwitch,
  EuiText
} from '@elastic/eui'
import {
  HEALTH_COLORS,
  SECTIONS,
  formatBytes,
  formatNumber,
  humanize,
  sectionItems
} from './Indices'

const REFRESH_INTERVAL_MS = 10000

const DATA_STREAMS_PATH = '_data_stream'

// Only what the list needs: size, shards and documents of every index.
const STATS_PATH =
  '_stats?level=indices&filter_path=' +
  [
    'indices.*.total.store.size_in_bytes',
    'indices.*.total.shard_stats.total_count',
    'indices.*.primaries.shard_stats.total_count',
    'indices.*.primaries.store.size_in_bytes',
    'indices.*.primaries.docs.count'
  ].join(',')

const statsPathOf = (name) => `${encodeURIComponent(name)}/_stats`

const num = (v) => (typeof v === 'number' ? v : 0)

function ilmOf(ds) {
  if (ds.ilm_policy) return ds.ilm_policy
  const withPolicy = (ds.indices || []).find((i) => i.ilm_policy)
  if (withPolicy) return withPolicy.ilm_policy
  if (ds.lifecycle && ds.lifecycle.enabled) return 'DSL'
  return ''
}

// _data_stream + _stats -> one row per data stream, indices are summed over the backing indices
function buildRows(streams, stats) {
  const indices = (stats && stats.indices) || {}
  return (streams || []).map((ds) => {
    const row = {
      name: ds.name,
      status: (ds.status || '').toLowerCase(),
      generation: ds.generation,
      template: ds.template,
      ilm: ilmOf(ds),
      backingIndices: (ds.indices || []).length,
      shards: 0,
      primaryShards: 0,
      docs: 0,
      size: 0,
      primarySize: 0,
      ds
    }
    ;(ds.indices || []).forEach((i) => {
      const s = indices[i.index_name]
      if (!s) return
      row.shards += num(s.total && s.total.shard_stats && s.total.shard_stats.total_count)
      row.primaryShards += num(s.primaries && s.primaries.shard_stats && s.primaries.shard_stats.total_count)
      row.size += num(s.total && s.total.store && s.total.store.size_in_bytes)
      row.primarySize += num(s.primaries && s.primaries.store && s.primaries.store.size_in_bytes)
      row.docs += num(s.primaries && s.primaries.docs && s.primaries.docs.count)
    })
    return row
  })
}

function Headline({ title, description }) {
  return (
    <EuiFlexItem style={{ minWidth: 130 }}>
      <EuiPanel hasShadow={false} hasBorder paddingSize="s">
        <EuiStat title={title} description={description} titleSize="xs" />
      </EuiPanel>
    </EuiFlexItem>
  )
}

function orderedSections(stats) {
  const known = SECTIONS.map(([key]) => key)
  return [
    ...SECTIONS.filter(([key]) => stats[key] != null),
    ...Object.keys(stats)
      .filter((key) => !known.includes(key))
      .map((key) => [key, humanize(key)])
  ]
}

// Pretty-printed JSON is built and highlighted only while the accordion is open:
// stringifying + highlighting a big _stats response on every expand made the UI lag.
function LazyJson({ id, value }) {
  const [open, setOpen] = useState(false)
  return (
    <EuiAccordion id={id} buttonContent="Raw JSON" onToggle={setOpen}>
      <EuiSpacer size="s" />
      {open && (
        <EuiCodeBlock language="json" fontSize="s" paddingSize="m" isCopyable overflowHeight={400}>
          {JSON.stringify(value, null, 2)}
        </EuiCodeBlock>
      )}
    </EuiAccordion>
  )
}

// icon + accent colour of every statistics section; unknown sections get the default
const SECTION_STYLE = {
  docs: { icon: 'document', color: '#6092C0' },
  store: { icon: 'storage', color: '#54B399' },
  shard_stats: { icon: 'boxesVertical', color: '#9170B8' },
  indexing: { icon: 'download', color: '#D36086' },
  search: { icon: 'magnify', color: '#6092C0' },
  get: { icon: 'inspect', color: '#AA6556' },
  bulk: { icon: 'package', color: '#B9A888' },
  merges: { icon: 'merge', color: '#CA8EAE' },
  refresh: { icon: 'refresh', color: '#54B399' },
  flush: { icon: 'save', color: '#D6BF57' },
  warmer: { icon: 'bolt', color: '#E7664C' },
  segments: { icon: 'layers', color: '#9170B8' },
  translog: { icon: 'timeline', color: '#6092C0' },
  query_cache: { icon: 'memory', color: '#D6BF57' },
  request_cache: { icon: 'memory', color: '#B9A888' },
  fielddata: { icon: 'database', color: '#AA6556' },
  recovery: { icon: 'play', color: '#54B399' },
  completion: { icon: 'check', color: '#6092C0' },
  dense_vector: { icon: 'cluster', color: '#9170B8' },
  sparse_vector: { icon: 'cluster', color: '#CA8EAE' }
}
const DEFAULT_SECTION_STYLE = { icon: 'gear', color: '#98A2B3' }

function StatValue({ value }) {
  if (value === 'yes' || value === 'no') {
    return <EuiBadge color={value === 'yes' ? 'warning' : 'hollow'}>{value}</EuiBadge>
  }
  const isZero = value === '0' || value === '0 B' || value === '0 ms'
  return (
    <span
      style={{
        fontWeight: 600,
        fontVariantNumeric: 'tabular-nums',
        opacity: isZero ? 0.45 : 1,
        whiteSpace: 'nowrap'
      }}
    >
      {value}
    </span>
  )
}

// One statistics section: coloured header with icon and counter, then label / value rows
function StatSection({ sectionKey, title, items }) {
  const { icon, color } = SECTION_STYLE[sectionKey] || DEFAULT_SECTION_STYLE
  return (
    <EuiPanel hasShadow={false} hasBorder paddingSize="none" style={{ overflow: 'hidden', height: '100%' }}>
      <div style={{ height: 3, background: color }} />
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 10,
          padding: '10px 12px',
          background: `${color}1f`
        }}
      >
        <div
          style={{
            width: 28,
            height: 28,
            borderRadius: 8,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            background: `${color}33`,
            flexShrink: 0
          }}
        >
          <EuiIcon type={icon} size="m" style={{ fill: color }} color={color} aria-hidden="true" />
        </div>
        <EuiText size="s" style={{ flexGrow: 1 }}>
          <strong>{title}</strong>
        </EuiText>
        <EuiBadge color="hollow">{items.length}</EuiBadge>
      </div>
      <div style={{ padding: '4px 0' }}>
        {items.map((item, i) => {
          const parts = String(item.title).split(' › ')
          const label = parts.pop()
          const group = parts.join(' › ')
          return (
            <div
              key={`${item.title}-${i}`}
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'baseline',
                gap: 12,
                padding: '4px 12px',
                background: i % 2 === 1 ? `${color}0d` : 'transparent'
              }}
            >
              <EuiText size="xs" color="subdued" style={{ minWidth: 0 }}>
                {group && <span style={{ opacity: 0.7 }}>{group} › </span>}
                {label}
              </EuiText>
              <EuiText size="s" style={{ textAlign: 'right' }}>
                <StatValue value={item.description} />
              </EuiText>
            </div>
          )
        })}
      </div>
    </EuiPanel>
  )
}

// Statistics sections of one `primaries` / `total` block as a grid of panels
const StatsPanels = React.memo(function StatsPanels({ stats, hideZero, columns = 3 }) {
  const panels = useMemo(
    () =>
      orderedSections(stats)
        .map(([key, title]) => ({ key, title, items: sectionItems(stats[key], hideZero) }))
        .filter((p) => p.items.length > 0),
    [stats, hideZero]
  )
  if (panels.length === 0) {
    return (
      <EuiText size="s" color="subdued">
        <p>No statistics to show{hideZero ? ' (all values are zero)' : ''}.</p>
      </EuiText>
    )
  }
  return (
    <EuiFlexGrid columns={columns} gutterSize="s">
      {panels.map((p) => (
        <EuiFlexItem key={p.key}>
          <StatSection sectionKey={p.key} title={p.title} items={p.items} />
        </EuiFlexItem>
      ))}
    </EuiFlexGrid>
  )
})

const TIME_RANGE_BODY = {
  size: 0,
  aggs: {
    maxdate: { max: { field: '@timestamp' } },
    mindate: { min: { field: '@timestamp' } }
  }
}

// Oldest / newest @timestamp of an index or data stream: GET <name>/_search with min / max aggregations
async function fetchTimeRange(cluster, name) {
  const res = await window.elcat.post(cluster, `${encodeURIComponent(name)}/_search`, TIME_RANGE_BODY)
  const aggs = (res && res.aggregations) || {}
  const pick = (a) =>
    (a && (a.value_as_string || (a.value != null ? new Date(a.value).toISOString() : null))) || null
  return { min: pick(aggs.mindate), max: pick(aggs.maxdate) }
}

function useTimeRange(cluster, name) {
  const [state, setState] = useState({ loading: true, error: null, min: null, max: null })
  useEffect(() => {
    let cancelled = false
    setState({ loading: true, error: null, min: null, max: null })
    fetchTimeRange(cluster, name)
      .then((r) => {
        if (!cancelled) setState({ loading: false, error: null, ...r })
      })
      .catch((e) => {
        if (!cancelled) setState({ loading: false, error: e.message, min: null, max: null })
      })
    return () => {
      cancelled = true
    }
  }, [cluster, name])
  return state
}

const TIME_RANGE_CONCURRENCY = 6

// sort field of a table column -> key in the loaded time range
const TIME_SORT_FIELDS = { minTimestamp: 'min', maxTimestamp: 'max' }

// @timestamp ranges of the given data streams, keyed by data stream name.
// Values of a previous load stay visible while a refresh is in flight.
function usePageTimeRanges(cluster, names, reloadKey) {
  const [ranges, setRanges] = useState({})
  const namesKey = names.join('\n')
  useEffect(() => {
    let cancelled = false
    const list = namesKey ? namesKey.split('\n') : []
    setRanges((prev) => {
      const next = {}
      list.forEach((n) => {
        next[n] = { ...(prev[n] || { min: null, max: null }), loading: true, error: null }
      })
      return { ...prev, ...next }
    })
    // a few requests at a time, so that sorting by all data streams does not flood the cluster
    let nextIdx = 0
    const worker = async () => {
      while (!cancelled && nextIdx < list.length) {
        const n = list[nextIdx++]
        try {
          const r = await fetchTimeRange(cluster, n)
          if (!cancelled) setRanges((prev) => ({ ...prev, [n]: { loading: false, error: null, ...r } }))
        } catch (e) {
          if (!cancelled) {
            setRanges((prev) => ({ ...prev, [n]: { loading: false, error: e.message, min: null, max: null } }))
          }
        }
      }
    }
    for (let i = 0; i < Math.min(TIME_RANGE_CONCURRENCY, list.length); i++) worker()
    return () => {
      cancelled = true
    }
  }, [cluster, namesKey, reloadKey])
  return ranges
}

function TimeCell({ state, value }) {
  if (!state || (state.loading && !value)) return <EuiLoadingSpinner size="s" />
  if (state.error) return <span title={state.error}>error</span>
  // compact YYYY-MM-DD in the table; the full timestamp is available as a tooltip
  const m = value && /^(\d{4})-(\d{2})-(\d{2})/.exec(value)
  const text = m ? m[0] : value || '—'
  return (
    <span style={{ whiteSpace: 'nowrap' }} title={value || undefined}>
      {text}
    </span>
  )
}

function TimeHeadline({ title, state, value }) {
  let content
  if (state.loading) content = <EuiLoadingSpinner size="m" />
  else if (state.error) content = <span title={state.error}>error</span>
  else content = value || '—'
  return (
    <EuiFlexItem style={{ minWidth: 220 }}>
      <EuiPanel hasShadow={false} hasBorder paddingSize="s">
        <EuiText size="s">
          <strong>{content}</strong>
        </EuiText>
        <EuiText size="xs" color="subdued">
          {title}
        </EuiText>
      </EuiPanel>
    </EuiFlexItem>
  )
}

// Statistics of one backing index (its part of GET <datastream>/_stats)
const IndexDetails = React.memo(function IndexDetails({ cluster, name, idx, scope, hideZero }) {
  const stats = idx[scope] || {}
  const range = useTimeRange(cluster, name)
  return (
    <div style={{ width: '100%' }}>
      <EuiFlexGroup gutterSize="s" wrap responsive={false}>
        <Headline title={formatNumber(stats.docs && stats.docs.count)} description="Documents" />
        <Headline title={formatNumber(stats.docs && stats.docs.deleted)} description="Deleted" />
        <Headline title={formatBytes(stats.store && stats.store.size_in_bytes)} description="Size on disk" />
        <Headline title={formatNumber(stats.shard_stats && stats.shard_stats.total_count)} description="Shards" />
        <TimeHeadline title="Min @timestamp" state={range} value={range.min} />
        <TimeHeadline title="Max @timestamp" state={range} value={range.max} />
        {idx.uuid && (
          <EuiFlexItem grow={false} style={{ justifyContent: 'center' }}>
            <EuiText size="xs" color="subdued">
              uuid: {idx.uuid}
            </EuiText>
          </EuiFlexItem>
        )}
      </EuiFlexGroup>
      <EuiSpacer size="s" />
      <StatsPanels stats={stats} hideZero={hideZero} columns={3} />
      <EuiSpacer size="s" />
      <LazyJson id={`ds-index-raw-${name}`} value={idx} />
    </div>
  )
})

// Result of GET <datastream>/_stats, loaded when the row is expanded
const DatastreamDetails = React.memo(function DatastreamDetails({ cluster, row }) {
  const [data, setData] = useState(null)
  const [error, setError] = useState(null)
  const [loading, setLoading] = useState(true)
  const [scope, setScope] = useState('total')
  const [hideZero, setHideZero] = useState(true)
  const [sort, setSort] = useState({ field: 'name', direction: 'desc' })
  const [expandedIdx, setExpandedIdx] = useState({})
  const [pageIndex, setPageIndex] = useState(0)
  const [pageSize, setPageSize] = useState(10)
  const range = useTimeRange(cluster.name, row.name)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      setData(await window.elcat.get(cluster.name, statsPathOf(row.name)))
      setError(null)
    } catch (e) {
      setError(e.message)
    } finally {
      setLoading(false)
    }
  }, [cluster.name, row.name])

  useEffect(() => {
    load()
  }, [load])

  const dsIndices = row.ds.indices
  const backing = useMemo(() => {
    if (!data) return []
    const metaByName = new Map((dsIndices || []).map((i) => [i.index_name, i]))
    const items = Object.entries(data.indices || {}).map(([name, idx]) => {
      const st = idx[scope] || {}
      const meta = metaByName.get(name) || {}
      return {
        name,
        health: idx.health || '',
        shards: st.shard_stats && st.shard_stats.total_count,
        docs: st.docs && st.docs.count,
        size: st.store && st.store.size_in_bytes,
        ilm: meta.ilm_policy || '',
        managedBy: meta.managed_by || '',
        raw: idx
      }
    })
    const dir = sort.direction === 'asc' ? 1 : -1
    items.sort((a, b) => {
      const x = a[sort.field]
      const y = b[sort.field]
      if (typeof x === 'number' || typeof y === 'number') return ((x ?? -1) - (y ?? -1)) * dir
      return String(x ?? '').localeCompare(String(y ?? '')) * dir
    })
    return items
  }, [data, scope, sort, dsIndices])

  const pageItems = useMemo(
    () => backing.slice(pageIndex * pageSize, (pageIndex + 1) * pageSize),
    [backing, pageIndex, pageSize]
  )

  if (error) {
    return (
      <EuiCallOut title={`GET ${statsPathOf(row.name)} failed`} color="danger" iconType="warning" size="s">
        <p>{error}</p>
      </EuiCallOut>
    )
  }
  if (!data) return <EuiLoadingSpinner />

  const stats = (data._all && data._all[scope]) || {}
  const shardsInfo = data._shards || {}

  const toggleIdx = (name) =>
    setExpandedIdx((prev) => {
      const next = { ...prev }
      if (next[name]) delete next[name]
      else next[name] = true
      return next
    })

  const expandedIdxMap = {}
  pageItems.forEach((b) => {
    if (expandedIdx[b.name]) {
      expandedIdxMap[b.name] = (
        <IndexDetails cluster={cluster.name} name={b.name} idx={b.raw} scope={scope} hideZero={hideZero} />
      )
    }
  })

  const columns = [
    {
      width: '40px',
      isExpander: true,
      name: '',
      render: (item) => (
        <EuiButtonIcon
          onClick={() => toggleIdx(item.name)}
          aria-label={expandedIdx[item.name] ? 'Collapse index' : 'Expand index'}
          iconType={expandedIdx[item.name] ? 'chevronSingleDown' : 'chevronSingleRight'}
        />
      )
    },
    { field: 'name', name: 'Backing index', sortable: true },
    {
      field: 'health',
      name: 'Health',
      sortable: true,
      render: (v) => (v ? <EuiHealth color={HEALTH_COLORS[v] || 'subdued'}>{v}</EuiHealth> : '-')
    },
    { field: 'shards', name: 'Shards', sortable: true, render: formatNumber },
    { field: 'docs', name: 'Documents', sortable: true, render: formatNumber },
    { field: 'size', name: 'Size on disk', sortable: true, render: formatBytes },
    { field: 'ilm', name: 'ILM', sortable: true, render: (v) => v || '-' },
    { field: 'managedBy', name: 'Managed by', sortable: true, render: (v) => v || '-' }
  ]

  return (
    <div style={{ width: '100%' }}>
      <EuiFlexGroup gutterSize="m" alignItems="center" wrap responsive={false}>
        <EuiFlexItem grow={false}>
          <EuiSwitch
            label="Primaries only"
            checked={scope === 'primaries'}
            onChange={(e) => setScope(e.target.checked ? 'primaries' : 'total')}
          />
        </EuiFlexItem>
        <EuiFlexItem grow={false}>
          <EuiSwitch label="Hide zero values" checked={hideZero} onChange={(e) => setHideZero(e.target.checked)} />
        </EuiFlexItem>
        <EuiFlexItem grow={false}>
          <EuiButton size="s" iconType="refresh" onClick={load} isLoading={loading}>
            Reload
          </EuiButton>
        </EuiFlexItem>
        <EuiFlexItem grow={false}>
          <EuiText size="xs" color="subdued">
            GET {statsPathOf(row.name)} · shards {shardsInfo.successful}/{shardsInfo.total} successful
            {shardsInfo.failed ? `, ${shardsInfo.failed} failed` : ''}
          </EuiText>
        </EuiFlexItem>
      </EuiFlexGroup>
      <EuiSpacer size="s" />
      <EuiFlexGroup gutterSize="s" wrap responsive={false}>
        <Headline title={formatNumber(stats.docs && stats.docs.count)} description="Documents" />
        <Headline title={formatNumber(stats.docs && stats.docs.deleted)} description="Deleted" />
        <Headline title={formatBytes(stats.store && stats.store.size_in_bytes)} description="Size on disk" />
        <Headline title={formatNumber(stats.shard_stats && stats.shard_stats.total_count)} description="Shards" />
        <Headline title={formatNumber(backing.length)} description="Backing indices" />
        <TimeHeadline title="Min @timestamp" state={range} value={range.min} />
        <TimeHeadline title="Max @timestamp" state={range} value={range.max} />
      </EuiFlexGroup>
      <EuiSpacer size="m" />
      <EuiBasicTable
        tableCaption={`Backing indices of ${row.name}`}
        items={pageItems}
        itemId="name"
        columns={columns}
        itemIdToExpandedRowMap={expandedIdxMap}
        rowHeader="name"
        sorting={{ sort }}
        onChange={({ sort: s, page }) => {
          if (s) setSort(s)
          if (page) {
            setPageIndex(page.index)
            setPageSize(page.size)
          }
        }}
        pagination={{
          pageIndex,
          pageSize,
          totalItemCount: backing.length,
          pageSizeOptions: [10, 25, 50, 100]
        }}
      />
      <EuiSpacer size="s" />
      <EuiText size="xs" color="subdued">
        Expand a backing index to see its full statistics. Totals for the whole data stream:
      </EuiText>
      <EuiSpacer size="s" />
      <StatsPanels stats={stats} hideZero={hideZero} columns={3} />
      <EuiSpacer size="m" />
      <LazyJson id={`ds-raw-${row.name}`} value={data} />
    </div>
  )
})

export default function Datastreams({ cluster }) {
  const [rows, setRows] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [autoRefresh, setAutoRefresh] = useState(false)
  const [query, setQuery] = useState('')
  const [expanded, setExpanded] = useState({})
  const [sort, setSort] = useState({ field: 'name', direction: 'asc' })
  const [pageIndex, setPageIndex] = useState(0)
  const [pageSize, setPageSize] = useState(25)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const [streams, stats] = await Promise.all([
        window.elcat.get(cluster.name, DATA_STREAMS_PATH),
        window.elcat.get(cluster.name, STATS_PATH).catch(() => null)
      ])
      setRows(buildRows(streams && streams.data_streams, stats))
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

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    return q ? rows.filter((r) => r.name.toLowerCase().includes(q) || r.ilm.toLowerCase().includes(q)) : rows
  }, [rows, query])

  // @timestamp columns are sorted by values loaded per data stream, so sorting by them loads every data stream
  const timeSortKey = TIME_SORT_FIELDS[sort.field]

  const sortedByField = useMemo(() => {
    if (timeSortKey) return filtered
    const dir = sort.direction === 'asc' ? 1 : -1
    return [...filtered].sort((a, b) => {
      const x = a[sort.field]
      const y = b[sort.field]
      if (typeof x === 'number' && typeof y === 'number') return (x - y) * dir
      return String(x ?? '').localeCompare(String(y ?? '')) * dir
    })
  }, [filtered, sort, timeSortKey])

  const rangeNames = useMemo(
    () =>
      (timeSortKey ? sortedByField : sortedByField.slice(pageIndex * pageSize, (pageIndex + 1) * pageSize)).map(
        (r) => r.name
      ),
    [timeSortKey, sortedByField, pageIndex, pageSize]
  )
  const timeRanges = usePageTimeRanges(cluster.name, rangeNames, rows)

  const visible = useMemo(() => {
    if (!timeSortKey) return sortedByField
    const dir = sort.direction === 'asc' ? 1 : -1
    const valueOf = (r) => (timeRanges[r.name] && timeRanges[r.name][timeSortKey]) || null
    return [...sortedByField].sort((a, b) => {
      const x = valueOf(a)
      const y = valueOf(b)
      // data streams without a value always go last
      if (x === null || y === null) return x === y ? 0 : x === null ? 1 : -1
      return (x < y ? -1 : x > y ? 1 : 0) * dir
    })
  }, [sortedByField, timeSortKey, timeRanges, sort.direction])

  const pageItems = visible.slice(pageIndex * pageSize, (pageIndex + 1) * pageSize)

  const toggle = (name) =>
    setExpanded((prev) => {
      const next = { ...prev }
      if (next[name]) delete next[name]
      else next[name] = true
      return next
    })

  const expandedMap = {}
  Object.keys(expanded).forEach((name) => {
    const row = rows.find((r) => r.name === name)
    if (row) expandedMap[name] = <DatastreamDetails cluster={cluster} row={row} />
  })

  const columns = [
    {
      width: '40px',
      isExpander: true,
      name: '',
      render: (row) => (
        <EuiButtonIcon
          onClick={() => toggle(row.name)}
          aria-label={expanded[row.name] ? 'Collapse' : 'Expand'}
          iconType={expanded[row.name] ? 'chevronSingleDown' : 'chevronSingleRight'}
        />
      )
    },
    { field: 'name', name: 'Data stream', sortable: true, truncateText: false },
    {
      field: 'status',
      name: 'Status',
      sortable: true,
      render: (v) => (v ? <EuiHealth color={HEALTH_COLORS[v] || 'subdued'}>{v}</EuiHealth> : '-')
    },
    { field: 'backingIndices', name: 'Indices', sortable: true, dataType: 'number', render: formatNumber },
    {
      field: 'shards',
      name: 'Shards',
      sortable: true,
      dataType: 'number',
      render: (v, row) => (
        <span title={`${formatNumber(row.primaryShards)} primaries`}>{formatNumber(v)}</span>
      )
    },
    { field: 'docs', name: 'Documents', sortable: true, dataType: 'number', render: formatNumber },
    { field: 'size', name: 'Size on disk', sortable: true, dataType: 'number', render: formatBytes },
    {
      field: 'ilm',
      name: 'ILM',
      sortable: true,
      render: (v) => (v ? <EuiBadge color="hollow">{v}</EuiBadge> : '-')
    },
    {
      field: 'minTimestamp',
      name: 'Min @timestamp',
      sortable: true,
      render: (_, row) => <TimeCell state={timeRanges[row.name]} value={timeRanges[row.name] && timeRanges[row.name].min} />
    },
    {
      field: 'maxTimestamp',
      name: 'Max @timestamp',
      sortable: true,
      render: (_, row) => <TimeCell state={timeRanges[row.name]} value={timeRanges[row.name] && timeRanges[row.name].max} />
    }
  ]

  return (
    <>
      <EuiPageTemplate.Header
        pageTitle="Datastream"
        description={`GET ${DATA_STREAMS_PATH} + ${STATS_PATH.split('&')[0]} · expand a row for GET <datastream>/_stats · ${cluster.name} (${cluster.address})`}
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
        <EuiFlexGroup gutterSize="l" alignItems="center" wrap responsive={false}>
          <EuiFlexItem>
            <EuiFieldSearch
              fullWidth
              incremental
              placeholder="Search data streams or ILM policy…"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value)
                setPageIndex(0)
              }}
            />
          </EuiFlexItem>
          <EuiFlexItem grow={false}>
            <EuiSwitch
              label={`Auto refresh (${REFRESH_INTERVAL_MS / 1000}s)`}
              checked={autoRefresh}
              onChange={(e) => setAutoRefresh(e.target.checked)}
            />
          </EuiFlexItem>
        </EuiFlexGroup>
        <EuiSpacer />
        <EuiBasicTable
          tableCaption="Data streams"
          items={pageItems}
          itemId="name"
          columns={columns}
          itemIdToExpandedRowMap={expandedMap}
          loading={loading && rows.length === 0}
          noItemsMessage={loading ? 'Loading…' : 'No data streams'}
          sorting={{ sort }}
          onChange={({ sort: s, page }) => {
            if (s) setSort(s)
            if (page) {
              setPageIndex(page.index)
              setPageSize(page.size)
            }
          }}
          pagination={{
            pageIndex,
            pageSize,
            totalItemCount: visible.length,
            pageSizeOptions: [10, 25, 50, 100]
          }}
        />
      </EuiPageTemplate.Section>
    </>
  )
}
