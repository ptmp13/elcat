import React, { useCallback, useEffect, useMemo, useState } from 'react'
import {
  EuiBadge,
  EuiBasicTable,
  EuiButton,
  EuiButtonEmpty,
  EuiButtonIcon,
  EuiCallOut,
  EuiDescriptionList,
  EuiFieldSearch,
  EuiFilterButton,
  EuiFilterGroup,
  EuiFlexGroup,
  EuiFieldText,
  EuiFlexItem,
  EuiFormRow,
  EuiHealth,
  EuiHorizontalRule,
  EuiIcon,
  EuiLink,
  EuiModal,
  EuiModalBody,
  EuiModalFooter,
  EuiModalHeader,
  EuiModalHeaderTitle,
  EuiPanel,
  EuiPopover,
  EuiPopoverTitle,
  EuiSelect,
  EuiSpacer,
  EuiText,
  EuiTextColor,
  EuiTitle
} from '@elastic/eui'
import { ENABLE_VALUES, REBALANCE_VALUES, buildModel, filterModel, parseClusterSettings, simulate } from './nodeRemoval'

const STATE_PATH =
  '_cluster/state/routing_table,metadata?filter_path=' +
  [
    'routing_table.indices.*.shards.*.node',
    'routing_table.indices.*.shards.*.primary',
    'routing_table.indices.*.shards.*.state',
    'routing_table.indices.*.shards.*.relocating_node',
    'metadata.indices.*.settings.index.creation_date',
    'metadata.indices.*.settings.index.auto_expand_replicas',
    'metadata.indices.*.settings.index.routing',
    'metadata.indices.*.settings.index.unassigned'
  ].join(',')
const SETTINGS_PATH =
  '_cluster/settings?include_defaults=true&filter_path=persistent.cluster.routing,transient.cluster.routing,defaults.cluster.routing'
const INDICES_PATH = '_cat/indices?format=json&bytes=b&h=index,pri,pri.store.size'

const STATUS_COLOR = { green: 'success', yellow: 'warning', red: 'danger' }

const formatBytes = (bytes) => {
  if (!bytes) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB']
  let v = bytes
  let i = 0
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i += 1
  }
  return `${v.toFixed(i === 0 ? 0 : 1)} ${units[i]}`
}

const ENABLE_HELP = {
  all: 'primaries and replicas may be allocated',
  primaries: 'only primaries may be allocated - lost replicas stay unassigned',
  new_primaries: 'only primaries of new indices - lost replicas stay unassigned',
  none: 'no allocation at all - lost replicas stay unassigned'
}

function reasonInfo(entry) {
  const codes = {
    enable: {
      title: `Allocation disabled (allocation.enable = ${entry.enable})`,
      detail: 'The allocation setting does not allow replicas to be allocated, so lost replicas are not rebuilt.',
      fix: 'Set cluster.routing.allocation.enable to "all" (and check index.routing.allocation.enable on the index).'
    },
    same_shard: {
      title: 'Not enough data nodes',
      detail: 'Every remaining data node already holds a copy of this shard, and two copies of a shard cannot share a node.',
      fix: 'Add a data node, or lower index.number_of_replicas.'
    },
    filter: {
      title: 'Allocation filters',
      detail: 'index.routing.allocation / cluster.routing.allocation include, exclude or require rules rule out the remaining nodes.',
      fix: 'Relax the include / exclude / require filters, or add a node that matches them.'
    },
    tier: {
      title: 'Data tier',
      detail: 'No remaining node is in the data tier the index prefers (_tier_preference).',
      fix: 'Add a node with that data role, or change index.routing.allocation.include._tier_preference.'
    },
    awareness: {
      title: 'Allocation awareness',
      detail: 'No remaining node is in a suitable zone / rack (forced awareness may keep the copy unassigned on purpose).',
      fix: 'Bring a node back in the missing zone, or disable forced awareness.'
    },
    limit: {
      title: 'total_shards_per_node limit',
      detail: 'The remaining nodes already hold the maximum number of shards allowed per node.',
      fix: 'Raise index.routing.allocation.total_shards_per_node / cluster.routing.allocation.total_shards_per_node, or add nodes.'
    },
    disk: {
      title: 'Disk watermarks',
      detail: 'The remaining nodes are too full: they are above the low disk watermark.',
      fix: 'Free disk space, add a node, or raise cluster.routing.allocation.disk.watermark.low.'
    },
    no_nodes: {
      title: 'No data nodes left',
      detail: 'There is no remaining data node that can hold the shard.',
      fix: 'Bring a data node back.'
    },
    primary_lost: {
      title: 'Only copy was on a removed node',
      detail: `No other copy exists - the data was only on ${entry.lostOn || 'the removed node'}. The cluster stays RED until that node returns.`,
      fix: 'Bring the node back (allocation.enable must be "all" or "primaries"), or restore the index from a snapshot.'
    },
    primary_unassigned: {
      title: 'Primary was already unassigned',
      detail: 'This primary was unassigned before the removal, so it is not caused by the removed node.',
      fix: 'Run GET _cluster/allocation/explain to see why.'
    },
    no_primary: {
      title: 'Primary is unassigned',
      detail: 'A replica cannot be allocated while its primary is unassigned.',
      fix: 'Recover the primary first.'
    }
  }
  return entry.reasons.map((r) => codes[r] || { title: r, detail: '', fix: '' })
}

function StatusHealth({ status }) {
  return <EuiHealth color={STATUS_COLOR[status]}>{status.toUpperCase()}</EuiHealth>
}

function PhaseCard({ title, hint, summary, lines }) {
  return (
    <EuiPanel hasShadow={false} hasBorder paddingSize="m" style={{ height: '100%' }}>
      <EuiText size="xs" color="subdued">
        {title}
      </EuiText>
      <EuiTitle size="s">
        <h4>
          <StatusHealth status={summary.status} />
        </h4>
      </EuiTitle>
      <EuiSpacer size="xs" />
      <EuiText size="xs">
        {lines.map(([label, value]) => (
          <div key={label}>
            {label}: <strong>{value}</strong>
          </div>
        ))}
      </EuiText>
      {hint && (
        <>
          <EuiSpacer size="xs" />
          <EuiText size="xs" color="subdued">
            {hint}
          </EuiText>
        </>
      )}
    </EuiPanel>
  )
}

