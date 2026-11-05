/**
 * 重启排程期间的会话判据与轮次准入闸门。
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
 * 新建空白会话恒为 idle, 不会被拉起, 也就不会凭空多出一个未命名会话。已经结束的会话
 * 没有未完成的工作, 交给客户端按上次选择恢复界面即可。
 *
 * 不读会话的轮次边界投影: 宿主 0.2.1-rc.5 的发布产物里还没有 turnBoundaryOf, 只依赖
 * Agent.status —— 它在所有已发布版本里都存在。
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

/** 可被冻结轮次准入的 inbox(与宿主 Agent['inbox'] 对齐的最小接口)。 */
export interface RestartInboxAdmission {
  readonly hasPending: boolean
}

/**
 * 冻结「是否再开一轮」的准入判定, 但保留 inbox 里的消息本身。
 *
 * 宿主只在三处读 inbox.hasPending: maintenance 收尾、kick 收尾、turn/end 之后,
 * 都是「是否再开一轮」的判断, 不影响本轮已排好的 step。让它恒为 false, 排队的消息
 * 就留在 inbox 里(客户端排队区照常显示, agent/inbox/spliced 事件照常持久化), 却不会
 * 在轮末被 claim 成一个必然被重启掐断的新轮。重启后进程重建、闸门随之消失, 消息由
 * auto-continue 唤醒后按原顺序执行。
 *
 * 不在 turn/end 的 session/event 观察者里清空队列: 宿主 commit() 在发布 observer
 * 期间禁止 session.append 重入, 任何 inbox.splice 都会抛错。
 *
 * @param inbox - 宿主 Agent 的 inbox。
 * @returns 恢复 hasPending 原取值的函数。
 */
export function freezeTurnAdmission(inbox: RestartInboxAdmission): () => void {
  const own = Object.getOwnPropertyDescriptor(inbox, 'hasPending')
  Object.defineProperty(inbox, 'hasPending', { configurable: true, get: () => false })
  return () => {
    if (own === undefined) delete (inbox as { hasPending?: unknown }).hasPending
    else Object.defineProperty(inbox, 'hasPending', own)
  }
}
