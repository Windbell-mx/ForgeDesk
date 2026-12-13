import { applyEditorPreferences } from './editor-preferences'
import { createRoot } from 'react-dom/client'
import { ChatPanel } from './chat-panel'
import { TitleBar } from './title-bar'
import './style.css'

applyEditorPreferences()

createRoot(document.getElementById('root')!).render(<><TitleBar /><ChatPanel /></>)
