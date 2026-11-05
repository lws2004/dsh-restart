/**
 * 重启排程期间的会话判据与 inbox 闸门。
 *
 * 单独成模块是为了让判据能被单元测试直接覆盖 —— 调度路径本身会真的拉起重启进程,
 * 不适合在测试里触发。
 *
 * @module dsh-restart/restart-idle
 */

/**
 * 会话是否需要重启后注入「继续」提示。
 *
 * 判据只有一条: Agent 处于 running。正在跑的轮次天然意味着「跑过任务」; 从未跑过任务的
 * 新建空白会话(用户刚点「新建会话」、只被插件注入过上下文)恒为 idle, 不会被拉起, 也就
 * 不会因为它凭空多出一个未命名会话。已经结束的会话没有未完成的工作, 交给客户端按上次
 * 选择恢复界面即可。
 *
 * 不读会话的轮次边界投影: 宿主 0.2.1-rc.5 的发布产物里还没有 `turnBoundaryOf`, 只依赖
 * `Agent.status` —— 它在所有已发布版本里都存在。
 *
 * @param status - Agent 当前状态。
 * @returns 需要注入继续提示时为 true。
 */
export function needsResume(status: string | undefined): boolean {
  return status === 'running'
}

/** 判据读取的 inbox 子集(只关心队列里有没有真实用户输入)。 */
export interface RestartInboxAgent {
  readonly inbox?: {
    readonly nextTurn?: readonly unknown[]
    readonly nextStep?: readonly unknown[]
  }
}

/**
 * 会话的 inbox 里是否已经排着真实用户输入。
 *
 * 重启完成时若用户已经发过消息(它已经进了队列), 再注入「继续之前未完成的工作」只会让
 * agent 先跑一轮空转、用户消息被排到后面 —— 也就是「收到两个消息, 回送的那条在后面」。
 * 判据只认真实用户输入(source.kind === 'user'), 插件注入的上下文不算。
 *
 * @param agent - Agent 形态的值(状态 + inbox)。
 * @returns 队列里存在真实用户输入时为 true。
 */
export function hasUserPending(agent: RestartInboxAgent): boolean {
  const pending = [...(agent.inbox?.nextTurn ?? []), ...(agent.inbox?.nextStep ?? [])]
  return pending.some((message) => {
    const kind = (message as { source?: { kind?: unknown } } | undefined)?.source?.kind
    return kind === 'user'
  })
}

/** inbox 中「后续轮」队列与 splice 操作(与宿主 Agent['inbox'] 对齐的最小接口)。 */
export interface RestartInboxDrain {
  readonly nextTurn: readonly unknown[]
  splice(target: 'next-turn' | 'next-step', start: number, deleteCount: number, inserted: unknown[]): unknown[]
}

/**
 * 扣下 inbox 里排队等待后续轮的消息, 保持原有顺序。
 *
 * 这一步必须在重启排程时(工具 execute 的同步栈)做, 不能在 turn/end 的 session/event
 * 监听器里做: 宿主 commit() 在发布 observer 期间把 entry.appending 置为 true, 而
 * inbox.splice 会写 agent/inbox/spliced 事件, 在监听器里调用必然抛
 * "session append cannot reenter while another append is being published"。
 *
 * 只清 next-turn: next-step 里是仍在跑的这一轮要用的 steer/context, 清掉会截断本轮。
 *
 * @param inbox - 宿主 Agent 的 inbox。
 * @returns 按原队列顺序扣下的消息。
 */
export function drainNextTurnMessages(inbox: RestartInboxDrain): unknown[] {
  if (inbox.nextTurn.length === 0) return []
  return inbox.splice('next-turn', 0, inbox.nextTurn.length, [])
}

/** 可被冻结的 inbox(与宿主 Agent['inbox'] 对齐的最小接口)。 */
export interface RestartInboxGate {
  splice(target: 'next-turn' | 'next-step', start: number, deleteCount: number, inserted: unknown[]): unknown[]
}

/**
 * 冻结「后续轮」入口: 排程期间所有 next-turn 的纯插入改道暂存, 不写进 inbox。
 *
 * 宿主把待办消息写进 inbox 的唯一途径是 splice 生成的 agent/inbox/spliced 事件
 * (ReactLoopInbox.mutate 总是 append 该事件), 因此这里比替换 Agent.send 更底层:
 * send/followup/steer/inject/append/prepend 全都经过它。next-step 的插入与所有删除操作
 * 照常放行, 本轮剩余步骤不受影响。
 *
 * 被扣下的消息不产生持久化事件, 重启后 inbox 投影里也就没有它们, 由 auto-continue
 * 从暂存重放, 不会重复。
 *
 * @param inbox - 宿主 Agent 的 inbox。
 * @param hold - 暂存一条被扣下的消息。
 * @returns 恢复 inbox 原方法的函数。
 */
export function freezeNextTurnInbox(inbox: RestartInboxGate, hold: (message: unknown) => void): () => void {
  const original = inbox.splice
  inbox.splice = function (target, start, deleteCount, inserted) {
    const insertedMessages = inserted ?? []
    if (target === 'next-turn' && insertedMessages.length > 0 && !deleteCount) {
      for (const message of insertedMessages) hold(message)
      return []
    }
    return original.call(inbox, target, start, deleteCount, insertedMessages)
  }
  return () => { inbox.splice = original }
}
