import React, { useCallback, useEffect, useMemo, useState } from 'react'
import {
  EuiAccordion,
  EuiBadge,
  EuiBasicTable,
  EuiButton,
  EuiButtonEmpty,
  EuiButtonGroup,
  EuiButtonIcon,
  EuiCallOut,
  EuiCodeBlock,
  EuiConfirmModal,
  EuiFieldSearch,
  EuiFieldText,
  EuiFlexGrid,
  EuiFlexGroup,
  EuiFlexItem,
  EuiFormRow,
  EuiHealth,
  EuiHorizontalRule,
  EuiIcon,
  EuiInputPopover,
  EuiLoadingSpinner,
  EuiModal,
  EuiModalBody,
  EuiModalFooter,
  EuiModalHeader,
  EuiModalHeaderTitle,
  EuiPageTemplate,
  EuiPanel,
  EuiSelect,
  EuiSelectable,
  EuiSpacer,
  EuiStat,
  EuiSwitch,
  EuiText,
  EuiToolTip
} from '@elastic/eui'
import {
  HEALTH_COLORS,
  SECTIONS,
  formatBytes,
  formatNumber,
  humanize,
  sectionItems
} from './Indices'
import { EsError } from '../EsError'

const REFRESH_INTERVAL_MS = 10000

const DATA_STREAMS_PATH = '_data_stream'

// Only what the list needs: size, shards and documents of every index.
const STATS_PATH =
  '_stats?level=indices&filter_path=' +
  [
    'indices.*.total.store.size_in_bytes',
    'indices.*.total.shard_stats.total_count',
    'indices.*.primaries.shard_stats.total_count',
    'indices.*.primaries.store.size_in_bytes',
    'indices.*.primaries.docs.count'
  ].join(',')

const statsPathOf = (name) => `${encodeURIComponent(name)}/_stats`

const enc = encodeURIComponent

const errorMessage = (e) => (e && e.message) || String(e)

// ---------------------------------------------------------------------------
// Slow log settings, see
// https://www.elastic.co/docs/reference/elasticsearch/index-settings/slow-log
// ---------------------------------------------------------------------------

const SLOWLOG_LEVELS = ['warn', 'info', 'debug', 'trace']

const thresholdFields = (prefix) =>
  SLOWLOG_LEVELS.map((level) => ({ key: `${prefix}.${level}`, label: level, type: 'time' }))

const SEARCH_GROUPS = [
  {
    title: 'Query phase',
    description: 'Minimum duration of a shard query phase to be logged. Examples: 10s, 500ms, -1 (disabled).',
    fields: thresholdFields('index.search.slowlog.threshold.query')
  },
  {
    title: 'Fetch phase',
    description: 'Minimum duration of a shard fetch phase to be logged. Examples: 1s, 200ms, -1 (disabled).',
    fields: thresholdFields('index.search.slowlog.threshold.fetch')
  },
  {
    title: 'Options',
    fields: [
      {
        key: 'index.search.slowlog.include.user',
        label: 'include.user',
        type: 'bool',
        help: 'Include user.* and auth.type of the user who triggered the request.'
      }
    ]
  }
]

const INDEXING_GROUPS = [
  {
    title: 'Thresholds',
    description: 'Minimum duration of indexing a document to be logged. Examples: 10s, 500ms, -1 (disabled).',
    fields: thresholdFields('index.indexing.slowlog.threshold.index')
  },
  {
    title: 'Options',
    fields: [
      {
        key: 'index.indexing.slowlog.include.user',
        label: 'include.user',
        type: 'bool',
        help: 'Include user.* and auth.type of the user who triggered the request.'
      },
      {
        key: 'index.indexing.slowlog.source',
        label: 'source',
        type: 'source',
        help: 'Number of _source characters to log (default 1000). false or 0 disables, true logs the whole source.'
      },
      {
        key: 'index.indexing.slowlog.reformat',
        label: 'reformat',
        type: 'bool',
        help: 'Reformat _source into a single-line log entry (default true). false keeps the original format.'
      }
    ]
  }
]

const SLOWLOG_SECTIONS = [
  { key: 'search', title: 'Search slow log', icon: 'magnify', color: '#6092C0', groups: SEARCH_GROUPS },
  { key: 'indexing', title: 'Indexing slow log', icon: 'download', color: '#D36086', groups: INDEXING_GROUPS }
]

const SLOWLOG_FIELDS = SLOWLOG_SECTIONS.flatMap((s) => s.groups.flatMap((g) => g.fields))

const TIME_VALUE_RE = /^(-1|0|\d+(\.\d+)?(nanos|micros|ms|s|m|h|d))$/
const SOURCE_VALUE_RE = /^(true|false|\d+)$/

function fieldError(field, value) {
  const v = (value || '').trim()
  if (!v) return null
  if (field.type === 'time' && !TIME_VALUE_RE.test(v)) return 'Use -1, 0 or a number with unit: nanos, micros, ms, s, m, h, d'
  if (field.type === 'source' && !SOURCE_VALUE_RE.test(v)) return 'Use true, false or a number of characters'
  return null
}

function flattenSettings(obj, prefix = '', out = {}) {
  Object.entries(obj || {}).forEach(([k, v]) => {
    const key = prefix ? `${prefix}.${k}` : k
    if (v && typeof v === 'object' && !Array.isArray(v)) flattenSettings(v, key, out)
    else out[key] = String(v)
  })
  return out
}

const BOOL_OPTIONS = [
  { value: '', text: '(not set / default)' },
  { value: 'true', text: 'true' },
  { value: 'false', text: 'false' }
]

const SLOWLOG_FILTER =
  'filter_path=*.settings.index.search.slowlog,*.settings.index.indexing.slowlog&flat_settings=false'

// Modal with all slow log settings of a data stream (applies to all its backing indices) or of one index
function SlowLogModal({ cluster, target, isDataStream, onClose, onDone }) {
  const [values, setValues] = useState(null)
  const [loadError, setLoadError] = useState(null)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState(null)

  useEffect(() => {
    let cancelled = false
    window.elcat
      .get(cluster, `${enc(target)}/_settings?${SLOWLOG_FILTER}`)
      .then((res) => {
        if (cancelled) return
        // for a data stream, the newest backing index (the write index) is the sample
        const names = Object.keys(res || {}).sort()
        const flat = names.length ? flattenSettings(res[names[names.length - 1]].settings) : {}
        const initial = {}
        SLOWLOG_FIELDS.forEach((f) => {
          initial[f.key] = flat[f.key] !== undefined ? flat[f.key] : ''
        })
        setValues(initial)
      })
      .catch((e) => {
        if (!cancelled) setLoadError(errorMessage(e))
      })
    return () => {
      cancelled = true
    }
  }, [cluster, target])

  const hasErrors = values && SLOWLOG_FIELDS.some((f) => fieldError(f, values[f.key]))

  const send = async (body, message) => {
    setSaving(true)
    setSaveError(null)
    try {
      await window.elcat.put(cluster, `${enc(target)}/_settings`, body)
      onDone({ color: 'success', text: message })
    } catch (e) {
      setSaveError(errorMessage(e))
      setSaving(false)
    }
  }

  // an empty field resets the setting to its default (null)
  const apply = () => {
    const body = {}
    SLOWLOG_FIELDS.forEach((f) => {
      const v = (values[f.key] || '').trim()
      body[f.key] = v === '' ? null : v
    })
    send(body, `Slow log settings of ${target} updated`)
  }

  const disable = () => {
    const body = {}
    SLOWLOG_FIELDS.forEach((f) => {
      body[f.key] = null
    })
    send(body, `Slow log settings of ${target} reset to defaults (disabled)`)
  }

  const renderField = (f) => {
    const error = fieldError(f, values[f.key])
    const set = (v) => setValues((prev) => ({ ...prev, [f.key]: v }))
    return (
      <EuiFlexItem key={f.key} style={{ minWidth: 200 }}>
        <EuiFormRow label={f.label} helpText={f.help} isInvalid={!!error} error={error} fullWidth>
          {f.type === 'bool' ? (
            <EuiSelect fullWidth options={BOOL_OPTIONS} value={values[f.key]} onChange={(e) => set(e.target.value)} />
          ) : (
            <EuiFieldText
              fullWidth
              isInvalid={!!error}
              placeholder={f.type === 'time' ? 'e.g. 5s, 500ms, -1' : 'e.g. 1000'}
              value={values[f.key]}
              onChange={(e) => set(e.target.value)}
            />
          )}
        </EuiFormRow>
      </EuiFlexItem>
    )
  }

  return (
    <EuiModal onClose={onClose} style={{ width: 760, maxWidth: '95vw' }}>
      <EuiModalHeader>
        <EuiModalHeaderTitle>Slow log: {target}</EuiModalHeaderTitle>
      </EuiModalHeader>
      <EuiModalBody>
        <EuiText size="s" color="subdued">
          <p>
            PUT {target}/_settings.{' '}
            {isDataStream
              ? 'Applies to all current backing indices of the data stream (new backing indices created by a rollover take their settings from the index template). Current values are read from the newest backing index.'
              : 'Applies to this index.'}{' '}
            Empty fields are reset to defaults; all thresholds default to -1 (slow log disabled).
          </p>
        </EuiText>
        <EuiSpacer size="m" />
        {loadError && (
          <EuiCallOut title="Could not load current settings" color="danger" iconType="warning" size="s">
            <p>{loadError}</p>
          </EuiCallOut>
        )}
        {!values && !loadError && <EuiLoadingSpinner />}
        {values &&
          SLOWLOG_SECTIONS.map((s) => (
            <EuiPanel key={s.key} hasShadow={false} hasBorder paddingSize="none" style={{ overflow: 'hidden', marginBottom: 16 }}>
              <div style={{ height: 3, background: s.color }} />
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '10px 14px', background: `${s.color}1f` }}>
                <EuiIcon type={s.icon} size="m" style={{ fill: s.color }} color={s.color} aria-hidden="true" />
                <EuiText size="s">
                  <strong>{s.title}</strong>
                </EuiText>
              </div>
              <div style={{ padding: '10px 14px 2px' }}>
                {s.groups.map((g, i) => (
                  <div key={g.title} style={{ marginBottom: 12 }}>
                    {i > 0 && <EuiHorizontalRule margin="s" />}
                    <EuiText size="s">
                      <strong>{g.title}</strong>
                    </EuiText>
                    {g.description && (
                      <EuiText size="xs" color="subdued">
                        {g.description}
                      </EuiText>
                    )}
                    <EuiFlexGroup gutterSize="s" wrap responsive={false}>
                      {g.fields.map(renderField)}
                    </EuiFlexGroup>
                  </div>
                ))}
              </div>
            </EuiPanel>
          ))}
        {saveError && (
          <>
            <EuiSpacer size="s" />
            <EuiCallOut title="Request failed" color="danger" iconType="warning" size="s">
              <p>{saveError}</p>
            </EuiCallOut>
          </>
        )}
      </EuiModalBody>
      <EuiModalFooter>
        <EuiButton color="danger" onClick={disable} isDisabled={!values || saving}>
          Disable (reset all)
        </EuiButton>
        <EuiButton onClick={onClose} isDisabled={saving}>
          Cancel
        </EuiButton>
        <EuiButton fill onClick={apply} isLoading={saving} isDisabled={!values || hasErrors}>
          Apply
        </EuiButton>
      </EuiModalFooter>
    </EuiModal>
  )
}

