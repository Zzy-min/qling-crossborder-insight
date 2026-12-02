const CALLBACK_BUDGET_MS = 1500;
const REPLAY_WINDOW_MS = 5 * 60 * 1e3;
/** 允许的时钟正向漂移。超出这个量说明时间戳不可信，不是漂移。 */
const CLOCK_SKEW_MS = 60 * 1e3;
async function handleApprovalCallback(input, deps) {
  const now = deps.now ?? (() => Date.now());
  const receivedAtMs = now();
  const existing = await deps.idempotency.get(input.tenantId, input.idempotencyKey);
  if (existing) {
    return { ...existing, status: "duplicate", message: `\u5DF2\u53D7\u7406\u8FC7\u8BE5\u64CD\u4F5C\uFF1A${existing.message}` };
  }
  const claimed = await deps.idempotency.claim(input.tenantId, input.idempotencyKey);
  /**
   * 没走到「已受理」就必须把占用还回去。
   *
   * claim 建的是一个最长 24 小时的锁，流程中途退出时它不会自己消失。
   * 不释放的后果是：同一个幂等键在这段时间内永远被拒，
   * 提示还是「该操作正在受理中」——但根本没有操作在受理。
   * 审批人看到这句话会等，等到第二天还是一样。
   */
  let settled = false;
  const releaseClaim = async () => {
    try {
      await deps.idempotency.release?.(input.tenantId, input.idempotencyKey);
    } catch {
      // 释放失败不能盖掉原本的结果：有问题的锁最多等到 TTL 自然过期，
      // 而用户拿到的回执不该因此变成异常。
    }
  };

  try {
    if (!claimed) {
      const winner = await deps.idempotency.get(input.tenantId, input.idempotencyKey);
      if (winner) return { ...winner, status: "duplicate", message: `\u5DF2\u53D7\u7406\u8FC7\u8BE5\u64CD\u4F5C\uFF1A${winner.message}` };
      return {
        status: "duplicate",
        proposalId: input.proposalId,
        message: "\u8BE5\u64CD\u4F5C\u6B63\u5728\u53D7\u7406\u4E2D\uFF0C\u8BF7\u52FF\u91CD\u590D\u63D0\u4EA4",
        auditDigest: null,
        receivedAtMs
      };
    }
    /**
     * 防重放窗口**必须双向**。
     *
     * 原来只判 `receivedAtMs - issuedAt > REPLAY_WINDOW_MS`：
     * issuedAt 在未来时差值是负数，永远不大于窗口，于是永久通过。
     * 实测「未来 10 年」的时间戳照样 accepted。
     *
     * 后果不只是放过一个未来请求：它的幂等键会被占住，
     * 而真正的那次重试回来时被判定成 duplicate，直接丢掉。
     *
     * 允许一点正向漂移（CLOCK_SKEW_MS），因为浏览器与服务器的时间
     * 本来就不可能完全一致；但超出这个量就不是漂移，是坏时钟或伪造。
     */
    const skewMs = receivedAtMs - input.issuedAt
    const tooOld = skewMs > REPLAY_WINDOW_MS
    const tooFarAhead = skewMs < -CLOCK_SKEW_MS
    if (!Number.isFinite(input.issuedAt) || tooOld || tooFarAhead) {
      // 先写审计：put 失败时下次重试还能再走一遍并留下记录；
      // 反过来（先 put 后审计）会留下一条"已拒绝但无审计"的回执，永远补不上。
      const expiredEvent = await deps.ledger.append({
        tenantId: input.tenantId,
        type: "im.approval.rejected",
        proposalId: input.proposalId,
        idempotencyKey: input.idempotencyKey,
        operatorId: input.operatorId,
        action: input.action,
        payloadDigest: input.idempotencyKey
      });
      const receipt2 = {
        status: "rejected_expired",
        proposalId: input.proposalId,
        message: "\u56DE\u8C03\u65F6\u95F4\u6233\u8D85\u51FA\u9632\u91CD\u653E\u7A97\u53E3",
        // 回执必须能指回审计事件，否则用户拿着回执也无从核对。
        auditDigest: expiredEvent?.digest ?? null,
        receivedAtMs
      };
    settled = true;
    await deps.idempotency.put(input.tenantId, input.idempotencyKey, receipt2);
      return receipt2;
    }
    const status = await deps.proposals.status(input.tenantId, input.proposalId);
    if (status !== "pending") {
      const receipt2 = {
        status: "rejected_unknown_proposal",
        proposalId: input.proposalId,
        message: status === "missing" ? "\u63D0\u8BAE\u4E0D\u5B58\u5728\u6216\u4E0D\u5C5E\u4E8E\u8BE5\u79DF\u6237" : `\u63D0\u8BAE\u5DF2\u5904\u4E8E ${status} \u72B6\u6001\uFF0C\u62D2\u7EDD\u91CD\u590D\u5904\u7406`,
        auditDigest: null,
        receivedAtMs
      };
      await deps.ledger.append({
        tenantId: input.tenantId,
        type: "im.approval.rejected",
        proposalId: input.proposalId,
        idempotencyKey: input.idempotencyKey,
        operatorId: input.operatorId,
        action: input.action,
        payloadDigest: input.idempotencyKey
      });
    settled = true;
    await deps.idempotency.put(input.tenantId, input.idempotencyKey, receipt2);
      return receipt2;
    }
    /**
     * 数量必须在这里校验，不能等到 worker。
     *
     * 这是整条流水线上**唯一能让人改数字的入口**。校验晚了意味着：
     * 一条带 "abc" 或 -5 的作业已经进了队列、已经写了 received 审计，
     * 然后才在别处失败——审计链上留下一条"已受理但参数非法"的记录，
     * 而审批人拿到的回执是"已受理，执行中"。
     *
     * 规则很简单：要么是正整数，要么没有。
     * - 不取整、不四舍五入：1.9 件不是一个合法数量。
     * - 不接受字符串：IM 传来的 "12" 和 12 必须在这里收敛成一致的类型，
     *   否则下游每个消费者都要自己 parse，迟早有人忘了。
     * - 0 也不接受：批准 0 件补货没有意义，多半是误触。
     */
    const rawQuantity = input.quantity;
    let normalizedQuantity = null;
    if (rawQuantity !== undefined && rawQuantity !== null) {
      const numeric = typeof rawQuantity === "string" ? Number(rawQuantity.trim()) : rawQuantity;
      if (!Number.isInteger(numeric) || numeric <= 0) {
        /**
         * 返回回执而不是抛异常。
         *
         * 调用方是 IM 回调入口，它需要一条能给用户看的消息；
         * 抛异常会让它退化成 500，用户只看到"服务异常"，
         * 不知道自己填的数量有问题——于是再点一次，同样失败。
         */
        return {
          status: "rejected_invalid_quantity",
          proposalId: input.proposalId,
          message: `数量必须是正整数，收到的是：${String(rawQuantity)}`,
          auditDigest: null,
          receivedAtMs
        };
      }
      normalizedQuantity = numeric;
    }
    const audit = await deps.ledger.append({
      tenantId: input.tenantId,
      type: "im.approval.received",
      proposalId: input.proposalId,
      idempotencyKey: input.idempotencyKey,
      operatorId: input.operatorId,
      action: input.action,
      payloadDigest: input.idempotencyKey
    });
    await deps.queue.enqueue({
      tenantId: input.tenantId,
      proposalId: input.proposalId,
      action: input.action,
      quantity: normalizedQuantity,
      operatorId: input.operatorId,
      auditDigest: audit.digest,
      idempotencyKey: input.idempotencyKey
    });
    const receipt = {
      status: "accepted",
      proposalId: input.proposalId,
      message: "\u5DF2\u53D7\u7406\uFF0C\u6267\u884C\u4E2D",
      auditDigest: audit.digest,
      receivedAtMs
    };
    settled = true;
    await deps.idempotency.put(input.tenantId, input.idempotencyKey, receipt);
    return receipt;
  } finally {
    // 只有走到 put 才算「已受理」。其余任何出口——过期、状态不符、
    // 数量非法、队列抛错——都必须把占用还回去，否则这个幂等键
    // 会被自己锁死一整个 TTL。
    if (!settled) await releaseClaim();
  }
}