function groupUnassigned(entries) {
  const map = {}
  entries.forEach((e) => {
    const key = `${e.primary}|${e.reasons.join(',')}|${e.enable || ''}|${e.lostOn || ''}`
    const g = map[key] || (map[key] = { key, primary: e.primary, why: reasonInfo(e), shards: 0, indices: {} })
    g.shards += e.count
    const idx = g.indices[e.index] || (g.indices[e.index] = { count: 0, shards: {} })
    idx.count += e.count
    idx.shards[e.shard] = (idx.shards[e.shard] || 0) + e.count
  })
  return Object.values(map)
    .map((g) => ({
      ...g,
      indices: Object.entries(g.indices)
        .map(([index, v]) => [
          index,
          v.count,
          Object.entries(v.shards)
            .map(([shard, count]) => [Number(shard), count])
            .sort((a, b) => a[0] - b[0])
        ])
        .sort((a, b) => b[1] - a[1])
    }))
    .sort((a, b) => Number(b.primary) - Number(a.primary) || b.shards - a.shards)
}

const MAX_INDEX_BADGES = 8
const MAX_SHARDS_SHOWN = 6

// "[1]" / "[0, 1, 4, … +3]"; a copy count is added for replicas when several copies of a shard are missing ("[2×2]")
function shardsLabel(shards, primary) {
  const part = (s) => (!primary && s[1] > 1 ? `${s[0]}×${s[1]}` : `${s[0]}`)
  const list = shards.slice(0, MAX_SHARDS_SHOWN).map(part)
  if (shards.length > MAX_SHARDS_SHOWN) list.push(`… +${shards.length - MAX_SHARDS_SHOWN}`)
  return `[${list.join(', ')}]`
}

const EVENT_KINDS = [
  { kind: 'lost', label: 'Copy lost', color: 'danger', help: 'the copy on the removed node is gone' },
  { kind: 'promoted', label: 'Replica promoted', color: 'primary', help: 'a replica becomes the new primary instantly' },
  { kind: 'rebuilt', label: 'Replica rebuilt', color: 'success', help: 'a new replica is copied from the primary to another node' },
  { kind: 'moved', label: 'Relocated (rebalance)', color: 'hollow', help: 'the balancer moves the shard to another node' }
]
const EVENT_INFO = {}
EVENT_KINDS.forEach((k) => {
  EVENT_INFO[k.kind] = k
})
const MAX_EVENT_ROWS = 60

// one row per index / kind / copy type / route, with all shard numbers of that index
function groupEvents(events) {
  const map = {}
  events.forEach((e) => {
    const key = `${e.kind}|${e.index}|${e.primary}|${e.from || ''}|${e.to || ''}`
    const g = map[key] || (map[key] = { key, kind: e.kind, index: e.index, primary: e.primary, from: e.from, to: e.to, shards: {}, bytes: 0 })
    g.shards[e.shard] = (g.shards[e.shard] || 0) + 1
    g.bytes += e.bytes || 0
  })
  const order = (k) => EVENT_KINDS.findIndex((x) => x.kind === k)
  return Object.values(map)
    .map((g) => ({
      ...g,
      shardList: Object.entries(g.shards)
        .map(([s, c]) => [Number(s), c])
        .sort((a, b) => a[0] - b[0]),
      count: Object.keys(g.shards).length
    }))
    .sort((a, b) => order(a.kind) - order(b.kind) || a.index.localeCompare(b.index) || Number(b.primary) - Number(a.primary))
}

const PLACEMENT_PHASES = [
  ['now', 'Now'],
  ['loss', 'After node loss'],
  ['allocation', 'After allocation'],
  ['rebalance', 'After rebalance']
]

// the nodes that hold the primary and the replicas of one shard in every phase of the simulation
function PlacementDetails({ index, shard, placement, offNames, onExplain }) {
  const node = (name, primary) => {
    const off = offNames.has(name)
    return (
      <EuiBadge key={`${primary ? 'p' : 'r'}-${name}`} color={off ? 'danger' : primary ? 'primary' : 'hollow'} title={off ? 'removed node' : undefined}>
        <span style={off ? { textDecoration: 'line-through' } : undefined}>{`${primary ? 'P' : 'R'} ${name}`}</span>
      </EuiBadge>
    )
  }
  return (
    <div style={{ width: 460, maxWidth: '100%' }}>
      <EuiPopoverTitle>
        <span style={{ wordBreak: 'break-all' }}>{`${index} [${shard}]`}</span>
      </EuiPopoverTitle>
      {!placement ? (
        <EuiText size="xs" color="subdued">
          No placement data for this shard.
        </EuiText>
      ) : (
        PLACEMENT_PHASES.map(([phase, label]) => {
          const p = placement[phase]
          if (!p) return null
          const missing = p.missing > 0 ? p.missing : 0
          return (
            <EuiFlexGroup key={phase} gutterSize="s" alignItems="flexStart" responsive={false} style={{ marginBottom: 6 }}>
              <EuiFlexItem grow={false} style={{ width: 130 }}>
                <EuiText size="xs">
                  <strong>{label}</strong>
                </EuiText>
              </EuiFlexItem>
              <EuiFlexItem>
                <EuiFlexGroup gutterSize="xs" wrap responsive={false}>
                  {p.p ? (
                    <EuiFlexItem grow={false}>{node(p.p, true)}</EuiFlexItem>
                  ) : (
                    <EuiFlexItem grow={false}>
                      <EuiBadge color="danger">primary unassigned</EuiBadge>
                    </EuiFlexItem>
                  )}
                  {p.r.map((name) => (
                    <EuiFlexItem grow={false} key={name}>
                      {node(name, false)}
                    </EuiFlexItem>
                  ))}
                  {missing > 0 && (
                    <EuiFlexItem grow={false}>
                      <EuiBadge color="warning">{`${missing} replica${missing > 1 ? 's' : ''} unassigned`}</EuiBadge>
                    </EuiFlexItem>
                  )}
                </EuiFlexGroup>
              </EuiFlexItem>
            </EuiFlexGroup>
          )
        })
      )}
      {placement && placement.unassigned && placement.unassigned.length > 0 && (
        <>
          <EuiHorizontalRule margin="xs" />
          <EuiFlexGroup gutterSize="s" alignItems="center" responsive={false}>
            <EuiFlexItem>
              <EuiText size="xs">
                <strong>Why it stays unassigned</strong>
              </EuiText>
            </EuiFlexItem>
            {onExplain && (
              <EuiFlexItem grow={false}>
                <EuiButtonEmpty size="xs" iconType="inspect" onClick={onExplain}>
                  Full explanation
                </EuiButtonEmpty>
              </EuiFlexItem>
            )}
          </EuiFlexGroup>
          {placement.unassigned.map((u, i) => (
            <div key={i} style={{ marginTop: 6 }}>
              <EuiBadge color={u.primary ? 'danger' : 'warning'}>
                {u.primary ? 'primary' : `${u.count} replica${u.count > 1 ? 's' : ''}`}
              </EuiBadge>
              {reasonInfo(u).map((r) => (
                <EuiText size="xs" key={r.title} style={{ marginTop: 2 }}>
                  <strong>{r.title}</strong>
                  {r.detail && <div>{r.detail}</div>}
                  {r.fix && (
                    <div>
                      <EuiTextColor color="subdued">How to fix: {r.fix}</EuiTextColor>
                    </div>
                  )}
                </EuiText>
              ))}
            </div>
          ))}
        </>
      )}
      <EuiSpacer size="xs" />
      <EuiText size="xs" color="subdued">
        P = primary, R = replica. Red crossed-out nodes are the removed ones.
      </EuiText>
    </div>
  )
}