// Modal to switch the ILM policy of a data stream: PUT <data-stream>/_settings { index.lifecycle.name }
function IlmPolicyModal({ cluster, target, current, onClose, onDone }) {
  const [policies, setPolicies] = useState(null)
  const [loadError, setLoadError] = useState(null)
  const [selected, setSelected] = useState('')
  const [listOpen, setListOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState(null)

  useEffect(() => {
    let cancelled = false
    window.elcat
      .get(cluster, '_ilm/policy?filter_path=*.version')
      .then((res) => {
        if (cancelled) return
        const names = Object.keys(res || {}).sort()
        setPolicies(names)
        setSelected(names.includes(current) ? current : names[0] || '')
      })
      .catch((e) => {
        if (!cancelled) setLoadError(errorMessage(e))
      })
    return () => {
      cancelled = true
    }
  }, [cluster, current])

  const apply = async () => {
    setSaving(true)
    setSaveError(null)
    try {
      await window.elcat.put(cluster, `${enc(target)}/_settings`, { index: { lifecycle: { name: selected } } })
      onDone({ color: 'success', text: `ILM policy of ${target} changed to ${selected}` })
    } catch (e) {
      setSaveError(errorMessage(e))
      setSaving(false)
    }
  }

  return (
    <EuiModal onClose={onClose} style={{ width: 560, maxWidth: '95vw' }}>
      <EuiModalHeader>
        <EuiModalHeaderTitle>ILM policy: {target}</EuiModalHeaderTitle>
      </EuiModalHeader>
      <EuiModalBody>
        <EuiText size="s" color="subdued">
          <p>
            Applies to all current backing indices of the data stream. Current policy: {current || '-'}.
          </p>
        </EuiText>
        <EuiSpacer size="m" />
        {loadError && (
          <EuiCallOut title="Could not load ILM policies" color="danger" iconType="warning" size="s">
            <p>{loadError}</p>
          </EuiCallOut>
        )}
        {!policies && !loadError && <EuiLoadingSpinner />}
        {policies && (
          <>
            <EuiFormRow label="New ILM policy" fullWidth>
              <EuiInputPopover
                fullWidth
                panelPaddingSize="none"
                isOpen={listOpen}
                closePopover={() => setListOpen(false)}
                input={
                  <EuiFieldText
                    fullWidth
                    readOnly
                    icon="arrowDown"
                    aria-label="Selected ILM policy"
                    placeholder="Select ILM policy"
                    value={selected}
                    style={{ cursor: 'pointer' }}
                    onClick={() => setListOpen(true)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === 'ArrowDown') {
                        e.preventDefault()
                        setListOpen(true)
                      }
                    }}
                  />
                }
              >
                <EuiSelectable
                  searchable
                  singleSelection="always"
                  aria-label="ILM policies"
                  searchProps={{ compressed: true, placeholder: 'Filter policies', autoFocus: true }}
                  height={240}
                  options={policies.map((p) => ({
                    label: p,
                    key: p,
                    checked: p === selected ? 'on' : undefined,
                    append: p === current ? <EuiBadge>current</EuiBadge> : undefined
                  }))}
                  onChange={(opts) => {
                    const on = opts.find((o) => o.checked === 'on')
                    if (on) {
                      setSelected(on.label)
                      setListOpen(false)
                    }
                  }}
                >
                  {(list, search) => (
                    <>
                      {search}
                      {list}
                    </>
                  )}
                </EuiSelectable>
              </EuiInputPopover>
            </EuiFormRow>
            <EuiSpacer size="m" />
            <EuiText size="xs" color="subdued">
              Request that will be sent
            </EuiText>
            <EuiCodeBlock language="json" fontSize="s" paddingSize="m" isCopyable>
              {`PUT ${target}/_settings\n${JSON.stringify({ index: { lifecycle: { name: selected || '<policy>' } } }, null, 2)}`}
            </EuiCodeBlock>
          </>
        )}
        {saveError && (
          <>
            <EuiSpacer size="s" />
            <EuiCallOut title="Request failed" color="danger" iconType="warning" size="s">
              <p>{saveError}</p>
            </EuiCallOut>
          </>
        )}
      </EuiModalBody>
      <EuiModalFooter>
        <EuiButton onClick={onClose} isDisabled={saving}>
          Cancel
        </EuiButton>
        <EuiButton fill onClick={apply} isLoading={saving} isDisabled={!selected}>
          Apply
        </EuiButton>
      </EuiModalFooter>
    </EuiModal>
  )
}

// Approval dialog for destructive requests; stays open and shows the error if the request fails
function ConfirmDelete({ title, children, confirmText, onConfirm, onClose }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const confirm = async () => {
    setBusy(true)
    setError(null)
    try {
      await onConfirm()
    } catch (e) {
      setError(errorMessage(e))
      setBusy(false)
    }
  }
  return (
    <EuiConfirmModal
      title={title}
      onCancel={onClose}
      onConfirm={confirm}
      cancelButtonText="Cancel"
      confirmButtonText={confirmText}
      buttonColor="danger"
      defaultFocusedButton="cancel"
      isLoading={busy}
    >
      {children}
      {error && (
        <>
          <EuiSpacer size="s" />
          <EuiCallOut title="Request failed" color="danger" iconType="warning" size="s">
            <p>{error}</p>
          </EuiCallOut>
        </>
      )}
    </EuiConfirmModal>
  )
}

function ActionButton({ label, icon, color, onClick, disabled }) {
  return (
    <EuiToolTip content={label}>
      <EuiButtonIcon aria-label={label} iconType={icon} color={color} isDisabled={disabled} onClick={onClick} />
    </EuiToolTip>
  )
}

// Renders the dialog requested through onAction({ type, name, ... })
function ActionDialog({ cluster, dialog, onClose, onDone }) {
  if (!dialog) return null
  if (dialog.type === 'slowlog') {
    return (
      <SlowLogModal
        cluster={cluster}
        target={dialog.name}
        isDataStream={dialog.isDataStream}
        onClose={onClose}
        onDone={onDone}
      />
    )
  }
  if (dialog.type === 'ilm') {
    return (
      <IlmPolicyModal
        cluster={cluster}
        target={dialog.name}
        current={dialog.current}
        onClose={onClose}
        onDone={onDone}
      />
    )
  }
  if (dialog.type === 'delete-ds') {
    return (
      <ConfirmDelete
        title={`Delete data stream ${dialog.name}?`}
        confirmText="Delete data stream"
        onClose={onClose}
        onConfirm={async () => {
          await window.elcat.delete(cluster, `${DATA_STREAMS_PATH}/${enc(dialog.name)}`)
          onDone({ color: 'success', text: `Data stream ${dialog.name} deleted` })
        }}
      >
        <p>
          DELETE {DATA_STREAMS_PATH}/{dialog.name}
        </p>
        <p>The data stream and all its backing indices with their documents will be permanently deleted.</p>
      </ConfirmDelete>
    )
  }
  if (dialog.type === 'delete-index') {
    return (
      <ConfirmDelete
        title={`Delete index ${dialog.name}?`}
        confirmText="Delete index"
        onClose={onClose}
        onConfirm={async () => {
          await window.elcat.delete(cluster, enc(dialog.name))
          onDone({ color: 'success', text: `Index ${dialog.name} deleted` })
        }}
      >
        <p>DELETE {dialog.name}</p>
        <p>The backing index and its documents will be permanently deleted.</p>
      </ConfirmDelete>
    )
  }
  return null
}

const num = (v) => (typeof v === 'number' ? v : 0)

function ilmOf(ds) {
  if (ds.ilm_policy) return ds.ilm_policy
  const withPolicy = (ds.indices || []).find((i) => i.ilm_policy)
  if (withPolicy) return withPolicy.ilm_policy
  if (ds.lifecycle && ds.lifecycle.enabled) return 'DSL'
  return ''
}

// _data_stream + _stats -> one row per data stream, indices are summed over the backing indices
function buildRows(streams, stats) {
  const indices = (stats && stats.indices) || {}
  return (streams || []).map((ds) => {
    const row = {
      name: ds.name,
      status: (ds.status || '').toLowerCase(),
      generation: ds.generation,
      template: ds.template,
      ilm: ilmOf(ds),
      backingIndices: (ds.indices || []).length,
      shards: 0,
      primaryShards: 0,
      docs: 0,
      size: 0,
      primarySize: 0,
      ds
    }
    ;(ds.indices || []).forEach((i) => {
      const s = indices[i.index_name]
      if (!s) return
      row.shards += num(s.total && s.total.shard_stats && s.total.shard_stats.total_count)
      row.primaryShards += num(s.primaries && s.primaries.shard_stats && s.primaries.shard_stats.total_count)
      row.size += num(s.total && s.total.store && s.total.store.size_in_bytes)
      row.primarySize += num(s.primaries && s.primaries.store && s.primaries.store.size_in_bytes)
      row.docs += num(s.primaries && s.primaries.docs && s.primaries.docs.count)
    })
    return row
  })
}

function Headline({ title, description }) {
  return (
    <EuiFlexItem style={{ minWidth: 130 }}>
      <EuiPanel hasShadow={false} hasBorder paddingSize="s">
        <EuiStat title={title} description={description} titleSize="xs" />
      </EuiPanel>
    </EuiFlexItem>
  )
}

function orderedSections(stats) {
  const known = SECTIONS.map(([key]) => key)
  return [
    ...SECTIONS.filter(([key]) => stats[key] != null),
    ...Object.keys(stats)
      .filter((key) => !known.includes(key))
      .map((key) => [key, humanize(key)])
  ]
}

// Pretty-printed JSON is built and highlighted only while the accordion is open:
// stringifying + highlighting a big _stats response on every expand made the UI lag.
function LazyJson({ id, value }) {
  const [open, setOpen] = useState(false)
  return (
    <EuiAccordion id={id} buttonContent="Raw JSON" onToggle={setOpen}>
      <EuiSpacer size="s" />
      {open && (
        <EuiCodeBlock language="json" fontSize="s" paddingSize="m" isCopyable overflowHeight={400}>
          {JSON.stringify(value, null, 2)}
        </EuiCodeBlock>
      )}
    </EuiAccordion>
  )
}

