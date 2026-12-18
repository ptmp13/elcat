import React, { useCallback, useEffect, useMemo, useState } from 'react'
import {
  EuiButtonEmpty,
  EuiButtonIcon,
  EuiCallOut,
  EuiHeader,
  EuiHeaderLogo,
  EuiIcon,
  EuiLoadingSpinner,
  EuiPageTemplate,
  EuiSelect,
  EuiSideNav,
  EuiText,
  EuiToolTip,
  useEuiTheme
} from '@elastic/eui'
import Tasks from './pages/Tasks'
import Shards from './pages/Shards'
import Transport from './pages/Transport'
import Nodes from './pages/Nodes'
import NodeRemoval from './pages/NodeRemoval'
import Http from './pages/Http'
import Recovery from './pages/Recovery'
import Cluster from './pages/Cluster'
import Indices from './pages/Indices'
import Datastreams from './pages/Datastreams'
import Slowlog from './pages/Slowlog'
import { useShardAllocation } from './ShardAllocationActions'
import {
  HEALTH_PATH,
  RECOVERY_PATH,
  ClusterStatusBadges,
  RoutingStatusBadge,
  StatusDivider,
  SETTINGS_STATUS_PATH,
  parseHealth,
  parseRecovery,
  parseRoutingStatus
} from './RoutingStatus'

const PAGES = [
  { id: 'cluster', name: 'Cluster', icon: 'cluster', component: Cluster },
  { id: 'tasks', name: 'Tasks', icon: 'clock', component: Tasks },
  { id: 'nodes', name: 'Nodes', icon: 'database', component: Nodes },
  { id: 'node-removal', name: 'Check remove node', icon: 'minusInCircle', component: NodeRemoval },
  { id: 'indices', name: 'Indices', icon: 'indexManagementApp', component: Indices },
  { id: 'datastreams', name: 'Datastream', icon: 'logstashInput', component: Datastreams },
  { id: 'slowlog', name: 'Slowlog', icon: 'clock', component: Slowlog },
  { id: 'shards', name: 'Shards', icon: 'grid', component: Shards },
  { id: 'transport', name: 'Transport', icon: 'merge', component: Transport },
  { id: 'http', name: 'HTTP', icon: 'globe', component: Http },
  { id: 'recovery', name: 'Recovery', icon: 'refresh', component: Recovery }
]

const CLUSTER_KEY = 'elcat.cluster'
const NAV_COLLAPSED_KEY = 'elcat.navCollapsed'
const ROUTING_REFRESH_MS = 10000
const ROUTING_ROW_TRANSPARENCY = 10 // percent

const THEME_OPTIONS = [
  { value: 'system', text: 'System' },
  { value: 'light', text: 'Light' },
  { value: 'dark', text: 'Dark' }
]

