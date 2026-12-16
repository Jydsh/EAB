import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import { hydratePluginToolRunHistory } from './LibraryPage'
import './styles.css'

const root = createRoot(document.getElementById('root')!)

void hydratePluginToolRunHistory().finally(() => {
  root.render(
    <StrictMode>
      <App />
    </StrictMode>,
  )
})
