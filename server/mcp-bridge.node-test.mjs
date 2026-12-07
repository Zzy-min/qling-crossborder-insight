import test from 'node:test'
import assert from 'node:assert/strict'
import { CROSSBORDER_MCP_PRESETS, createMcpBridge } from './mcp-bridge.mjs'
import { attachMcpBridge } from './connector-registry.mjs'

test('createMcpBridge registers read-only SellerSprite and Sorftime presets and attaches to connectors', () => {
  assert.equal(CROSSBORDER_MCP_PRESETS.sellersprite.readOnly, true)
  assert.equal(CROSSBORDER_MCP_PRESETS.sorftime.readOnly, true)

  const bridge = createMcpBridge()
  const presets = bridge.listPresets()
  assert.equal(presets.crossborder.length, 2)
  assert.ok(Array.isArray(presets.qling))

  const ss = bridge.registerPreset('sellersprite')
  const st = bridge.registerPreset('sorftime', { url: 'https://mcp.sorftime.com/custom' })
  assert.equal(ss.readOnly, true)
  assert.equal(st.url, 'https://mcp.sorftime.com/custom')
  assert.equal(bridge.listServers().length, 2)

  const attached = attachMcpBridge({ shopify: {} }, bridge)
  assert.deepEqual(attached.platforms(), ['shopify'])
  assert.deepEqual(attached.listMcpTools(), [])
})
