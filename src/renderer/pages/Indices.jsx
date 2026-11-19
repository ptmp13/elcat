import React, { useCallback, useEffect, useMemo, useState } from 'react'
import {
  EuiAccordion,
  EuiBadge,
  EuiButton,
  EuiButtonGroup,
  EuiCallOut,
  EuiCodeBlock,
  EuiDescriptionList,
  EuiFlexGrid,
  EuiFlexGroup,
  EuiFlexItem,
  EuiFlyout,
  EuiFlyoutBody,
  EuiFlyoutHeader,
  EuiHealth,
  EuiInMemoryTable,
  EuiLink,
  EuiPageTemplate,
  EuiPanel,
  EuiSelect,
  EuiSpacer,
  EuiStat,
  EuiSwitch,
  EuiTab,
  EuiTabs,
  EuiText,
  EuiTitle,
  useEuiTheme
} from '@elastic/eui'
import { useColumnsPicker } from '../ColumnsPicker'

const REFRESH_INTERVAL_MS = 5000

// 'total' = primaries + replicas, 'primaries' = primary shards only; only the selected block is requested.
// health, status and uuid are requested too: they are not part of the `total` / `primaries` blocks.
const statsPath = (scope) =>
  `_stats?level=indices&filter_path=indices.*.${scope},indices.*.health,indices.*.status,indices.*.uuid`

const HEALTH_COLORS = { green: 'success', yellow: 'warning', red: 'danger' }

// section key in `primaries` / `total` -> title; sections not listed here are appended after these
const SECTIONS = [
  ['docs', 'Documents'],
  ['store', 'Store'],
  ['shard_stats', 'Shards'],
  ['indexing', 'Indexing'],
  ['search', 'Search'],
  ['get', 'Get'],
  ['bulk', 'Bulk'],
  ['merges', 'Merges'],
  ['refresh', 'Refresh'],
  ['flush', 'Flush'],
  ['warmer', 'Warmer'],
  ['segments', 'Segments'],
  ['translog', 'Translog'],
  ['query_cache', 'Query cache'],
  ['request_cache', 'Request cache'],
  ['fielddata', 'Fielddata'],
  ['recovery', 'Recovery'],
  ['completion', 'Completion'],
  ['dense_vector', 'Dense vector'],
  ['sparse_vector', 'Sparse vector']
]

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

function formatMillis(ms) {
  if (ms == null || Number.isNaN(ms)) return '-'
  if (ms < 1000) return `${Math.round(ms * 10) / 10} ms`
  const s = ms / 1000
  if (s < 60) return `${s.toFixed(2)} s`
  const total = Math.floor(s)
  const d = Math.floor(total / 86400)
  const h = Math.floor((total % 86400) / 3600)
  const m = Math.floor((total % 3600) / 60)
  if (d > 0) return `${d}d ${h}h ${m}m`
  if (h > 0) return `${h}h ${m}m ${total % 60}s`
  return `${m}m ${total % 60}s`
}

const formatNumber = (n) => (n == null || Number.isNaN(n) ? '-' : Number(n).toLocaleString())

const FLOAT_DIGITS = 3

// values that are shown as 0 after rounding (e.g. 1.97e-15) are treated as zero
const isNegligible = (n) => typeof n === 'number' && Math.abs(n) < 0.5 * 10 ** -FLOAT_DIGITS

function formatFloat(n) {
  if (n == null || Number.isNaN(n)) return '-'
  if (Number.isInteger(n) || isNegligible(n)) return Math.round(n).toLocaleString()
  return n.toLocaleString(undefined, { maximumFractionDigits: FLOAT_DIGITS })
}

const isBytesKey = (key) => /(_in_bytes|_bytes)$/.test(key)
const isMillisKey = (key) => /_in_millis$/.test(key) || key === 'earliest_last_modified_age'

function formatValue(key, value) {
  if (value == null) return '-'
  if (typeof value === 'boolean') return value ? 'yes' : 'no'
  if (typeof value === 'number') {
    if (isBytesKey(key)) return formatBytes(value)
    if (isMillisKey(key)) return formatMillis(value)
    return formatFloat(value)
  }
  return String(value)
}

