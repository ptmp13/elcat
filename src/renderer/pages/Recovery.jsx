import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  EuiBadge,
  EuiButton,
  EuiAccordion,
  EuiBasicTable,
  EuiCallOut,
  EuiCodeBlock,
  EuiDescriptionList,
  EuiFlexGroup,
  EuiFlexItem,
  EuiInMemoryTable,
  EuiModal,
  EuiModalBody,
  EuiModalFooter,
  EuiModalHeader,
  EuiModalHeaderTitle,
  EuiPageTemplate,
  EuiPanel,
  EuiSpacer,
  EuiStat,
  EuiSwitch,
  EuiText,
  EuiTitle,
  EuiToolTip,
  useEuiTheme
} from '@elastic/eui'
import { css, keyframes } from '@emotion/css'
import { useColumnsPicker } from '../ColumnsPicker'
import AnimatedProgress from '../AnimatedProgress'
import TimeSeriesChart from '../TimeSeriesChart'

const spin = keyframes`
  from { transform: rotate(0deg); }
  to { transform: rotate(360deg); }
`

// Own spinner: EuiLoadingSpinner stops rotating when the OS asks to reduce motion, this one always spins
const spinnerClass = css`
  display: inline-block;
  box-sizing: border-box;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  border: 2px solid;
  animation: ${spin} 0.8s linear infinite;
`

function Spinner({ active }) {
  const { euiTheme } = useEuiTheme()
  return (
    <span
      role="progressbar"
      aria-label="Recoveries in progress"
      className={spinnerClass}
      style={{
        borderColor: `${euiTheme.colors.primary} ${euiTheme.colors.lightShade} ${euiTheme.colors.lightShade} ${euiTheme.colors.lightShade}`,
        visibility: active ? 'visible' : 'hidden'
      }}
    />
  )
}

const REFRESH_INTERVAL_MS = 5000
const RECOVERY_PATH = '_recovery'
const RECOVERY_ACTIVE_PATH = '_recovery?active_only=true'
const ROUTING_PATH =
  '_cluster/state/routing_table?filter_path=routing_table.indices.*.shards.*.index,routing_table.indices.*.shards.*.shard,routing_table.indices.*.shards.*.primary,routing_table.indices.*.shards.*.state,routing_table.indices.*.shards.*.node,routing_table.indices.*.shards.*.relocating_node,routing_table.indices.*.shards.*.unassigned_info'
const NODES_PATH = '_nodes?filter_path=nodes.*.name'
const EXPLAIN_PATH = '_cluster/allocation/explain'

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
const formatRate = (bytesPerSec) => (bytesPerSec == null ? '-' : `${formatBytes(bytesPerSec)}/s`)
const formatOps = (opsPerSec) => (opsPerSec == null ? '-' : `${Math.round(opsPerSec).toLocaleString()} ops/s`)
const formatPercent = (p) => (p == null ? '-' : `${p.toFixed(p >= 100 || p === 0 ? 0 : 1)}%`)

function formatDuration(ms) {
  if (ms == null || Number.isNaN(ms)) return '-'
  if (ms < 1000) return `${ms} ms`
  const s = Math.floor(ms / 1000)
  if (s < 60) return `${(ms / 1000).toFixed(1)} s`
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = s % 60
  return h > 0 ? `${h}h ${m}m ${sec}s` : `${m}m ${sec}s`
}

const percentOf = (done, total) => (total > 0 ? Math.min(100, (done / total) * 100) : null)

const STAGE_COLORS = {
  DONE: 'success',
  INIT: 'default',
  INDEX: 'primary',
  VERIFY_INDEX: 'primary',
  TRANSLOG: 'accent',
  FINALIZE: 'warning',
  START: 'warning'
}

const isActive = (r) => r.stage !== 'DONE'

const endpointName = (e) => {
  if (!e) return ''
  return e.name || e.host || e.ip || e.repository || e.id || ''
}

