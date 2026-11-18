import React, { useCallback, useEffect, useMemo, useState } from 'react'
import { css } from '@emotion/css'
import { useColumnsPicker } from '../ColumnsPicker'
import {
  EuiBadge,
  EuiButton,
  EuiCallOut,
  EuiFlexGroup,
  EuiFlexItem,
  EuiInMemoryTable,
  EuiLink,
  EuiPageTemplate,
  EuiSwitch
} from '@elastic/eui'

const REFRESH_INTERVAL_MS = 5000

// GET _tasks -> { nodes: { <nodeId>: { name, host, ip, tasks: { <taskId>: {...} } } } }
function flattenTasks(response) {
  const rows = []
  Object.entries((response && response.nodes) || {}).forEach(([nodeId, node]) => {
    Object.entries(node.tasks || {}).forEach(([taskId, t]) => {
      rows.push({
        id: taskId,
        nodeId,
        nodeName: node.name,
        nodeIp: node.ip,
        type: t.type,
        action: t.action,
        description: t.description || '',
        startTime: t.start_time_in_millis,
        runningTimeMs: t.running_time_in_nanos / 1e6,
        cancellable: Boolean(t.cancellable),
        cancelled: Boolean(t.cancelled),
        parentTaskId: t.parent_task_id || ''
      })
    })
  })
  return rows
}

function formatDuration(ms) {
  if (ms === undefined || Number.isNaN(ms)) return ''
  if (ms < 1) return `${(ms * 1000).toFixed(0)} µs`
  if (ms < 1000) return `${ms.toFixed(1)} ms`
  const s = ms / 1000
  if (s < 60) return `${s.toFixed(1)} s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ${Math.floor(s % 60)}s`
  const h = Math.floor(m / 60)
  return `${h}h ${m % 60}m`
}

const MIN_COLUMN_WIDTH = 50

const DEFAULT_WIDTHS = {
  id: 260,
  nodeName: 140,
  action: 260,
  type: 90,
  description: 400,
  startTime: 170,
  runningTimeMs: 120,
  cancellable: 110,
  parentTaskId: 260
}

const tableStyles = css`
  overflow-x: auto;

  table {
    table-layout: fixed;
  }

  th {
    position: relative;
  }

  th,
  td {
    overflow-wrap: anywhere;
  }

  .elcatMultiline {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }

  .elcatResizeHandle {
    position: absolute;
    top: 0;
    right: 0;
    bottom: 0;
    width: 8px;
    cursor: col-resize;
    user-select: none;
    z-index: 1;
  }

  .elcatResizeHandle:hover,
  .elcatResizeHandle.elcatResizing {
    background-color: rgba(0, 119, 204, 0.4);
  }
`

