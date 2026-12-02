import { useCallback, useEffect, useMemo, useState } from 'react'
import { ProxyProvider } from '../providers/provider'

/** 代理地址与提供商入口：拆分自 App.tsx，构造方式与 env 读取保持原样（仅读取一次，实例跨渲染稳定）。 */
export function useAiGateway() {
  const proxyProvider = useMemo(() => new ProxyProvider({ baseUrl: import.meta.env.VITE_API_BASE_URL ?? 'http://127.0.0.1:8787' }), [])
  const apiBase = (import.meta.env.VITE_API_BASE_URL ?? 'http://127.0.0.1:8787').replace(/\/$/, '')
  const [aiConfigured, setAiConfigured] = useState(false)
  const [aiStatus, setAiStatus] = useState<'checking' | 'offline' | 'ready' | 'running' | 'fallback'>('checking')
  const [providerOrigin, setProviderOrigin] = useState('提供商地址未知')

  // 与原 App 一致：挂载时做一次健康检查；失败即视为离线。
  useEffect(() => {
    let active = true
    void proxyProvider.isConfigured().then((configured) => {
      if (!active) return
      setAiConfigured(configured)
      setProviderOrigin(proxyProvider.providerOrigin ?? '提供商地址未知')
      setAiStatus(configured ? 'ready' : 'offline')
    })
    return () => { active = false }
  }, [proxyProvider])

  /** 健康检查失败时回到"已配置但空闲/离线"的状态；不改变 aiConfigured。 */
  const settleAiStatus = useCallback(() => setAiStatus(aiConfigured ? 'ready' : 'offline'), [aiConfigured])

  /** 数据或市场切换时由 App 调用：重置到空闲/离线并由调用方决定在线许可。 */
  const resetAiStatus = useCallback(() => setAiStatus(aiConfigured ? 'ready' : 'offline'), [aiConfigured])

  return { proxyProvider, apiBase, aiConfigured, aiStatus, setAiStatus, providerOrigin, settleAiStatus, resetAiStatus }
}
