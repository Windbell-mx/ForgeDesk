import { useEffect, useRef, useState } from 'react'
import { composePrompt, MAX_IMAGE_BYTES, validImages, type Attachment } from '../shared/attachments'

export async function readAttachment(file: File): Promise<Attachment> {
  if (file.size > MAX_IMAGE_BYTES || !file.size) throw new Error('请选择不超过 4 MB 的非空文件。')
  const name = file.name
  if (!/^image\/(png|jpeg|webp|gif)$/.test(file.type)) {
    if (file.size > 64000) throw new Error('文本附件过大，请选择较短的文件。')
    try {
      const content = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer())
      if (content.includes('\0')) throw new Error()
      return { name, content }
    } catch { throw new Error('支持 UTF-8 文本文件和 PNG、JPEG、WebP、GIF 图片。') }
  }
  const image = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(new Error('无法读取图片。'))
    reader.readAsDataURL(file)
  })
  return { name, image }
}

export function useAttachments(sessionId: string | undefined, onError: (message: string) => void) {
  const [files, setFiles] = useState<Attachment[]>([])
  const [reading, setReading] = useState(false)
  const generation = useRef(0)
  useEffect(() => {
    setFiles([])
    setReading(false)
    return () => { generation.current++ }
  }, [sessionId])
  async function add(input: File[]) {
    const id = generation.current
    if (!sessionId) return onError('请先打开会话。')
    if (reading || !input.length) return
    if (input.length + files.length > 8) return onError('每次最多添加 8 个附件。')
    setReading(true)
    try {
      const next = [...files, ...await Promise.all(input.map(readAttachment))]
      if (!validImages(composePrompt('', next).images)) throw new Error('图片总大小不能超过 4 MB。')
      if (id === generation.current) { setFiles(next); onError('') }
    } catch (error) { if (id === generation.current) onError((error as Error).message) }
    finally { if (id === generation.current) setReading(false) }
  }
  const preview = files.length > 0 && <div className="attachment-strip">{files.map((file, index) =>
    <button type="button" disabled={reading} key={index} title={'移除 ' + file.name} onClick={() => setFiles(files.filter(f => f !== file))}>
      {'image' in file && <img src={file.image} alt="" />}<span>{file.name}</span> ×
    </button>)}</div>
  return { files, reading, add, preview, clear: () => setFiles([]) }
}