// "total_time_in_millis" -> "Total time", "off_heap" -> "Off heap"
function humanize(key) {
  const text = key
    .replace(/_in_bytes$|_in_millis$|_bytes$/, '')
    .replace(/_/g, ' ')
    .trim()
  return text.charAt(0).toUpperCase() + text.slice(1)
}

// { a: 1, b: { c: 2 } } -> [{ key: 'a', path: ['a'], value: 1 }, { key: 'c', path: ['b', 'c'], value: 2 }]
function flattenSection(obj, path = []) {
  const items = []
  Object.entries(obj || {}).forEach(([key, value]) => {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      items.push(...flattenSection(value, [...path, key]))
    } else {
      items.push({ key, path: [...path, key], value })
    }
  })
  return items
}

const sectionItems = (section, hideZero) =>
  flattenSection(section)
    .filter((i) => !(hideZero && (i.value === 0 || i.value === false)))
    .map((i) => ({
      title: i.path.map(humanize).join(' › '),
      description: formatValue(i.key, i.value)
    }))

// _stats?level=indices -> rows, one per index. All statistics are taken from `scope`
// ('total' = primaries + replicas, 'primaries' = primary shards only).
function flattenStats(response, scope) {
  const rows = []
  Object.entries((response && response.indices) || {}).forEach(([name, idx]) => {
    const st = idx[scope] || {}
    rows.push({
      index: name,
      uuid: idx.uuid || '',
      health: idx.health || '',
      status: idx.status || '',
      docs: st.docs && st.docs.count,
      deleted: st.docs && st.docs.deleted,
      size: st.store && st.store.size_in_bytes,
      shards: st.shard_stats && st.shard_stats.total_count,
      indexTotal: st.indexing && st.indexing.index_total,
      indexFailed: st.indexing && st.indexing.index_failed,
      writeLoad: st.indexing && st.indexing.write_load,
      queryTotal: st.search && st.search.query_total,
      fetchTotal: st.search && st.search.fetch_total,
      searchLoad: st.search && st.search.recent_search_load,
      getTotal: st.get && st.get.total,
      segments: st.segments && st.segments.count,
      merges: st.merges && st.merges.total,
      refreshes: st.refresh && st.refresh.total,
      flushes: st.flush && st.flush.total,
      translogSize: st.translog && st.translog.size_in_bytes,
      fielddata: st.fielddata && st.fielddata.memory_size_in_bytes,
      queryCache: st.query_cache && st.query_cache.memory_size_in_bytes,
      requestCache: st.request_cache && st.request_cache.memory_size_in_bytes,
      raw: idx
    })
  })
  return rows
}

const sumOf = (rows, field) => rows.reduce((acc, r) => acc + (Number(r[field]) || 0), 0)

function Summary({ rows, loading, scope }) {
  const primariesOnly = scope === 'primaries'
  const countHealth = (h) => rows.filter((r) => r.health === h).length
  const stat = (title, description) => (
    <EuiFlexItem style={{ minWidth: 150 }}>
      <EuiPanel hasShadow={false} hasBorder>
        <EuiStat title={title} description={description} titleSize="s" isLoading={loading && rows.length === 0} />
      </EuiPanel>
    </EuiFlexItem>
  )
  return (
    <EuiFlexGroup gutterSize="s" wrap responsive={false}>
      {stat(formatNumber(rows.length), 'Indices')}
      {stat(formatNumber(sumOf(rows, 'docs')), primariesOnly ? 'Documents (primaries)' : 'Documents (total)')}
      {stat(formatBytes(sumOf(rows, 'size')), primariesOnly ? 'Primary size' : 'Total size')}
      {stat(formatNumber(sumOf(rows, 'shards')), primariesOnly ? 'Primary shards' : 'Shards (primaries + replicas)')}
      <EuiFlexItem style={{ minWidth: 150 }}>
        <EuiPanel hasShadow={false} hasBorder>
          <EuiFlexGroup direction="column" gutterSize="xs" responsive={false}>
            <EuiFlexItem>
              <EuiHealth color="success">{countHealth('green')} green</EuiHealth>
            </EuiFlexItem>
            <EuiFlexItem>
              <EuiHealth color="warning">{countHealth('yellow')} yellow</EuiHealth>
            </EuiFlexItem>
            <EuiFlexItem>
              <EuiHealth color="danger">{countHealth('red')} red</EuiHealth>
            </EuiFlexItem>
          </EuiFlexGroup>
        </EuiPanel>
      </EuiFlexItem>
    </EuiFlexGroup>
  )
}

