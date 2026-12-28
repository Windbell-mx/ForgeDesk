export const MAX_IMAGE_BYTES = 4 * 1024 * 1024
export type Attachment = { name: string; image: string } | { name: string; content: string }

export function validImages(images: unknown): images is string[] {
  return Array.isArray(images) && images.length <= 8 &&
    images.every(url => typeof url === 'string' && /^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+=*$/.test(url)) &&
    images.reduce((sum, url) => sum + url.length, 0) <= Math.ceil(MAX_IMAGE_BYTES * 4 / 3) + 256
}

export function codexInput(text: string, images: string[] = []) {
  return [{ type: 'text', text, text_elements: [] }, ...images.map(url => ({ type: 'image', url }))]
}

export function claudeInput(text: string, images: string[] = []) {
  return [{ type: 'text', text }, ...images.map(url => ({
    type: 'image', source: { type: 'base64', media_type: url.slice(5, url.indexOf(';')), data: url.slice(url.indexOf(',') + 1) },
  }))]
}

export function composePrompt(prompt: string, attachments: Attachment[]) {
  const images = attachments.flatMap(file => 'image' in file ? [file.image] : [])
  const files = attachments.flatMap(file => 'content' in file ? [`文件 ${file.name}\n${file.content}`] : [])
  const label = images.length ? `[附图 ${images.length} 张]` : ''
  return { text: [prompt.trim(), label, ...files].filter(Boolean).join('\n\n'), images }
}
