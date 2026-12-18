import React, { useCallback, useEffect, useMemo, useState } from 'react'
import {
  EuiBadge,
  EuiBasicTable,
  EuiButtonEmpty,
  EuiButtonIcon,
  EuiCallOut,
  EuiFilterButton,
  EuiFilterGroup,
  EuiFlexGroup,
  EuiFieldText,
  EuiFlexItem,
  EuiFormRow,
  EuiHealth,
  EuiIcon,
  EuiPanel,
  EuiSelect,
  EuiSpacer,
  EuiText,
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

export default function NodeRemovalSimulator({ cluster, rows, attributes }) {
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
