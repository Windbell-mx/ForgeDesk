export const editorFonts = [
  { id: 'cascadia', label: 'Cascadia Code', family: "'Cascadia Code', 'Cascadia Mono', Consolas, monospace" },
  { id: 'consolas', label: 'Consolas', family: "Consolas, 'Cascadia Code', monospace" },
  { id: 'jetbrains', label: 'JetBrains Mono', family: "'JetBrains Mono', Consolas, monospace" },
  { id: 'fira', label: 'Fira Code', family: "'Fira Code', Consolas, monospace" },
  { id: 'monospace', label: '系统等宽字体', family: "ui-monospace, 'Cascadia Mono', Consolas, monospace" },
] as const

export type EditorFontId = typeof editorFonts[number]['id']
export interface EditorPreferences { font: EditorFontId; size: number }

export const defaultEditorPreferences: EditorPreferences = { font: 'cascadia', size: 13 }

export function readEditorPreferences(): EditorPreferences {
  const font = localStorage.getItem('editor-font') as EditorFontId | null
  const size = Number(localStorage.getItem('editor-font-size'))
  return {
    font: editorFonts.some(option => option.id === font) ? font! : defaultEditorPreferences.font,
    size: Number.isInteger(size) && size >= 10 && size <= 24 ? size : defaultEditorPreferences.size,
  }
}

export function applyEditorPreferences(preferences = readEditorPreferences()) {
  const font = editorFonts.find(option => option.id === preferences.font) ?? editorFonts[0]
  document.documentElement.style.setProperty('--editor-font-family', font.family)
  document.documentElement.style.setProperty('--editor-font-size', `${preferences.size}px`)
}
