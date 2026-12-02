/**
 * IM 传输实现模板。
 *
 * 把这个文件（或你自己写的等价物）路径填进 IM_TRANSPORT_MODULE 即可启用卡片推送：
 *
 *   IM_TRANSPORT_MODULE=./examples/im-transport.example.mjs
 *
 * ── 为什么需要它 ──
 *
 * 适配器负责验签、解析、入队，这些都与平台无关。但「把卡片发到群里」
 * 和「把卡片改掉」必须调各自的 SDK，而本项目刻意不引入官方 SDK 作为运行时依赖
 * （见 CLAUDE.md 的依赖上限）。所以这里留一个接口，由部署方接自己的 SDK。
 *
 * ── 两个方法就是全部契约 ──
 *
 *   send({ chatId, card })      -> { messageId }
 *   update({ messageId, card }) -> 任意（返回值不被使用）
 *
 * card 是平台原生结构的对象（飞书卡片 / 钉钉卡片），由 server/im/cards.mjs 渲染。
 * 传输层**不应该**再改它——它已经按平台格式生成好了。
 *
 * ── 这个模板不联网 ──
 *
 * 它把卡片打到 stdout 并把 messageId 存进内存，目的是让人在本地把整条链路跑通、
 * 看清楚每一步收到什么。真正上线时把 send/update 换成 SDK 调用即可，
 * 其余代码一行都不用改。
 */

/** 内存里的 messageId -> card，仅用于本地演示与自动测试。 */
const sent = new Map()
let sequence = 0

/**
 * @param {object} options
 * @param {(msg: string) => void} [options.logger] 便于测试时静音
 * @param {boolean} [options.echo] 是否把卡片打到 stdout
 */
export function createConsoleTransport(options = {}) {
  const log = options.logger ?? (msg => console.log(msg))
  const echo = options.echo ?? true

  return {
    /**
     * 推送一张新卡片。
     *
     * 必须返回 messageId：worker 回写时靠它定位消息。
     * 返回 undefined 不会立刻报错，但执行完成后卡片不会更新——
     * 用户看到的会永远停在「已受理，执行中」。
     */
    async send({ chatId, card }) {
      if (typeof chatId !== 'string' || chatId === '') {
        throw new Error('transport.send 缺少 chatId')
      }
      sequence += 1
      const messageId = 'demo-' + sequence
      sent.set(messageId, card)
      if (echo) log('[im-transport] send chatId=' + chatId + ' messageId=' + messageId)
      return { messageId }
    },

    /**
     * 回写已存在的卡片。
     *
     * 不返回新 messageId —— 消息还是那一条，只是内容变了。
     * 找不到 messageId 时报错而不是静默丢弃：那说明平台侧消息已过期或被删，
     * 这件事需要人知道。
     */
    async update({ messageId, card }) {
      if (!sent.has(messageId)) {
        throw new Error('transport.update 找不到消息：' + String(messageId))
      }
      sent.set(messageId, card)
      if (echo) log('[im-transport] update messageId=' + messageId)
      return { messageId }
    },

    /** 仅供本地验证：取回某条消息当前的卡片。 */
    peek(messageId) {
      return sent.get(messageId)
    },
  }
}

/** 默认导出：IM_TRANSPORT_MODULE 会取 default 或具名 transport。 */
export default createConsoleTransport()
