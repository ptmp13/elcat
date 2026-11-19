import React, { useCallback, useEffect, useMemo, useState } from 'react'
import {
  EuiBadge,
  EuiButton,
  EuiCallOut,
  EuiFlexGroup,
  EuiFlexItem,
  EuiInMemoryTable,
  EuiPageTemplate,
  EuiSpacer,
  EuiSwitch,
  EuiTitle
} from '@elastic/eui'
import { useColumnsPicker } from '../ColumnsPicker'

const REFRESH_INTERVAL_MS = 5000
const ROUTING_TABLE_PATH = '_cluster/state/routing_table'
const NODES_PATH = '_nodes?filter_path=nodes.*.name,nodes.*.ip,nodes.*.roles'
const UNASSIGNED = '(unassigned)'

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
function flattenRoutingTable(response, nodes) {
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
  { field: 'node', name: 'Node', sortable: true },
  { field: 'relocatingNode', name: 'Relocating to', sortable: true },
  {
    field: 'unassignedReason',
    name: 'Unassigned reason',
    sortable: true,
    render: (v, row) => (row.unassignedDetails ? `${v}: ${row.unassignedDetails}` : v)
  }
]

export default function Shards({ cluster }) {
  const [rows, setRows] = useState([])
  const [nodes, setNodes] = useState({})
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [autoRefresh, setAutoRefresh] = useState(false)
  const [onlyNoReplica, setOnlyNoReplica] = useState(false)
  const nodeCols = useColumnsPicker('elcat.shards.nodeColumns', nodeColumns, ['node'])
  const shardCols = useColumnsPicker('elcat.shards.columns', shardColumns, ['index'])

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const [routing, nodesRes] = await Promise.all([
        window.elcat.get(cluster.name, ROUTING_TABLE_PATH),
        window.elcat.get(cluster.name, NODES_PATH)
      ])
      const byId = nodesById(nodesRes)
      setNodes(byId)
      setRows(flattenRoutingTable(routing, byId))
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
        description={`GET ${ROUTING_TABLE_PATH} + GET ${NODES_PATH} · ${cluster.name} (${cluster.address})`}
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
    </>
  )
}
