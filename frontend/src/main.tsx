import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App'
import './index.css'
import { installPreloadErrorHandler } from './lib/staleChunk'

installPreloadErrorHandler()

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
)
