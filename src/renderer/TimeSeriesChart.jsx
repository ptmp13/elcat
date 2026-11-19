import React, { useEffect, useId, useRef, useState } from 'react'
import { EuiFlexGroup, EuiFlexItem, EuiPanel, EuiSpacer, EuiText, EuiTitle, useEuiTheme } from '@elastic/eui'
import { css, keyframes } from '@emotion/css'

const HEIGHT = 190
const MARGIN = { top: 12, right: 16, bottom: 24, left: 70 }
const TICKS = 4

const ripple = keyframes`
  0% { r: 4; opacity: 0.6; }
  100% { r: 13; opacity: 0; }
`

const rippleClass = css`
  animation: ${ripple} 1.8s ease-out infinite;
  @media (prefers-reduced-motion: reduce) {
    animation: none;
    opacity: 0;
  }
`

const fadeIn = keyframes`
  from { opacity: 0; }
  to { opacity: 1; }
`

const areaClass = css`
  animation: ${fadeIn} 0.8s ease both;
`

const formatTime = (t) =>
  t == null ? '' : new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })

// Monotone cubic interpolation (no overshoot): returns the "C" commands for the points after the first one
function monotonePath(points) {
  const n = points.length
  if (n === 0) return ''
  if (n === 1) return `M${points[0][0].toFixed(1)},${points[0][1].toFixed(1)}`
  const dx = []
  const slope = []
  for (let i = 0; i < n - 1; i += 1) {
    dx.push(points[i + 1][0] - points[i][0])
    slope.push((points[i + 1][1] - points[i][1]) / (dx[i] || 1))
  }
  const tangent = [slope[0]]
  for (let i = 1; i < n - 1; i += 1) {
    tangent.push(slope[i - 1] * slope[i] <= 0 ? 0 : (slope[i - 1] + slope[i]) / 2)
  }
  tangent.push(slope[n - 2])
  for (let i = 0; i < n - 1; i += 1) {
    if (slope[i] === 0) {
      tangent[i] = 0
      tangent[i + 1] = 0
      continue
    }
    const a = tangent[i] / slope[i]
    const b = tangent[i + 1] / slope[i]
    const s = a * a + b * b
    if (s > 9) {
      const t = 3 / Math.sqrt(s)
      tangent[i] = t * a * slope[i]
      tangent[i + 1] = t * b * slope[i]
    }
  }
  let d = `M${points[0][0].toFixed(1)},${points[0][1].toFixed(1)}`
  for (let i = 0; i < n - 1; i += 1) {
    const [x0, y0] = points[i]
    const [x1, y1] = points[i + 1]
    const k = dx[i] / 3
    d += ` C${(x0 + k).toFixed(1)},${(y0 + k * tangent[i]).toFixed(1)} ${(x1 - k).toFixed(1)},${(y1 - k * tangent[i + 1]).toFixed(1)} ${x1.toFixed(1)},${y1.toFixed(1)}`
  }
  return d
}

// Splits the values into runs without gaps (null = no data)
function segments(values, x, y) {
  const runs = []
  let run = []
  values.forEach((v, i) => {
    if (v == null) {
      if (run.length) runs.push(run)
      run = []
      return
    }
    run.push([x(i), y(v), i])
  })
  if (run.length) runs.push(run)
  return runs
}

function useWidth() {
  const ref = useRef(null)
  const [width, setWidth] = useState(0)
  useEffect(() => {
    const el = ref.current
    if (!el) return undefined
    setWidth(el.clientWidth)
    const observer = new ResizeObserver(() => setWidth(el.clientWidth))
    observer.observe(el)
    return () => observer.disconnect()
  }, [])
  return [ref, width]
}