// _recovery -> rows, one per shard recovery. `previous` carries the counters of the last sample to compute speeds.
function flattenRecovery(response, previous) {
  const rows = []
  const now = Date.now()
  const seconds = previous && previous.time ? (now - previous.time) / 1000 : 0
  Object.entries(response || {}).forEach(([index, value]) => {
    ;((value && value.shards) || []).forEach((s) => {
      const size = (s.index && s.index.size) || {}
      const files = (s.index && s.index.files) || {}
      const translog = s.translog || {}
      const source = s.source || {}
      const id = `${index}/${s.id}/${s.primary ? 'p' : 'r'}/${s.type}/${(s.target && (s.target.id || s.target.name)) || ''}`
      const prev = previous && previous.stats[id]
      const rate = (cur, old) =>
        prev && seconds > 0 && cur != null && old != null && cur >= old ? (cur - old) / seconds : null
      const stage = s.stage
      const done = stage === 'DONE'
      const totalTime = s.total_time_in_millis
      const recovered = size.recovered_in_bytes
      rows.push({
        id,
        index,
        shard: s.id,
        type: s.type,
        stage,
        primary: s.primary ? 'primary' : 'replica',
        source: endpointName(source),
        sourceHost: source.host || source.ip || '',
        target: endpointName(s.target),
        targetHost: (s.target && (s.target.host || s.target.ip)) || '',
        snapshot: source.snapshot ? `${source.repository || ''}/${source.snapshot}` : '',
        startTime: s.start_time_in_millis,
        stopTime: s.stop_time_in_millis,
        totalTime,
        bytesTotal: size.total_in_bytes,
        bytesRecovered: recovered,
        bytesReused: size.reused_in_bytes,
        bytesPercent: done ? 100 : percentOf(recovered, size.total_in_bytes),
        filesTotal: files.total,
        filesRecovered: files.recovered,
        filesPercent: done ? 100 : percentOf(files.recovered, files.total),
        translogTotal: translog.total,
        translogRecovered: translog.recovered,
        translogPercent: done ? 100 : percentOf(translog.recovered, translog.total),
        speed: done ? null : rate(recovered, prev && prev.bytesRecovered),
        translogSpeed: done ? null : rate(translog.recovered, prev && prev.translogRecovered),
        avgSpeed: recovered != null && totalTime > 0 ? (recovered / totalTime) * 1000 : null
      })
    })
  })
  return rows
}

// Shards that wait for a recovery: UNASSIGNED (no node yet) and INITIALIZING (recovery started or queued).
// _cluster/state/routing_table -> rows; INITIALIZING shards are joined with the matching _recovery row.
function flattenPending(routing, nodes, recoveryRows) {
  const nodeName = (id) => {
    if (!id) return ''
    const n = nodes && nodes.nodes && nodes.nodes[id]
    return (n && n.name) || id
  }
  const rows = []
  const indices = (routing && routing.routing_table && routing.routing_table.indices) || {}
  Object.entries(indices).forEach(([indexName, index]) => {
    Object.values(index.shards || {}).forEach((copies) => {
      copies.forEach((s) => {
        if (s.state !== 'UNASSIGNED' && s.state !== 'INITIALIZING') return
        const info = s.unassigned_info || {}
        const node = nodeName(s.node)
        const name = s.index || indexName
        const rec = recoveryRows.find(
          (r) => r.index === name && r.shard === s.shard && r.target === node && r.stage !== 'DONE'
        )
        rows.push({
          id: `${name}/${s.shard}/${s.primary ? 'p' : 'r'}/${node || rows.length}`,
          index: name,
          shard: s.shard,
          primary: s.primary ? 'primary' : 'replica',
          state: s.state,
          priority: s.state === 'UNASSIGNED' ? (s.primary ? 0 : 1) : 2,
          node,
          from: nodeName(s.relocating_node),
          reason: info.reason || '',
          details: info.details || '',
          stage: rec ? rec.stage : '',
          bytesPercent: rec ? rec.bytesPercent : null
        })
      })
    })
  })
  return rows
}

const DECISION_COLORS = {
  YES: 'success',
  ALWAYS: 'success',
  NO: 'danger',
  NEVER: 'danger',
  THROTTLE: 'warning',
  THROTTLED: 'warning',
  NOT_PREFERRED: 'warning',
  WORSE_BALANCE: 'warning',
  AWAITING_INFO: 'warning',
  ALLOCATION_DELAYED: 'warning',
  NO_VALID_SHARD_COPY: 'danger',
  NO_ATTEMPT: 'danger',
  DECIDERS_NO: 'danger',
  DECIDERS_THROTTLED: 'warning',
  FETCHING_SHARD_DATA: 'warning'
}

const decisionColor = (d) => DECISION_COLORS[String(d).toUpperCase()] || 'hollow'
const decisionBadge = (d) => (d == null ? '-' : <EuiBadge color={decisionColor(d)}>{String(d)}</EuiBadge>)