// what the allocation deciders say about one node (names and wording follow _cluster/allocation/explain)
function nodeDecision(code, u, node) {
  const l = u.limits
  const s = node && node.shards
  const limitDetail =
    l && s
      ? ` Cluster limit ${limitText(l.cluster)}: ${s.afterAllocation} shards on the node. Index limit ${limitText(l.index)}: ${s.indexAfter} shards of this index on the node.`
      : ''
  const map = {
    same_shard: ['same_shard', `A copy of this shard is already on this node (copies: ${(u.holders || []).join(', ') || '-'}). Two copies of a shard cannot share a node.`],
    filter: ['filter', 'The node does not match the include / exclude / require allocation filters of the cluster or of the index.'],
    tier: ['data_tier', 'The node does not have the data tier that the index prefers (index.routing.allocation.include._tier_preference).'],
    awareness: ['awareness', 'The node has no value for the awareness attribute, or one more copy here would break the even spread across attribute values (zones / racks).'],
    limit: ['shard_limit', `The node already holds the maximum number of shards (total_shards_per_node).${limitDetail}`],
    disk: ['disk_threshold', 'The node is above the low disk watermark, or the shard does not fit below the high watermark.'],
    enable: ['enable', `Replica allocation is switched off (allocation.enable = ${u.enable}).`]
  }
  return map[code] || [code, '']
}

const NODE_DECISION_COLUMNS = [
  { field: 'decider', name: 'Decider', width: '160px', render: (v) => <code>{v}</code> },
  { field: 'decision', name: 'Decision', width: '90px', render: (v) => <EuiBadge color={v === 'YES' ? 'success' : 'danger'}>{v}</EuiBadge> },
  { field: 'explanation', name: 'Explanation', render: (v) => <span style={{ wordBreak: 'break-word' }}>{v}</span> }
]

const limitText = (v) => (v > 0 ? String(v) : 'not set')

// total_shards_per_node: the current limits, the shards on every node and the limit that would let the copy fit
function ShardLimits({ u }) {
  const l = u.limits
  const nodes = u.nodes || []
  const clusterSet = l.cluster > 0
  const indexSet = l.index > 0
  const rows = nodes.map((n) => ({
    name: n.name,
    now: n.shards.now,
    afterLoss: n.shards.afterLoss,
    afterAllocation: n.shards.afterAllocation,
    indexNow: n.shards.indexNow,
    indexAfter: n.shards.indexAfter,
    full:
      (clusterSet && n.shards.afterAllocation >= l.cluster) || (indexSet && n.shards.indexAfter >= l.index)
  }))
  const cell = (v, limit) => (
    <EuiBadge color={limit > 0 && v >= limit ? 'danger' : 'hollow'}>{limit > 0 ? `${v} / ${limit}` : String(v)}</EuiBadge>
  )
  const columns = [
    { field: 'name', name: 'Node', render: (v, r) => (r.full ? <strong>{v}</strong> : v) },
    { field: 'now', name: 'Shards now', render: (v) => cell(v, l.cluster) },
    { field: 'afterLoss', name: 'After node loss', render: (v) => cell(v, l.cluster) },
    { field: 'afterAllocation', name: 'After allocation', render: (v) => cell(v, l.cluster) },
    { field: 'indexNow', name: 'This index now', render: (v) => cell(v, l.index) },
    { field: 'indexAfter', name: 'This index after', render: (v) => cell(v, l.index) },
    { field: 'full', name: 'Full', width: '60px', render: (v) => (v ? <EuiBadge color="danger">full</EuiBadge> : '') }
  ]
  const fixes = []
  if (clusterSet && l.cluster < l.clusterNeeded) {
    fixes.push(`cluster.routing.allocation.total_shards_per_node: ${l.cluster} -> at least ${l.clusterNeeded}`)
  }
  if (indexSet && l.index < l.indexNeeded) {
    fixes.push(`index.routing.allocation.total_shards_per_node of ${u.index}: ${l.index} -> at least ${l.indexNeeded}`)
  }
  return (
    <>
      <EuiSpacer size="m" />
      <EuiTitle size="xs">
        <h4>Shard limits (total_shards_per_node)</h4>
      </EuiTitle>
      <EuiSpacer size="s" />
      <EuiDescriptionList
        type="column"
        compressed
        columnWidths={[1, 3]}
        listItems={[
          {
            title: 'Cluster limit (now)',
            description: `${limitText(l.cluster)}${clusterSet ? ' shards per node' : ''}`
          },
          { title: 'Index limit (now)', description: `${limitText(l.index)}${indexSet ? ` shards of ${u.index} per node` : ''}` },
          {
            title: 'Needed to fit',
            description: `${l.totalCopies} shard copies on ${l.dataNodes} data node${l.dataNodes === 1 ? '' : 's'} = at least ${l.clusterNeeded} per node (this index: ${l.indexCopies} copies = at least ${l.indexNeeded} per node)`
          }
        ]}
      />
      <EuiSpacer size="s" />
      <EuiBasicTable tableCaption="Shards per node" items={rows} columns={columns} />
      <EuiSpacer size="xs" />
      <EuiText size="xs" color="subdued">
        <p>
          Numbers are shard copies on the node, shown as count / limit; red = the limit is reached. The limits are the ones
          set now. After the node loss the same limits apply to fewer nodes. The needed value is a lower bound: it also has to
          leave room for the other deciders (same node, filters, awareness).
        </p>
      </EuiText>
      {fixes.length > 0 && (
        <EuiCallOut title="Limit that would be needed" color="primary" iconType="iInCircle" size="s">
          {fixes.map((f) => (
            <div key={f}>
              <code>{f}</code>
            </div>
          ))}
        </EuiCallOut>
      )}
    </>
  )
}