// icon + accent colour of every statistics section; unknown sections get the default
const SECTION_STYLE = {
  docs: { icon: 'document', color: '#6092C0' },
  store: { icon: 'storage', color: '#54B399' },
  shard_stats: { icon: 'boxesVertical', color: '#9170B8' },
  indexing: { icon: 'download', color: '#D36086' },
  search: { icon: 'magnify', color: '#6092C0' },
  get: { icon: 'inspect', color: '#AA6556' },
  bulk: { icon: 'package', color: '#B9A888' },
  merges: { icon: 'merge', color: '#CA8EAE' },
  refresh: { icon: 'refresh', color: '#54B399' },
  flush: { icon: 'save', color: '#D6BF57' },
  warmer: { icon: 'bolt', color: '#E7664C' },
  segments: { icon: 'layers', color: '#9170B8' },
  translog: { icon: 'timeline', color: '#6092C0' },
  query_cache: { icon: 'memory', color: '#D6BF57' },
  request_cache: { icon: 'memory', color: '#B9A888' },
  fielddata: { icon: 'database', color: '#AA6556' },
  recovery: { icon: 'play', color: '#54B399' },
  completion: { icon: 'check', color: '#6092C0' },
  dense_vector: { icon: 'cluster', color: '#9170B8' },
  sparse_vector: { icon: 'cluster', color: '#CA8EAE' }
}
const DEFAULT_SECTION_STYLE = { icon: 'gear', color: '#98A2B3' }

function StatValue({ value }) {
  if (value === 'yes' || value === 'no') {
    return <EuiBadge color={value === 'yes' ? 'warning' : 'hollow'}>{value}</EuiBadge>
  }
  const isZero = value === '0' || value === '0 B' || value === '0 ms'
  return (
    <span
      style={{
        fontWeight: 600,
        fontVariantNumeric: 'tabular-nums',
        opacity: isZero ? 0.45 : 1,
        whiteSpace: 'nowrap'
      }}
    >
      {value}
    </span>
  )
}

// One statistics section: coloured header with icon and counter, then label / value rows
function StatSection({ sectionKey, title, items }) {
  const { icon, color } = SECTION_STYLE[sectionKey] || DEFAULT_SECTION_STYLE
  return (
    <EuiPanel hasShadow={false} hasBorder paddingSize="none" style={{ overflow: 'hidden', height: '100%' }}>
      <div style={{ height: 3, background: color }} />
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 10,
          padding: '10px 12px',
          background: `${color}1f`
        }}
      >
        <div
          style={{
            width: 28,
            height: 28,
            borderRadius: 8,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            background: `${color}33`,
            flexShrink: 0
          }}
        >
          <EuiIcon type={icon} size="m" style={{ fill: color }} color={color} aria-hidden="true" />
        </div>
        <EuiText size="s" style={{ flexGrow: 1 }}>
          <strong>{title}</strong>
        </EuiText>
        <EuiBadge color="hollow">{items.length}</EuiBadge>
      </div>
      <div style={{ padding: '4px 0' }}>
        {items.map((item, i) => {
          const parts = String(item.title).split(' › ')
          const label = parts.pop()
          const group = parts.join(' › ')
          return (
            <div
              key={`${item.title}-${i}`}
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'baseline',
                gap: 12,
                padding: '4px 12px',
                background: i % 2 === 1 ? `${color}0d` : 'transparent'
              }}
            >
              <EuiText size="xs" color="subdued" style={{ minWidth: 0 }}>
                {group && <span style={{ opacity: 0.7 }}>{group} › </span>}
                {label}
              </EuiText>
              <EuiText size="s" style={{ textAlign: 'right' }}>
                <StatValue value={item.description} />
              </EuiText>
            </div>
          )
        })}
      </div>
    </EuiPanel>
  )
}

// Statistics sections of one `primaries` / `total` block as a grid of panels
const StatsPanels = React.memo(function StatsPanels({ stats, hideZero, columns = 3 }) {
  const panels = useMemo(
    () =>
      orderedSections(stats)
        .map(([key, title]) => ({ key, title, items: sectionItems(stats[key], hideZero) }))
        .filter((p) => p.items.length > 0),
    [stats, hideZero]
  )
  if (panels.length === 0) {
    return (
      <EuiText size="s" color="subdued">
        <p>No statistics to show{hideZero ? ' (all values are zero)' : ''}.</p>
      </EuiText>
    )
  }
  return (
    <EuiFlexGrid columns={columns} gutterSize="s">
      {panels.map((p) => (
        <EuiFlexItem key={p.key}>
          <StatSection sectionKey={p.key} title={p.title} items={p.items} />
        </EuiFlexItem>
      ))}
    </EuiFlexGrid>
  )
})

const TIME_RANGE_BODY = {
  size: 0,
  aggs: {
    maxdate: { max: { field: '@timestamp' } },
    mindate: { min: { field: '@timestamp' } }
  }
}

// Oldest / newest @timestamp of an index or data stream: GET <name>/_search with min / max aggregations
async function fetchTimeRange(cluster, name) {
  const res = await window.elcat.post(cluster, `${encodeURIComponent(name)}/_search`, TIME_RANGE_BODY)
  const aggs = (res && res.aggregations) || {}
  const pick = (a) =>
    (a && (a.value_as_string || (a.value != null ? new Date(a.value).toISOString() : null))) || null
  return { min: pick(aggs.mindate), max: pick(aggs.maxdate) }
}

function useTimeRange(cluster, name) {
  const [state, setState] = useState({ loading: true, error: null, min: null, max: null })
  useEffect(() => {
    let cancelled = false
    setState({ loading: true, error: null, min: null, max: null })
    fetchTimeRange(cluster, name)
      .then((r) => {
        if (!cancelled) setState({ loading: false, error: null, ...r })
      })
      .catch((e) => {
        if (!cancelled) setState({ loading: false, error: e.message, min: null, max: null })
      })
    return () => {
      cancelled = true
    }
  }, [cluster, name])
  return state
}

const TIME_RANGE_CONCURRENCY = 6

// sort field of a table column -> key in the loaded time range
const TIME_SORT_FIELDS = { minTimestamp: 'min', maxTimestamp: 'max' }

// @timestamp ranges of the given data streams, keyed by data stream name.
// Values of a previous load stay visible while a refresh is in flight.
function usePageTimeRanges(cluster, names, reloadKey) {
  const [ranges, setRanges] = useState({})
  const namesKey = names.join('\n')
  useEffect(() => {
    let cancelled = false
    const list = namesKey ? namesKey.split('\n') : []
    setRanges((prev) => {
      const next = {}
      list.forEach((n) => {
        next[n] = { ...(prev[n] || { min: null, max: null }), loading: true, error: null }
      })
      return { ...prev, ...next }
    })
    // a few requests at a time, so that sorting by all data streams does not flood the cluster
    let nextIdx = 0
    const worker = async () => {
      while (!cancelled && nextIdx < list.length) {
        const n = list[nextIdx++]
        try {
          const r = await fetchTimeRange(cluster, n)
          if (!cancelled) setRanges((prev) => ({ ...prev, [n]: { loading: false, error: null, ...r } }))
        } catch (e) {
          if (!cancelled) {
            setRanges((prev) => ({ ...prev, [n]: { loading: false, error: e.message, min: null, max: null } }))
          }
        }
      }
    }
    for (let i = 0; i < Math.min(TIME_RANGE_CONCURRENCY, list.length); i++) worker()
    return () => {
      cancelled = true
    }
  }, [cluster, namesKey, reloadKey])
  return ranges
}

function TimeCell({ state, value }) {
  if (!state || (state.loading && !value)) return <EuiLoadingSpinner size="s" />
  if (state.error) return <span title={state.error}>error</span>
  // compact YYYY-MM-DD in the table; the full timestamp is available as a tooltip
  const m = value && /^(\d{4})-(\d{2})-(\d{2})/.exec(value)
  const text = m ? m[0] : value || '—'
  return (
    <span style={{ whiteSpace: 'nowrap' }} title={value || undefined}>
      {text}
    </span>
  )
}

function TimeHeadline({ title, state, value }) {
  let content
  if (state.loading) content = <EuiLoadingSpinner size="m" />
  else if (state.error) content = <span title={state.error}>error</span>
  else content = value || '—'
  return (
    <EuiFlexItem style={{ minWidth: 220 }}>
      <EuiPanel hasShadow={false} hasBorder paddingSize="s">
        <EuiText size="s">
          <strong>{content}</strong>
        </EuiText>
        <EuiText size="xs" color="subdued">
          {title}
        </EuiText>
      </EuiPanel>
    </EuiFlexItem>
  )
}

// Titled block with an accent colour; used to keep data stream and backing index statistics visually apart
function Block({ icon, color, title, subtitle, tinted, children }) {
  return (
    <EuiPanel
      hasShadow={false}
      hasBorder
      paddingSize="none"
      style={{
        overflow: 'hidden',
        width: '100%',
        borderLeft: `5px solid ${color}`,
        background: tinted ? `${color}0f` : undefined
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          padding: '10px 14px',
          background: `${color}26`,
          borderBottom: `1px solid ${color}55`
        }}
      >
        <EuiIcon type={icon} size="m" style={{ fill: color }} color={color} aria-hidden="true" />
        <EuiText size="s">
          <strong>{title}</strong>
        </EuiText>
        {subtitle && (
          <EuiText size="xs" color="subdued">
            {subtitle}
          </EuiText>
        )}
      </div>
      <div style={{ padding: 14 }}>{children}</div>
    </EuiPanel>
  )
}

const DATASTREAM_BLOCK_COLOR = '#6092C0'
const INDEX_BLOCK_COLOR = '#9170B8'

const SHARD_STATE_COLORS = { STARTED: 'success', INITIALIZING: 'warning', RELOCATING: 'warning', UNASSIGNED: 'danger' }

const SHARD_COLUMNS = [
  { field: 'shard', name: 'Shard', sortable: true, dataType: 'number', width: '80px' },
  {
    field: 'prirep',
    name: 'Type',
    sortable: true,
    width: '110px',
    render: (v) => (v === 'p' ? <EuiBadge color="primary">primary</EuiBadge> : <EuiBadge color="hollow">replica</EuiBadge>)
  },
  {
    field: 'state',
    name: 'State',
    sortable: true,
    width: '140px',
    render: (v) => (v ? <EuiHealth color={SHARD_STATE_COLORS[v] || 'subdued'}>{v}</EuiHealth> : '-')
  },
  { field: 'node', name: 'Node', sortable: true, render: (v) => v || '-' },
  {
    field: 'size',
    name: 'Size',
    sortable: true,
    dataType: 'number',
    width: '120px',
    render: (v) => (v == null ? '-' : formatBytes(v))
  },
  {
    field: 'diskPercent',
    name: 'Node disk usage',
    sortable: true,
    dataType: 'number',
    width: '230px',
    render: (v, row) =>
      v == null ? (
        '-'
      ) : (
        <EuiToolTip
          content={`${row.node}: ${formatBytes(row.diskUsed)} used, ${formatBytes(row.diskAvail)} free of ${formatBytes(row.diskTotal)}`}
        >
          <EuiHealth color={v >= 95 ? 'danger' : v >= 85 ? 'warning' : 'success'}>
            {formatBytes(row.diskUsed)} / {formatBytes(row.diskTotal)} ({v}%)
          </EuiHealth>
        </EuiToolTip>
      )
  }
]