const DECIDER_COLUMNS = [
  { field: 'decider', name: 'Decider', width: '240px', render: (v) => <code>{v}</code> },
  { field: 'decision', name: 'Decision', width: '120px', render: decisionBadge },
  { field: 'explanation', name: 'Explanation', render: (v) => <span style={{ wordBreak: 'break-word' }}>{v}</span> }
]

// Blocking deciders first
function DecidersTable({ deciders }) {
  const items = [...(deciders || [])].sort((a, b) => (a.decision === 'YES') - (b.decision === 'YES'))
  if (items.length === 0) return null
  return <EuiBasicTable tableCaption="Allocation deciders" items={items} columns={DECIDER_COLUMNS} />
}

function SectionTitle({ children }) {
  return (
    <>
      <EuiTitle size="xs">
        <h4>{children}</h4>
      </EuiTitle>
      <EuiSpacer size="s" />
    </>
  )
}

function NodeDecision({ node }) {
  const attributes = Object.entries(node.node_attributes || {})
  const store = node.store
  return (
    <EuiPanel hasShadow={false} hasBorder paddingSize="m">
      <EuiFlexGroup alignItems="center" gutterSize="s" wrap responsive={false}>
        <EuiFlexItem grow={false}>
          <EuiText size="s">
            <strong>{node.node_name || node.node_id}</strong>
          </EuiText>
        </EuiFlexItem>
        <EuiFlexItem grow={false}>{decisionBadge(node.node_decision)}</EuiFlexItem>
        {node.weight_ranking != null && (
          <EuiFlexItem grow={false}>
            <EuiBadge color="hollow">weight rank {node.weight_ranking}</EuiBadge>
          </EuiFlexItem>
        )}
        {node.transport_address && (
          <EuiFlexItem grow={false}>
            <EuiText size="xs" color="subdued">
              {node.transport_address}
            </EuiText>
          </EuiFlexItem>
        )}
      </EuiFlexGroup>
      {(attributes.length > 0 || store) && (
        <>
          <EuiSpacer size="xs" />
          <EuiFlexGroup gutterSize="xs" wrap responsive={false}>
            {attributes.map(([k, v]) => (
              <EuiFlexItem key={k} grow={false}>
                <EuiBadge color="hollow">
                  {k}: {String(v)}
                </EuiBadge>
              </EuiFlexItem>
            ))}
            {store && store.found != null && (
              <EuiFlexItem grow={false}>
                <EuiBadge color={store.found ? 'success' : 'default'}>{store.found ? 'has shard copy' : 'no shard copy'}</EuiBadge>
              </EuiFlexItem>
            )}
            {store && store.in_sync != null && (
              <EuiFlexItem grow={false}>
                <EuiBadge color={store.in_sync ? 'success' : 'warning'}>{store.in_sync ? 'in sync' : 'not in sync'}</EuiBadge>
              </EuiFlexItem>
            )}
            {store && store.matching_size_in_bytes != null && (
              <EuiFlexItem grow={false}>
                <EuiBadge color="hollow">matching {formatBytes(store.matching_size_in_bytes)}</EuiBadge>
              </EuiFlexItem>
            )}
          </EuiFlexGroup>
        </>
      )}
      {node.deciders && node.deciders.length > 0 && (
        <>
          <EuiSpacer size="s" />
          <DecidersTable deciders={node.deciders} />
        </>
      )}
    </EuiPanel>
  )
}

const CAN_ALLOCATE_COLORS = {
  yes: 'success',
  no: 'danger',
  throttled: 'warning',
  awaiting_info: 'warning',
  allocation_delayed: 'warning',
  no_valid_shard_copy: 'danger'
}

