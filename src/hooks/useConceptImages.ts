import { useCallback, useEffect, useRef, useState } from 'react'

const conceptImageStorageKey = 'qling-concept-images'

function readStoredConceptImages(apiBase: string) {
  try {
    const parsed = JSON.parse(sessionStorage.getItem(conceptImageStorageKey) || '{}') as Record<string, unknown>
    return Object.fromEntries(Object.entries(parsed).flatMap(([conceptId, imageId]) => (
      typeof imageId === 'string' && /^[a-f0-9]{16}$/.test(imageId)
        ? [[conceptId, { status: 'ready' as const, url: `${apiBase}/api/images/${imageId}`, imageId }]]
        : []
    )))
  } catch {
    return {}
  }
}

function storeConceptImages(images: Record<string, { imageId?: string }>) {
  const stored = Object.fromEntries(Object.entries(images).flatMap(([conceptId, image]) => (
    image.imageId ? [[conceptId, image.imageId]] : []
  )))
  sessionStorage.setItem(conceptImageStorageKey, JSON.stringify(stored))
}

export type ConceptImageState = { status: 'running' | 'ready' | 'error'; url?: string; message?: string; imageId?: string }

/**
 * 概念参考图的会话状态：首次按 apiBase 从 sessionStorage 恢复，报告重建时清空并删除会话缓存。
 * fixtureReport 参与依赖是既有行为（报告换代即重置图片），保持不变。
 */
export function useConceptImages({ fixtureReport, apiBase }: { fixtureReport: unknown; apiBase: string }) {
  const [conceptImages, setConceptImages] = useState<Record<string, ConceptImageState>>({})
  const conceptImagesRestored = useRef(false)
  // 当前/历史快照的图片是否处于未完成状态（未保存或保存失败），影响备份与导出。
  const imageIncompleteRef = useRef(false)
  const [imageIncomplete, setImageIncompleteState] = useState(false)
  const setImageIncomplete = useCallback((value: boolean) => { imageIncompleteRef.current = value; setImageIncompleteState(value) }, [])
  const reportSelection = useRef<string | null>(null)

  useEffect(() => {
    if (!conceptImagesRestored.current) {
      conceptImagesRestored.current = true
      setConceptImages(readStoredConceptImages(apiBase))
      return
    }
    setConceptImages({})
    sessionStorage.removeItem(conceptImageStorageKey)
  }, [fixtureReport, apiBase])

  /** 记录一张已可用的参考图，并写入会话缓存。 */
  const storeReady = useCallback((conceptId: string, url: string, imageId?: string) => {
    setConceptImages((current) => {
      const next = { ...current, [conceptId]: { status: 'ready' as const, url, imageId } }
      storeConceptImages(next)
      return next
    })
  }, [])

  const setImageState = useCallback((conceptId: string, value: ConceptImageState) => {
    setConceptImages((current) => ({ ...current, [conceptId]: value }))
  }, [])

  const forgetConceptImage = useCallback((conceptId: string) => {
    setConceptImages((current) => {
      const next = { ...current }
      delete next[conceptId]
      storeConceptImages(next)
      return next
    })
  }, [])

  /** 撤销在线许可时丢弃仍在运行中的占位，保留已完成图片。 */
  const dropRunningImages = useCallback(() => {
    setConceptImages((current) => Object.fromEntries(Object.entries(current).filter(([, image]) => image.status !== 'running')))
  }, [])

  return { conceptImages, setConceptImages, storeReady, setImageState, forgetConceptImage, dropRunningImages, imageIncomplete, imageIncompleteRef, setImageIncomplete, reportSelection }
}