function NodeVerdict({ node, u }) {
  const attributes = Object.entries(node.attrs || {}).filter(([k]) => !k.startsWith('_'))
  const [decider, explanation] = node.code ? nodeDecision(node.code, u, node) : ['all deciders', 'Nothing blocks this node.']
  return (
    <EuiPanel hasShadow={false} hasBorder paddingSize="m">
      <EuiFlexGroup alignItems="center" gutterSize="s" wrap responsive={false}>
        <EuiFlexItem grow={false}>
          <EuiText size="s">
            <strong>{node.name}</strong>
          </EuiText>
        </EuiFlexItem>
        <EuiFlexItem grow={false}>
          <EuiBadge color={node.code ? 'danger' : 'success'}>{node.code ? 'NO' : 'YES'}</EuiBadge>
        </EuiFlexItem>
        {attributes.map(([k, v]) => (
          <EuiFlexItem grow={false} key={k}>
            <EuiBadge color="hollow">{`${k}: ${v}`}</EuiBadge>
          </EuiFlexItem>
        ))}
      </EuiFlexGroup>
      <EuiSpacer size="s" />
      <EuiBasicTable
        tableCaption="Allocation deciders"
        items={[{ decider, decision: node.code ? 'NO' : 'YES', explanation }]}
        columns={NODE_DECISION_COLUMNS}
      />
    </EuiPanel>
  )
}

// one still unassigned copy: overview, verdict and the decision of every remaining node (like the Recovery page "Why?" view)
function UnassignedExplain({ index, shard, u, offNames }) {
  const info = reasonInfo(u)
  const lost = u.reasons.includes('primary_lost')
  const overview = [
    { title: 'Index', description: index },
    { title: 'Shard', description: shard },
    {
      title: 'Role',
      description: <EuiBadge color={u.primary ? 'primary' : 'default'}>{u.primary ? 'primary' : 'replica'}</EuiBadge>
    },
    { title: 'Current state', description: <EuiBadge color="danger">unassigned</EuiBadge> },
    { title: 'Unassigned reason', description: lost ? `NODE_LEFT (${u.lostOn})` : info.map((r) => r.title).join('; ') },
    !u.primary && u.count > 1 ? { title: 'Copies unassigned', description: u.count } : null,
    u.wanted != null ? { title: 'Replicas wanted', description: u.wanted } : null,
    u.holders ? { title: 'Copies on nodes', description: u.holders.length > 0 ? u.holders.join(', ') : '-' } : null,
    u.enable ? { title: 'allocation.enable', description: u.enable } : null
  ].filter((i) => i && i.description != null && i.description !== '')
  const nodes = u.nodes || []
  const nodesNo = nodes.filter((n) => n.code).length
  return (
    <>
      <EuiCallOut title="Can allocate: no" color={u.primary ? 'danger' : 'warning'} iconType="question" size="s">
        {info.map((r) => (
          <div key={r.title} style={{ marginBottom: 4 }}>
            <strong>{r.title}</strong>
            {r.detail && <div>{r.detail}</div>}
            {r.fix && <div>How to fix: {r.fix}</div>}
          </div>
        ))}
      </EuiCallOut>
      <EuiSpacer size="m" />
      <EuiDescriptionList type="column" compressed columnWidths={[1, 3]} listItems={overview} />
      {nodes.length > 0 && (
        <>
          <EuiSpacer size="m" />
          <EuiTitle size="xs">
            <h4>{`Decisions per remaining data node (${nodes.length}, ${nodesNo} say NO)`}</h4>
          </EuiTitle>
          <EuiSpacer size="s" />
          {nodes.map((n) => (
            <React.Fragment key={n.id}>
              <NodeVerdict node={n} u={u} />
              <EuiSpacer size="s" />
            </React.Fragment>
          ))}
        </>
      )}
      {u.limits && (u.reasons.includes('limit') || u.limits.cluster > 0 || u.limits.index > 0) && <ShardLimits u={{ ...u, index }} />}
      {nodes.length === 0 && !lost && u.reasons.includes('no_nodes') && (
        <EuiText size="s" color="subdued">
          <p>No data node is left in the cluster, so there is nothing to decide on.</p>
        </EuiText>
      )}
      {offNames && offNames.size > 0 && (
        <EuiText size="xs" color="subdued">
          <p>{`Removed (not in this list): ${Array.from(offNames).join(', ')}. This is a simulation - the real cluster is not asked.`}</p>
        </EuiText>
      )}
    </>
  )
}

function UnassignedModal({ index, shard, placement, offNames, onClose }) {
  const entries = (placement && placement.unassigned) || []
  return (
    <EuiModal onClose={onClose} style={{ width: 1000, maxWidth: '95vw' }}>
      <EuiModalHeader>
        <EuiModalHeaderTitle>
          <span style={{ wordBreak: 'break-all' }}>{`Why? ${index} [${shard}]`}</span>
        </EuiModalHeaderTitle>
      </EuiModalHeader>
      <EuiModalBody>
        <EuiText size="xs" color="subdued">
          <p>Simulated after node loss and allocation - the verdicts come from the simulation, not from _cluster/allocation/explain.</p>
        </EuiText>
        <EuiSpacer size="s" />
        {entries.map((u, i) => (
          <React.Fragment key={i}>
            {i > 0 && <EuiHorizontalRule />}
            <UnassignedExplain index={index} shard={shard} u={u} offNames={i === 0 ? offNames : null} />
          </React.Fragment>
        ))}
      </EuiModalBody>
      <EuiModalFooter>
        <EuiButton onClick={onClose} fill>
          Close
        </EuiButton>
      </EuiModalFooter>
    </EuiModal>
  )
}

function ShardLink({ index, shard, label, placement, offNames }) {
  const [open, setOpen] = useState(false)
  const [explain, setExplain] = useState(false)
  return (
    <>
    {explain && (
      <UnassignedModal index={index} shard={shard} placement={placement} offNames={offNames} onClose={() => setExplain(false)} />
    )}
    <EuiPopover
      isOpen={open}
      closePopover={() => setOpen(false)}
      anchorPosition="downLeft"
      panelPaddingSize="s"
      display="inlineBlock"
      button={
        <EuiLink onClick={() => setOpen(!open)} title="Show on which nodes this shard lives">
          {label}
        </EuiLink>
      }
    >
      {open && (
        <PlacementDetails
          index={index}
          shard={shard}
          placement={placement}
          offNames={offNames}
          onExplain={() => {
            setOpen(false)
            setExplain(true)
          }}
        />
      )}
    </EuiPopover>
    </>
  )
}