// Readable view of the _cluster/allocation/explain response
function ExplainResult({ data }) {
  if (data == null || typeof data !== 'object') return null
  const info = data.unassigned_info || {}
  const overview = [
    { title: 'Index', description: data.index },
    { title: 'Shard', description: data.shard },
    {
      title: 'Role',
      description: data.primary == null ? null : <EuiBadge color={data.primary ? 'primary' : 'default'}>{data.primary ? 'primary' : 'replica'}</EuiBadge>
    },
    {
      title: 'Current state',
      description: data.current_state ? <EuiBadge color={data.current_state === 'unassigned' ? 'danger' : 'warning'}>{data.current_state}</EuiBadge> : null
    },
    { title: 'Current node', description: data.current_node && (data.current_node.name || data.current_node.id) },
    { title: 'Unassigned reason', description: info.reason },
    { title: 'Unassigned at', description: info.at },
    { title: 'Last allocation status', description: info.last_allocation_status },
    { title: 'Details', description: info.details }
  ].filter((i) => i.description != null && i.description !== '')

  const remain = data.can_remain_decision
  const nodes = data.node_allocation_decisions || []

  return (
    <>
      {data.can_allocate && (
        <>
          <EuiCallOut title={`Can allocate: ${data.can_allocate}`} color={CAN_ALLOCATE_COLORS[data.can_allocate] || 'primary'} iconType="question" size="s">
            {data.allocate_explanation && <p>{data.allocate_explanation}</p>}
          </EuiCallOut>
          <EuiSpacer size="m" />
        </>
      )}
      {overview.length > 0 && (
        <>
          <EuiDescriptionList type="column" compressed columnWidths={[1, 3]} listItems={overview} />
          <EuiSpacer size="m" />
        </>
      )}
      {remain && (
        <>
          <SectionTitle>Can remain on the current node {decisionBadge(remain.decision)}</SectionTitle>
          <DecidersTable deciders={remain.deciders} />
          <EuiSpacer size="m" />
        </>
      )}
      {data.can_rebalance_cluster && (
        <>
          <SectionTitle>Rebalance {decisionBadge(data.can_rebalance_cluster)}</SectionTitle>
          {data.rebalance_explanation && (
            <EuiText size="s">
              <p>{data.rebalance_explanation}</p>
            </EuiText>
          )}
          {data.can_rebalance_cluster_decisions && <DecidersTable deciders={data.can_rebalance_cluster_decisions} />}
          {data.can_rebalance_to_other_node && (
            <EuiText size="s">
              <p>To another node: {decisionBadge(data.can_rebalance_to_other_node)}</p>
            </EuiText>
          )}
          <EuiSpacer size="m" />
        </>
      )}
      {nodes.length > 0 && (
        <>
          <SectionTitle>Decisions per node ({nodes.length})</SectionTitle>
          {nodes.map((n, i) => (
            <React.Fragment key={n.node_id || i}>
              <NodeDecision node={n} />
              <EuiSpacer size="s" />
            </React.Fragment>
          ))}
        </>
      )}
    </>
  )
}

// Result of _cluster/allocation/explain. `shard` is null for the cluster's first unassigned shard (no request body).
function ExplainModal({ cluster, shard, onClose }) {
  const [state, setState] = useState({ loading: true, data: null, error: null })

  useEffect(() => {
    let cancelled = false
    setState({ loading: true, data: null, error: null })
    const request = shard
      ? window.elcat.post(cluster.name, EXPLAIN_PATH, { index: shard.index, shard: shard.shard, primary: shard.primary === 'primary' })
      : window.elcat.get(cluster.name, EXPLAIN_PATH)
    request
      .then((data) => !cancelled && setState({ loading: false, data, error: null }))
      .catch((e) => !cancelled && setState({ loading: false, data: null, error: e.message }))
    return () => {
      cancelled = true
    }
  }, [cluster.name, shard])

  const { loading, data, error } = state
  const title = shard
    ? `Why? ${shard.index} [${shard.shard}] ${shard.primary === 'primary' ? 'P' : 'R'}`
    : 'Why? First unassigned shard'

  return (
    <EuiModal onClose={onClose} style={{ width: 1000, maxWidth: '95vw' }}>
      <EuiModalHeader>
        <EuiModalHeaderTitle>{title}</EuiModalHeaderTitle>
      </EuiModalHeader>
      <EuiModalBody>
        <EuiText size="xs" color="subdued">
          <p>
            {shard ? 'POST' : 'GET'} {EXPLAIN_PATH}
            {shard ? ` ${JSON.stringify({ index: shard.index, shard: shard.shard, primary: shard.primary === 'primary' })}` : ''}
          </p>
        </EuiText>
        <EuiSpacer size="s" />
        {loading && <EuiText size="s">Loading…</EuiText>}
        {error && (
          <EuiCallOut title="Request failed" color="danger" iconType="warning" size="s">
            <p style={{ whiteSpace: 'pre-wrap' }}>{error}</p>
          </EuiCallOut>
        )}
        {data && (
          <>
            <ExplainResult data={data} />
            <EuiAccordion id="explain-raw-json" buttonContent="Raw JSON" paddingSize="s">
              <EuiCodeBlock language="json" fontSize="s" paddingSize="m" isCopyable overflowHeight={400}>
                {JSON.stringify(data, null, 2)}
              </EuiCodeBlock>
            </EuiAccordion>
          </>
        )}
      </EuiModalBody>
      <EuiModalFooter>
        <EuiButton onClick={onClose} fill>
          Close
        </EuiButton>
      </EuiModalFooter>
    </EuiModal>
  )
}

