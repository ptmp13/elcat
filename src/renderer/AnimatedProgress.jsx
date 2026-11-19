import React from 'react'
import { EuiProgress } from '@elastic/eui'
import { css, keyframes } from '@emotion/css'

const shimmer = keyframes`
  0% { background-position: 200% 0; }
  100% { background-position: -200% 0; }
`

const pulse = keyframes`
  0%, 100% { opacity: 1; }
  50% { opacity: 0.7; }
`

const stripe =
  'linear-gradient(90deg, rgba(255, 255, 255, 0) 0%, rgba(255, 255, 255, 0.45) 50%, rgba(255, 255, 255, 0) 100%)'

// Moving light stripe over the filled part of the bar (Chromium / Electron pseudo element of <progress>)
const animatedClass = css`
  &&::-webkit-progress-value {
    background-image: ${stripe};
    background-size: 200% 100%;
    animation:
      ${shimmer} 1.6s linear infinite,
      ${pulse} 2.4s ease-in-out infinite;
    transition: width 0.6s ease;
  }
  @media (prefers-reduced-motion: reduce) {
    &&::-webkit-progress-value {
      animation: none;
    }
  }
`

// EuiProgress with a smooth value transition and an animated shimmer. `value == null` renders the indeterminate EUI bar.
export default function AnimatedProgress({ value, max = 100, color = 'success', size = 'm', ...rest }) {
  if (value == null || Number.isNaN(value)) {
    return <EuiProgress size={size} color={color} max={max} {...rest} />
  }
  const clamped = Math.max(0, Math.min(max, value))
  return <EuiProgress className={animatedClass} size={size} color={color} max={max} value={clamped} {...rest} />
}
