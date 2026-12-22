import React, { useCallback, useEffect, useMemo, useState } from 'react'
import {
  EuiBadge,
  EuiBasicTable,
  EuiButton,
  EuiButtonEmpty,
  EuiCallOut,
  EuiCodeBlock,
  EuiConfirmModal,
  EuiFlexGroup,
  EuiFlexItem,
  EuiFormRow,
  EuiGlobalToastList,
  EuiInMemoryTable,
  EuiPageTemplate,
  EuiSelect,
  EuiSpacer,
  EuiSwitch,
  EuiTitle
} from '@elastic/eui'
import { useColumnsPicker } from '../ColumnsPicker'
import { EsError } from '../EsError'

const REFRESH_INTERVAL_MS = 5000
const ROUTING_TABLE_PATH = '_cluster/state/routing_table'
const NODES_PATH = '_nodes?filter_path=nodes.*.name,nodes.*.ip,nodes.*.roles'
const SHARD_SIZES_PATH = '_cat/shards?format=json&bytes=b&h=index,shard,prirep,id,store'
const ALLOCATION_PATH = '_cat/allocation?format=json&bytes=b&h=node,disk.avail,disk.percent'
const REROUTE_PATH = '_cluster/reroute'
const UNASSIGNED = '(unassigned)'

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

// _cat/shards?format=json&bytes=b&h=index,shard,prirep,id,store -> { '<index>/<shard>/<p|r>/<nodeId>': bytes }
function shardSizes(response) {
  const map = {}
  ;(Array.isArray(response) ? response : []).forEach((s) => {
    if (s.store == null || s.store === '' || !s.id) return
    const bytes = Number(s.store)
    if (!Number.isNaN(bytes)) map[`${s.index}/${s.shard}/${s.prirep}/${s.id}`] = bytes
  })
  return map
}

// _cat/allocation -> { '<nodeName>': { avail: bytes, percent } }
function diskByNode(response) {
  const map = {}
  ;(Array.isArray(response) ? response : []).forEach((a) => {
    if (!a.node || a.node === 'UNASSIGNED') return
    const avail = a['disk.avail'] == null || a['disk.avail'] === '' ? null : Number(a['disk.avail'])
    const percent = a['disk.percent'] == null || a['disk.percent'] === '' ? null : Number(a['disk.percent'])
    map[a.node] = { avail: Number.isNaN(avail) ? null : avail, percent: Number.isNaN(percent) ? null : percent }
  })
  return map
}

// _nodes?filter_path=... -> { nodes: { <nodeId>: { name, ip, roles } } }
function nodesById(response) {
  const map = {}
  Object.entries((response && response.nodes) || {}).forEach(([id, n]) => {
    map[id] = { id, name: n.name || id, ip: n.ip || '', roles: n.roles || [] }
  })
  return map
}

// _cluster/state/routing_table -> { routing_table: { indices: { <index>: { shards: { <n>: [shard] } } } } }
// Node ids are replaced with node names.
function flattenRoutingTable(response, nodes, sizes = {}) {
  const nodeName = (id) => (id ? (nodes[id] ? nodes[id].name : id) : '')
  const rows = []
  const indices = (response && response.routing_table && response.routing_table.indices) || {}
  Object.entries(indices).forEach(([indexName, index]) => {
    Object.values(index.shards || {}).forEach((copies) => {
      copies.forEach((s) => {
        const info = s.unassigned_info || {}
        rows.push({
          key: `${s.index || indexName}/${s.shard}/${s.primary ? 'p' : 'r'}/${s.allocation_id ? s.allocation_id.id : rows.length}`,
          index: s.index || indexName,
          shard: s.shard,
          prirep: s.primary ? 'p' : 'r',
          state: s.state,
          node: nodeName(s.node),
          size: sizes[`${s.index || indexName}/${s.shard}/${s.primary ? 'p' : 'r'}/${s.node}`],
          relocatingNode: nodeName(s.relocating_node),
          unassignedReason: info.reason || '',
          unassignedDetails: info.details || ''
        })
      })
    })
  })
  return rows
}