// shard numbers of a table row: every number opens the placement of that shard
function ShardsCell({ group, placements, offNames }) {
  const [expanded, setExpanded] = useState(false)
  const list = expanded ? group.shardList : group.shardList.slice(0, MAX_SHARDS_SHOWN)
  const rest = group.shardList.length - MAX_SHARDS_SHOWN
  const badge = (
    <EuiBadge color={group.primary ? 'danger' : 'warning'} style={{ marginLeft: 4 }}>
      {group.primary ? 'primary' : 'replica'}
    </EuiBadge>
  )
  // one nowrap item per shard (number + primary/replica), items wrap between each other
  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '2px 10px', minWidth: 120 }}>
      {list.map(([s, c]) => (
        <span key={s} style={{ whiteSpace: 'nowrap' }}>
          <ShardLink
            index={group.index}
            shard={s}
            label={!group.primary && c > 1 ? `${s}×${c}` : `${s}`}
            placement={placements && placements[`${group.index}|${s}`]}
            offNames={offNames}
          />
          {badge}
        </span>
      ))}
      {rest > 0 && (
        <span style={{ whiteSpace: 'nowrap' }}>
          <EuiLink onClick={() => setExpanded(!expanded)}>{expanded ? 'show fewer' : `… +${rest}`}</EuiLink>
        </span>
      )}
    </div>
  )
}

// index filter: comma separated patterns, case-insensitive; `*` is a wildcard, plain text matches a part of the name
function indexMatcher(text) {
  const patterns = text
    .split(',')
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean)
    .map((p) => {
      if (!p.includes('*')) return (name) => name.includes(p)
      const re = new RegExp(`^${p.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`)
      return (name) => re.test(name)
    })
  if (patterns.length === 0) return null
  return (name) => {
    const n = name.toLowerCase()
    return patterns.some((m) => m(n))
  }
}

function AffectedShards({ events, placements, offNames }) {
  const [kind, setKind] = useState('all')
  const [showAll, setShowAll] = useState(false)
  const [indexFilter, setIndexFilter] = useState('')
  const matcher = useMemo(() => indexMatcher(indexFilter), [indexFilter])
  const byIndex = useMemo(() => (matcher ? events.filter((e) => matcher(e.index)) : events), [events, matcher])
  const counts = useMemo(() => {
    const c = {}
    byIndex.forEach((e) => {
      c[e.kind] = (c[e.kind] || 0) + 1
    })
    return c
  }, [byIndex])
  const rows = useMemo(() => groupEvents(kind === 'all' ? byIndex : byIndex.filter((e) => e.kind === kind)), [byIndex, kind])
  const shown = showAll ? rows : rows.slice(0, MAX_EVENT_ROWS)

  return (
    <>
      <EuiSpacer size="m" />
      <EuiTitle size="xxs">
        <h5>Shards affected (which index / shards move)</h5>
      </EuiTitle>
      <EuiSpacer size="xs" />
      <EuiFieldSearch
        compressed
        fullWidth
        placeholder="Filter by index (part of name, * wildcard, comma separated)"
        value={indexFilter}
        onChange={(e) => {
          setIndexFilter(e.target.value)
          setShowAll(false)
        }}
        isClearable
        aria-label="Filter affected shards by index"
      />
      <EuiSpacer size="xs" />
      <EuiFilterGroup>
        <EuiFilterButton hasActiveFilters={kind === 'all'} isSelected={kind === 'all'} onClick={() => setKind('all')}>
          All
        </EuiFilterButton>
        {EVENT_KINDS.map((k) => (
          <EuiFilterButton
            key={k.kind}
            hasActiveFilters={kind === k.kind}
            isSelected={kind === k.kind}
            numFilters={counts[k.kind] || 0}
            isDisabled={!counts[k.kind]}
            onClick={() => setKind(k.kind)}
          >
            {k.label}
          </EuiFilterButton>
        ))}
      </EuiFilterGroup>
      <EuiSpacer size="xs" />
      {rows.length === 0 ? (
        <EuiText size="xs" color="subdued">
          {matcher && events.length > 0 ? 'No affected shard matches the index filter.' : 'No shard is affected.'}
        </EuiText>
      ) : (
        <>
          <EuiBasicTable
            tableCaption="Shards affected by the node removal"
            items={shown}
            itemId="key"
            columns={[
              {
                name: 'What happens',
                width: '210px',
                render: (g) => {
                  const info = EVENT_INFO[g.kind]
                  return (
                    <span>
                      <EuiBadge color={info.color}>{info.label}</EuiBadge>
                      <EuiText size="xs" color="subdued">
                        {info.help}
                      </EuiText>
                    </span>
                  )
                }
              },
              {
                name: 'Index',
                render: (g) => <span style={{ wordBreak: 'break-all' }}>{g.index}</span>
              },
              {
                name: 'Shards',
                render: (g) => <ShardsCell group={g} placements={placements} offNames={offNames} />
              },
              {
                name: 'Node',
                render: (g) =>
                  g.kind === 'lost' ? (
                    <span>
                      on <strong>{g.from}</strong>
                    </span>
                  ) : (
                    <span>
                      <strong>{g.from}</strong> → <strong>{g.to}</strong>
                    </span>
                  )
              },
              {
                name: 'Data to copy',
                render: (g) => (g.kind === 'rebuilt' || g.kind === 'moved' ? formatBytes(g.bytes) : '-')
              }
            ]}
          />
          {rows.length > MAX_EVENT_ROWS && (
            <EuiButtonEmpty size="xs" onClick={() => setShowAll(!showAll)}>
              {showAll ? 'Show fewer' : `Show all ${rows.length} rows`}
            </EuiButtonEmpty>
          )}
        </>
      )}
    </>
  )
}