function SectionPanel({ title, items }) {
  return (
    <EuiPanel hasShadow={false} hasBorder>
      <EuiTitle size="xxs">
        <h4>{title}</h4>
      </EuiTitle>
      <EuiSpacer size="s" />
      <EuiDescriptionList type="column" compressed listItems={items} />
    </EuiPanel>
  )
}

function IndexFlyout({ row, scope, onClose }) {
  const [hideZero, setHideZero] = useState(false)
  const stats = row.raw[scope] || {}

  const known = SECTIONS.map(([key]) => key)
  const ordered = [
    ...SECTIONS.filter(([key]) => stats[key] != null),
    ...Object.keys(stats)
      .filter((key) => !known.includes(key))
      .map((key) => [key, humanize(key)])
  ]
  const panels = ordered
    .map(([key, title]) => ({ key, title, items: sectionItems(stats[key], hideZero) }))
    .filter((p) => p.items.length > 0)

  const headline = (title, description) => (
    <EuiFlexItem style={{ minWidth: 130 }}>
      <EuiPanel hasShadow={false} hasBorder paddingSize="s">
        <EuiStat title={title} description={description} titleSize="xs" />
      </EuiPanel>
    </EuiFlexItem>
  )

  return (
    <EuiFlyout onClose={onClose} size="l" aria-labelledby="index-flyout-title">
      <EuiFlyoutHeader hasBorder>
        <EuiTitle size="m">
          <h2 id="index-flyout-title">{row.index}</h2>
        </EuiTitle>
        <EuiSpacer size="s" />
        <EuiFlexGroup gutterSize="s" alignItems="center" wrap responsive={false}>
          {row.health && (
            <EuiFlexItem grow={false}>
              <EuiHealth color={HEALTH_COLORS[row.health] || 'subdued'}>{row.health}</EuiHealth>
            </EuiFlexItem>
          )}
          <EuiFlexItem grow={false}>
            <EuiBadge color={row.status === 'open' ? 'hollow' : 'default'}>{row.status || 'unknown'}</EuiBadge>
          </EuiFlexItem>
          {row.uuid && (
            <EuiFlexItem grow={false}>
              <EuiText size="xs" color="subdued">
                uuid: {row.uuid}
              </EuiText>
            </EuiFlexItem>
          )}
        </EuiFlexGroup>
      </EuiFlyoutHeader>
      <EuiFlyoutBody>
        <EuiFlexGroup gutterSize="s" wrap responsive={false}>
          {headline(formatNumber(stats.docs && stats.docs.count), 'Documents')}
          {headline(formatNumber(stats.docs && stats.docs.deleted), 'Deleted')}
          {headline(
            formatBytes(stats.store && stats.store.size_in_bytes),
            scope === 'primaries' ? 'Primary size' : 'Total size'
          )}
          {headline(formatNumber(row.shards), scope === 'primaries' ? 'Primary shards' : 'Shards (primaries + replicas)')}
        </EuiFlexGroup>
        <EuiSpacer />
        <EuiFlexGroup gutterSize="m" alignItems="center" wrap responsive={false}>
          <EuiFlexItem grow={false}>
            <EuiBadge color="hollow">{scope === 'primaries' ? 'primaries' : 'total'}</EuiBadge>
          </EuiFlexItem>
          <EuiFlexItem grow={false}>
            <EuiSwitch label="Hide zero values" checked={hideZero} onChange={(e) => setHideZero(e.target.checked)} />
          </EuiFlexItem>
        </EuiFlexGroup>
        <EuiSpacer />
        {panels.length === 0 ? (
          <EuiText size="s" color="subdued">
            <p>No statistics to show{hideZero ? ' (all values are zero)' : ''}.</p>
          </EuiText>
        ) : (
          <EuiFlexGrid columns={2} gutterSize="s">
            {panels.map((p) => (
              <EuiFlexItem key={p.key}>
                <SectionPanel title={p.title} items={p.items} />
              </EuiFlexItem>
            ))}
          </EuiFlexGrid>
        )}
        <EuiSpacer />
        <EuiAccordion id="index-raw-json" buttonContent="Raw JSON">
          <EuiSpacer size="s" />
          <EuiCodeBlock language="json" fontSize="s" paddingSize="m" isCopyable overflowHeight={400}>
            {JSON.stringify(row.raw, null, 2)}
          </EuiCodeBlock>
        </EuiAccordion>
      </EuiFlyoutBody>
    </EuiFlyout>
  )
}