// Responsive line chart: smooth curves, gradient area, grid with value labels, time axis and a hover tooltip.
// `series` = [{ label, color, values: [number|null] }], `times` = timestamp per sample (optional)
export default function TimeSeriesChart({ title, series, times = [], max, format, emptyText }) {
  const { euiTheme } = useEuiTheme()
  const uid = useId().replace(/:/g, '')
  const [ref, width] = useWidth()
  const [hover, setHover] = useState(null)

  const count = Math.max(0, ...series.map((s) => s.values.length))
  const innerW = Math.max(1, width - MARGIN.left - MARGIN.right)
  const innerH = HEIGHT - MARGIN.top - MARGIN.bottom
  const x = (i) => MARGIN.left + (count > 1 ? (i / (count - 1)) * innerW : 0)
  const y = (v) => MARGIN.top + innerH - (Math.min(v, max) / max) * innerH
  const baseline = MARGIN.top + innerH
  const grid = Array.from({ length: TICKS + 1 }, (_, i) => (max / TICKS) * i)
  const subdued = euiTheme.colors.subduedText
  const gridColor = euiTheme.colors.lightShade

  const stats = series.map((s) => {
    const valid = s.values.filter((v) => v != null)
    const last = s.values.length ? s.values[s.values.length - 1] : null
    return {
      last,
      peak: valid.length ? Math.max(...valid) : null,
      avg: valid.length ? valid.reduce((a, b) => a + b, 0) / valid.length : null
    }
  })

  const onMove = (e) => {
    const rect = e.currentTarget.getBoundingClientRect()
    const px = e.clientX - rect.left
    if (count < 1) return
    const index =
      count > 1 ? Math.min(count - 1, Math.max(0, Math.round(((px - MARGIN.left) / innerW) * (count - 1)))) : 0
    setHover(index)
  }

  const hoverTime = hover != null ? times[hover] : null
  const tooltipOnRight = hover != null && x(hover) < width * 0.6

  const timeLabels =
    count > 1 && times.length
      ? [0, Math.floor((count - 1) / 2), count - 1]
          .filter((v, i, a) => a.indexOf(v) === i)
          .map((i) => ({ i, text: formatTime(times[i]) }))
      : []

  return (
    <EuiPanel hasShadow={false} hasBorder>
      <EuiFlexGroup alignItems="center" gutterSize="m" responsive={false} wrap>
        <EuiFlexItem>
          <EuiTitle size="xxs">
            <h4>{title}</h4>
          </EuiTitle>
        </EuiFlexItem>
        <EuiFlexItem grow={false}>
          <EuiText size="xs">
            {series.map((s, i) => (
              <span key={s.label} style={{ marginLeft: 12 }}>
                <span
                  style={{
                    display: 'inline-block',
                    width: 8,
                    height: 8,
                    borderRadius: 4,
                    background: s.color,
                    marginRight: 6
                  }}
                />
                <strong>{format(stats[i].last)}</strong>
                <span style={{ color: subdued }}>
                  {' '}
                  now · avg {format(stats[i].avg)} · peak {format(stats[i].peak)}
                </span>
              </span>
            ))}
          </EuiText>
        </EuiFlexItem>
      </EuiFlexGroup>
      <EuiSpacer size="s" />
      <div ref={ref} style={{ position: 'relative', width: '100%', height: count < 2 ? undefined : HEIGHT }}>
        {count < 2 ? (
          <EuiText size="s" color="subdued">
            {emptyText}
          </EuiText>
        ) : (
          width > 0 && (
            <>
              <svg
                width={width}
                height={HEIGHT}
                role="img"
                style={{ display: 'block', overflow: 'visible' }}
                onMouseMove={onMove}
                onMouseLeave={() => setHover(null)}
              >
                <title>{title}</title>
                <defs>
                  {series.map((s) => (
                    <linearGradient key={s.label} id={`${uid}-${s.label}`} x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor={s.color} stopOpacity="0.45" />
                      <stop offset="100%" stopColor={s.color} stopOpacity="0.02" />
                    </linearGradient>
                  ))}
                </defs>
                {grid.map((v, i) => (
                  <g key={i}>
                    <line
                      x1={MARGIN.left}
                      x2={width - MARGIN.right}
                      y1={y(v)}
                      y2={y(v)}
                      stroke={gridColor}
                      strokeDasharray={i === 0 ? undefined : '3 4'}
                    />
                    <text x={MARGIN.left - 8} y={y(v) + 3.5} textAnchor="end" fontSize="10.5" fill={subdued}>
                      {format(v)}
                    </text>
                  </g>
                ))}
                {timeLabels.map(({ i, text }, k) => (
                  <text
                    key={i}
                    x={x(i)}
                    y={HEIGHT - 6}
                    textAnchor={k === 0 ? 'start' : i === count - 1 ? 'end' : 'middle'}
                    fontSize="10.5"
                    fill={subdued}
                  >
                    {text}
                  </text>
                ))}
                {series.map((s) => {
                  const runs = segments(s.values, x, y)
                  return (
                    <g key={s.label}>
                      {runs.map((run, r) => {
                        const line = monotonePath(run)
                        const area =
                          run.length > 1
                            ? `${line} L${run[run.length - 1][0].toFixed(1)},${baseline} L${run[0][0].toFixed(1)},${baseline} Z`
                            : ''
                        return (
                          <g key={r}>
                            {area && <path className={areaClass} d={area} fill={`url(#${uid}-${s.label})`} />}
                            <path
                              d={line}
                              fill="none"
                              stroke={s.color}
                              strokeWidth="2.25"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                            />
                          </g>
                        )
                      })}
                      {s.values[count - 1] != null && (
                        <g>
                          <circle className={rippleClass} cx={x(count - 1)} cy={y(s.values[count - 1])} r="4" fill={s.color} />
                          <circle
                            cx={x(count - 1)}
                            cy={y(s.values[count - 1])}
                            r="4"
                            fill={s.color}
                            stroke={euiTheme.colors.emptyShade}
                            strokeWidth="2"
                          />
                        </g>
                      )}
                    </g>
                  )
                })}
                {hover != null && (
                  <g pointerEvents="none">
                    <line x1={x(hover)} x2={x(hover)} y1={MARGIN.top} y2={baseline} stroke={subdued} strokeDasharray="3 3" />
                    {series.map(
                      (s) =>
                        s.values[hover] != null && (
                          <circle
                            key={s.label}
                            cx={x(hover)}
                            cy={y(s.values[hover])}
                            r="5"
                            fill={euiTheme.colors.emptyShade}
                            stroke={s.color}
                            strokeWidth="2.5"
                          />
                        )
                    )}
                  </g>
                )}
                <rect
                  x={MARGIN.left}
                  y={MARGIN.top}
                  width={innerW}
                  height={innerH}
                  fill="transparent"
                  onMouseMove={onMove}
                />
              </svg>
              {hover != null && (
                <div
                  style={{
                    position: 'absolute',
                    top: MARGIN.top,
                    left: tooltipOnRight ? x(hover) + 12 : undefined,
                    right: tooltipOnRight ? undefined : width - x(hover) + 12,
                    pointerEvents: 'none',
                    background: euiTheme.colors.emptyShade,
                    border: `1px solid ${euiTheme.colors.lightShade}`,
                    borderRadius: 6,
                    boxShadow: '0 2px 8px rgba(0,0,0,0.18)',
                    padding: '6px 10px',
                    whiteSpace: 'nowrap',
                    zIndex: 1
                  }}
                >
                  <EuiText size="xs">
                    {hoverTime != null && <div style={{ color: subdued }}>{formatTime(hoverTime)}</div>}
                    {series.map((s) => (
                      <div key={s.label}>
                        <span
                          style={{
                            display: 'inline-block',
                            width: 8,
                            height: 8,
                            borderRadius: 4,
                            background: s.color,
                            marginRight: 6
                          }}
                        />
                        <strong>{format(s.values[hover])}</strong>
                      </div>
                    ))}
                  </EuiText>
                </div>
              )}
            </>
          )
        )}
      </div>
    </EuiPanel>
  )
}