function UnassignedGroup({ group }) {
  const color = group.primary ? 'danger' : 'warning'
  const shown = group.indices.slice(0, MAX_INDEX_BADGES)
  return (
    <EuiPanel hasShadow={false} hasBorder paddingSize="s" style={{ borderLeft: `4px solid ${group.primary ? '#BD271E' : '#F5A700'}` }}>
      <EuiFlexGroup alignItems="center" gutterSize="s" responsive={false} wrap>
        <EuiFlexItem grow={false}>
          <EuiBadge color={color}>{group.primary ? 'PRIMARY' : 'REPLICA'}</EuiBadge>
        </EuiFlexItem>
        <EuiFlexItem grow={false}>
          <EuiText size="s">
            <strong>{group.shards}</strong> shard(s) in <strong>{group.indices.length}</strong> index(es) stay unassigned
          </EuiText>
        </EuiFlexItem>
      </EuiFlexGroup>
      <EuiSpacer size="s" />
      {group.why.map((w) => (
        <div key={w.title} style={{ marginBottom: 8 }}>
          <EuiText size="s">
            <strong>Why:</strong> {w.title}
          </EuiText>
          {w.detail && (
            <EuiText size="xs" color="subdued">
              {w.detail}
            </EuiText>
          )}
          {w.fix && (
            <EuiText size="xs">
              <strong>How to fix:</strong> {w.fix}
            </EuiText>
          )}
        </div>
      ))}
      <EuiFlexGroup gutterSize="xs" wrap responsive={false} alignItems="center">
        {shown.map(([index, , shards]) => (
          <EuiFlexItem grow={false} key={index}>
            <EuiBadge color="hollow">{`${index} ${shardsLabel(shards, group.primary)}`}</EuiBadge>
          </EuiFlexItem>
        ))}
        {group.indices.length > shown.length && (
          <EuiFlexItem grow={false}>
            <EuiText size="xs" color="subdued">
              … and {group.indices.length - shown.length} more
            </EuiText>
          </EuiFlexItem>
        )}
      </EuiFlexGroup>
    </EuiPanel>
  )
}

// cluster.routing.allocation.awareness.*: which attributes are used, forced values and the nodes without the attribute
function AwarenessInfo({ settings, nodes, offIds, attributesMissing }) {
  if (!settings.awareness || settings.awareness.length === 0) return null
  const isData = (n) => (n.roles || []).some((r) => r === 'data' || r.startsWith('data_'))
  const dataNodes = nodes.filter(isData)
  const off = new Set(offIds)
  return (
    <>
      <EuiSpacer size="s" />
      <EuiCallOut title="Allocation awareness is enabled" color="primary" iconType="iInCircle" size="s">
        {settings.awareness.map((attr) => {
          const forced = settings.forced[attr]
          const groups = {}
          const missing = []
          dataNodes.forEach((n) => {
            const v = n.attrs[attr]
            if (v == null) missing.push(n)
            else (groups[v] || (groups[v] = [])).push(n)
          })
          const values = Array.from(new Set([...Object.keys(groups), ...(forced || [])])).sort()
          return (
            <div key={attr} style={{ marginBottom: 6 }}>
              <EuiText size="xs">
                <strong>{attr}</strong>
                {forced && forced.length > 0 ? ` (forced values: ${forced.join(', ')})` : ' (not forced)'}
              </EuiText>
              <EuiFlexGroup gutterSize="xs" wrap responsive={false}>
                {values.map((v) => {
                  const list = groups[v] || []
                  const left = list.filter((n) => !off.has(n.id)).length
                  return (
                    <EuiFlexItem grow={false} key={v}>
                      <EuiBadge
                        color={left === 0 ? 'danger' : left < list.length ? 'warning' : 'hollow'}
                        title={list.map((n) => n.name).join(', ')}
                      >{`${v}: ${left}/${list.length} node${list.length === 1 ? '' : 's'}`}</EuiBadge>
                    </EuiFlexItem>
                  )
                })}
              </EuiFlexGroup>
              {missing.length > 0 && (
                <EuiText size="xs" color="danger">
                  {`Data node(s) without attribute "${attr}": ${missing.map((n) => n.name).join(', ')}. Elasticsearch never allocates shards to them while awareness uses this attribute.`}
                </EuiText>
              )}
            </div>
          )
        })}
        <EuiText size="xs" color="subdued">
          Red = no node left in that value. With forced awareness the missing copies stay unassigned; without it the copies may all end up in the remaining values.
        </EuiText>
        {attributesMissing && (
          <EuiText size="xs" color="danger">
            Node attributes could not be read (_cat/nodeattrs failed), so every node looks like it has no attribute.
          </EuiText>
        )}
      </EuiCallOut>
    </>
  )
}

