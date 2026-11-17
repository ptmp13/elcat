import React from 'react'
import { createRoot } from 'react-dom/client'
import { EuiProvider } from '@elastic/eui'
import createCache from '@emotion/cache'
import App from './App'

const cache = createCache({ key: 'eui' })
cache.compat = true

createRoot(document.getElementById('root')).render(
  <EuiProvider cache={cache}>
    <App />
  </EuiProvider>
)