const TOP_N_KEY = 'elcat.indices.topN'
const TOP_N_OPTIONS = [10, 15, 20, 25, 30, 35, 40, 45, 50].map((n) => ({ value: n, text: String(n) }))
const loadTopN = () => {
  const n = Number(localStorage.getItem(TOP_N_KEY))
  return n >= 10 && n <= 50 ? n : 10
}
const fieldId = (path) => path.join('__')

// section keys present in the selected scope: known sections first, then the unknown ones
function sectionList(rows, scope) {
  const present = new Set()
  rows.forEach((r) => Object.keys(r.raw[scope] || {}).forEach((k) => present.add(k)))
  const known = SECTIONS.map(([key]) => key)
  return [
    ...SECTIONS.filter(([key]) => present.has(key)),
    ...[...present].filter((k) => !known.includes(k)).sort().map((k) => [k, humanize(k)])
  ]
}

// Horizontal bars of the top indices by one metric
function TopBars({ items, metric }) {
  const { euiTheme } = useEuiTheme()
  const max = Math.max(1, ...items.map((i) => i.value))
  if (items.length === 0) {
    return (
      <EuiText size="s" color="subdued">
        <p>All values are zero.</p>
      </EuiText>
    )
  }
  return (
    <>
      {items.map((i) => (
        <div key={i.index} style={{ padding: '3px 0' }}>
          <EuiFlexGroup gutterSize="s" alignItems="center" responsive={false}>
            <EuiFlexItem grow={false} style={{ width: 280 }}>
              <EuiText size="xs" className="eui-textTruncate" title={i.index}>
                {i.index}
              </EuiText>
            </EuiFlexItem>
            <EuiFlexItem>
              <div style={{ background: euiTheme.colors.lightShade, borderRadius: 3, height: 12 }}>
                <div
                  style={{
                    width: `${(i.value / max) * 100}%`,
                    height: '100%',
                    background: euiTheme.colors.primary,
                    borderRadius: 3
                  }}
                />
              </div>
            </EuiFlexItem>
            <EuiFlexItem grow={false} style={{ width: 110, textAlign: 'right' }}>
              <EuiText size="xs">{formatValue(metric.key, i.value)}</EuiText>
            </EuiFlexItem>
          </EuiFlexGroup>
        </div>
      ))}
    </>
  )
}

