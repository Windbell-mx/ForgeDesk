const paths = {
  panel: <><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16"/></>,
  plus: <path d="M12 5v14m-7-7h14"/>,
  chat: <path d="M5 18.3 3 21v-6a8.5 8.5 0 1 1 3 3.3H5Z"/>,
  folder: <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/>,
  arrowUp: <path d="M12 19V5m-6 6 6-6 6 6"/>,
  arrowDown: <path d="M12 5v14m-6-6 6 6 6-6"/>,
  arrowUpRight: <path d="M6 18 18 6M8 6h10v10"/>,
  stop: <rect x="7" y="7" width="10" height="10" rx="1.5" fill="currentColor" stroke="none"/>,
  terminal: <><rect x="3" y="5" width="18" height="14" rx="2"/><path d="m7 9 3 3-3 3m6 0h4"/></>,
  copy: <><rect x="8" y="8" width="13" height="13" rx="2"/><path d="M16 5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2"/></>,
  code: <path d="m8 6-6 6 6 6m8-12 6 6-6 6m-3-13-2 14"/>,
  checks: <path d="m3 12 4 4 8-8m-4 8 2 2 8-8"/>,
  close: <path d="m6 6 12 12M18 6 6 18"/>,
  sun: <><circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M4.9 4.9l1.4 1.4m11.4 11.4 1.4 1.4m0-14.2-1.4 1.4M6.3 17.7l-1.4 1.4"/></>,
  moon: <path d="M20.9 13.3A9 9 0 1 1 10.7 3.1a7 7 0 0 0 10.2 10.2Z"/>,
  monitor: <><rect x="3" y="4" width="18" height="13" rx="2"/><path d="M8 21h8m-4-4v4"/></>,
  settings: <><circle cx="12" cy="12" r="3"/><path d="M12 2h2l.6 2.5 1.5.9 2.5-.8 2 3.5-1.8 1.7v1.8l1.8 1.7-2 3.5-2.5-.8-1.5.9L14 20h-4l-.6-2.5-1.5-.9-2.5.8-2-3.5 1.8-1.7v-1.8L3.4 8.7l2-3.5 2.5.8 1.5-.9L10 2Z" transform="translate(0 1)"/></>,
  trash: <path d="M3 6h18M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2m3 0-1 14a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1L5 6m5 4v7m4-7v7"/>,
  chevron: <path d="m9 6 6 6-6 6"/>,
  pulse: <path d="M2 12h4l3-7 4 14 3-7h6"/>,
  shield: <><path d="M12 22s7-3 7-9V5l-7-3-7 3v8c0 6 7 9 7 9Z"/><path d="M12 8v5m0 3h.01"/></>,
} as const

export function Icon({ name, size = 18 }: { name: keyof typeof paths; size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{paths[name]}</svg>
}

export function ForgeMark({ size = 20 }: { size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
    <path d="M4.25 7.25 12 3l7.75 4.25v9.5L12 21l-7.75-4.25v-9.5Z" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round"/>
    <path d="m4.65 7.6 7.35 4.1 7.35-4.1M12 11.7v8.85M8.1 5.15l7.65 4.35v3.8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
  </svg>
}