export default function App({ theme = 'system', setTheme = () => {} }) {
  const [config, setConfig] = useState(null)
  const [configError, setConfigError] = useState(null)
  const [cluster, setCluster] = useState(null)
  const [pageId, setPageId] = useState('tasks')
  const [pageParams, setPageParams] = useState({})
  const [navCollapsed, setNavCollapsed] = useState(() => localStorage.getItem(NAV_COLLAPSED_KEY) === 'true')
  const [routing, setRouting] = useState(null) // { allocation, rebalance } | null when unknown
  const [health, setHealth] = useState(null) // { status, nodes, unassigned, relocating, initializing } | null
  const [recovery, setRecovery] = useState(null) // { indices, shards } | null
  const { euiTheme } = useEuiTheme()

  const toggleNav = () => {
    setNavCollapsed((prev) => {
      localStorage.setItem(NAV_COLLAPSED_KEY, String(!prev))
      return !prev
    })
  }

  useEffect(() => {
    window.elcat
      .getConfig()
      .then((cfg) => {
        setConfig(cfg)
        const saved = localStorage.getItem(CLUSTER_KEY)
        const initial = cfg.clusters.find((c) => c.name === saved) || cfg.clusters[0]
        setCluster(initial ? initial.name : null)
      })
      .catch((e) => setConfigError(e.message))
  }, [])

  // each request is independent: a failure of one must not hide the others
  const refreshRouting = useCallback(async () => {
    if (!cluster) return
    const get = (path) => window.elcat.get(cluster, path).catch(() => null)
    const [settings, healthRes, recoveryRes] = await Promise.all([
      get(SETTINGS_STATUS_PATH),
      get(HEALTH_PATH),
      get(RECOVERY_PATH)
    ])
    setRouting(settings ? parseRoutingStatus(settings) : null)
    setHealth(healthRes ? parseHealth(healthRes) : null)
    setRecovery(recoveryRes ? parseRecovery(recoveryRes) : null)
  }, [cluster])

  useEffect(() => {
    setRouting(null)
    setHealth(null)
    setRecovery(null)
    refreshRouting()
    const timer = setInterval(refreshRouting, ROUTING_REFRESH_MS)
    return () => clearInterval(timer)
  }, [refreshRouting])

  const navigate = useCallback((id, params = {}) => {
    setPageId(id)
    setPageParams(params)
  }, [])

  const selectCluster = (name) => {
    localStorage.setItem(CLUSTER_KEY, name)
    setCluster(name)
  }

  const sideNavItems = useMemo(
    () => [
      {
        name: 'elcat',
        id: 'root',
        items: PAGES.map((p) => ({
          id: p.id,
          name: p.name,
          icon: <EuiIcon type={p.icon} />,
          isSelected: p.id === pageId,
          onClick: () => navigate(p.id)
        }))
      }
    ],
    [pageId, navigate]
  )

  const page = PAGES.find((p) => p.id === pageId)
  const Page = page.component
  const clusterInfo = config && config.clusters.find((c) => c.name === cluster)
  const shardAllocation = useShardAllocation(clusterInfo || null, refreshRouting)
  const allocationLocked = !!routing && routing.allocation.value === 'none'
  const rebalanceLocked = !!routing && routing.rebalance.value === 'none'

  let body
  if (configError) {
    body = (
      <EuiCallOut title="Cannot load config.yml" color="danger" iconType="warning">
        <p>{configError}</p>
      </EuiCallOut>
    )
  } else if (!config) {
    body = <EuiLoadingSpinner size="xl" />
  } else if (!clusterInfo) {
    body = (
      <EuiCallOut title="No clusters configured" color="warning" iconType="warning">
        <p>Add at least one cluster to {config.file}</p>
      </EuiCallOut>
    )
  } else {
    // key forces a fresh page state when the cluster changes
    body = (
      <Page
        key={`${cluster}/${pageId}/${JSON.stringify(pageParams)}`}
        cluster={clusterInfo}
        params={pageParams}
        navigate={navigate}
        refreshRouting={refreshRouting}
      />
    )
  }

  return (
    <>
      {shardAllocation.dialogs}
      <EuiHeader
        position="fixed"
        sections={[
          {
            items: [<EuiHeaderLogo key="logo" iconType="logoElasticsearch">elcat</EuiHeaderLogo>]
          },
          {
            side: 'right',
            items: [
              <EuiSelect
                key="theme"
                compressed
                prepend="Theme"
                aria-label="Select color theme"
                options={THEME_OPTIONS}
                value={theme}
                onChange={(e) => setTheme(e.target.value)}
              />,
              ...(config
              ? [
                  <EuiSelect
                    key="cluster"
                    compressed
                    prepend="Cluster"
                    aria-label="Select cluster"
                    options={config.clusters.map((c) => ({ value: c.name, text: c.name }))}
                    value={cluster || ''}
                    onChange={(e) => selectCluster(e.target.value)}
                  />
                ]
              : [])
            ]
          }
        ]}
      />
      <EuiHeader
        position="fixed"
        theme="default"
        style={{
          background: `color-mix(in srgb, ${euiTheme.colors.emptyShade} ${100 - ROUTING_ROW_TRANSPARENCY}%, transparent)`,
          boxShadow: 'none',
          borderBottom: 'none'
        }}
        sections={[
          {
            items: [
              <ClusterStatusBadges key="cluster-status" health={health} recovery={recovery} />,
              ...(routing
                ? [
                    <StatusDivider key="divider" />,
                    <RoutingStatusBadge
                      key="allocation"
                      label="Allocation"
                      setting={routing.allocation}
                      actionHint={allocationLocked ? 'click to unlock' : 'click to lock'}
                      onClick={clusterInfo ? () => shardAllocation.request('allocation', allocationLocked ? 'unlock' : 'lock') : undefined}
                    />,
                    <RoutingStatusBadge
                      key="rebalance"
                      label="Rebalance"
                      setting={routing.rebalance}
                      actionHint={rebalanceLocked ? 'click to unlock' : 'click to lock'}
                      onClick={clusterInfo ? () => shardAllocation.request('rebalance', rebalanceLocked ? 'unlock' : 'lock') : undefined}
                    />
                  ]
                : [
                    <EuiText key="unknown" size="xs" color="subdued">
                      unknown
                    </EuiText>
                  ])
            ]
          }
        ]}
      />
      <EuiPageTemplate panelled restrictWidth={false} minHeight="100vh">
        <EuiPageTemplate.Sidebar
          sticky
          minWidth={navCollapsed ? 64 : 248}
          paddingSize={navCollapsed ? 's' : 'l'}
        >
          {navCollapsed ? (
            <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 4 }}>
              <EuiToolTip content="Expand menu" position="right">
                <EuiButtonIcon
                  iconType="menuRight"
                  size="m"
                  color="text"
                  aria-label="Expand menu"
                  onClick={toggleNav}
                />
              </EuiToolTip>
              {PAGES.map((p) => (
                <EuiToolTip key={p.id} content={p.name} position="right">
                  <EuiButtonIcon
                    iconType={p.icon}
                    size="m"
                    color={p.id === pageId ? 'primary' : 'text'}
                    display={p.id === pageId ? 'fill' : 'empty'}
                    aria-label={p.name}
                    aria-current={p.id === pageId ? 'page' : undefined}
                    onClick={() => navigate(p.id)}
                  />
                </EuiToolTip>
              ))}
            </div>
          ) : (
            <>
              <EuiButtonEmpty size="xs" iconType="menuLeft" color="text" onClick={toggleNav}>
                Hide menu
              </EuiButtonEmpty>
              <EuiSideNav aria-label="Navigation" items={sideNavItems} />
            </>
          )}
        </EuiPageTemplate.Sidebar>
        {body}
      </EuiPageTemplate>
    </>
  )
}