// One statistics section (bulk, completion, fielddata, ...) for all indices: a bar chart and a table
function SectionTab({ rows, scope, sectionKey, title, onOpen, loading }) {
  const [hideZero, setHideZero] = useState(true)
  const [metricId, setMetricId] = useState('')
  const [topN, setTopN] = useState(loadTopN)
  const changeTopN = (n) => {
    localStorage.setItem(TOP_N_KEY, String(n))
    setTopN(n)
  }

  const { items, leaves } = useMemo(() => {
    const leafMap = new Map()
    const list = []
    rows.forEach((r) => {
      const section = r.raw[scope] && r.raw[scope][sectionKey]
      if (section == null) return
      const item = { index: r.index }
      flattenSection(section).forEach((leaf) => {
        const id = fieldId(leaf.path)
        item[id] = leaf.value
        if (!leafMap.has(id)) leafMap.set(id, { id, key: leaf.key, path: leaf.path })
      })
      list.push(item)
    })
    return { items: list, leaves: [...leafMap.values()] }
  }, [rows, scope, sectionKey])

  const nonZero = (leaf) =>
    items.some((it) => it[leaf.id] != null && it[leaf.id] !== 0 && it[leaf.id] !== false && !isNegligible(it[leaf.id]))
  const numeric = leaves.filter((l) => items.some((it) => typeof it[l.id] === 'number'))
  const metricChoices = hideZero ? numeric.filter(nonZero) : numeric
  const metric =
    metricChoices.find((l) => l.id === metricId) || numeric.find(nonZero) || numeric[0]
  // nothing to choose from when every metric of the section is zero
  const allZero = !numeric.some(nonZero)
  const shownLeaves = hideZero ? leaves.filter(nonZero) : leaves

  const top = metric
    ? items
        .map((it) => ({ index: it.index, value: it[metric.id] }))
        .filter((i) => typeof i.value === 'number' && i.value > 0 && !isNegligible(i.value))
        .sort((a, b) => b.value - a.value)
        .slice(0, topN)
    : []

  const columns = useMemo(
    () => [
      {
        field: 'index',
        name: 'Index',
        sortable: true,
        render: (v) => <EuiLink onClick={() => onOpen(v)}>{v}</EuiLink>
      },
      ...shownLeaves.map((l) => ({
        field: l.id,
        name: l.path.map(humanize).join(' › '),
        sortable: true,
        dataType: 'number',
        render: (v) => formatValue(l.key, v)
      }))
    ],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [items, leaves, hideZero, onOpen]
  )
  const cols = useColumnsPicker(`elcat.indices.section.${sectionKey}.columns`, columns, ['index'])

  return (
    <>
      <EuiFlexGroup gutterSize="m" alignItems="center" wrap responsive={false}>
        <EuiFlexItem grow={false}>
          <EuiTitle size="xs">
            <h3>{title}</h3>
          </EuiTitle>
        </EuiFlexItem>
        <EuiFlexItem grow={false}>
          <EuiSwitch
            label="Hide columns with only zero values"
            checked={hideZero}
            onChange={(e) => setHideZero(e.target.checked)}
          />
        </EuiFlexItem>
      </EuiFlexGroup>
      <EuiSpacer size="m" />
      {metric && (
        <>
          <EuiPanel hasShadow={false} hasBorder>
            <EuiFlexGroup gutterSize="s" alignItems="center" responsive={false}>
              <EuiFlexItem grow={false}>
                <EuiTitle size="xxs">
                  <h4>Top</h4>
                </EuiTitle>
              </EuiFlexItem>
              <EuiFlexItem grow={false}>
                <EuiSelect
                  compressed
                  aria-label="Number of indices"
                  options={TOP_N_OPTIONS}
                  value={topN}
                  onChange={(e) => changeTopN(Number(e.target.value))}
                />
              </EuiFlexItem>
              <EuiFlexItem grow={false}>
                <EuiTitle size="xxs">
                  <h4>indices by</h4>
                </EuiTitle>
              </EuiFlexItem>
              <EuiFlexItem grow={false}>
                <EuiSelect
                  compressed
                  aria-label="Metric"
                  options={(metricChoices.length ? metricChoices : [metric]).map((l) => ({
                    value: l.id,
                    text: l.path.map(humanize).join(' › ')
                  }))}
                  value={metric.id}
                  disabled={allZero}
                  onChange={(e) => setMetricId(e.target.value)}
                />
              </EuiFlexItem>
            </EuiFlexGroup>
            <EuiSpacer size="s" />
            <TopBars items={top} metric={metric} />
          </EuiPanel>
          <EuiSpacer />
        </>
      )}
      <EuiInMemoryTable
        tableCaption={`${title} statistics per index`}
        items={cols.applyExclude(items)}
        itemId="index"
        columns={cols.visibleColumns}
        search={{ box: { incremental: true, placeholder: 'Search indices…' }, toolsRight: cols.tools }}
        sorting={{ sort: { field: 'index', direction: 'asc' } }}
        pagination={{ initialPageSize: 25, pageSizeOptions: [10, 25, 50, 100] }}
        loading={loading && items.length === 0}
        message={loading ? 'Loading…' : 'No data'}
      />
    </>
  )
}