function ResizableHeader({ label, width, onResize }) {
  const onMouseDown = (e) => {
    e.preventDefault()
    e.stopPropagation()
    const handle = e.currentTarget
    const startX = e.clientX
    const startWidth = width
    handle.classList.add('elcatResizing')
    const onMove = (ev) => onResize(Math.max(MIN_COLUMN_WIDTH, startWidth + ev.clientX - startX))
    const onUp = () => {
      handle.classList.remove('elcatResizing')
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }
  const stop = (e) => e.stopPropagation()
  return (
    <>
      {label}
      <span
        className="elcatResizeHandle"
        role="separator"
        aria-orientation="vertical"
        onMouseDown={onMouseDown}
        onClick={stop}
      />
    </>
  )
}

function buildColumns(widths, setWidth, onOpenParent) {
  const col = (field, label, extra = {}) => ({
    field,
    pickerLabel: label,
    name: <ResizableHeader label={label} width={widths[field]} onResize={(w) => setWidth(field, w)} />,
    width: `${widths[field]}px`,
    sortable: true,
    ...extra
  })
  return [
    col('id', 'Task ID'),
    col('nodeName', 'Node'),
    col('action', 'Action'),
    col('type', 'Type'),
    col('description', 'Description', {
      render: (v) => <div className="elcatMultiline">{v}</div>
    }),
    col('startTime', 'Start time', {
      render: (v) => (v ? new Date(v).toLocaleString() : '')
    }),
    col('runningTimeMs', 'Running time', { render: formatDuration }),
    col('cancellable', 'Cancellable', {
      render: (v, row) =>
        row.cancelled ? (
          <EuiBadge color="danger">cancelled</EuiBadge>
        ) : (
          <EuiBadge color={v ? 'success' : 'default'}>{v ? 'yes' : 'no'}</EuiBadge>
        )
    }),
    col('parentTaskId', 'Parent task', {
      render: (v) =>
        v ? (
          <EuiLink onClick={() => onOpenParent(v)} data-test-subj="parent-task-link">
            {v}
          </EuiLink>
        ) : (
          ''
        )
    })
  ]
}

export default function Tasks({ cluster, params, navigate }) {
  const parentTaskId = (params && params.parentTaskId) || ''
  const [tasks, setTasks] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [detailedSwitch, setDetailed] = useState(false)
  // child tasks listing always uses detailed=true
  const detailed = detailedSwitch || Boolean(parentTaskId)
  const [autoRefresh, setAutoRefresh] = useState(false)
  const [widths, setWidths] = useState(DEFAULT_WIDTHS)
  const columns = useMemo(
    () =>
      buildColumns(
        widths,
        (field, w) => setWidths((prev) => ({ ...prev, [field]: w })),
        (id) => navigate && navigate('tasks', { parentTaskId: id })
      ),
    [widths, navigate]
  )
  const { visibleColumns, tools, applyExclude } = useColumnsPicker('elcat.tasks.columns', columns, ['id'])
  const requestPath = parentTaskId
    ? `_tasks?detailed=true&parent_task_id=${encodeURIComponent(parentTaskId)}`
    : detailed
      ? '_tasks?detailed=true'
      : '_tasks'

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const res = await window.elcat.get(cluster.name, requestPath)
      setTasks(flattenTasks(res))
      setError(null)
    } catch (e) {
      setError(e.message)
    } finally {
      setLoading(false)
    }
  }, [cluster.name, requestPath])

  useEffect(() => {
    load()
  }, [load])

  useEffect(() => {
    if (!autoRefresh) return undefined
    const timer = setInterval(load, REFRESH_INTERVAL_MS)
    return () => clearInterval(timer)
  }, [autoRefresh, load])

  const tableSearch = {
    box: { incremental: true, placeholder: 'Search tasks…' },
    toolsRight: tools,
    filters: [
      {
        type: 'field_value_selection',
        field: 'action',
        name: 'Action',
        multiSelect: 'or',
        searchThreshold: 10,
        options: [...new Set(tasks.map((t) => t.action))].sort().map((a) => ({ value: a, name: a }))
      }
    ]
  }

  return (
    <>
      <EuiPageTemplate.Header
        pageTitle={parentTaskId ? 'Child tasks' : 'Tasks'}
        description={`GET ${requestPath} · ${cluster.name} (${cluster.address})`}
        rightSideItems={[
          ...(parentTaskId
            ? [
                <EuiButton key="back" iconType="chevronSingleLeft" onClick={() => navigate('tasks')}>
                  All tasks
                </EuiButton>
              ]
            : []),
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
            <br />
          </>
        )}
        <EuiFlexGroup gutterSize="l" responsive={false}>
          <EuiFlexItem grow={false}>
            <EuiSwitch
              label="Detailed"
              checked={detailed}
              disabled={Boolean(parentTaskId)}
              onChange={(e) => setDetailed(e.target.checked)}
            />
          </EuiFlexItem>
          <EuiFlexItem grow={false}>
            <EuiSwitch
              label={`Auto refresh (${REFRESH_INTERVAL_MS / 1000}s)`}
              checked={autoRefresh}
              onChange={(e) => setAutoRefresh(e.target.checked)}
            />
          </EuiFlexItem>
        </EuiFlexGroup>
        <br />
        <div className={tableStyles}>
        <EuiInMemoryTable
          tableCaption="Elasticsearch tasks"
          items={applyExclude(tasks)}
          columns={visibleColumns}
          search={tableSearch}
          sorting={{ sort: { field: 'runningTimeMs', direction: 'desc' } }}
          pagination={{ initialPageSize: 25, pageSizeOptions: [10, 25, 50, 100] }}
          loading={loading && tasks.length === 0}
          rowProps={(item) => ({ 'data-test-subj': `task-${item.id}` })}
          message={loading ? 'Loading tasks…' : parentTaskId ? 'No child tasks found' : 'No tasks found'}
        />
        </div>
      </EuiPageTemplate.Section>
    </>
  )
}