// Per-node primary/replica counters. Every known node is listed, even without shards.
function countByNode(rows, nodes) {
  const stats = {}
  const ensure = (name, extra = {}) => {
    if (!stats[name]) stats[name] = { node: name, ip: '', roles: [], primaries: 0, replicas: 0, total: 0, ...extra }
    return stats[name]
  }
  Object.values(nodes).forEach((n) => ensure(n.name, { ip: n.ip, roles: n.roles }))
  rows.forEach((r) => {
    const st = ensure(r.node || UNASSIGNED)
    if (r.prirep === 'p') st.primaries += 1
    else st.replicas += 1
    st.total += 1
  })
  return Object.values(stats)
}

// Primary shards that have no replica copy at all (neither assigned nor unassigned).
function primariesWithoutReplica(rows) {
  const replicated = new Set()
  rows.forEach((r) => {
    if (r.prirep === 'r') replicated.add(`${r.index}/${r.shard}`)
  })
  return rows.filter((r) => r.prirep === 'p' && !replicated.has(`${r.index}/${r.shard}`))
}

const STATE_COLORS = {
  STARTED: 'success',
  INITIALIZING: 'warning',
  RELOCATING: 'primary',
  UNASSIGNED: 'danger'
}

const nodeColumns = [
  { field: 'node', name: 'Node', sortable: true },
  { field: 'ip', name: 'IP', sortable: true },
  {
    field: 'roles',
    name: 'Roles',
    render: (roles) => (
      <EuiFlexGroup gutterSize="xs" wrap responsive={false}>
        {roles.map((r) => (
          <EuiFlexItem grow={false} key={r}>
            <EuiBadge color="hollow">{r}</EuiBadge>
          </EuiFlexItem>
        ))}
      </EuiFlexGroup>
    )
  },
  { field: 'primaries', name: 'Primary shards', sortable: true, dataType: 'number' },
  { field: 'replicas', name: 'Replica shards', sortable: true, dataType: 'number' },
  { field: 'total', name: 'Total', sortable: true, dataType: 'number' }
]

const shardColumns = [
  { field: 'index', name: 'Index', sortable: true },
  { field: 'shard', name: 'Shard', sortable: true, dataType: 'number', width: '80px' },
  {
    field: 'prirep',
    name: 'Type',
    sortable: true,
    width: '110px',
    render: (v) => <EuiBadge color={v === 'p' ? 'primary' : 'default'}>{v === 'p' ? 'primary' : 'replica'}</EuiBadge>
  },
  {
    field: 'state',
    name: 'State',
    sortable: true,
    width: '140px',
    render: (v) => <EuiBadge color={STATE_COLORS[v] || 'default'}>{v}</EuiBadge>
  },
  { field: 'size', name: 'Size', sortable: true, dataType: 'number', width: '110px', render: formatBytes },
  { field: 'node', name: 'Node', sortable: true },
  { field: 'relocatingNode', name: 'Relocating to', sortable: true },
  {
    field: 'unassignedReason',
    name: 'Unassigned reason',
    sortable: true,
    render: (v, row) => (row.unassignedDetails ? `${v}: ${row.unassignedDetails}` : v)
  }
]

// Data nodes first choice for a shard move; falls back to all nodes when no role information is available.
// Every target carries the info that decides whether the shard can go there: other copies of the shard and free disk.
function moveTargets(nodes, row, rows, disk) {
  const all = Object.values(nodes).filter((n) => n.name !== row.node)
  const data = all.filter((n) => n.roles.some((r) => r === 'data' || r.startsWith('data_')))
  const copyByNode = {}
  rows.forEach((r) => {
    if (r !== row && r.index === row.index && r.shard === row.shard && r.node) copyByNode[r.node] = r
  })
  return (data.length ? data : all)
    .map((n) => {
      const copy = copyByNode[n.name] || null
      const d = disk[n.name] || {}
      const avail = d.avail == null ? null : d.avail
      return {
        id: n.id,
        node: n.name,
        copy,
        diskAvailable: avail,
        diskPercent: d.percent == null ? null : d.percent,
        enoughSpace: avail == null || row.size == null ? null : avail > row.size,
        canMove: !copy
      }
    })
    .sort((a, b) => Number(b.canMove) - Number(a.canMove) || (b.diskAvailable || 0) - (a.diskAvailable || 0))
}

// the other copies (primary and replicas) of the same shard
const otherCopies = (row, rows) =>
  rows
    .filter((r) => r !== row && r.index === row.index && r.shard === row.shard)
    .sort((a, b) => (a.prirep === b.prirep ? 0 : a.prirep === 'p' ? -1 : 1))

