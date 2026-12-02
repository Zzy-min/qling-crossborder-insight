import { test } from 'node:test'
import assert from 'node:assert/strict'
import { assertTransportShape } from './im/adapters.mjs'
import { createConnectors, loadCredentialsFromModule } from './connector-registry.mjs'

/**
 * examples/ 下的模板必须**真的能用**。
 *
 * 一个只会「看起来对」的示例比没有示例更糟：部署方照着写完，
 * 启动时才发现方法名不对、返回值形状不对，而文档里什么都没说。
 * 所以这里把示例当生产代码来测。
 */

test('示例：console 传输实现满足传输契约', async () => {
  const { createConsoleTransport } = await import('../examples/im-transport.example.mjs')
  const transport = createConsoleTransport({ echo: false })
  // 适配器构造时就是这么检查的，过不了这一关生产上直接拒绝装配
  assert.equal(assertTransportShape(transport), transport)
})

test('示例：console 传输 send 返回可回写的 messageId', async () => {
  const { createConsoleTransport } = await import('../examples/im-transport.example.mjs')
  const transport = createConsoleTransport({ echo: false })
  const { messageId } = await transport.send({ chatId: 'chat-1', card: { header: {} } })
  assert.equal(typeof messageId, 'string')
  assert.ok(messageId.length > 0)
  // 发出去的卡片要能取回来，说明 update 找得到它
  assert.deepEqual(transport.peek(messageId), { header: {} })
})

test('示例：console 传输 update 之后卡片内容真的变了', async () => {
  const { createConsoleTransport } = await import('../examples/im-transport.example.mjs')
  const transport = createConsoleTransport({ echo: false })
  const { messageId } = await transport.send({ chatId: 'c', card: { v: 1 } })
  await transport.update({ messageId, card: { v: 2 } })
  assert.deepEqual(transport.peek(messageId), { v: 2 })
})

test('示例：console 传输缺 chatId 时报错而不是静默成功', async () => {
  const { createConsoleTransport } = await import('../examples/im-transport.example.mjs')
  const transport = createConsoleTransport({ echo: false })
  await assert.rejects(() => transport.send({ card: {} }), /chatId/)
})

test('示例：console 传输 update 未知消息时报错', async () => {
  const { createConsoleTransport } = await import('../examples/im-transport.example.mjs')
  const transport = createConsoleTransport({ echo: false })
  // 静默丢弃会让「卡片没更新」永远查不出来
  await assert.rejects(() => transport.update({ messageId: 'nope', card: {} }), /找不到消息/)
})

test('示例：默认导出可直接当 transport 用', async () => {
  const module = await import('../examples/im-transport.example.mjs')
  // index.mjs 的 loadTransport 取的就是 default ?? transport
  assert.equal(assertTransportShape(module.default), module.default)
})

test('示例：平台传输模板缺 client 时立即报错', async () => {
  const { createFeishuTransport, createDingTalkTransport } = await import('../examples/im-transport.platforms.mjs')
  assert.throws(() => createFeishuTransport(), /飞书 SDK client/)
  assert.throws(() => createDingTalkTransport(), /钉钉 SDK client/)
})

test('示例：平台传输模板满足传输契约', async () => {
  const { createFeishuTransport, createDingTalkTransport } = await import('../examples/im-transport.platforms.mjs')
  const stub = { im: { message: { create: async () => ({ data: { message_id: 'om_1' } }), patch: async () => ({}) } },
                 chatbot: { sendMessage: async () => ({ messageId: 'dt_1' }) },
                 templateCard: { updateCard: async () => ({}) } }
  const feishu = createFeishuTransport({ client: stub })
  const ding = createDingTalkTransport({ client: stub })
  assert.equal(assertTransportShape(feishu), feishu)
  assert.equal(assertTransportShape(ding), ding)
})

test('示例：飞书传输把 message_id 正确带回', async () => {
  const { createFeishuTransport } = await import('../examples/im-transport.platforms.mjs')
  const seen = []
  const client = { im: { message: {
    create: async (args) => { seen.push(args); return { data: { message_id: 'om_42' } } },
    patch: async () => ({}),
  } } }
  const transport = createFeishuTransport({ client })
  const { messageId } = await transport.send({ chatId: 'oc_1', card: { a: 1 } })
  assert.equal(messageId, 'om_42')
  // 卡片必须以 JSON 字符串发出去，这是飞书 API 的硬要求
  assert.equal(seen[0].data.msg_type, 'interactive')
  assert.equal(typeof seen[0].data.content, 'string')
  assert.deepEqual(JSON.parse(seen[0].data.content), { a: 1 })
})

test('示例：飞书 send 没返回 message_id 时报错', async () => {
  const { createFeishuTransport } = await import('../examples/im-transport.platforms.mjs')
  const client = { im: { message: { create: async () => ({}), patch: async () => ({}) } } }
  // 返回 undefined 不会立刻炸，但卡片会永远停在「执行中」——必须提前失败
  await assert.rejects(() => createFeishuTransport({ client }).send({ chatId: 'c', card: {} }), /message_id/)
})

test('示例：凭据模板能被加载器直接读出来', async () => {
  // 示例用的是「按平台分组」形态，加载器要认
  const ebay = await loadCredentialsFromModule('./examples/credentials.example.mjs', 'ebay')
  const shopify = await loadCredentialsFromModule('./examples/credentials.example.mjs', 'shopify')
  assert.equal(ebay.length, 1)
  assert.equal(ebay[0].platform, 'ebay')
  assert.equal(shopify[0].platform, 'shopify')
})

test('示例：凭据模板能装配出连接器', async () => {
  const connectors = await createConnectors({
    platforms: ['ebay', 'shopify'],
    loadCredentials: platform => loadCredentialsFromModule('./examples/credentials.example.mjs', platform),
  })
  assert.ok(connectors.ebay)
  assert.ok(connectors.shopify)
  assert.equal(connectors.ebay.tokens.has('my-ebay-store'), true)
  assert.equal(connectors.shopify.shops.has('my-shop.myshopify.com'), true)
})
