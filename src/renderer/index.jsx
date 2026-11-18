import React, { useState } from 'react'
import { createRoot } from 'react-dom/client'
import { EuiProvider } from '@elastic/eui'
import createCache from '@emotion/cache'
import App from './App'

const cache = createCache({ key: 'eui' })
cache.compat = true

const THEME_KEY = 'elcat.theme'
const THEMES = ['system', 'light', 'dark']

function Root() {
  const [theme, setThemeState] = useState(() => {
    const saved = localStorage.getItem(THEME_KEY)
    return THEMES.includes(saved) ? saved : 'system'
  })
  const setTheme = (next) => {
    localStorage.setItem(THEME_KEY, next)
    setThemeState(next)
  }
  // an undefined colorMode lets EUI follow the OS setting
  return (
    <EuiProvider cache={cache} colorMode={theme === 'system' ? undefined : theme}>
      <App theme={theme} setTheme={setTheme} />
    </EuiProvider>
  )
}

createRoot(document.getElementById('root')).render(<Root />)