const ALLOCATION_PATH = '_cat/allocation?format=json&bytes=b&h=node,disk.used,disk.avail,disk.total,disk.percent'

const numOrNull = (v) => {
  if (v == null || v === '') return null
  const n = Number(v)
  return Number.isNaN(n) ? null : n
}

// _cat/allocation -> { <node name>: { used, avail, total, percent } }
function diskByNode(response) {
  const map = {}
  ;(Array.isArray(response) ? response : []).forEach((a) => {
    if (!a.node) return
    map[a.node] = {
      used: numOrNull(a['disk.used']),
      avail: numOrNull(a['disk.avail']),
      total: numOrNull(a['disk.total']),
      percent: numOrNull(a['disk.percent'])
    }
  })
  return map
}

const NODES_PATH = '_nodes?filter_path=nodes.*.name,nodes.*.roles'
const REROUTE_PATH = '_cluster/reroute'

// Data nodes first choice for a shard move; falls back to all nodes when no role information is available.
function moveTargets(nodes, fromNode) {
  const all = nodes.filter((n) => n.name !== fromNode)
  const data = all.filter((n) => n.roles.some((r) => r === 'data' || r.startsWith('data_')))
  return (data.length ? data : all).map((n) => n.name).sort()
}

const moveBody = (index, shard, fromNode, toNode) => ({
  commands: [{ move: { index, shard: shard.shard, from_node: fromNode, to_node: toNode } }]
})

// Shards of one backing index: GET _cat/shards/<index>
function IndexShards({ cluster, name }) {
  const [shards, setShards] = useState(null)
  const [disks, setDisks] = useState({})
  const [error, setError] = useState(null)
  const [sort, setSort] = useState({ field: 'shard', direction: 'asc' })
  const [typeFilter, setTypeFilter] = useState('all') // all | p | r
  const [reloadKey, setReloadKey] = useState(0)
  const [nodes, setNodes] = useState([])
  const [moving, setMoving] = useState(null) // the shard row to move
  const [toNode, setToNode] = useState('')
  const [applying, setApplying] = useState(false)
  const [result, setResult] = useState(null) // { color, title, text }

  useEffect(() => {
    let cancelled = false
    Promise.all([
      window.elcat.get(cluster, `_cat/shards/${enc(name)}?format=json&bytes=b&h=shard,prirep,state,node,store`),
      // disk usage is optional: the shards are still shown when it cannot be loaded
      window.elcat.get(cluster, ALLOCATION_PATH).catch(() => null)
    ])
      .then(([res, allocation]) => {
        if (cancelled) return
        setDisks(diskByNode(allocation))
        const list = (Array.isArray(res) ? res : []).map((s) => {
          const size = s.store == null || s.store === '' ? null : Number(s.store)
          return {
            id: `${s.shard}/${s.prirep}/${s.node || ''}`,
            shard: Number(s.shard),
            prirep: s.prirep,
            state: s.state,
            node: s.node,
            size: Number.isNaN(size) ? null : size
          }
        })
        setShards(list)
        setError(null)
      })
      .catch((e) => {
        if (!cancelled) setError(errorMessage(e))
      })
    return () => {
      cancelled = true
    }
  }, [cluster, name, reloadKey])

  // nodes are needed only for the target node list of a shard move
  useEffect(() => {
    if (!moving) return undefined
    let cancelled = false
    window.elcat
      .get(cluster, NODES_PATH)
      .then((res) => {
        if (cancelled) return
        setNodes(
          Object.entries((res && res.nodes) || {}).map(([id, n]) => ({ id, name: n.name || id, roles: n.roles || [] }))
        )
      })
      .catch(() => {
        if (!cancelled) setNodes([])
      })
    return () => {
      cancelled = true
    }
  }, [cluster, moving])

  const targets = moving ? moveTargets(nodes, moving.node) : []
  // keep the selection valid once the node list is loaded
  useEffect(() => {
    if (moving && !targets.includes(toNode)) setToNode(targets[0] || '')
  }, [moving, nodes]) // eslint-disable-line react-hooks/exhaustive-deps

  const moveShard = async () => {
    const body = moveBody(name, moving, moving.node, toNode)
    setApplying(true)
    try {
      await window.elcat.post(cluster, REROUTE_PATH, body)
      setResult({
        color: 'success',
        title: 'Shard move scheduled',
        text: `${name} [${moving.shard}]: ${moving.node} → ${toNode}`
      })
    } catch (e) {
      setResult({ color: 'danger', title: 'Failed to move shard', text: <EsError message={errorMessage(e)} /> })
    } finally {
      setApplying(false)
      setMoving(null)
      setReloadKey((k) => k + 1)
    }
  }

  const columns = useMemo(
    () => [
      ...SHARD_COLUMNS,
      {
        name: 'Actions',
        width: '90px',
        render: (row) =>
          row.state === 'STARTED' && row.node ? (
            <EuiButtonEmpty
              size="xs"
              iconType="merge"
              data-test-subj="moveShardButton"
              aria-label={`Move shard ${row.shard} of ${name} to another node`}
              onClick={() => {
                setMoving(row)
                setToNode('')
              }}
            >
              Move
            </EuiButtonEmpty>
          ) : null
      }
    ],
    [name]
  )

  const sorted = useMemo(() => {
    if (!shards) return []
    const dir = sort.direction === 'asc' ? 1 : -1
    const withDisk = shards.map((s) => {
      const d = disks[s.node] || {}
      return { ...s, diskUsed: d.used, diskAvail: d.avail, diskTotal: d.total, diskPercent: d.percent }
    })
    return withDisk.sort((a, b) => {
      const x = a[sort.field]
      const y = b[sort.field]
      if (typeof x === 'number' || typeof y === 'number') return ((x ?? -1) - (y ?? -1)) * dir
      return String(x ?? '').localeCompare(String(y ?? '')) * dir
    })
  }, [shards, disks, sort])

  const filtered = useMemo(
    () => (typeFilter === 'all' ? sorted : sorted.filter((s) => s.prirep === typeFilter)),
    [sorted, typeFilter]
  )
  const primaryCount = shards ? shards.filter((s) => s.prirep === 'p').length : 0
  const replicaCount = shards ? shards.length - primaryCount : 0

  if (error) {
    return (
      <EuiCallOut title={`GET _cat/shards/${name} failed`} color="danger" iconType="warning" size="s">
        <p>{error}</p>
      </EuiCallOut>
    )
  }
  if (!shards) return <EuiLoadingSpinner size="m" />
  return (
    <>
      {result && (
        <>
          <EuiCallOut
            title={result.title}
            color={result.color}
            iconType={result.color === 'success' ? 'check' : 'warning'}
            size="s"
            onDismiss={() => setResult(null)}
          >
            <p>{result.text}</p>
          </EuiCallOut>
          <EuiSpacer size="s" />
        </>
      )}
      <EuiButtonGroup
        legend={`Filter shards of ${name} by type`}
        buttonSize="compressed"
        idSelected={typeFilter}
        onChange={(id) => setTypeFilter(id)}
        options={[
          { id: 'all', label: `All (${shards.length})` },
          { id: 'p', label: `Primary (${primaryCount})` },
          { id: 'r', label: `Replica (${replicaCount})` }
        ]}
      />
      <EuiSpacer size="s" />
      <EuiBasicTable
        tableCaption={`Shards of ${name}`}
        items={filtered}
        itemId="id"
        columns={columns}
        compressed
        sorting={{ sort: { field: sort.field, direction: sort.direction } }}
        onChange={({ sort: s }) => s && setSort({ field: s.field, direction: s.direction })}
        noItemsMessage="No shards"
      />
      {moving && (
        <EuiConfirmModal
          title={`Move shard ${moving.shard} of ${name}?`}
          onCancel={() => setMoving(null)}
          onConfirm={moveShard}
          cancelButtonText="Cancel"
          confirmButtonText="Move"
          buttonColor="warning"
          isLoading={applying}
          confirmButtonDisabled={!toNode}
        >
          <EuiFormRow label="Target node" fullWidth>
            <EuiSelect
              fullWidth
              options={targets.map((n) => ({ value: n, text: n }))}
              value={toNode}
              onChange={(e) => setToNode(e.target.value)}
              hasNoInitialSelection={!toNode}
            />
          </EuiFormRow>
          <EuiSpacer size="s" />
          <p>
            <code>POST {REROUTE_PATH}</code> with:
          </p>
          <EuiCodeBlock language="json" fontSize="s" isCopyable>
            {JSON.stringify(moveBody(name, moving, moving.node, toNode), null, 2)}
          </EuiCodeBlock>
        </EuiConfirmModal>
      )}
    </>
  )
}

const SHARD_PRIMARY_COLOR = '#3B82F6'
const SHARD_REPLICA_COLOR = '#14B8A6'
const SHARD_UNASSIGNED_COLOR = '#F59E0B'
const UNASSIGNED_NODE = 'unassigned'
const SHARD_BLOCKED_COLOR = '#E7664C'

const AWARENESS_SETTINGS_PATH =
  '_cluster/settings?include_defaults=true&filter_path=*.cluster.routing.allocation.awareness'
const NODE_ATTRS_PATH = '_nodes?filter_path=nodes.*.name,nodes.*.roles,nodes.*.attributes'

const INDEX_LIMIT_KEY = 'index.routing.allocation.total_shards_per_node'
const CLUSTER_LIMIT_KEY = 'cluster.routing.allocation.total_shards_per_node'
const CLUSTER_LIMIT_PATH = `_cluster/settings?include_defaults=true&filter_path=*.${CLUSTER_LIMIT_KEY}`
const SHARDS_PER_NODE_PATH = '_cat/allocation?format=json&h=node,shards'

// -1 / missing = unlimited -> null
const parseLimit = (v) => {
  if (v == null || v === '') return null
  const n = Number(v)
  return Number.isNaN(n) || n < 0 ? null : n
}

// GET <index>/_settings/<key>?flat_settings -> number | null (explicit setting wins over defaults)
function parseIndexLimit(res) {
  const entry = res && Object.values(res)[0]
  if (!entry) return null
  const own = parseLimit(entry.settings && entry.settings[INDEX_LIMIT_KEY])
  return own != null ? own : parseLimit(entry.defaults && entry.defaults[INDEX_LIMIT_KEY])
}

// GET _cluster/settings -> number | null (transient > persistent > defaults)
function parseClusterLimit(res) {
  for (const k of ['transient', 'persistent', 'defaults']) {
    let o = res && res[k]
    for (const p of ['cluster', 'routing', 'allocation', 'total_shards_per_node']) o = o != null ? o[p] : o
    if (o != null && o !== '') return parseLimit(o)
  }
  return null
}