const num = (field, name, extra = {}) => ({
  field,
  name,
  sortable: true,
  dataType: 'number',
  render: formatNumber,
  ...extra
})
const bytes = (field, name) => num(field, name, { render: formatBytes })

function buildColumns(onOpen) {
  return [
    {
      field: 'health',
      name: 'Health',
      sortable: true,
      width: '100px',
      render: (v) => (v ? <EuiHealth color={HEALTH_COLORS[v] || 'subdued'}>{v}</EuiHealth> : '-')
    },
    {
      field: 'index',
      name: 'Index',
      sortable: true,
      render: (v, row) => <EuiLink onClick={() => onOpen(row.index)}>{v}</EuiLink>
    },
    {
      field: 'status',
      name: 'Status',
      sortable: true,
      width: '90px',
      render: (v) => <EuiBadge color={v === 'open' ? 'hollow' : 'default'}>{v}</EuiBadge>
    },
    num('docs', 'Docs'),
    num('deleted', 'Deleted docs'),
    bytes('size', 'Size'),
    num('shards', 'Shards'),
    num('indexTotal', 'Indexed'),
    num('indexFailed', 'Index failed'),
    num('writeLoad', 'Write load', { render: formatFloat }),
    num('queryTotal', 'Queries'),
    num('fetchTotal', 'Fetches'),
    num('searchLoad', 'Search load', { render: formatFloat }),
    num('getTotal', 'Gets'),
    num('segments', 'Segments'),
    num('merges', 'Merges'),
    num('refreshes', 'Refreshes'),
    num('flushes', 'Flushes'),
    bytes('translogSize', 'Translog'),
    bytes('fielddata', 'Fielddata'),
    bytes('queryCache', 'Query cache'),
    bytes('requestCache', 'Request cache'),
    { field: 'uuid', name: 'UUID', sortable: true }
  ]
}

// columns shown by default; the rest can be enabled with the Columns button
const DEFAULT_HIDDEN_KEY = 'elcat.indices.columns'
const DEFAULT_HIDDEN = [
  'deleted',
  'indexFailed',
  'writeLoad',
  'fetchTotal',
  'searchLoad',
  'getTotal',
  'merges',
  'refreshes',
  'flushes',
  'fielddata',
  'queryCache',
  'requestCache',
  'uuid'
]

function seedDefaultColumns() {
  try {
    if (localStorage.getItem(DEFAULT_HIDDEN_KEY) == null) {
      localStorage.setItem(DEFAULT_HIDDEN_KEY, JSON.stringify(DEFAULT_HIDDEN))
    }
  } catch (e) {
    // localStorage unavailable: all columns are shown
  }
}

const PAGE_SCOPE_OPTIONS = [
  { id: 'total', label: 'Total (primaries + replicas)' },
  { id: 'primaries', label: 'Show only primaries' }
]

