import {
  MCPRegistry,
  loadMcpStore,
  getMcpPreset,
  listMcpPresets,
} from '@qlingzzy/qling-sdk/mcp'

export { MCPRegistry, loadMcpStore, getMcpPreset, listMcpPresets }

/**
 * Built-in read-only cross-border intelligence MCP templates.
 * Strictly read-only market/keyword/BSR research; never performs browser RPA on Amazon.
 */
export const CROSSBORDER_MCP_PRESETS = Object.freeze({
  sellersprite: Object.freeze({
    name: 'sellersprite',
    transport: 'http',
    readOnly: true,
    description: '卖家精灵 MCP（只读选品/关键词/BSR 市场调研，禁用任何写操作与 RPA）',
    defaultUrl: 'https://mcp.sellersprite.com/mcp',
  }),
  sorftime: Object.freeze({
    name: 'sorftime',
    transport: 'http',
    readOnly: true,
    description: 'Sorftime MCP（79 个类目与选品趋势只读工具）',
    defaultUrl: 'https://mcp.sorftime.com/mcp',
  }),
})

export function createMcpBridge({ registry = new MCPRegistry(), servers = [] } = {}) {
  const registered = new Map()
  for (const srv of servers) {
    if (srv?.name) registered.set(srv.name, srv)
  }

  function registerPreset(presetName, overrides = {}) {
    const crossborder = CROSSBORDER_MCP_PRESETS[presetName]
    const qlingPreset = getMcpPreset(presetName)
    const base = crossborder ?? qlingPreset
    if (!base) {
      throw new Error(`未知 MCP 预设：${presetName}`)
    }
    const config = {
      name: overrides.name ?? presetName,
      transport: overrides.transport ?? base.transport ?? 'http',
      url: overrides.url ?? base.defaultUrl ?? base.url,
      readOnly: true,
      ...overrides,
    }
    registered.set(config.name, config)
    return config
  }

  async function connectAll() {
    const configs = [...registered.values()]
    if (configs.length === 0) return []
    return registry.connectAll(configs)
  }

  return {
    registry,
    listPresets: () => ({
      crossborder: Object.values(CROSSBORDER_MCP_PRESETS),
      qling: listMcpPresets(),
    }),
    listServers: () => [...registered.values()],
    registerServer: (config) => {
      if (!config?.name) throw new Error('MCP server config requires name')
      registered.set(config.name, config)
      return config
    },
    registerPreset,
    connectAll,
    listTools: () => registry.getAllTools(),
    callTool: (toolName, args) => registry.callTool(toolName, args),
    closeAll: () => registry.disconnectAll(),
  }
}