// One labelled progress bar with the percentage on its right
function ProgressBar({ title, percent, color, tooltip }) {
  const value = Math.max(0, Math.min(100, percent || 0))
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
      <div style={{ width: 70, flex: 'none' }}>
        <EuiText size="xs" color="subdued">
          {title}
        </EuiText>
      </div>
      <EuiToolTip content={tooltip} display="block" anchorProps={{ style: { flex: 1 } }}>
        <div>
          <AnimatedProgress value={value} max={100} size="m" color={color} aria-label={title} />
        </div>
      </EuiToolTip>
      <div style={{ width: 64, flex: 'none', textAlign: 'right' }}>
        <EuiText size="s">
          <strong>{formatPercent(percent)}</strong>
        </EuiText>
      </div>
    </div>
  )
}

// Overall progress: the bytes copy when there is something to copy, otherwise the translog replay
// (e.g. an existing store recovery or a translog only phase reports 0 bytes in total).
const overallPercent = (r) => (r.bytesTotal > 0 ? r.bytesPercent : r.translogPercent)

// Progress bars of the unfinished recoveries
function ProgressChart({ rows }) {
  const sorted = [...rows].sort((a, b) => (overallPercent(a) || 0) - (overallPercent(b) || 0))
  return (
    <EuiPanel hasShadow={false} hasBorder>
      <EuiFlexGroup alignItems="center" gutterSize="m" responsive={false}>
        <EuiFlexItem grow={false}>
          <Spinner active={rows.length > 0} />
        </EuiFlexItem>
        <EuiFlexItem>
          <EuiTitle size="xxs">
            <h4>Active recoveries progress (bytes / translog)</h4>
          </EuiTitle>
        </EuiFlexItem>
        <EuiFlexItem grow={false}>
          <EuiText size="xs">{sorted.length} active</EuiText>
        </EuiFlexItem>
      </EuiFlexGroup>
      <EuiSpacer size="s" />
      {sorted.length === 0 && (
        <EuiText size="s" color="subdued">
          No active recoveries
        </EuiText>
      )}
      {sorted.slice(0, 50).map((r) => {
        const label = `${r.index} [${r.shard}] ${r.primary === 'primary' ? 'P' : 'R'} → ${r.target}`
        const bytesDetails = `${formatBytes(r.bytesRecovered)} / ${formatBytes(r.bytesTotal)} · ${formatRate(r.speed)}`
        const translogDetails = `${formatNumber(r.translogRecovered)} / ${formatNumber(r.translogTotal)} ops · ${formatOps(r.translogSpeed)}`
        const hasBytes = r.bytesTotal > 0
        return (
          <div key={r.id} style={{ marginBottom: 12 }}>
            <EuiText size="xs" style={{ wordBreak: 'break-all' }}>
              <strong>{label}</strong> <EuiBadge color={STAGE_COLORS[r.stage] || 'hollow'}>{r.stage}</EuiBadge>{' '}
              <EuiBadge color="hollow">{r.type}</EuiBadge>
            </EuiText>
            <ProgressBar
              title="Bytes"
              percent={hasBytes ? r.bytesPercent : null}
              color="#54B399"
              tooltip={`${label}: bytes ${hasBytes ? formatPercent(r.bytesPercent) : 'n/a'} (${bytesDetails})`}
            />
            <ProgressBar
              title="Translog"
              percent={r.translogPercent}
              color="#6092C0"
              tooltip={`${label}: translog ${formatPercent(r.translogPercent)} (${translogDetails})`}
            />
            <EuiText size="xs" color="subdued">
              {hasBytes ? `${bytesDetails} · ` : ''}
              {translogDetails}
            </EuiText>
          </div>
        )
      })}
      {sorted.length > 50 && (
        <EuiText size="xs" color="subdued">
          … and {sorted.length - 50} more (see the table)
        </EuiText>
      )}
    </EuiPanel>
  )
}