export default function NodeRemovalSimulator({ cluster, rows, attributes, attributesMissing }) {
  const [off, setOff] = useState([])
  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(null)
  const [loadedAt, setLoadedAt] = useState(null)
  const [enable, setEnable] = useState('')
  const [rebalance, setRebalance] = useState('')
  const [since, setSince] = useState('')

  const nodes = useMemo(
    () =>
      [...rows]
        .sort((a, b) => a.node.localeCompare(b.node))
        .map((r) => {
          const attrs = { _name: r.node, _id: r.id, _host: r.host, _ip: r.ip, _host_ip: r.ip, _publish_ip: r.ip }
          attributes.filter((a) => a.node === r.node).forEach((a) => {
            attrs[a.attr] = a.value
          })
          return {
            id: r.id,
            name: r.node,
            roles: r.roles || [],
            attrs,
            diskTotal: r.diskTotal,
            diskAvailable: r.diskAvailable,
            masterEligible: r.masterEligible,
            isMaster: r.isMaster
          }
        }),
    [rows, attributes]
  )

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const [state, settings, cat] = await Promise.all([
        window.elcat.get(cluster.name, STATE_PATH),
        window.elcat.get(cluster.name, SETTINGS_PATH).catch(() => null),
        window.elcat.get(cluster.name, INDICES_PATH).catch(() => null)
      ])
      setData({ model: buildModel(state, cat), settings: parseClusterSettings(settings) })
      setLoadedAt(new Date())
      setError(null)
    } catch (e) {
      setError(e.message)
    } finally {
      setLoading(false)
    }
  }, [cluster.name])

  // the cluster state is read right away so the current situation is shown by default
  useEffect(() => {
    setData(null)
    setOff([])
    load()
  }, [load])

  const toggle = (id) => {
    setOff((o) => (o.includes(id) ? o.filter((x) => x !== id) : [...o, id]))
  }

  const offIds = useMemo(() => off.filter((id) => nodes.some((n) => n.id === id)), [off, nodes])

  // indices created before the chosen date (start of that day, local time) are ignored
  const filtered = useMemo(() => {
    if (!data) return null
    const cutoff = since ? new Date(`${since}T00:00:00`).getTime() : NaN
    return filterModel(data.model, cutoff)
  }, [data, since])

  const result = useMemo(() => {
    if (!filtered || nodes.length === 0) return null
    return simulate({ model: filtered.model, nodes, offIds, clusterSettings: data.settings, enable, rebalance })
  }, [filtered, data, nodes, offIds, enable, rebalance])

  const comparison = useMemo(() => {
    if (!filtered || nodes.length === 0) return []
    return ENABLE_VALUES.map((value) => {
      const r = simulate({ model: filtered.model, nodes, offIds, clusterSettings: data.settings, enable: value, skipRebalance: true })
      return { value, r }
    })
  }, [filtered, data, nodes, offIds])

  const effectiveEnable = result ? result.settings.enable : null

  return (
    <EuiPanel hasShadow={false} hasBorder>
      <EuiFlexGroup alignItems="center" gutterSize="s" responsive={false}>
        <EuiFlexItem>
          <EuiTitle size="xxs">
            <h4>Check remove node</h4>
          </EuiTitle>
          <EuiText size="xs" color="subdued">
            Shows the current state by default. Switch nodes Off to simulate them disappearing. Nothing is changed in the
            cluster.
          </EuiText>
        </EuiFlexItem>
        {loadedAt && (
          <EuiFlexItem grow={false}>
            <EuiText size="xs" color="subdued">
              state loaded {loadedAt.toLocaleTimeString()}
            </EuiText>
          </EuiFlexItem>
        )}
        <EuiFlexItem grow={false}>
          <EuiButtonIcon iconType="refresh" aria-label="Reload cluster state" onClick={load} isDisabled={loading} />
        </EuiFlexItem>
      </EuiFlexGroup>
      <EuiSpacer size="s" />
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6, maxWidth: 420 }}>
        {nodes.map((n) => {
          const isOff = offIds.includes(n.id)
          return (
            <EuiPanel
              key={n.id}
              hasShadow={false}
              hasBorder
              paddingSize="xs"
              color={isOff ? 'danger' : 'plain'}
              style={{ borderLeft: `4px solid ${isOff ? '#BD271E' : '#00BFB3'}` }}
            >
              <EuiFlexGroup alignItems="center" gutterSize="s" responsive={false}>
                <EuiFlexItem>
                  <EuiText size="s" color={isOff ? 'danger' : undefined}>
                    <span style={isOff ? { textDecoration: 'line-through', opacity: 0.85 } : undefined}>
                      {n.isMaster && <EuiIcon type="starFilled" size="s" style={{ marginRight: 4 }} />}
                      <strong>{n.name}</strong>
                    </span>
                  </EuiText>
                </EuiFlexItem>
                <EuiFlexItem grow={false}>
                  <EuiFilterGroup>
                    <EuiFilterButton
                      hasActiveFilters={!isOff}
                      isSelected={!isOff}
                      onClick={() => isOff && toggle(n.id)}
                      aria-pressed={!isOff}
                    >
                      On
                    </EuiFilterButton>
                    <EuiFilterButton
                      hasActiveFilters={isOff}
                      isSelected={isOff}
                      color="danger"
                      onClick={() => !isOff && toggle(n.id)}
                      aria-pressed={isOff}
                    >
                      Off
                    </EuiFilterButton>
                  </EuiFilterGroup>
                </EuiFlexItem>
              </EuiFlexGroup>
            </EuiPanel>
          )
        })}
      </div>
      <EuiSpacer size="xs" />
      <EuiButtonEmpty size="s" iconType="cross" isDisabled={offIds.length === 0} onClick={() => setOff([])}>
        All on
      </EuiButtonEmpty>

      {error && (
        <>
          <EuiSpacer size="s" />
          <EuiCallOut title="Could not read the cluster state" color="danger" iconType="warning" size="s">
            <p>{error}</p>
          </EuiCallOut>
        </>
      )}
      {loading && !data && (
        <>
          <EuiSpacer size="s" />
          <EuiText size="s" color="subdued">
            Loading routing table and settings…
          </EuiText>
        </>
      )}
      {offIds.length === 0 && (
        <>
          <EuiSpacer size="s" />
          <EuiText size="s" color="subdued">
            All nodes are On, so this is the current state. Switch a node Off to see what would happen. The routing table
            and allocation settings are read once (reload with the refresh button).
          </EuiText>
        </>
      )}

      {result && (
        <>
          <EuiSpacer size="m" />
          <EuiFlexGroup gutterSize="m" wrap responsive={false}>
            <EuiFlexItem grow={false} style={{ minWidth: 240 }}>
              <EuiFormRow
                label="What if: cluster.routing.allocation.enable"
                helpText={`${effectiveEnable}: ${ENABLE_HELP[effectiveEnable] || ''}`}
              >
                <EuiSelect
                  compressed
                  value={enable}
                  onChange={(e) => setEnable(e.target.value)}
                  options={[
                    { value: '', text: `Current (${data.settings['cluster.routing.allocation.enable'] || 'all'})` },
                    ...ENABLE_VALUES.map((v) => ({ value: v, text: v }))
                  ]}
                />
              </EuiFormRow>
            </EuiFlexItem>
            <EuiFlexItem grow={false} style={{ minWidth: 240 }}>
              <EuiFormRow
                label="What if: cluster.routing.rebalance.enable"
                helpText={`allow_rebalance = ${result.settings.allowRebalance}`}
              >
                <EuiSelect
                  compressed
                  value={rebalance}
                  onChange={(e) => setRebalance(e.target.value)}
                  options={[
                    { value: '', text: `Current (${data.settings['cluster.routing.rebalance.enable'] || 'all'})` },
                    ...REBALANCE_VALUES.map((v) => ({ value: v, text: v }))
                  ]}
                />
              </EuiFormRow>
            </EuiFlexItem>
            <EuiFlexItem grow={false} style={{ minWidth: 240 }}>
              <EuiFormRow
                label="Ignore indices older than"
                helpText={
                  since
                    ? `${filtered ? filtered.ignored : 0} index(es) created before ${since} are ignored`
                    : 'Empty: all indices are included'
                }
              >
                <EuiFieldText
                  compressed
                  type="date"
                  value={since}
                  onChange={(e) => setSince(e.target.value)}
                  append={
                    since ? (
                      <EuiButtonIcon iconType="cross" aria-label="Clear the date" onClick={() => setSince('')} />
                    ) : undefined
                  }
                />
              </EuiFormRow>
            </EuiFlexItem>
          </EuiFlexGroup>

          {offIds.length > 0 && !result.quorum.ok && (
            <>
              <EuiSpacer size="s" />
              <EuiCallOut title="Master quorum is lost" color="danger" iconType="warning" size="s">
                <p>
                  Only {result.quorum.left} of {result.quorum.eligible} master-eligible nodes would remain (more than half are
                  needed). The cluster could not elect a master and would not recover shards until the quorum is back. The
                  numbers below show what would happen once it is.
                </p>
              </EuiCallOut>
            </>
          )}
          {offIds.length > 0 && result.quorum.ok && result.masterRemoved && (
            <>
              <EuiSpacer size="s" />
              <EuiCallOut title="The current master is removed" color="warning" iconType="starFilled" size="s">
                <p>
                  The remaining {result.quorum.left} master-eligible nodes keep a quorum and elect a new master; shard recovery
                  starts after the election.
                </p>
              </EuiCallOut>
            </>
          )}
          {offIds.length > 0 && result.dataNodesLeft === 0 && (
            <>
              <EuiSpacer size="s" />
              <EuiCallOut title="No data nodes left" color="danger" iconType="warning" size="s">
                <p>Nothing can be allocated.</p>
              </EuiCallOut>
            </>
          )}

          <AwarenessInfo settings={result.settings} nodes={nodes} offIds={offIds} attributesMissing={attributesMissing} />

          <EuiSpacer size="m" />
          <EuiFlexGroup gutterSize="m" responsive>
            <EuiFlexItem>
              <PhaseCard
                title="Now"
                summary={result.now}
                lines={[
                  ['Primaries unassigned', result.now.primariesUnassigned],
                  ['Replicas unassigned', result.now.replicasUnassigned]
                ]}
              />
            </EuiFlexItem>
            <EuiFlexItem>
              <PhaseCard
                title="1. Nodes disappear"
                hint="Replicas of lost primaries are promoted instantly; lost replicas become unassigned."
                summary={result.loss}
                lines={[
                  ['Copies lost', result.loss.copiesLost],
                  ['Replicas promoted to primary', result.loss.promoted],
                  ['Primaries lost (no copy left)', result.loss.primariesLost],
                  ['Replicas unassigned', result.loss.replicasUnassigned]
                ]}
              />
            </EuiFlexItem>
            <EuiFlexItem>
              <PhaseCard
                title={`2. Allocation (enable = ${result.settings.enable})`}
                hint={
                  result.recovery.allocated > 0
                    ? `Replicas are rebuilt on the remaining nodes (after index.unassigned.node_left.delayed_timeout, 1m by default), about ${result.recovery.rounds} recovery round(s) at node_concurrent_recoveries = ${result.settings.concurrentRecoveries}.`
                    : 'No replica could be allocated.'
                }
                summary={result.recovery}
                lines={[
                  ['Replicas recovered', result.recovery.allocated],
                  ['Data to copy', formatBytes(result.recovery.bytes)],
                  ['Primaries unassigned', result.recovery.primariesUnassigned],
                  ['Replicas unassigned', result.recovery.replicasUnassigned]
                ]}
              />
            </EuiFlexItem>
            <EuiFlexItem>
              <PhaseCard
                title={`3. Rebalance (enable = ${result.settings.rebalance})`}
                hint={
                  result.rebalance.blocked ||
                  (result.rebalance.truncated ? 'Simulation stopped early (very many moves).' : 'Approximation of the shard balancer.')
                }
                summary={result.rebalance}
                lines={[
                  ['Shards moved', result.rebalance.moves],
                  ['Data to copy', formatBytes(result.rebalance.bytes)]
                ]}
              />
            </EuiFlexItem>
          </EuiFlexGroup>

          {result.indexOverrides > 0 && (
            <>
              <EuiSpacer size="s" />
              <EuiText size="xs" color="subdued">
                {result.indexOverrides} index(es) set index.routing.allocation.enable themselves; that overrides the cluster
                setting for those indices.
              </EuiText>
            </>
          )}

          <EuiSpacer size="m" />
          <EuiTitle size="xxs">
            <h5>If allocation.enable were...</h5>
          </EuiTitle>
          <EuiSpacer size="xs" />
          <EuiBasicTable
            tableCaption="Comparison of allocation.enable values"
            items={comparison}
            rowProps={(item) => (item.value === effectiveEnable ? { style: { background: 'rgba(0,119,204,0.08)' } } : {})}
            columns={[
              {
                name: 'allocation.enable',
                render: (item) => (
                  <span>
                    <strong>{item.value}</strong>{' '}
                    {item.value === effectiveEnable && <EuiBadge color="primary">selected</EuiBadge>}
                    <EuiText size="xs" color="subdued">
                      {ENABLE_HELP[item.value]}
                    </EuiText>
                  </span>
                )
              },
              { name: 'After node loss', render: (item) => <StatusHealth status={item.r.loss.status} /> },
              { name: 'After allocation', render: (item) => <StatusHealth status={item.r.recovery.status} /> },
              { name: 'Replicas recovered', render: (item) => item.r.recovery.allocated },
              { name: 'Replicas unassigned', render: (item) => item.r.recovery.replicasUnassigned },
              { name: 'Primaries unassigned', render: (item) => item.r.recovery.primariesUnassigned }
            ]}
          />

          <EuiSpacer size="m" />
          <EuiTitle size="xxs">
            <h5>Shards per node</h5>
          </EuiTitle>
          <EuiSpacer size="xs" />
          <EuiBasicTable
            tableCaption="Shards per node in each phase"
            items={result.perNode}
            columns={[
              {
                name: 'Node',
                render: (n) => (
                  <span>
                    <strong>{n.name}</strong> {n.off && <EuiBadge color="danger">Off</EuiBadge>}
                  </span>
                )
              },
              { field: 'now', name: 'Now' },
              { field: 'loss', name: 'After node loss' },
              { field: 'recovery', name: 'After allocation' },
              { field: 'rebalance', name: 'After rebalance' }
            ]}
          />

          <AffectedShards
            events={result.events}
            placements={result.placements}
            offNames={new Set(result.offNodes.map((n) => n.name))}
          />

          {result.unassigned.length > 0 && (
            <>
              <EuiSpacer size="m" />
              <EuiTitle size="xxs">
                <h5>Still unassigned after allocation</h5>
              </EuiTitle>
              <EuiSpacer size="xs" />
              {groupUnassigned(result.unassigned).map((g) => (
                <div key={g.key} style={{ marginBottom: 8 }}>
                  <UnassignedGroup group={g} />
                </div>
              ))}
            </>
          )}

          {offIds.length > 0 && result.returning.red > 0 && (
            <>
              <EuiSpacer size="m" />
              <EuiCallOut
                size="s"
                iconType="iInCircle"
                color={result.returning.recoverable === result.returning.red ? 'primary' : 'warning'}
                title="When the removed node(s) come back"
              >
                <p>
                  {result.returning.red} primary shard(s) exist only on the removed node(s).{' '}
                  {result.returning.recoverable === result.returning.red
                    ? `With allocation.enable = ${result.settings.enable} they are recovered from the returning node's disk and the cluster goes back from RED.`
                    : `With allocation.enable = ${result.settings.enable} only ${result.returning.recoverable} of them would be allocated: set it to "primaries" or "all" for the node to rejoin and recover them.`}
                </p>
              </EuiCallOut>
            </>
          )}
        </>
      )}
    </EuiPanel>
  )
}