const toStringList = (v) =>
  (Array.isArray(v) ? v : typeof v === 'string' ? v.split(',') : []).map((x) => String(x).trim()).filter(Boolean)

// GET _cluster/settings -> { attrs: ['zone'], force: { zone: ['a', 'b'] } }
// precedence: transient > persistent > defaults (elasticsearch.yml)
function parseAwareness(res) {
  const sections = ['transient', 'persistent', 'defaults']
    .map((k) => {
      let o = res && res[k]
      for (const p of ['cluster', 'routing', 'allocation', 'awareness']) o = o && o[p]
      return o
    })
    .filter(Boolean)
  let attrs = []
  for (const s of sections) {
    const l = toStringList(s.attributes)
    if (l.length) {
      attrs = l
      break
    }
  }
  const force = {}
  attrs.forEach((attr) => {
    for (const s of sections) {
      const l = toStringList(s.force && s.force[attr] && s.force[attr].values)
      if (l.length) {
        force[attr] = l
        break
      }
    }
  })
  return { attrs, force }
}

// Shard chip: the shard number, coloured by primary / replica
function ShardChip({ shard, selected, dimmed, onClick }) {
  const isPrimary = shard.prirep === 'p'
  const color = shard.node ? (isPrimary ? SHARD_PRIMARY_COLOR : SHARD_REPLICA_COLOR) : SHARD_UNASSIGNED_COLOR
  const started = shard.state === 'STARTED'
  const title =
    `shard ${shard.shard} · ${isPrimary ? 'primary' : 'replica'} · ${shard.state}` +
    (shard.size != null ? ` · ${formatBytes(shard.size)}` : '')
  return (
    <button
      type="button"
      title={title}
      onClick={onClick}
      style={{
        position: 'relative',
        minWidth: 38,
        height: 30,
        padding: '0 8px',
        borderRadius: 6,
        cursor: 'pointer',
        font: 'inherit',
        fontSize: 13,
        fontWeight: 700,
        fontVariantNumeric: 'tabular-nums',
        color: isPrimary ? '#fff' : color,
        background: isPrimary ? color : `${color}26`,
        border: `2px ${started ? 'solid' : 'dashed'} ${color}`,
        boxShadow: selected ? `0 0 0 3px ${color}66, 0 2px 8px ${color}88` : 'none',
        transform: selected ? 'scale(1.12)' : 'none',
        opacity: dimmed ? 0.12 : 1,
        filter: dimmed ? 'grayscale(1)' : 'none',
        transition: 'opacity 0.2s, transform 0.15s, box-shadow 0.2s, filter 0.2s'
      }}
    >
      {shard.shard}
      {isPrimary && (
        <span style={{ fontSize: 8, position: 'absolute', top: 1, right: 3, opacity: 0.85 }}>P</span>
      )}
    </button>
  )
}