const columns = [
  { field: 'index', name: 'Index', sortable: true },
  { field: 'shard', name: 'Shard', sortable: true, dataType: 'number' },
  { field: 'primary', name: 'Role', sortable: true },
  { field: 'type', name: 'Type', sortable: true },
  {
    field: 'stage',
    name: 'Stage',
    sortable: true,
    render: (v) => <EuiBadge color={STAGE_COLORS[v] || 'hollow'}>{v}</EuiBadge>
  },
  { field: 'source', name: 'Source', sortable: true },
  { field: 'target', name: 'Target', sortable: true },
  { field: 'snapshot', name: 'Snapshot', sortable: true },
  { field: 'bytesPercent', name: 'Bytes %', sortable: true, dataType: 'number', render: formatPercent },
  { field: 'bytesRecovered', name: 'Recovered', sortable: true, dataType: 'number', render: formatBytes },
  { field: 'bytesTotal', name: 'Total size', sortable: true, dataType: 'number', render: formatBytes },
  { field: 'bytesReused', name: 'Reused', sortable: true, dataType: 'number', render: formatBytes },
  { field: 'speed', name: 'Speed', sortable: true, dataType: 'number', render: formatRate },
  { field: 'avgSpeed', name: 'Avg speed', sortable: true, dataType: 'number', render: formatRate },
  { field: 'filesPercent', name: 'Files %', sortable: true, dataType: 'number', render: formatPercent },
  { field: 'filesRecovered', name: 'Files recovered', sortable: true, dataType: 'number', render: formatNumber },
  { field: 'filesTotal', name: 'Files total', sortable: true, dataType: 'number', render: formatNumber },
  { field: 'translogPercent', name: 'Translog %', sortable: true, dataType: 'number', render: formatPercent },
  { field: 'translogRecovered', name: 'Translog recovered', sortable: true, dataType: 'number', render: formatNumber },
  { field: 'translogTotal', name: 'Translog total', sortable: true, dataType: 'number', render: formatNumber },
  { field: 'translogSpeed', name: 'Translog speed', sortable: true, dataType: 'number', render: formatOps },
  { field: 'totalTime', name: 'Time', sortable: true, dataType: 'number', render: formatDuration },
  { field: 'startTime', name: 'Started', sortable: true, render: formatDate },
  { field: 'stopTime', name: 'Stopped', sortable: true, render: formatDate }
]

const PENDING_STATE_COLORS = { UNASSIGNED: 'danger', INITIALIZING: 'warning' }

const makePendingColumns = (onExplain) => [
  { field: 'index', name: 'Index', sortable: true },
  { field: 'shard', name: 'Shard', sortable: true, dataType: 'number', width: '80px' },
  {
    field: 'primary',
    name: 'Role',
    sortable: true,
    render: (v) => <EuiBadge color={v === 'primary' ? 'primary' : 'default'}>{v}</EuiBadge>
  },
  {
    field: 'priority',
    name: 'State',
    sortable: true,
    dataType: 'number',
    render: (v, row) => <EuiBadge color={PENDING_STATE_COLORS[row.state] || 'hollow'}>{row.state}</EuiBadge>
  },
  { field: 'node', name: 'Target node', sortable: true, render: (v) => v || '-' },
  { field: 'from', name: 'Relocating from', sortable: true, render: (v) => v || '-' },
  { field: 'stage', name: 'Recovery stage', sortable: true, render: (v) => (v ? <EuiBadge color={STAGE_COLORS[v] || 'hollow'}>{v}</EuiBadge> : '-') },
  { field: 'bytesPercent', name: 'Bytes %', sortable: true, dataType: 'number', render: formatPercent },
  { field: 'reason', name: 'Unassigned reason', sortable: true, render: (v) => v || '-' },
  { field: 'details', name: 'Details', render: (v) => v || '-' },
  {
    name: 'Why?',
    width: '110px',
    render: (row) => (
      <EuiButton size="s" iconType="question" onClick={() => onExplain(row)}>
        Show why?
      </EuiButton>
    )
  }
]

const sum = (rows, field) => rows.reduce((acc, r) => acc + (r[field] || 0), 0)