function buildApprovalCard(evaluation) {
  const fixed = (value, digits = 2) => value.toFixed(digits);
  return {
    title: `\u8865\u8D27\u5BA1\u6279 \xB7 ${evaluation.skuId}`,
    circuitBreakerTriggered: evaluation.circuitBreakerTriggered,
    fields: [
      { label: "\u5F53\u524D\u5E93\u5B58", value: String(evaluation.onHandQty) },
      { label: "\u5728\u9014", value: String(evaluation.inboundQty) },
      { label: "\u53EF\u552E\u5929\u6570", value: evaluation.daysOfSupply === null ? "\u672A\u77E5" : fixed(evaluation.daysOfSupply, 1) },
      { label: "\u5EFA\u8BAE\u8865\u8D27\u91CF", value: evaluation.suggestedOrderQty === null ? "\u672A\u77E5" : String(evaluation.suggestedOrderQty) },
      { label: "\u9884\u8BA1\u8D44\u91D1\u5360\u7528", value: evaluation.estimatedCapitalNeed === null ? "\u672A\u77E5" : fixed(evaluation.estimatedCapitalNeed) },
      {
        label: "\u5355\u4F4D\u6BDB\u5229\u7387",
        value: evaluation.unitContributionMarginRate === null ? "\u672A\u77E5" : `${fixed(evaluation.unitContributionMarginRate * 100)}%`
      },
      {
        label: "\u7194\u65AD\u72B6\u6001",
        value: evaluation.circuitBreakerTriggered ? `\u5DF2\u7194\u65AD\uFF1A${evaluation.circuitBreakerReasons.join("\uFF1B")}` : "\u6B63\u5E38"
      }
    ],
    actions: [
      { key: "approve", label: "\u6279\u51C6\u6267\u884C" },
      { key: "modify", label: "\u4FEE\u6539\u6570\u91CF" },
      { key: "reject", label: "\u9A73\u56DE" }
    ]
  };
}
export {
  CALLBACK_BUDGET_MS,
  CLOCK_SKEW_MS,
  REPLAY_WINDOW_MS,
  buildApprovalCard,
  handleApprovalCallback
};