// Shard spread of one backing index by nodes. Click a shard number to highlight
// its primary and all replicas on the other nodes; everything else fades out.
function ShardMap({ cluster, name }) {
  const [shards, setShards] = useState(null)
  const [error, setError] = useState(null)
  const [selected, setSelected] = useState(null)
  const [view, setView] = useState('matrix') // matrix | cards
  const [aware, setAware] = useState(null) // { attrs, force, nodes } or null when awareness is not configured
  const [limits, setLimits] = useState(null) // { index, cluster, totals } - null limit = unlimited

  useEffect(() => {
    let cancelled = false
    window.elcat
      .get(cluster, `_cat/shards/${enc(name)}?format=json&bytes=b&h=shard,prirep,state,node,store`)
      .then((res) => {
        if (cancelled) return
        setShards(
          (Array.isArray(res) ? res : []).map((s, i) => {
            const size = s.store == null || s.store === '' ? null : Number(s.store)
            return {
              id: `${s.shard}/${s.prirep}/${s.node || ''}/${i}`,
              shard: Number(s.shard),
              prirep: s.prirep,
              state: s.state,
              node: s.node || null,
              size: Number.isNaN(size) ? null : size
            }
          })
        )
        setError(null)
      })
      .catch((e) => {
        if (!cancelled) setError(errorMessage(e))
      })
    return () => {
      cancelled = true
    }
  }, [cluster, name])

  // allocation awareness is optional: the shard map works without it
  useEffect(() => {
    let cancelled = false
    ;(async () => {
      try {
        const { attrs, force } = parseAwareness(await window.elcat.get(cluster, AWARENESS_SETTINGS_PATH))
        if (!attrs.length) {
          if (!cancelled) setAware(null)
          return
        }
        const res = await window.elcat.get(cluster, NODE_ATTRS_PATH)
        const all = Object.entries((res && res.nodes) || {}).map(([id, n]) => ({
          id,
          name: n.name || id,
          roles: n.roles || [],
          attributes: n.attributes || {}
        }))
        const data = all.filter((n) => n.roles.some((r) => r === 'data' || r.startsWith('data_')))
        if (!cancelled) setAware({ attrs, force, nodes: data.length ? data : all })
      } catch (e) {
        if (!cancelled) setAware(null)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [cluster])

  // total_shards_per_node limits are optional too
  useEffect(() => {
    let cancelled = false
    ;(async () => {
      const [idxRes, clRes, alloc] = await Promise.all([
        window.elcat
          .get(cluster, `${enc(name)}/_settings/${INDEX_LIMIT_KEY}?include_defaults=true&flat_settings=true`)
          .catch(() => null),
        window.elcat.get(cluster, CLUSTER_LIMIT_PATH).catch(() => null),
        window.elcat.get(cluster, SHARDS_PER_NODE_PATH).catch(() => null)
      ])
      if (cancelled) return
      const totals = {}
      ;(Array.isArray(alloc) ? alloc : []).forEach((a) => {
        const n = numOrNull(a.shards)
        if (a.node && n != null) totals[a.node] = n
      })
      setLimits({ index: parseIndexLimit(idxRes), cluster: parseClusterLimit(clRes), totals })
    })()
    return () => {
      cancelled = true
    }
  }, [cluster, name])

  const byNode = useMemo(() => {
    const map = new Map()
    ;(shards || []).forEach((s) => {
      const key = s.node || UNASSIGNED_NODE
      if (!map.has(key)) map.set(key, [])
      map.get(key).push(s)
    })
    // with awareness enabled also show data nodes that hold no shard of this index
    if (aware) aware.nodes.forEach((n) => map.has(n.name) || map.set(n.name, []))
    // same for the cluster-wide per node limit, where empty nodes may be full with other indices
    if (limits && limits.cluster != null) Object.keys(limits.totals).forEach((n) => map.has(n) || map.set(n, []))
    map.forEach((list) => list.sort((a, b) => a.shard - b.shard || (a.prirep < b.prirep ? 1 : -1)))
    return [...map.entries()].sort(([a], [b]) => {
      if (a === UNASSIGNED_NODE) return 1
      if (b === UNASSIGNED_NODE) return -1
      return a.localeCompare(b)
    })
  }, [shards, aware, limits])

  if (error) return <EsError message={error} />
  if (!shards) return <EuiLoadingSpinner size="m" />
  if (!shards.length) return <EuiText size="s" color="subdued">No shards</EuiText>

  const copies = selected == null ? [] : shards.filter((s) => s.shard === selected)
  const nodesWithCopies = new Set(copies.map((s) => s.node || UNASSIGNED_NODE))

  // Allocation awareness: nodes that cannot take another copy of the selected shard.
  // Mirrors AwarenessAllocationDecider: a value of an awareness attribute may hold at most
  // ceil(copies / number of values) copies; nodes without the attribute are rejected.
  const awareNode = (node) => (aware ? aware.nodes.find((n) => n.name === node) : null)
  const attrText = (node) => {
    const n = awareNode(node)
    if (!n) return ''
    return aware.attrs.map((a) => `${a}=${n.attributes[a] != null ? n.attributes[a] : '?'}`).join(' · ')
  }
  const blocked = new Map() // node name -> reason
  if (aware && selected != null) {
    const total = copies.length
    aware.attrs.forEach((attr) => {
      const values = new Set(aware.force[attr] || [])
      aware.nodes.forEach((n) => n.attributes[attr] != null && values.add(String(n.attributes[attr])))
      if (!values.size) return
      const max = Math.ceil(total / values.size)
      const counts = {}
      copies.forEach((s) => {
        const n = awareNode(s.node)
        const v = n && n.attributes[attr]
        if (v != null) counts[v] = (counts[v] || 0) + 1
      })
      aware.nodes.forEach((n) => {
        if (nodesWithCopies.has(n.name)) return
        const v = n.attributes[attr]
        let reason = null
        if (v == null) reason = `node has no "${attr}" attribute`
        else if ((counts[v] || 0) >= max)
          reason = `${attr}=${v} already holds ${counts[v] || 0} of ${total} cop${total === 1 ? 'y' : 'ies'} (max ${max} per ${attr})`
        if (reason) blocked.set(n.name, blocked.has(n.name) ? `${blocked.get(n.name)}; ${reason}` : reason)
      })
    })
  }
  // total_shards_per_node: nodes that are already full for this index / for the whole cluster
  const indexLimit = limits ? limits.index : null
  const clusterLimit = limits ? limits.cluster : null
  if (selected != null && limits) {
    const addBlock = (node, reason) => blocked.set(node, blocked.has(node) ? `${blocked.get(node)}; ${reason}` : reason)
    byNode.forEach(([node, list]) => {
      if (node === UNASSIGNED_NODE || nodesWithCopies.has(node)) return
      if (indexLimit != null && list.length >= indexLimit)
        addBlock(node, `${INDEX_LIMIT_KEY}=${indexLimit}: node already holds ${list.length} shard(s) of this index`)
      const t = limits.totals[node]
      if (clusterLimit != null && t != null && t >= clusterLimit)
        addBlock(node, `${CLUSTER_LIMIT_KEY}=${clusterLimit}: node already holds ${t} shard(s) in total`)
    })
  }
  const blockers = [
    aware ? `awareness (${aware.attrs.join(', ')})` : null,
    indexLimit != null ? 'index shards per node limit' : null,
    clusterLimit != null ? 'cluster shards per node limit' : null
  ].filter(Boolean)
  const isBlocked = (node) => blocked.has(node)
  const blockedNodes = [...blocked.keys()].sort()

  const legend = (color, label, filled) => (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, marginRight: 16 }}>
      <span
        style={{
          width: 14,
          height: 14,
          borderRadius: 4,
          border: `2px solid ${color}`,
          background: filled ? color : `${color}26`
        }}
      />
      {label}
    </span>
  )

  const shardNumbers = [...new Set(shards.map((s) => s.shard))].sort((a, b) => a - b)
  const nodeNames = byNode.map(([n]) => n)
  const toggleShard = (n) => setSelected((cur) => (cur === n ? null : n))

  const matrix = (
    <div style={{ overflowX: 'auto' }}>
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: `72px repeat(${nodeNames.length}, minmax(96px, 1fr))`,
          alignItems: 'center',
          rowGap: 4,
          minWidth: 72 + nodeNames.length * 96
        }}
      >
        <div />
        {byNode.map(([node, list]) => {
          const isUnassigned = node === UNASSIGNED_NODE
          const hit = nodesWithCopies.has(node)
          const blk = isBlocked(node)
          return (
            <div
              key={node}
              title={`${node}: ${list.length} shard${list.length === 1 ? '' : 's'}${
                blk ? `\n\u26d4 cannot take shard ${selected}: ${blocked.get(node)}` : ''
              }`}
              style={{
                textAlign: 'center',
                padding: '4px 6px',
                fontSize: 12,
                fontWeight: 600,
                wordBreak: 'break-all',
                color: isUnassigned ? SHARD_UNASSIGNED_COLOR : blk ? SHARD_BLOCKED_COLOR : undefined,
                borderBottom: `2px ${blk ? 'dashed' : 'solid'} ${blk ? SHARD_BLOCKED_COLOR : hit ? SHARD_PRIMARY_COLOR : '#8884'}`,
                opacity: selected != null && !hit && !blk ? 0.35 : 1,
                transition: 'opacity 0.2s, border-color 0.2s'
              }}
            >
              {blk ? '\u26d4 ' : ''}
              {node}
              <div style={{ fontSize: 10, fontWeight: 400, opacity: 0.7 }}>{list.length} shards</div>
              {attrText(node) && <div style={{ fontSize: 10, fontWeight: 400, opacity: 0.7 }}>{attrText(node)}</div>}
            </div>
          )
        })}
        {shardNumbers.map((n) => {
          const isSel = selected === n
          const dim = selected != null && !isSel
          const rowBg = isSel ? `${SHARD_PRIMARY_COLOR}1A` : 'transparent'
          return (
            <React.Fragment key={n}>
              <div
                style={{
                  padding: '3px 6px',
                  borderRadius: '8px 0 0 8px',
                  background: rowBg,
                  opacity: dim ? 0.15 : 1,
                  transition: 'opacity 0.2s, background 0.2s'
                }}
              >
                <button
                  type="button"
                  onClick={() => toggleShard(n)}
                  title={`Shard ${n}`}
                  style={{
                    width: '100%',
                    height: 28,
                    borderRadius: 14,
                    cursor: 'pointer',
                    font: 'inherit',
                    fontSize: 13,
                    fontWeight: 700,
                    fontVariantNumeric: 'tabular-nums',
                    color: isSel ? '#fff' : 'inherit',
                    background: isSel ? SHARD_PRIMARY_COLOR : '#8882',
                    border: `1px solid ${isSel ? SHARD_PRIMARY_COLOR : '#8886'}`
                  }}
                >
                  {n}
                </button>
              </div>
              {nodeNames.map((node, ci) => {
                const cell = shards.filter((s) => s.shard === n && (s.node || UNASSIGNED_NODE) === node)
                const last = ci === nodeNames.length - 1
                return (
                  <div
                    key={node}
                    style={{
                      display: 'flex',
                      justifyContent: 'center',
                      gap: 4,
                      padding: '3px 0',
                      background: rowBg,
                      borderRadius: last ? '0 8px 8px 0' : 0,
                      opacity: dim ? 0.15 : 1,
                      transition: 'opacity 0.2s, background 0.2s'
                    }}
                  >
                    {cell.length === 0 ? (
                      isSel && isBlocked(node) ? (
                        <span
                          title={`cannot take shard ${n}: ${blocked.get(node)}`}
                          style={{
                            width: 28,
                            height: 28,
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            borderRadius: '50%',
                            border: `2px dashed ${SHARD_BLOCKED_COLOR}`,
                            color: SHARD_BLOCKED_COLOR,
                            fontSize: 13,
                            fontWeight: 700
                          }}
                        >
                          ✕
                        </span>
                      ) : (
                        <span style={{ width: 28, height: 28, display: 'flex', alignItems: 'center', justifyContent: 'center', opacity: 0.25 }}>
                          ·
                        </span>
                      )
                    ) : (
                      cell.map((s) => {
                        const isPrimary = s.prirep === 'p'
                        const color = s.node ? (isPrimary ? SHARD_PRIMARY_COLOR : SHARD_REPLICA_COLOR) : SHARD_UNASSIGNED_COLOR
                        return (
                          <button
                            key={s.id}
                            type="button"
                            onClick={() => toggleShard(n)}
                            title={`shard ${s.shard} · ${isPrimary ? 'primary' : 'replica'} · ${s.state}${
                              s.size != null ? ` · ${formatBytes(s.size)}` : ''
                            }`}
                            style={{
                              width: 28,
                              height: 28,
                              borderRadius: '50%',
                              cursor: 'pointer',
                              font: 'inherit',
                              fontSize: 11,
                              fontWeight: 700,
                              color: isPrimary ? '#fff' : color,
                              background: isPrimary ? color : `${color}26`,
                              border: `2px ${s.state === 'STARTED' ? 'solid' : 'dashed'} ${color}`,
                              boxShadow: isSel ? `0 0 0 3px ${color}55, 0 2px 8px ${color}88` : 'none',
                              transition: 'box-shadow 0.2s'
                            }}
                          >
                            {isPrimary ? 'P' : 'R'}
                          </button>
                        )
                      })
                    )}
                  </div>
                )
              })}
            </React.Fragment>
          )
        })}
      </div>
    </div>
  )

  return (
    <div>
      <EuiButtonGroup
        legend="Shard info view"
        buttonSize="compressed"
        idSelected={view}
        onChange={(id) => setView(id)}
        options={[
          { id: 'matrix', label: 'Matrix', iconType: 'table' },
          { id: 'cards', label: 'Cards', iconType: 'grid' }
        ]}
      />
      <EuiSpacer size="s" />
      {limits && (
        <>
          <EuiText size="xs">
            <strong>Shards per node limits</strong>
          </EuiText>
          <EuiSpacer size="xs" />
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
            <EuiToolTip content={`${INDEX_LIMIT_KEY} (index setting)`}>
              <EuiBadge color={indexLimit != null ? 'warning' : 'hollow'}>
                index: {indexLimit != null ? indexLimit : 'unlimited'}
              </EuiBadge>
            </EuiToolTip>
            <EuiToolTip content={`${CLUSTER_LIMIT_KEY} (cluster setting)`}>
              <EuiBadge color={clusterLimit != null ? 'warning' : 'hollow'}>
                cluster: {clusterLimit != null ? clusterLimit : 'unlimited'}
              </EuiBadge>
            </EuiToolTip>
            {(indexLimit != null || clusterLimit != null) &&
              byNode
                .filter(([node]) => node !== UNASSIGNED_NODE)
                .map(([node, list]) => {
                  const total = limits.totals[node]
                  const idxFull = indexLimit != null && list.length >= indexLimit
                  const clFull = clusterLimit != null && total != null && total >= clusterLimit
                  return (
                    <EuiBadge
                      key={node}
                      color={idxFull || clFull ? 'danger' : 'hollow'}
                      title={`${node}: ${list.length} shard(s) of this index${total != null ? `, ${total} in total` : ''}`}
                    >
                      {node}: {list.length}
                      {indexLimit != null ? `/${indexLimit}` : ''} idx
                      {total != null ? ` \u00b7 ${total}${clusterLimit != null ? `/${clusterLimit}` : ''} all` : ''}
                    </EuiBadge>
                  )
                })}
          </div>
          <EuiSpacer size="s" />
        </>
      )}
      <EuiText size="xs" color="subdued">
        {legend(SHARD_PRIMARY_COLOR, 'primary', true)}
        {legend(SHARD_REPLICA_COLOR, 'replica', false)}
        {legend(SHARD_UNASSIGNED_COLOR, 'unassigned', false)}
        <span>dashed border = not STARTED</span>
        {blockers.length > 0 && (
          <span style={{ marginLeft: 16, color: SHARD_BLOCKED_COLOR }}>
            ⛔ = {blockers.join(' / ')} forbids another copy
          </span>
        )}
        <span style={{ marginLeft: 16 }}>
          {selected == null
            ? 'Click a shard number to see where its copies live.'
            : `Shard ${selected}: ${copies.length} cop${copies.length === 1 ? 'y' : 'ies'} on ${nodesWithCopies.size} node${
                nodesWithCopies.size === 1 ? '' : 's'
              }. Click it again to reset.`}
        </span>
      </EuiText>
      {selected != null && blockers.length > 0 && (
        <>
          <EuiSpacer size="xs" />
          <EuiText size="xs" style={{ color: blockedNodes.length ? SHARD_BLOCKED_COLOR : undefined }}>
            {blockedNodes.length
              ? `⛔ ${blockers.join(' / ')}: shard ${selected} cannot be placed on ${blockedNodes.join(', ')} (hover a node for the reason).`
              : `${blockers.join(' / ')}: no node is blocked for another copy of shard ${selected}.`}
          </EuiText>
        </>
      )}
      <EuiSpacer size="s" />
      {view === 'matrix' ? (
        matrix
      ) : (
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12 }}>
        {byNode.map(([node, list]) => {
          const isUnassigned = node === UNASSIGNED_NODE
          const hit = nodesWithCopies.has(node)
          const blk = isBlocked(node)
          return (
            <div
              key={node}
              title={blk ? `cannot take shard ${selected}: ${blocked.get(node)}` : undefined}
              style={{
                flex: '1 1 240px',
                maxWidth: 520,
                padding: '10px 12px',
                borderRadius: 8,
                border: `1px ${blk ? 'dashed' : 'solid'} ${blk ? SHARD_BLOCKED_COLOR : isUnassigned ? SHARD_UNASSIGNED_COLOR : '#8884'}`,
                background: blk ? `${SHARD_BLOCKED_COLOR}14` : hit ? '#8881' : 'transparent',
                transition: 'background 0.2s'
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
                <EuiIcon
                  type={blk ? 'cross' : isUnassigned ? 'warning' : 'storage'}
                  color={blk ? 'danger' : isUnassigned ? 'warning' : 'subdued'}
                />
                <strong style={{ fontSize: 13, wordBreak: 'break-all', color: blk ? SHARD_BLOCKED_COLOR : undefined }}>{node}</strong>
                {attrText(node) && (
                  <EuiText size="xs" color="subdued">
                    {attrText(node)}
                  </EuiText>
                )}
                <EuiBadge color="hollow" style={{ marginLeft: 'auto' }}>
                  {list.length}
                </EuiBadge>
              </div>
              {blk && (
                <EuiText size="xs" style={{ color: SHARD_BLOCKED_COLOR, marginBottom: 8 }}>
                  ⛔ cannot take shard {selected}: {blocked.get(node)}
                </EuiText>
              )}
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                {list.map((s) => (
                  <ShardChip
                    key={s.id}
                    shard={s}
                    selected={selected === s.shard}
                    dimmed={selected != null && selected !== s.shard}
                    onClick={() => setSelected((cur) => (cur === s.shard ? null : s.shard))}
                  />
                ))}
              </div>
            </div>
          )
        })}
      </div>
      )}
    </div>
  )
}