export default function Recovery({ cluster }) {
  const [rows, setRows] = useState([])
  const [history, setHistory] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [pending, setPending] = useState([])
  const [pendingError, setPendingError] = useState(null)
  const [autoRefresh, setAutoRefresh] = useState(true)
  const [activeOnly, setActiveOnly] = useState(false)
  const [explain, setExplain] = useState(null) // { shard } while the explain dialog is open
  const previous = useRef(null)
  const pendingColumns = useMemo(() => makePendingColumns((shard) => setExplain({ shard })), [])
  const { visibleColumns, tools, applyExclude } = useColumnsPicker('elcat.recovery.columns', columns, ['index'])
  const path = activeOnly ? RECOVERY_ACTIVE_PATH : RECOVERY_PATH

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const [res, routing, nodes] = await Promise.all([
        window.elcat.get(cluster.name, path),
        window.elcat.get(cluster.name, ROUTING_PATH).catch((e) => ({ error: e.message })),
        window.elcat.get(cluster.name, NODES_PATH).catch(() => null)
      ])
      const next = flattenRecovery(res, previous.current)
      setPending(flattenPending(routing, nodes, next))
      setPendingError(routing && routing.error ? routing.error : null)
      const stats = {}
      next.forEach((r) => {
        stats[r.id] = r
      })
      const hadPrevious = previous.current !== null
      previous.current = { time: Date.now(), stats }
      setRows(next)
      if (hadPrevious) {
        const running = next.filter(isActive)
        setHistory((h) =>
          [
            ...h,
            {
              time: Date.now(),
              bytes: running.some((r) => r.speed != null) ? sum(running, 'speed') : 0,
              ops: running.some((r) => r.translogSpeed != null) ? sum(running, 'translogSpeed') : 0,
              active: running.length
            }
          ].slice(-120)
        )
      }
      setError(null)
    } catch (e) {
      setError(e.message)
    } finally {
      setLoading(false)
    }
  }, [cluster.name, path])

  // the speed history is only comparable for the same request
  useEffect(() => {
    previous.current = null
    setHistory([])
    load()
  }, [load])

  useEffect(() => {
    if (!autoRefresh) return undefined
    const timer = setInterval(load, REFRESH_INTERVAL_MS)
    return () => clearInterval(timer)
  }, [autoRefresh, load])

  const waitingCount = useMemo(() => pending.filter((r) => r.state === 'UNASSIGNED').length, [pending])
  const activeRows = useMemo(() => rows.filter(isActive), [rows])
  const totals = useMemo(
    () => ({
      all: rows.length,
      active: activeRows.length,
      done: rows.length - activeRows.length,
      // nothing is running: show the finished recoveries instead of a meaningless 0 B / 0 B
      recovered: sum(activeRows.length ? activeRows : rows, 'bytesRecovered'),
      total: sum(activeRows.length ? activeRows : rows, 'bytesTotal'),
      speed: activeRows.length === 0 ? 0 : activeRows.some((r) => r.speed != null) ? sum(activeRows, 'speed') : null
    }),
    [rows, activeRows]
  )
  const maxBytes = Math.max(1, ...history.map((p) => p.bytes))
  const maxOps = Math.max(1, ...history.map((p) => p.ops))
  const initialLoading = loading && rows.length === 0

  return (
    <>
      <EuiPageTemplate.Header
        pageTitle="Recovery"
        description={`GET ${path} · ${cluster.name} (${cluster.address})`}
        rightSideItems={[
          <EuiButton key="refresh" iconType="refresh" onClick={load} isLoading={loading}>
            Refresh
          </EuiButton>,
          <EuiButton
            key="active"
            iconType="play"
            fill={activeOnly}
            color={activeOnly ? 'primary' : 'text'}
            aria-pressed={activeOnly}
            onClick={() => setActiveOnly((v) => !v)}
          >
            Only Active
          </EuiButton>,
          <EuiButton key="explain" iconType="question" onClick={() => setExplain({ shard: null })}>
            Show why?
          </EuiButton>
        ]}
      />
      {explain && <ExplainModal cluster={cluster} shard={explain.shard} onClose={() => setExplain(null)} />}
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
          label={`Auto refresh (${REFRESH_INTERVAL_MS / 1000}s) - also records the recovery speed over time`}
          checked={autoRefresh}
          onChange={(e) => setAutoRefresh(e.target.checked)}
        />
        <EuiSpacer />
        <EuiFlexGroup gutterSize="m">
          <EuiFlexItem>
            <EuiPanel hasShadow={false} hasBorder>
              <EuiStat
                title={formatNumber(pending.length)}
                description={`Need recovery (${waitingCount} unassigned)`}
                titleSize="s"
                titleColor={pending.length > 0 ? 'danger' : 'default'}
                isLoading={initialLoading}
              />
            </EuiPanel>
          </EuiFlexItem>
          <EuiFlexItem>
            <EuiPanel hasShadow={false} hasBorder>
              <EuiStat title={formatNumber(totals.all)} description="Recoveries" titleSize="s" isLoading={initialLoading} />
            </EuiPanel>
          </EuiFlexItem>
          <EuiFlexItem>
            <EuiPanel hasShadow={false} hasBorder>
              <EuiStat title={formatNumber(totals.active)} description="Active" titleSize="s" isLoading={initialLoading} />
            </EuiPanel>
          </EuiFlexItem>
          <EuiFlexItem>
            <EuiPanel hasShadow={false} hasBorder>
              <EuiStat title={formatNumber(totals.done)} description="Done" titleSize="s" isLoading={initialLoading} />
            </EuiPanel>
          </EuiFlexItem>
          <EuiFlexItem>
            <EuiPanel hasShadow={false} hasBorder>
              <EuiStat
                title={`${formatBytes(totals.recovered)} / ${formatBytes(totals.total)}`}
                description={totals.active > 0 ? 'Active recovered' : 'Recovered (no active recoveries)'}
                titleSize="s"
                isLoading={initialLoading}
              />
            </EuiPanel>
          </EuiFlexItem>
          <EuiFlexItem>
            <EuiPanel hasShadow={false} hasBorder>
              <EuiStat
                title={totals.speed == null ? 'measuring…' : formatRate(totals.speed)}
                description="Current speed"
                titleSize="s"
                isLoading={initialLoading}
              />
            </EuiPanel>
          </EuiFlexItem>
        </EuiFlexGroup>
        <EuiSpacer />
        <ProgressChart rows={activeRows} />
        <EuiSpacer />
        <TimeSeriesChart
          title="Recovery speed (all active recoveries)"
          series={[{ label: 'bytes', color: '#54B399', values: history.map((p) => p.bytes) }]}
          max={maxBytes}
          format={formatRate}
          times={history.map((p) => p.time)}
          emptyText="Enable auto refresh to collect speed samples."
        />
        <EuiSpacer size="s" />
        <TimeSeriesChart
          title="Translog replay speed (all active recoveries)"
          series={[{ label: 'ops', color: '#6092C0', values: history.map((p) => p.ops) }]}
          max={maxOps}
          format={formatOps}
          times={history.map((p) => p.time)}
          emptyText="Enable auto refresh to collect speed samples."
        />
        <EuiSpacer size="s" />
        <TimeSeriesChart
          title="Active recoveries"
          series={[{ label: 'active', color: '#D36086', values: history.map((p) => p.active) }]}
          max={Math.max(1, ...history.map((p) => p.active))}
          format={formatNumber}
          times={history.map((p) => p.time)}
          emptyText="Enable auto refresh to collect samples."
        />
        <EuiSpacer size="xl" />
        <EuiTitle size="s">
          <h3>Shards that need recovery</h3>
        </EuiTitle>
        <EuiText size="s" color="subdued">
          <p>
            Unassigned shards and shards that are still initializing (from the cluster routing table). Primary shards
            come first; this is not part of the _recovery response, which lists only recoveries that already started.
          </p>
        </EuiText>
        <EuiSpacer size="s" />
        {pendingError && (
          <>
            <EuiCallOut title="Cannot read the routing table" color="warning" iconType="warning" size="s">
              <p>{pendingError}</p>
            </EuiCallOut>
            <EuiSpacer size="s" />
          </>
        )}
        <EuiInMemoryTable
          tableCaption="Shards that need recovery"
          items={pending}
          itemId="id"
          columns={pendingColumns}
          search={{ box: { incremental: true, placeholder: 'Search shards…' } }}
          sorting={{ sort: { field: 'priority', direction: 'asc' } }}
          pagination={{ initialPageSize: 20, pageSizeOptions: [20, 50, 100] }}
          loading={initialLoading}
          message={loading ? 'Loading…' : 'Nothing needs recovery: all shards are assigned and started'}
        />
        <EuiSpacer size="xl" />
        <EuiTitle size="s">
          <h3>Shard recoveries</h3>
        </EuiTitle>
        <EuiSpacer size="s" />
        <EuiInMemoryTable
          tableCaption="Shard recoveries"
          items={applyExclude(rows)}
          itemId="id"
          columns={visibleColumns}
          search={{ box: { incremental: true, placeholder: 'Search recoveries…' }, toolsRight: tools }}
          sorting={{ sort: { field: 'startTime', direction: 'desc' } }}
          pagination={{ initialPageSize: 20, pageSizeOptions: [20, 50, 100] }}
          loading={initialLoading}
          message={loading ? 'Loading…' : activeOnly ? 'No active recoveries' : 'No recoveries found'}
        />
      </EuiPageTemplate.Section>
    </>
  )
}
