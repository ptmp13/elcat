import React from 'react'
import { EuiIcon, EuiToolTip, useEuiTheme } from '@elastic/eui'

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

function StatusBadge({ tooltip, label, value, color, iconType, onClick }) {
  const { euiTheme } = useEuiTheme()
  const c = euiTheme.colors
  const accent = { success: c.success, warning: c.warning, danger: c.danger }[color]
  const tint = (pct) => `color-mix(in srgb, ${accent} ${pct}%, transparent)`
  return (
    <EuiToolTip content={tooltip}>
      <span
        tabIndex={0}
        role={onClick ? 'button' : undefined}
        onClick={onClick}
        onKeyDown={
          onClick
            ? (e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault()
                  onClick()
                }
              }
            : undefined
        }
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 6,
          height: 24,
          padding: '0 10px 0 8px',
          marginRight: 8,
          borderRadius: 12,
          border: `1px solid ${accent ? tint(40) : c.lightShade}`,
          background: accent ? tint(12) : c.lightestShade,
          fontSize: 12,
          lineHeight: 1,
          whiteSpace: 'nowrap',
          cursor: onClick ? 'pointer' : 'default'
        }}
      >
        <EuiIcon type={iconType} size="s" color={accent || c.subduedText} aria-hidden="true" />
        <span style={{ color: c.subduedText }}>{label}</span>
        <span
          style={{
            color: accent || c.text,
            fontWeight: 700,
            fontVariantNumeric: 'tabular-nums'
          }}
        >
          {value}
        </span>
      </span>
    </EuiToolTip>
  )
}

export function StatusDivider() {
  const { euiTheme } = useEuiTheme()
  return (
    <span
      aria-hidden="true"
      style={{ width: 1, height: 18, margin: '0 12px 0 4px', background: euiTheme.colors.lightShade }}
    />
  )
}

export function RoutingStatusBadge({ label, setting, onClick, actionHint }) {
  const locked = setting.value === 'none'
  const color = locked ? 'danger' : setting.value === 'all' ? 'success' : 'warning'
  return (
    <StatusBadge
      tooltip={`${label}: ${setting.value} (${setting.source})${actionHint ? ` - ${actionHint}` : ''}`}
      label={label}
      value={setting.value}
      color={color}
      iconType={locked ? 'lock' : 'lockOpen'}
      onClick={onClick}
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
    primaries: h.active_primary_shards,
    replicas: h.active_shards == null || h.active_primary_shards == null ? undefined : h.active_shards - h.active_primary_shards,
    total: h.active_shards,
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
        tooltip="Active primary shards"
        label="Primaries"
        value={num(health.primaries)}
        color="hollow"
        iconType="shard"
      />
      <StatusBadge
        tooltip="Active replica shards"
        label="Replicas"
        value={num(health.replicas)}
        color="hollow"
        iconType="shard"
      />
      <StatusBadge
        tooltip="Total active shards (primaries + replicas)"
        label="Total"
        value={num(health.total)}
        color="hollow"
        iconType="shard"
      />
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