// Statistics of one backing index (its part of GET <datastream>/_stats)
const IndexDetails = React.memo(function IndexDetails({ cluster, name, idx, scope, hideZero }) {
  const stats = idx[scope] || {}
  const range = useTimeRange(cluster, name)
  const [showAll, setShowAll] = useState(false)
  const [showShardInfo, setShowShardInfo] = useState(false)
  const timeText = (v) => {
    if (range.loading) return '…'
    if (range.error) return 'error'
    return v || '—'
  }
  const metrics = [
    ['Documents', formatNumber(stats.docs && stats.docs.count)],
    ['Deleted', formatNumber(stats.docs && stats.docs.deleted)],
    ['Size', formatBytes(stats.store && stats.store.size_in_bytes)],
    ['Shards', formatNumber(stats.shard_stats && stats.shard_stats.total_count)],
    ['Min @timestamp', timeText(range.min)],
    ['Max @timestamp', timeText(range.max)]
  ]
  return (
    <div
      style={{
        width: '100%',
        margin: '4px 0',
        padding: '12px 16px',
        borderRadius: 8,
        border: `1px solid ${INDEX_BLOCK_COLOR}33`,
        borderLeft: `4px solid ${INDEX_BLOCK_COLOR}`,
        background: `${INDEX_BLOCK_COLOR}0f`
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '10px 28px' }}>
        {metrics.map(([label, value]) => {
          const isZero = value === '0' || value === '0 B'
          return (
            <div key={label} style={{ minWidth: 70 }}>
              <div
                style={{
                  fontSize: 11,
                  fontWeight: 500,
                  letterSpacing: 0.4,
                  textTransform: 'uppercase',
                  opacity: 0.65,
                  marginBottom: 2,
                  whiteSpace: 'nowrap'
                }}
              >
                {label}
              </div>
              <div
                style={{
                  fontSize: 15,
                  fontWeight: 600,
                  fontVariantNumeric: 'tabular-nums',
                  whiteSpace: 'nowrap',
                  opacity: isZero ? 0.45 : 1
                }}
              >
                {value}
              </div>
            </div>
          )
        })}
        <div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 4 }}>
          <EuiButtonEmpty
            size="s"
            color="primary"
            iconType="grid"
            isSelected={showShardInfo}
            onClick={() => setShowShardInfo((v) => !v)}
          >
            {showShardInfo ? 'Hide shard info' : 'Shard info'}
          </EuiButtonEmpty>
          <EuiButtonEmpty
            size="s"
            color="primary"
            iconType={showAll ? 'chevronSingleUp' : 'chevronSingleDown'}
            iconSide="right"
            onClick={() => setShowAll((v) => !v)}
          >
            {showAll ? 'Hide all statistics' : 'All statistics'}
          </EuiButtonEmpty>
        </div>
      </div>
      {showShardInfo && (
        <>
          <EuiHorizontalRule margin="m" />
          <EuiText size="xs" color="subdued">
            <strong>Shard info</strong> · shards spread by nodes
          </EuiText>
          <EuiSpacer size="s" />
          <ShardMap cluster={cluster} name={name} />
        </>
      )}
      <EuiHorizontalRule margin="m" />
      <EuiText size="xs" color="subdued">
        <strong>Shards</strong> · GET _cat/shards/{name}
      </EuiText>
      <EuiSpacer size="xs" />
      <IndexShards cluster={cluster} name={name} />
      {showAll && (
        <>
          <EuiHorizontalRule margin="m" />
          {idx.uuid && (
            <EuiText size="xs" color="subdued">
              uuid: {idx.uuid}
            </EuiText>
          )}
          <EuiSpacer size="s" />
          <StatsPanels stats={stats} hideZero={hideZero} columns={3} />
          <EuiSpacer size="s" />
          <LazyJson id={`ds-index-raw-${name}`} value={idx} />
        </>
      )}
    </div>
  )
})

// Result of GET <datastream>/_stats, loaded when the row is expanded
const DatastreamDetails = React.memo(function DatastreamDetails({ cluster, row, version, onAction }) {
  const [showStats, setShowStats] = useState(false)
  const [data, setData] = useState(null)
  const [error, setError] = useState(null)
  const [loading, setLoading] = useState(true)
  const [scope, setScope] = useState('total')
  const [hideZero, setHideZero] = useState(true)
  const [sort, setSort] = useState({ field: 'name', direction: 'desc' })
  const [expandedIdx, setExpandedIdx] = useState({})
  const [pageIndex, setPageIndex] = useState(0)
  const [pageSize, setPageSize] = useState(10)
  const range = useTimeRange(cluster.name, row.name)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      setData(await window.elcat.get(cluster.name, statsPathOf(row.name)))
      setError(null)
    } catch (e) {
      setError(e.message)
    } finally {
      setLoading(false)
    }
  }, [cluster.name, row.name])

  // version changes after an action (rollover, index deletion, ...) to reload the statistics
  useEffect(() => {
    load()
  }, [load, version])

  const dsIndices = row.ds.indices
  const backing = useMemo(() => {
    if (!data) return []
    const metaByName = new Map((dsIndices || []).map((i) => [i.index_name, i]))
    const items = Object.entries(data.indices || {}).map(([name, idx]) => {
      const st = idx[scope] || {}
      const meta = metaByName.get(name) || {}
      return {
        name,
        health: idx.health || '',
        shards: st.shard_stats && st.shard_stats.total_count,
        docs: st.docs && st.docs.count,
        size: st.store && st.store.size_in_bytes,
        ilm: meta.ilm_policy || '',
        managedBy: meta.managed_by || '',
        raw: idx
      }
    })
    const dir = sort.direction === 'asc' ? 1 : -1
    items.sort((a, b) => {
      const x = a[sort.field]
      const y = b[sort.field]
      if (typeof x === 'number' || typeof y === 'number') return ((x ?? -1) - (y ?? -1)) * dir
      return String(x ?? '').localeCompare(String(y ?? '')) * dir
    })
    return items
  }, [data, scope, sort, dsIndices])

  const pageItems = useMemo(
    () => backing.slice(pageIndex * pageSize, (pageIndex + 1) * pageSize),
    [backing, pageIndex, pageSize]
  )

  if (error) {
    return (
      <EuiCallOut title={`GET ${statsPathOf(row.name)} failed`} color="danger" iconType="warning" size="s">
        <p>{error}</p>
      </EuiCallOut>
    )
  }
  if (!data) return <EuiLoadingSpinner />

  const stats = (data._all && data._all[scope]) || {}
  const shardsInfo = data._shards || {}

  const toggleIdx = (name) =>
    setExpandedIdx((prev) => {
      const next = { ...prev }
      if (next[name]) delete next[name]
      else next[name] = true
      return next
    })

  const expandedIdxMap = {}
  pageItems.forEach((b) => {
    if (expandedIdx[b.name]) {
      expandedIdxMap[b.name] = (
        <IndexDetails cluster={cluster.name} name={b.name} idx={b.raw} scope={scope} hideZero={hideZero} />
      )
    }
  })

  // the last backing index is the write index, Elasticsearch refuses to delete it
  const writeIndex = dsIndices && dsIndices.length ? dsIndices[dsIndices.length - 1].index_name : null

  const columns = [
    {
      width: '40px',
      isExpander: true,
      name: '',
      render: (item) => (
        <EuiButtonIcon
          onClick={() => toggleIdx(item.name)}
          aria-label={expandedIdx[item.name] ? 'Collapse index' : 'Expand index'}
          iconType={expandedIdx[item.name] ? 'chevronSingleDown' : 'chevronSingleRight'}
        />
      )
    },
    { field: 'name', name: 'Backing index', sortable: true },
    {
      field: 'health',
      name: 'Health',
      sortable: true,
      render: (v) => (v ? <EuiHealth color={HEALTH_COLORS[v] || 'subdued'}>{v}</EuiHealth> : '-')
    },
    { field: 'shards', name: 'Shards', sortable: true, render: formatNumber },
    { field: 'docs', name: 'Documents', sortable: true, render: formatNumber },
    { field: 'size', name: 'Size on disk', sortable: true, render: formatBytes },
    { field: 'ilm', name: 'ILM', sortable: true, render: (v) => v || '-' },
    { field: 'managedBy', name: 'Managed by', sortable: true, render: (v) => v || '-' },
    {
      name: 'Actions',
      width: '90px',
      render: (item) => (
        <EuiFlexGroup gutterSize="none" responsive={false}>
          <EuiFlexItem grow={false}>
            <ActionButton
              label="Slow log settings"
              icon="clock"
              onClick={() => onAction({ type: 'slowlog', name: item.name, isDataStream: false })}
            />
          </EuiFlexItem>
          <EuiFlexItem grow={false}>
            <ActionButton
              label={item.name === writeIndex ? 'Write index cannot be deleted (rollover first)' : 'Delete index'}
              icon="trash"
              color="danger"
              disabled={item.name === writeIndex}
              onClick={() => onAction({ type: 'delete-index', name: item.name })}
            />
          </EuiFlexItem>
        </EuiFlexGroup>
      )
    }
  ]

  return (
    <div style={{ width: '100%' }}>
      <EuiFlexGroup gutterSize="m" alignItems="center" wrap responsive={false}>
        <EuiFlexItem grow={false}>
          <EuiSwitch
            label="Primaries only"
            checked={scope === 'primaries'}
            onChange={(e) => setScope(e.target.checked ? 'primaries' : 'total')}
          />
        </EuiFlexItem>
        <EuiFlexItem grow={false}>
          <EuiSwitch label="Hide zero values" checked={hideZero} onChange={(e) => setHideZero(e.target.checked)} />
        </EuiFlexItem>
        <EuiFlexItem grow={false}>
          <EuiButton
            size="s"
            iconType={showStats ? 'eye' : 'database'}
            onClick={() => setShowStats((v) => !v)}
          >
            {showStats ? 'Hide data stream statistics' : 'Show data stream statistics'}
          </EuiButton>
        </EuiFlexItem>
        <EuiFlexItem grow={false}>
          <EuiButton size="s" iconType="refresh" onClick={load} isLoading={loading}>
            Reload
          </EuiButton>
        </EuiFlexItem>
        <EuiFlexItem grow={false}>
          <EuiText size="xs" color="subdued">
            GET {statsPathOf(row.name)} · shards {shardsInfo.successful}/{shardsInfo.total} successful
            {shardsInfo.failed ? `, ${shardsInfo.failed} failed` : ''}
          </EuiText>
        </EuiFlexItem>
      </EuiFlexGroup>
      <EuiSpacer size="s" />
      {showStats && (
        <>
      <Block
        icon="database"
        color={DATASTREAM_BLOCK_COLOR}
        title="Data stream statistics"
        subtitle={`${row.name} · totals over all backing indices`}
        tinted
      >
        <EuiFlexGroup gutterSize="s" wrap responsive={false}>
          <Headline title={formatNumber(stats.docs && stats.docs.count)} description="Documents" />
          <Headline title={formatNumber(stats.docs && stats.docs.deleted)} description="Deleted" />
          <Headline title={formatBytes(stats.store && stats.store.size_in_bytes)} description="Size on disk" />
          <Headline title={formatNumber(stats.shard_stats && stats.shard_stats.total_count)} description="Shards" />
          <Headline title={formatNumber(backing.length)} description="Backing indices" />
          <TimeHeadline title="Min @timestamp" state={range} value={range.min} />
          <TimeHeadline title="Max @timestamp" state={range} value={range.max} />
        </EuiFlexGroup>
        <EuiSpacer size="m" />
        <StatsPanels stats={stats} hideZero={hideZero} columns={3} />
        <EuiSpacer size="m" />
        <LazyJson id={`ds-raw-${row.name}`} value={data} />
      </Block>
      <EuiSpacer size="l" />
        </>
      )}
      <EuiBasicTable
        tableCaption={`Backing indices of ${row.name}`}
        items={pageItems}
        itemId="name"
        columns={columns}
        itemIdToExpandedRowMap={expandedIdxMap}
        rowHeader="name"
        sorting={{ sort }}
        onChange={({ sort: s, page }) => {
          if (s) setSort(s)
          if (page) {
            setPageIndex(page.index)
            setPageSize(page.size)
          }
        }}
        pagination={{
          pageIndex,
          pageSize,
          totalItemCount: backing.length,
          pageSizeOptions: [10, 25, 50, 100]
        }}
      />
    </div>
  )
})

