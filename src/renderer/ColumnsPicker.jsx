import React, { useCallback, useMemo, useState } from 'react'
import {
  EuiBadge,
  EuiButton,
  EuiButtonEmpty,
  EuiButtonIcon,
  EuiCheckbox,
  EuiFieldSearch,
  EuiFlexGroup,
  EuiFlexItem,
  EuiPopover,
  EuiSpacer,
  EuiToolTip,
  useEuiTheme
} from '@elastic/eui'

const loadHidden = (storageKey) => {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey))
    return Array.isArray(saved) ? saved : []
  } catch (e) {
    return []
  }
}

// A column can carry `pickerLabel` when its `name` is not plain text (e.g. a resizable header).
const labelOf = (c) => c.pickerLabel || (typeof c.name === 'string' ? c.name : '')

// Columns without a field or a label (e.g. row expanders) and the `locked` ones are always shown.
const isToggleable = (c, locked) => Boolean(c.field) && Boolean(labelOf(c)) && !locked.includes(c.field)

const stripPickerLabel = ({ pickerLabel, ...column }) => column

export function ColumnsButton({ storageKey, columns, hidden, onChange, locked = [] }) {
  const [open, setOpen] = useState(false)
  const toggleable = columns.filter((c) => isToggleable(c, locked))
  const shown = toggleable.length - toggleable.filter((c) => hidden.includes(c.field)).length
  return (
    <EuiPopover
      isOpen={open}
      closePopover={() => setOpen(false)}
      anchorPosition="downRight"
      button={
        <EuiButton iconType="controls" iconSide="left" onClick={() => setOpen((o) => !o)}>
          Columns ({shown}/{toggleable.length})
        </EuiButton>
      }
    >
      <div style={{ minWidth: 240, maxHeight: 420, overflowY: 'auto' }}>
        <EuiFlexGroup gutterSize="s" responsive={false}>
          <EuiFlexItem grow={false}>
            <EuiButtonEmpty size="xs" onClick={() => onChange([])}>
              Show all
            </EuiButtonEmpty>
          </EuiFlexItem>
          <EuiFlexItem grow={false}>
            <EuiButtonEmpty size="xs" onClick={() => onChange(toggleable.map((c) => c.field))}>
              Hide all
            </EuiButtonEmpty>
          </EuiFlexItem>
        </EuiFlexGroup>
        <EuiSpacer size="xs" />
        {toggleable.map((c) => (
          <div key={c.field} style={{ padding: '3px 0' }}>
            <EuiCheckbox
              id={`${storageKey}-column-${c.field}`}
              label={labelOf(c)}
              checked={!hidden.includes(c.field)}
              onChange={(e) =>
                onChange(e.target.checked ? hidden.filter((f) => f !== c.field) : [...hidden, c.field])
              }
            />
          </div>
        ))}
      </div>
    </EuiPopover>
  )
}

const isPlain = (v) => v != null && v !== '' && typeof v !== 'object'

// Cell content with Kibana like "filter for value" / "filter out value" buttons shown on hover or focus.
function FilterCell({ content, field, label, value, onFilter }) {
  const [active, setActive] = useState(false)
  const { euiTheme } = useEuiTheme()
  const blur = (e) => {
    if (!e.currentTarget.contains(e.relatedTarget)) setActive(false)
  }
  return (
    <div
      style={{ position: 'relative' }}
      onMouseEnter={() => setActive(true)}
      onMouseLeave={() => setActive(false)}
      onFocus={() => setActive(true)}
      onBlur={blur}
    >
      {content}
      {active && (
        // overlay: the buttons must not take space from the value, otherwise the text moves on hover
        <div
          style={{
            position: 'absolute',
            top: '50%',
            right: 0,
            transform: 'translateY(-50%)',
            display: 'inline-flex',
            background: euiTheme.colors.emptyShade,
            borderRadius: 4,
            boxShadow: `0 0 4px 2px ${euiTheme.colors.emptyShade}`
          }}
        >
          <EuiToolTip content="Filter for value">
            <EuiButtonIcon
              iconType="plusCircle"
              size="xs"
              aria-label={`Filter for ${label}: ${value}`}
              onClick={() => onFilter({ field, label, value: String(value), negate: false })}
            />
          </EuiToolTip>
          <EuiToolTip content="Filter out value">
            <EuiButtonIcon
              iconType="minusCircle"
              size="xs"
              color="danger"
              aria-label={`Filter out ${label}: ${value}`}
              onClick={() => onFilter({ field, label, value: String(value), negate: true })}
            />
          </EuiToolTip>
        </div>
      )}
    </div>
  )
}

