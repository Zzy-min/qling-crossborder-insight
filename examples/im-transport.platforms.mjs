/**
 * 平台传输模板：飞书 / 钉钉各接一个 SDK。
 *
 * 这个文件演示的是**上线时真正要做的事**：把 console 换成 SDK 调用。
 * 它不引入任何依赖——下面每个 SDK 调用都写成注释 + TODO，
 * 因为引入 @larksuiteoapi/node-sdk 会让运行时依赖从 4 个变成 5 个，
 * 那是个需要单独决策的变更，不该混在示例里偷偷发生。
 *
 * 用法：
 *
 *   IM_TRANSPORT_MODULE=./examples/im-transport.platforms.mjs
 *
 * 注意：两个平台的卡片结构不同（飞书 interactive / 钉钉 actionCard），
 * 但 cards.mjs 已经按平台渲染好了。传输层拿到什么就发什么，不再改。
 */

/**
 * 飞书。
 *
 * 关键点：send 返回的 message_id 必须原样带回。
 * SDK 的返回值形状可能变（result.data.message_id / result.message_id），
 * 所以这里显式判空并抛错——静默返回 undefined 会让卡片永远停在「执行中」。
 */
export function createFeishuTransport(options = {}) {
  const { client, log = () => {} } = options
  if (!client) throw new Error('需要传入飞书 SDK client')

  return {
    async send({ chatId, card }) {
      // 对应 @larksuiteoapi/node-sdk：client.im.message.create({...})
      const result = await client.im.message.create({
        params: { receive_id_type: 'chat_id' },
        data: {
          receive_id: chatId,
          // 卡片必须是 JSON 字符串，不是对象——这是飞书 API 的硬要求。
          msg_type: 'interactive',
          content: JSON.stringify(card),
        },
      })
      const messageId = result?.data?.message_id ?? result?.message_id
      if (!messageId) throw new Error('飞书 send 未返回 message_id，卡片将无法回写')
      log('[feishu] sent ' + messageId)
      return { messageId }
    },

    async update({ messageId, card }) {
      // 对应 client.im.message.patch({...})：patch 是「替换卡片」，不是「发新消息」。
      await client.im.message.patch({
        path: { message_id: messageId },
        data: { content: JSON.stringify(card) },
      })
      log('[feishu] updated ' + messageId)
    },
  }
}

/**
 * 钉钉。
 *
 * 与飞书最大的差别：钉钉走机器人 webhook 或 Stream 通道，
 * 更新卡片的 API 叫 updateCard（outTrackId 体系），比飞书绕。
 * 但接口契约完全一样，所以适配器那边一行都不用改。
 */
export function createDingTalkTransport(options = {}) {
  const { client, log = () => {} } = options
  if (!client) throw new Error('需要传入钉钉 SDK client')

  return {
    async send({ chatId, card }) {
      // 对应钉钉 Stream client：chatbot.sendMessage(...)
      const result = await client.chatbot.sendMessage({
        chatId,
        msgType: 'actionCard',
        card,
      })
      const messageId = result?.messageId ?? result?.processQueryKey
      if (!messageId) throw new Error('钉钉 send 未返回 messageId，卡片将无法回写')
      log('[dingtalk] sent ' + messageId)
      return { messageId }
    },

    async update({ messageId, card }) {
      // 对应钉钉 templateCard.updateCard(...)
      await client.templateCard.updateCard({ outTrackId: messageId, card })
      log('[dingtalk] updated ' + messageId)
    },
  }
}