export default function Indices({ cluster }) {
  const [response, setResponse] = useState(null) // { scope, data }
  const [scope, setScope] = useState('total')
  const [tab, setTab] = useState('overview')
  const rows = useMemo(
    () => (response && response.scope === scope ? flattenStats(response.data, scope) : []),
    [response, scope]
  )
  const sections = useMemo(() => sectionList(rows, scope), [rows, scope])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [autoRefresh, setAutoRefresh] = useState(false)
  const [selected, setSelected] = useState(null)
  const columns = useMemo(() => buildColumns(setSelected), [])
  seedDefaultColumns()
  const cols = useColumnsPicker(DEFAULT_HIDDEN_KEY, columns, ['index'])

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const res = await window.elcat.get(cluster.name, statsPath(scope))
      setResponse({ scope, data: res })
      setError(null)
    } catch (e) {
      setError(e.message)
    } finally {
      setLoading(false)
    }
  }, [cluster.name, scope])

  useEffect(() => {
    load()
  }, [load])

  useEffect(() => {
    if (!autoRefresh) return undefined
    const timer = setInterval(load, REFRESH_INTERVAL_MS)
    return () => clearInterval(timer)
  }, [autoRefresh, load])

  const selectedRow = selected && rows.find((r) => r.index === selected)
  const activeSection = sections.find(([key]) => key === tab)

  const search = {
    box: { incremental: true, placeholder: 'Search indices…' },
    toolsRight: cols.tools,
    filters: [
      {
        type: 'field_value_selection',
        field: 'health',
        name: 'Health',
        multiSelect: 'or',
        options: [...new Set(rows.map((r) => r.health))].filter(Boolean).sort().map((h) => ({ value: h, name: h }))
      },
      {
        type: 'field_value_selection',
        field: 'status',
        name: 'Status',
        multiSelect: false,
        options: [...new Set(rows.map((r) => r.status))].filter(Boolean).sort().map((s) => ({ value: s, name: s }))
      }
    ]
  }

  return (
    <>
      <EuiPageTemplate.Header
        pageTitle="Indices"
        description={`GET ${statsPath(scope)} · ${cluster.name} (${cluster.address})`}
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
          <EuiFlexItem grow={false}>
            <EuiButtonGroup
              legend="Statistics source"
              options={PAGE_SCOPE_OPTIONS}
              idSelected={scope}
              onChange={setScope}
              buttonSize="compressed"
            />
          </EuiFlexItem>
          <EuiFlexItem grow={false}>
            <EuiSwitch
              label={`Auto refresh (${REFRESH_INTERVAL_MS / 1000}s)`}
              checked={autoRefresh}
              onChange={(e) => setAutoRefresh(e.target.checked)}
            />
          </EuiFlexItem>
          <EuiFlexItem grow={false}>
            <EuiText size="xs" color="subdued">
              {scope === 'primaries'
                ? 'Showing statistics of primary shards only (primaries)'
                : 'Showing statistics of all shard copies (total)'}
            </EuiText>
          </EuiFlexItem>
        </EuiFlexGroup>
        <EuiSpacer />
        <Summary rows={rows} loading={loading} scope={scope} />
        <EuiSpacer />
        <EuiTabs>
          <EuiTab isSelected={!activeSection} onClick={() => setTab('overview')}>
            Overview
          </EuiTab>
          {sections.map(([key, title]) => (
            <EuiTab key={key} isSelected={activeSection && activeSection[0] === key} onClick={() => setTab(key)}>
              {title}
            </EuiTab>
          ))}
        </EuiTabs>
        <EuiSpacer />
        {activeSection ? (
          <SectionTab
            key={`${scope}/${activeSection[0]}`}
            rows={rows}
            scope={scope}
            sectionKey={activeSection[0]}
            title={activeSection[1]}
            onOpen={setSelected}
            loading={loading}
          />
        ) : (
          <EuiInMemoryTable
            tableCaption="Indices statistics"
            items={cols.applyExclude(rows)}
            itemId="index"
            columns={cols.visibleColumns}
            search={search}
            sorting={{ sort: { field: 'index', direction: 'asc' } }}
            pagination={{ initialPageSize: 25, pageSizeOptions: [10, 25, 50, 100] }}
            loading={loading && rows.length === 0}
            message={loading ? 'Loading indices…' : 'No indices found'}
          />
        )}
      </EuiPageTemplate.Section>
      {selectedRow && (
        <IndexFlyout
          key={selectedRow.index}
          row={selectedRow}
          scope={scope}
          onClose={() => setSelected(null)}
        />
      )}
    </>
  )
}