const sameFilter = (a, b) => a.field === b.field && a.value === b.value

// Comma separated terms; a row is dropped when any of its (visible column) values contains any term.
const parseTerms = (text) =>
  text
    .split(',')
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean)

const matchesAny = (row, fields, terms) =>
  fields.some((f) => {
    const v = row[f]
    if (v == null) return false
    const text = (typeof v === 'object' && !Array.isArray(v) ? '' : String(v)).toLowerCase()
    return terms.some((t) => text.includes(t))
  })

// Returns the columns to render, `tools` (put it into the table `search.toolsRight`: the exclude field and the
// columns button) and `applyExclude(items)` to filter the table items. The column selection is stored in
// localStorage under `storageKey`.
export function useColumnsPicker(storageKey, columns, locked = []) {
  const [hidden, setHidden] = useState(() => loadHidden(storageKey))
  const change = (next) => {
    localStorage.setItem(storageKey, JSON.stringify(next))
    setHidden(next)
  }
  const [exclude, setExclude] = useState('')
  const [filters, setFilters] = useState([])
  const addFilter = useCallback(
    (f) => setFilters((list) => [...list.filter((x) => !sameFilter(x, f)), f]),
    []
  )
  const visibleColumns = useMemo(
    () =>
      columns
        .filter((c) => !isToggleable(c, locked) || !hidden.includes(c.field))
        .map((c) => {
          const column = stripPickerLabel(c)
          if (!c.field || column.isExpander || column.actions) return column
          const label = labelOf(c) || c.field
          const render = c.render || ((v) => (isPlain(v) ? String(v) : ''))
          return {
            ...column,
            render: (v, item) => {
              const content = render(v, item)
              return isPlain(v) ? (
                <FilterCell content={content} field={c.field} label={label} value={v} onFilter={addFilter} />
              ) : (
                content
              )
            }
          }
        }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [columns, hidden, addFilter]
  )
  const terms = parseTerms(exclude)
  const applyExclude = (items) => {
    let result = items
    filters.forEach((f) => {
      result = result.filter((row) => (String(row[f.field]) === f.value) !== f.negate)
    })
    if (!terms.length) return result
    const fields = visibleColumns.map((c) => c.field).filter(Boolean)
    return result.filter((row) => !matchesAny(row, fields, terms))
  }
  const tools = (
    <EuiFlexGroup gutterSize="s" alignItems="center" wrap responsive={false}>
      {filters.map((f) => (
        <EuiFlexItem grow={false} key={`${f.field}\u0000${f.value}`}>
          <EuiBadge
            color={f.negate ? 'danger' : 'primary'}
            iconType="cross"
            iconSide="right"
            iconOnClick={() => setFilters((list) => list.filter((x) => !sameFilter(x, f)))}
            iconOnClickAriaLabel={`Remove filter ${f.label}: ${f.value}`}
            onClick={() =>
              setFilters((list) => list.map((x) => (sameFilter(x, f) ? { ...x, negate: !x.negate } : x)))
            }
            onClickAriaLabel="Click to switch between include and exclude"
            title="Click to switch between include and exclude"
          >
            {f.negate ? 'NOT ' : ''}
            {f.label}: {f.value}
          </EuiBadge>
        </EuiFlexItem>
      ))}
      {filters.length > 1 && (
        <EuiFlexItem grow={false}>
          <EuiButtonEmpty size="xs" onClick={() => setFilters([])}>
            Clear filters
          </EuiButtonEmpty>
        </EuiFlexItem>
      )}
      <EuiFlexItem grow={false}>
        <EuiFieldSearch
          style={{ width: 220 }}
          placeholder="Exclude: foo, bar…"
          aria-label="Exclude rows containing these terms (comma separated)"
          value={exclude}
          onChange={(e) => setExclude(e.target.value)}
          isClearable
          incremental
        />
      </EuiFlexItem>
      <EuiFlexItem grow={false}>
        <ColumnsButton storageKey={storageKey} columns={columns} hidden={hidden} onChange={change} locked={locked} />
      </EuiFlexItem>
    </EuiFlexGroup>
  )
  return { visibleColumns, tools, applyExclude }
}