export default function Datastreams({ cluster }) {
  const [rows, setRows] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [autoRefresh, setAutoRefresh] = useState(false)
  const [query, setQuery] = useState('')
  const [expanded, setExpanded] = useState({})
  const [sort, setSort] = useState({ field: 'name', direction: 'asc' })
  const [pageIndex, setPageIndex] = useState(0)
  const [pageSize, setPageSize] = useState(25)
  const [dialog, setDialog] = useState(null)
  const [notice, setNotice] = useState(null)
  const [version, setVersion] = useState(0)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const [streams, stats] = await Promise.all([
        window.elcat.get(cluster.name, DATA_STREAMS_PATH),
        window.elcat.get(cluster.name, STATS_PATH).catch(() => null)
      ])
      setRows(buildRows(streams && streams.data_streams, stats))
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

  const afterAction = useCallback(
    (result) => {
      setDialog(null)
      setNotice(result)
      setVersion((v) => v + 1)
      load()
    },
    [load]
  )

  const rollover = useCallback(
    async (name) => {
      setNotice(null)
      try {
        const res = await window.elcat.post(cluster.name, `${enc(name)}/_rollover`)
        const text = res && res.rolled_over
          ? `Data stream ${name} rolled over: ${res.old_index} → ${res.new_index}`
          : `Data stream ${name} was not rolled over`
        afterAction({ color: res && res.rolled_over ? 'success' : 'warning', text })
      } catch (e) {
        setNotice({ color: 'danger', text: `Rollover of ${name} failed: ${errorMessage(e)}` })
      }
    },
    [cluster.name, afterAction]
  )

  const onAction = useCallback(
    (action) => {
      if (action.type === 'rollover') rollover(action.name)
      else setDialog(action)
    },
    [rollover]
  )

  useEffect(() => {
    if (!autoRefresh) return undefined
    const timer = setInterval(load, REFRESH_INTERVAL_MS)
    return () => clearInterval(timer)
  }, [autoRefresh, load])

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    return q ? rows.filter((r) => r.name.toLowerCase().includes(q) || r.ilm.toLowerCase().includes(q)) : rows
  }, [rows, query])

  // @timestamp columns are sorted by values loaded per data stream, so sorting by them loads every data stream
  const timeSortKey = TIME_SORT_FIELDS[sort.field]

  const sortedByField = useMemo(() => {
    if (timeSortKey) return filtered
    const dir = sort.direction === 'asc' ? 1 : -1
    return [...filtered].sort((a, b) => {
      const x = a[sort.field]
      const y = b[sort.field]
      if (typeof x === 'number' && typeof y === 'number') return (x - y) * dir
      return String(x ?? '').localeCompare(String(y ?? '')) * dir
    })
  }, [filtered, sort, timeSortKey])

  const rangeNames = useMemo(
    () =>
      (timeSortKey ? sortedByField : sortedByField.slice(pageIndex * pageSize, (pageIndex + 1) * pageSize)).map(
        (r) => r.name
      ),
    [timeSortKey, sortedByField, pageIndex, pageSize]
  )
  const timeRanges = usePageTimeRanges(cluster.name, rangeNames, rows)

  const visible = useMemo(() => {
    if (!timeSortKey) return sortedByField
    const dir = sort.direction === 'asc' ? 1 : -1
    const valueOf = (r) => (timeRanges[r.name] && timeRanges[r.name][timeSortKey]) || null
    return [...sortedByField].sort((a, b) => {
      const x = valueOf(a)
      const y = valueOf(b)
      // data streams without a value always go last
      if (x === null || y === null) return x === y ? 0 : x === null ? 1 : -1
      return (x < y ? -1 : x > y ? 1 : 0) * dir
    })
  }, [sortedByField, timeSortKey, timeRanges, sort.direction])

  const pageItems = visible.slice(pageIndex * pageSize, (pageIndex + 1) * pageSize)

  const toggle = (name) =>
    setExpanded((prev) => {
      const next = { ...prev }
      if (next[name]) delete next[name]
      else next[name] = true
      return next
    })

  const expandedMap = {}
  Object.keys(expanded).forEach((name) => {
    const row = rows.find((r) => r.name === name)
    if (row) {
      expandedMap[name] = (
        <DatastreamDetails cluster={cluster} row={row} version={version} onAction={onAction} />
      )
    }
  })

  const columns = [
    {
      width: '40px',
      isExpander: true,
      name: '',
      render: (row) => (
        <EuiButtonIcon
          onClick={() => toggle(row.name)}
          aria-label={expanded[row.name] ? 'Collapse' : 'Expand'}
          iconType={expanded[row.name] ? 'chevronSingleDown' : 'chevronSingleRight'}
        />
      )
    },
    { field: 'name', name: 'Data stream', sortable: true, truncateText: false },
    {
      field: 'status',
      name: 'Status',
      sortable: true,
      render: (v) => (v ? <EuiHealth color={HEALTH_COLORS[v] || 'subdued'}>{v}</EuiHealth> : '-')
    },
    { field: 'backingIndices', name: 'Indices', sortable: true, dataType: 'number', render: formatNumber },
    {
      field: 'shards',
      name: 'Shards',
      sortable: true,
      dataType: 'number',
      render: (v, row) => (
        <span title={`${formatNumber(row.primaryShards)} primaries`}>{formatNumber(v)}</span>
      )
    },
    { field: 'docs', name: 'Documents', sortable: true, dataType: 'number', render: formatNumber },
    { field: 'size', name: 'Size on disk', sortable: true, dataType: 'number', render: formatBytes },
    {
      field: 'ilm',
      name: 'ILM',
      sortable: true,
      render: (v) => (v ? <EuiBadge color="hollow">{v}</EuiBadge> : '-')
    },
    {
      field: 'minTimestamp',
      name: 'Min @timestamp',
      sortable: true,
      render: (_, row) => <TimeCell state={timeRanges[row.name]} value={timeRanges[row.name] && timeRanges[row.name].min} />
    },
    {
      field: 'maxTimestamp',
      name: 'Max @timestamp',
      sortable: true,
      render: (_, row) => <TimeCell state={timeRanges[row.name]} value={timeRanges[row.name] && timeRanges[row.name].max} />
    },
    {
      name: 'Actions',
      width: '170px',
      render: (row) => (
        <EuiFlexGroup gutterSize="none" responsive={false}>
          <EuiFlexItem grow={false}>
            <ActionButton
              label="Rollover data stream"
              icon="refresh"
              onClick={() => onAction({ type: 'rollover', name: row.name })}
            />
          </EuiFlexItem>
          <EuiFlexItem grow={false}>
            <ActionButton
              label="Slow log settings"
              icon="clock"
              onClick={() => onAction({ type: 'slowlog', name: row.name, isDataStream: true })}
            />
          </EuiFlexItem>
          <EuiFlexItem grow={false}>
            <ActionButton
              label="Change ILM policy"
              icon="indexSettings"
              onClick={() => onAction({ type: 'ilm', name: row.name, current: row.ilm === 'DSL' ? '' : row.ilm })}
            />
          </EuiFlexItem>
          <EuiFlexItem grow={false}>
            <ActionButton
              label="Delete data stream"
              icon="trash"
              color="danger"
              onClick={() => onAction({ type: 'delete-ds', name: row.name })}
            />
          </EuiFlexItem>
        </EuiFlexGroup>
      )
    }
  ]

  return (
    <>
      <EuiPageTemplate.Header
        pageTitle="Datastream"
        description={`GET ${DATA_STREAMS_PATH} + ${STATS_PATH.split('&')[0]} · expand a row for GET <datastream>/_stats · ${cluster.name} (${cluster.address})`}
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
        {notice && (
          <>
            <EuiCallOut title={notice.text} color={notice.color} size="s" onDismiss={() => setNotice(null)} />
            <EuiSpacer />
          </>
        )}
        <EuiFlexGroup gutterSize="l" alignItems="center" wrap responsive={false}>
          <EuiFlexItem>
            <EuiFieldSearch
              fullWidth
              incremental
              placeholder="Search data streams or ILM policy…"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value)
                setPageIndex(0)
              }}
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
        <EuiSpacer />
        <EuiBasicTable
          tableCaption="Data streams"
          items={pageItems}
          itemId="name"
          columns={columns}
          itemIdToExpandedRowMap={expandedMap}
          loading={loading && rows.length === 0}
          noItemsMessage={loading ? 'Loading…' : 'No data streams'}
          sorting={{ sort }}
          onChange={({ sort: s, page }) => {
            if (s) setSort(s)
            if (page) {
              setPageIndex(page.index)
              setPageSize(page.size)
            }
          }}
          pagination={{
            pageIndex,
            pageSize,
            totalItemCount: visible.length,
            pageSizeOptions: [10, 25, 50, 100]
          }}
        />
      </EuiPageTemplate.Section>
      <ActionDialog cluster={cluster.name} dialog={dialog} onClose={() => setDialog(null)} onDone={afterAction} />
    </>
  )
}
