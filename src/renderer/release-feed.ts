import { compareVersions, validateStrict } from 'compare-versions'
import { RELEASES_URL } from '../shared/updates'

const tagPrefix = `${RELEASES_URL}/tag/`

export function latestVersion(links: string[]): string | null {
  let latest: string | null = null
  for (const link of links) {
    if (!link.startsWith(tagPrefix)) continue
    let version: string
    try { version = decodeURIComponent(link.slice(tagPrefix.length)).replace(/^v/i, '') }
    catch { continue }
    if (version.length > 100 || !validateStrict(version)) continue
    if (!latest || compareVersions(version, latest) > 0) latest = version
  }
  if (links.length && !latest) throw new Error('Unrecognized release tags')
  return latest
}

export function readReleaseFeed(xml: string) {
  const doc = new DOMParser().parseFromString(xml, 'application/xml')
  if (doc.querySelector('parsererror') || doc.documentElement.localName !== 'feed' ||
      doc.documentElement.namespaceURI !== 'http://www.w3.org/2005/Atom') {
    throw new Error('Invalid GitHub release feed')
  }
  // Ignore titles, HTML notes and asset URLs. Only tags on this repository count.
  const links = Array.from(doc.querySelectorAll('feed > entry'), entry =>
    entry.querySelector('link[rel=alternate]')?.getAttribute('href') ?? '')
  return latestVersion(links)
}
