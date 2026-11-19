import React from 'react'
import { EuiBadge, EuiToolTip } from '@elastic/eui'

export const SETTINGS_STATUS_PATH = '_cluster/settings?flat_settings=true'

// transient overrides persistent, which overrides the default ("all" for both settings)
function readRoutingSetting(settings, key) {
  for (const scope of ['transient', 'persistent']) {
    const flat = settings && settings[scope] && settings[scope][key]
    if (flat != null) return { value: String(flat), source: scope }
    const nested = key.split('.').reduce((o, k) => (o == null ? o : o[k]), settings && settings[scope])
    if (nested != null && typeof nested !== 'object') return { value: String(nested), source: scope }
  }
  return { value: 'all', source: 'default' }
}

export function parseRoutingStatus(response) {
  return {
    allocation: readRoutingSetting(response, 'cluster.routing.allocation.enable'),
    rebalance: readRoutingSetting(response, 'cluster.routing.rebalance.enable')
  }
}

const LABEL_STYLE = { opacity: 0.75, fontWeight: 400 }
const VALUE_STYLE = { fontWeight: 600 }

function StatusBadge({ tooltip, label, value, color, iconType }) {
  return (
    <EuiToolTip content={tooltip}>
      <EuiBadge color={color} iconType={iconType} tabIndex={0} style={{ marginRight: 6 }}>
        <span style={LABEL_STYLE}>{label}</span>
        <span style={{ ...VALUE_STYLE, marginLeft: 6 }}>{value}</span>
      </EuiBadge>
    </EuiToolTip>
  )
}

export function RoutingStatusBadge({ label, setting }) {
  const locked = setting.value === 'none'
  const color = locked ? 'danger' : setting.value === 'all' ? 'success' : 'warning'
  return (
    <StatusBadge
      tooltip={`${label}: ${setting.value} (${setting.source})`}
      label={label}
      value={setting.value}
      color={color}
      iconType={locked ? 'lock' : 'lockOpen'}
    />
  )
}

export const HEALTH_PATH = '_cluster/health'
export const RECOVERY_PATH = '_recovery?active_only=true&filter_path=*.shards.id'

export function parseHealth(response) {
  const h = response || {}
  return {
    status: h.status || 'unknown',
    nodes: h.number_of_nodes,
    unassigned: h.unassigned_shards,
    relocating: h.relocating_shards,
    initializing: h.initializing_shards
  }
}

// _recovery?active_only=true -> { <index>: { shards: [...] } }
export function parseRecovery(response) {
  const indices = Object.values(response || {})
  return {
    indices: indices.length,
    shards: indices.reduce((acc, i) => acc + ((i && i.shards) || []).length, 0)
  }
}

const HEALTH_COLORS = { green: 'success', yellow: 'warning', red: 'danger' }
const num = (n) => (n == null ? '?' : n.toLocaleString())

export function ClusterStatusBadges({ health, recovery }) {
  if (!health) return null
  const active = (n) => (n ? 'warning' : 'hollow')
  const unassigned = !!health.unassigned
  return (
    <>
      <StatusBadge
        tooltip="Cluster health status"
        label="Status"
        value={health.status}
        color={HEALTH_COLORS[health.status] || 'default'}
        iconType="heart"
      />
      <StatusBadge tooltip="Number of nodes" label="Nodes" value={num(health.nodes)} color="hollow" iconType="cluster" />
      <StatusBadge
        tooltip="Unassigned shards"
        label="Unassigned"
        value={num(health.unassigned)}
        color={unassigned ? 'danger' : 'hollow'}
        iconType={unassigned ? 'warning' : 'shard'}
      />
      <StatusBadge
        tooltip="Relocating shards"
        label="Relocating"
        value={num(health.relocating)}
        color={active(health.relocating)}
        iconType="merge"
      />
      <StatusBadge
        tooltip="Active recoveries: indices / shards"
        label="Recovery"
        value={recovery ? `${num(recovery.indices)} idx · ${num(recovery.shards)} shards` : '?'}
        color={active(recovery && recovery.shards)}
        iconType="refresh"
      />
    </>
  )
}
