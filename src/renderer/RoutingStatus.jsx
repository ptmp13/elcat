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

export function RoutingStatusBadge({ label, setting }) {
  const locked = setting.value === 'none'
  const color = locked ? 'danger' : setting.value === 'all' ? 'success' : 'warning'
  return (
    <EuiToolTip content={`${label}: ${setting.value} (${setting.source})`}>
      <EuiBadge color={color} iconType={locked ? 'lock' : 'lockOpen'} tabIndex={0}>
        {label}: {setting.value}
      </EuiBadge>
    </EuiToolTip>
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
  return (
    <>
      <EuiToolTip content="Cluster health status">
        <EuiBadge color={HEALTH_COLORS[health.status] || 'default'} tabIndex={0}>
          Status: {health.status}
        </EuiBadge>
      </EuiToolTip>
      <EuiToolTip content="Number of nodes">
        <EuiBadge color="hollow" tabIndex={0}>
          Nodes: {num(health.nodes)}
        </EuiBadge>
      </EuiToolTip>
      <EuiToolTip content="Unassigned shards">
        <EuiBadge color={health.unassigned ? 'danger' : 'hollow'} tabIndex={0}>
          Unassigned: {num(health.unassigned)}
        </EuiBadge>
      </EuiToolTip>
      <EuiToolTip content="Relocating shards">
        <EuiBadge color={active(health.relocating)} tabIndex={0}>
          Relocating: {num(health.relocating)}
        </EuiBadge>
      </EuiToolTip>
      <EuiToolTip content="Active recoveries: indices / shards">
        <EuiBadge color={active(recovery && recovery.shards)} tabIndex={0}>
          Recovery: {recovery ? `${num(recovery.indices)} idx / ${num(recovery.shards)} shards` : '?'}
        </EuiBadge>
      </EuiToolTip>
    </>
  )
}