const candidateColumns = [
  { field: 'node', name: 'Node' },
  {
    name: 'Copy of this shard',
    render: (c) =>
      c.copy ? (
        <EuiBadge color="danger">
          has {c.copy.prirep === 'p' ? 'primary' : 'replica'} ({c.copy.state})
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

const moveBody = (row, toNode) => ({
  commands: [{ move: { index: row.index, shard: row.shard, from_node: row.node, to_node: toNode } }]
})

export default function Shards({ cluster }) {
  const [moving, setMoving] = useState(null) // the shard row to move
  const [toNode, setToNode] = useState('')
  const [applying, setApplying] = useState(false)
  const [toasts, setToasts] = useState([])
  const [rows, setRows] = useState([])
  const [nodes, setNodes] = useState({})
  const [disk, setDisk] = useState({})
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [autoRefresh, setAutoRefresh] = useState(false)
  const [onlyNoReplica, setOnlyNoReplica] = useState(false)
  const nodeCols = useColumnsPicker('elcat.shards.nodeColumns', nodeColumns, ['node'])
  const columnsWithActions = useMemo(
    () => [
      ...shardColumns,
      {
        name: 'Actions',
        width: '90px',
        render: (row) =>
          row.state === 'STARTED' && row.node ? (
            <EuiButtonEmpty
              size="xs"
              iconType="merge"
              data-test-subj="moveShardButton"
              aria-label={`Move shard ${row.shard} of ${row.index} to another node`}
              onClick={() => {
                setMoving(row)
                const first = moveTargets(nodes, row, rows, disk).find((c) => c.canMove)
                setToNode(first ? first.node : '')
              }}
            >
              Move
            </EuiButtonEmpty>
          ) : null
      }
    ],
    [nodes, rows, disk]
  )
  const shardCols = useColumnsPicker('elcat.shards.columns', columnsWithActions, ['index'])

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const [routing, nodesRes, sizesRes, allocRes] = await Promise.all([
        window.elcat.get(cluster.name, ROUTING_TABLE_PATH),
        window.elcat.get(cluster.name, NODES_PATH),
        window.elcat.get(cluster.name, SHARD_SIZES_PATH).catch(() => null),
        window.elcat.get(cluster.name, ALLOCATION_PATH).catch(() => null)
      ])
      const byId = nodesById(nodesRes)
      setNodes(byId)
      setDisk(diskByNode(allocRes))
      setRows(flattenRoutingTable(routing, byId, shardSizes(sizesRes)))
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

  const moveShard = async () => {
    const body = moveBody(moving, toNode)
    setApplying(true)
    try {
      await window.elcat.post(cluster.name, REROUTE_PATH, body)
      setToasts((t) => [
        ...t,
        {
          id: `${Date.now()}-${t.length}`,
          color: 'success',
          title: 'Shard move scheduled',
          text: `${moving.index} [${moving.shard}]: ${moving.node} → ${toNode}`
        }
      ])
    } catch (e) {
      setToasts((t) => [
        ...t,
        {
          id: `${Date.now()}-${t.length}`,
          color: 'danger',
          title: 'Failed to move shard',
          text: <EsError message={e.message} />,
          toastLifeTimeMs: 30000
        }
      ])
    } finally {
      setApplying(false)
      setMoving(null)
      load()
    }
  }

  const targets = useMemo(() => (moving ? moveTargets(nodes, moving, rows, disk) : []), [moving, nodes, rows, disk])
  const copies = useMemo(() => (moving ? otherCopies(moving, rows) : []), [moving, rows])

  const nodeStats = useMemo(() => countByNode(rows, nodes), [rows, nodes])
  const noReplicaRows = useMemo(() => primariesWithoutReplica(rows), [rows])

  const shardSearch = {
    box: { incremental: true, placeholder: 'Search shards…' },
    toolsRight: shardCols.tools,
    filters: [
      {
        type: 'field_value_selection',
        field: 'node',
        name: 'Node',
        multiSelect: 'or',
        searchThreshold: 10,
        options: [...new Set(rows.map((r) => r.node))].sort().map((n) => ({ value: n, name: n || UNASSIGNED }))
      },
      {
        type: 'field_value_selection',
        field: 'state',
        name: 'State',
        multiSelect: 'or',
        options: [...new Set(rows.map((r) => r.state))].sort().map((s) => ({ value: s, name: s }))
      },
      {
        type: 'field_value_selection',
        field: 'prirep',
        name: 'Type',
        multiSelect: false,
        options: [
          { value: 'p', name: 'primary' },
          { value: 'r', name: 'replica' }
        ]
      }
    ]
  }

  return (
    <>
      <EuiPageTemplate.Header
        pageTitle="Shards"
        description={`GET ${ROUTING_TABLE_PATH} + GET ${NODES_PATH} + GET ${SHARD_SIZES_PATH} · ${cluster.name} (${cluster.address})`}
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
          label={`Auto refresh (${REFRESH_INTERVAL_MS / 1000}s)`}
          checked={autoRefresh}
          onChange={(e) => setAutoRefresh(e.target.checked)}
        />
        <EuiSpacer />
        <EuiTitle size="s">
          <h3>Shards per node</h3>
        </EuiTitle>
        <EuiSpacer size="s" />
        <EuiInMemoryTable
          tableCaption="Primary and replica shards per node"
          items={nodeCols.applyExclude(nodeStats)}
          itemId="node"
          columns={nodeCols.visibleColumns}
          search={{ box: { incremental: true, placeholder: 'Search nodes…' }, toolsRight: nodeCols.tools }}
          sorting={{ sort: { field: 'node', direction: 'asc' } }}
          loading={loading && nodeStats.length === 0}
          message={loading ? 'Loading…' : 'No nodes found'}
        />
        <EuiSpacer size="xl" />
        <EuiFlexGroup alignItems="center" gutterSize="m" responsive={false} wrap>
          <EuiFlexItem grow={false}>
            <EuiTitle size="s">
              <h3>Routing table</h3>
            </EuiTitle>
          </EuiFlexItem>
          <EuiFlexItem grow={false}>
            <EuiButton
              size="s"
              iconType="search"
              fill={onlyNoReplica}
              color={onlyNoReplica ? 'warning' : 'primary'}
              onClick={() => setOnlyNoReplica((v) => !v)}
              data-test-subj="primariesWithoutReplicaButton"
            >
              {onlyNoReplica
                ? `Showing primaries without replica (${noReplicaRows.length}) · show all`
                : `Find primaries without replica (${noReplicaRows.length})`}
            </EuiButton>
          </EuiFlexItem>
        </EuiFlexGroup>
        <EuiSpacer size="s" />
        <EuiInMemoryTable
          tableCaption="Cluster routing table"
          items={shardCols.applyExclude(onlyNoReplica ? noReplicaRows : rows)}
          itemId="key"
          columns={shardCols.visibleColumns}
          search={shardSearch}
          sorting={{ sort: { field: 'index', direction: 'asc' } }}
          pagination={{ initialPageSize: 25, pageSizeOptions: [10, 25, 50, 100] }}
          loading={loading && rows.length === 0}
          message={loading ? 'Loading shards…' : onlyNoReplica ? 'All primary shards have replicas' : 'No shards found'}
        />
      </EuiPageTemplate.Section>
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
            {moving.prirep === 'p' ? 'primary' : 'replica'} shard, {formatBytes(moving.size)} on <strong>{moving.node}</strong>
          </p>
          <EuiSpacer size="xs" />
          <p>
            Other copies:{' '}
            {copies.length === 0 ? (
              <EuiBadge color="warning">no other copy</EuiBadge>
            ) : (
              copies.map((c) => (
                <EuiBadge key={c.key} color={STATE_COLORS[c.state] || 'default'}>
                  {c.node || UNASSIGNED} · {c.prirep === 'p' ? 'P' : 'R'} · {c.state}
                </EuiBadge>
              ))
            )}
          </p>
          <EuiSpacer size="s" />
          <EuiBasicTable
            tableCaption="Nodes the shard can be moved to"
            items={targets}
            itemId="id"
            columns={candidateColumns}
            rowProps={(c) => ({ style: c.canMove ? undefined : { opacity: 0.55 } })}
          />
          <EuiSpacer size="s" />
          <EuiFormRow label="Target node" fullWidth>
            <EuiSelect
              fullWidth
              options={targets.map((c) => ({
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
            {JSON.stringify(moveBody(moving, toNode), null, 2)}
          </EuiCodeBlock>
        </EuiConfirmModal>
      )}
      <EuiGlobalToastList
        toasts={toasts}
        dismissToast={(toast) => setToasts((t) => t.filter((x) => x.id !== toast.id))}
        toastLifeTimeMs={6000}
      />
    </>
  )
}
