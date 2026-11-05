/**
 * dsh-restart — permanent "restart the whole DeepSeek Harness" plugin.
 *
 * Registers a model-callable `restart_harness` tool and a `/restart` command
 * that reload plugins and configuration by restarting the DSH node process.
 *
 * Restart mechanism (Node-native):
 *   - discovery is unnecessary: this plugin runs INSIDE the DSH node process, so
 *     `process.pid` / `process.cwd()` / `process.execPath` / `process.execArgv` /
 *     `process.argv` are read directly.
 *   - relaunch: spawn a detached `node -e` helper (survives the parent's exit via
 *     `detached: true` + `stdio: 'ignore'` + `unref()`), which waits until the old
 *     process releases the listen port, then spawns the new DSH (same argv + cwd,
 *     stdout/stderr appended to timestamped logs). The old process then
 *     `process.exit(0)`s after `delayMs` so the tool result can flush first.
 *   - a "process index" file (`$DSH_HOME/dsh-process.json`) is still written at
 *     boot for external inspection (pid + cwd + command line).
 *
 * @module dsh-restart
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-commands'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-shell'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-settings'
import { spawn, spawnSync } from 'node:child_process'
import process from 'node:process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { relaunchHelperSource } from './relaunch-helper.js'
import { RestartCoordinator } from './restart-coordinator.js'
import { drainNextTurnMessages, freezeNextTurnInbox, hasUserPending, needsResume } from './restart-idle.js'
import { superviseRestartHelper } from './restart-helper-lifecycle.js'

export const name = 'dsh-restart'
export const inject = ['tools', 'commands', 'agents', 'shell', 'sandboxPolicy']

/**
 * Auto-continue 注入消息的持久来源。
 *
 * 按官方规范: `MessageSourceMap` 是可合并扩展的联合类型, 每个生产者声明自己的 kind,
 * **没有统一的 catch-all `plugin` kind**。所以这里声明本插件专属的 kind 并 augment 进映射表,
 * 而不是往既有 kind 里塞 `plugin:${name}` 这种字符串。
 *
 * `form: 'instructions'` —— 注入的内容是让模型照做的指令。
 */
export interface RestartContinuationSource {
  readonly kind: 'plugin:dsh-restart'
  /** 注入文本取自本插件的 `continuePrompt` 配置。 */
  readonly form: 'instructions'
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /** 重启完成后由本插件注入的「继续之前未完成的工作」消息。 */
    'plugin:dsh-restart': RestartContinuationSource
  }
}

/** Plugin configuration (editable via settings.yaml and, later, the UI card). */
interface RestartConfig {
  legacyRestart: boolean
  continuePrompt: string
  /** Auto-continue: polling fallback window right after boot (ms). */
  resumeWaitMs: number
  /** Auto-continue: how long a resume marker stays valid before it is dropped (ms). */
  resumeMaxAgeMs: number
  /** @deprecated Retained only so existing settings files remain readable. */
  watchdogEnabled: boolean
  /** @deprecated The embedded watchdog is disabled and this value is ignored. */
  watchdogCooldownMs: number
  /** @deprecated The embedded watchdog is disabled and this value is ignored. */
  watchdogPollMs: number
}

const RestartConfigSchema = z.object({
  // 标 .volatile() 才会被宿主 dsh-settings 的 volatileForm 收录进「插件配置」表单；
  // 未标记的字段属于普通配置，只能在 cordis 配置文件里改，不会出现在 UI 配置页。
  legacyRestart: z.boolean().default(false).volatile(),
  continuePrompt: z.string().default('（系统已重启完成）请继续之前未完成的工作。').volatile(),
  resumeWaitMs: z.number().default(1800000),
  resumeMaxAgeMs: z.number().default(7200000),
  watchdogEnabled: z.boolean().default(false),
  watchdogCooldownMs: z.number().default(60000),
  watchdogPollMs: z.number().default(1000),
})

/**
 * dsh 0.1.7+ : 宿主从插件导出的 Config schema 派生「插件配置」表单(旧 installSection 已移除)。
 * 本地补丁:导出 Config 供宿主投影表单,命名空间即本插件的 profile entry id「dsh-restart」。
 */
export const Config = RestartConfigSchema

const DEFAULT_CONFIG: RestartConfig = {
  legacyRestart: false,
  continuePrompt: '（系统已重启完成）请继续之前未完成的工作。',
  resumeWaitMs: 1800000,
  resumeMaxAgeMs: 7200000,
  watchdogEnabled: false,
  watchdogCooldownMs: 60000,
  watchdogPollMs: 1000,
}

/**
 * 解包 volatile 配置字段。
 * 宿主按 schema 解析后，标了 .volatile() 的字段是一个带 .get() 的稳定引用
 * （见 schemastery README「Volatile configuration」），并非裸值；而代码内的
 * DEFAULT_CONFIG 回退值是裸值。统一解包成裸值，才能参与布尔判断与消息构造
 * （否则把引用对象塞进 createUserMessage，会在 structuredClone 处抛 DataCloneError）。
 */
function readVolatile<T>(value: T | { get(): T }): T {
  const box = value as { get?: unknown } | null | undefined
  return typeof box?.get === 'function' ? (value as { get(): T }).get() : (value as T)
}

/** The "process file index": boot facts for external inspection. */
const INDEX_FILENAME = 'dsh-process.json'

/** The "resume marker": the in-progress session to restore after a restart. */
const RESUME_FILENAME = 'dsh-resume.json'

/** Compatibility stop marker consumed by watchdogs detached by older releases. */
const LEGACY_WATCHDOG_STOP_FILENAME = 'dsh-stop.flag'

/** Stable identity for this loaded DSH process. */
const PROCESS_STARTED_AT = new Date(performance.timeOrigin).toISOString()

/**
 * turn/end 之后的送达余量(ms)。
 *
 * 宿主把轮末事件写进 SSE 是同步的, 但客户端渲染与断线重连后的状态对账仍要时间; 进程在这段
 * 时间里被杀, 客户端会把刚结束的那一轮判成「任务已停止」。服务端没有客户端 ACK, 只能给一个
 * 足够短又足够安全的余量 —— 它不是超时: 到点直接重启, 后续轮消息已在排程时扣下并冻结入口。
 */
const RESTART_DELIVERY_SETTLE_MS = 1000


function homeDir(): string {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
}

function indexFilePath(): string {
  return path.join(homeDir(), INDEX_FILENAME)
}

function resumeFilePath(): string {
  return path.join(homeDir(), RESUME_FILENAME)
}

/** Disable any detached watchdog that may have survived an upgrade. */
function disableLegacyWatchdog(): void {
  try {
    fs.mkdirSync(homeDir(), { recursive: true })
    fs.writeFileSync(
      path.join(homeDir(), LEGACY_WATCHDOG_STOP_FILENAME),
      'disabled by dsh-restart: embedded watchdog retired\n',
      'utf8',
    )
  } catch (error) {
    console.error('[dsh-restart] failed to disable legacy watchdog:', error)
  }
}

/** Record the in-progress sessions before restart (for auto-resume after reboot). */
function writeResumeMarker(sessionIds: string[]): void {
  try {
    fs.writeFileSync(resumeFilePath(), JSON.stringify({
      sessionIds,
      restartAt: new Date().toISOString(),
      pid: process.pid,
    }, null, 2) + '\n', 'utf8')
  } catch (error) {
    console.error('[dsh-restart] failed to write resume marker:', error)
  }
}

/** Read a session id defensively from an agent-shaped object. */
interface ResumeMarkerRecord {
  sessionIds: string[]
  /** Epoch ms of the restart that wrote this marker; undefined for legacy markers. */
  restartAt?: number
}

/** Read a session id defensively from an agent-shaped object. */
function sessionIdOf(agent: unknown): string | undefined {
  const session = (agent as { session?: { id?: unknown; header?: { id?: unknown } } } | undefined)?.session
  const id = session?.id ?? session?.header?.id
  return typeof id === 'string' && id !== '' ? id : undefined
}

interface ResumeMarkerRecord {
  sessionIds: string[]
  /** Epoch ms of the restart that wrote this marker; undefined for legacy markers. */
  restartAt?: number
}

/** Read the resume marker recorded before the last restart (list or legacy single form). */
function readResumeMarker(): ResumeMarkerRecord {
  try {
    const parsed = JSON.parse(fs.readFileSync(resumeFilePath(), 'utf8')) as {
      sessionIds?: unknown
      sessionId?: unknown
      restartAt?: unknown
    }
    const sessionIds = Array.isArray(parsed.sessionIds)
      ? parsed.sessionIds.filter((id): id is string => typeof id === 'string' && id !== '')
      : typeof parsed.sessionId === 'string' && parsed.sessionId !== ''
        ? [parsed.sessionId]
        : []
    const at = typeof parsed.restartAt === 'string' ? Date.parse(parsed.restartAt) : Number.NaN
    return Number.isFinite(at) ? { sessionIds, restartAt: at } : { sessionIds }
  } catch {
    return { sessionIds: [] }
  }
}

/** Append a line to the plugin's own debug log for diagnosing auto-continue. */
function debugLog(message: string): void {
  try {
    fs.appendFileSync(path.join(homeDir(), 'dsh-restart-auto.log'), `${new Date().toISOString()} ${message}\n`, 'utf8')
  } catch { /* best-effort */ }
}

/** Remove the resume marker once it has been consumed. */
function clearResumeMarker(): void {
  try { fs.unlinkSync(resumeFilePath()) } catch { /* already gone */ }
}

/** 重启排程期间被拦下的用户消息: 会话 id → 待重放消息。 */
const HELD_FILENAME = 'dsh-restart-held.json'

interface HeldMessages {
  sessions: Record<string, unknown[]>
}

function heldFilePath(): string {
  return path.join(homeDir(), HELD_FILENAME)
}

/** 读排程期间拦下的消息; 文件缺失或损坏时视为空表。 */
function readHeld(): HeldMessages {
  try {
    const parsed = JSON.parse(fs.readFileSync(heldFilePath(), 'utf8')) as { sessions?: unknown }
    const sessions = parsed.sessions
    if (sessions === undefined || sessions === null || typeof sessions !== 'object') return { sessions: {} }
    return { sessions: sessions as Record<string, unknown[]> }
  } catch {
    return { sessions: {} }
  }
}

/** 追加一条拦下的消息并落盘 —— 重启失败时这些消息仍能放回队列。 */
function appendHeld(sessionId: string, message: unknown): void {
  try {
    const held = readHeld()
    const list = held.sessions[sessionId] ?? []
    list.push(message)
    held.sessions[sessionId] = list
    fs.writeFileSync(heldFilePath(), JSON.stringify(held, null, 2) + '\n', 'utf8')
  } catch (error) {
    console.error('[dsh-restart] failed to persist a held message:', error)
  }
}

/** 取走并清除某个会话拦下的消息。 */
function takeHeld(sessionId: string): unknown[] {
  const held = readHeld()
  const list = held.sessions[sessionId] ?? []
  if (list.length === 0) return []
  delete held.sessions[sessionId]
  try {
    if (Object.keys(held.sessions).length === 0) fs.unlinkSync(heldFilePath())
    else fs.writeFileSync(heldFilePath(), JSON.stringify(held, null, 2) + '\n', 'utf8')
  } catch (error) {
    console.error('[dsh-restart] failed to clear held messages:', error)
  }
  return list
}

/**
 * After a restart, wait for the recorded session to be resumed (the client
 * re-opens it) and then inject one "continue" follow-up so the agent picks up
 * the interrupted work without a manual prompt. Polls the live agent registry;
 * gives up after ~60s and clears the marker.
 */
function tryAutoContinue(ctx: Context, dynamic: () => RestartConfig): void {
  const marker = readResumeMarker()
  const sessionIds = marker.sessionIds
  debugLog(`auto-continue: marker has ${sessionIds.length} session(s) ${JSON.stringify(sessionIds)}`)
  if (sessionIds.length === 0) return
  const configOf = (): RestartConfig => {
    try { return dynamic() } catch { return DEFAULT_CONFIG }
  }
  const maxAgeMs = Math.max(0, configOf().resumeMaxAgeMs ?? DEFAULT_CONFIG.resumeMaxAgeMs)
  const ageMs = marker.restartAt === undefined ? 0 : Date.now() - marker.restartAt
  if (ageMs > maxAgeMs) {
    debugLog('auto-continue: marker is stale, dropping it')
    clearResumeMarker()
    return
  }
  const pending = new Set(sessionIds)
  // Local patch (2026-09-25): polling is now only a boot-time fallback. A session
  // the client re-opens later is caught by the listener below, so the loop stops
  // after resumeWaitMs instead of deleting the marker at ~60s.
  const timers = new Set<ReturnType<typeof setTimeout>>()
  let stopCreated: (() => void) | undefined
  let done = false

  const dispose = (): void => {
    if (done) return
    done = true
    for (const timer of timers) clearTimeout(timer)
    timers.clear()
    stopCreated?.()
    stopCreated = undefined
  }

  const finish = (): void => {
    dispose()
    clearResumeMarker()
  }

  const deliver = (agent: unknown, sessionId: string, via: string): void => {
    // 先把重启排程期间拦下的用户消息放回队列: 拦下它们是为了不让 agent 在轮末自行续跑
    // (那一轮必然被重启掐断), 重启完成后按原顺序重放, 再注入继续提示。
    const held = takeHeld(sessionId)
    for (const message of held) {
      try {
        ;(agent as { send: (m: unknown, t: string, w: boolean) => void }).send(message, 'next-turn', true)
      } catch (error) {
        console.error('[dsh-restart] failed to replay a held message:', error)
      }
    }
    if (held.length > 0) {
      // 重放了用户消息: 它本身就是唤醒源, 再注入「继续」只会让 agent 多跑一轮空转。
      debugLog(`auto-continue: replayed ${held.length} held message(s) for ${sessionId}, skipping the continuation prompt`)
      pending.delete(sessionId)
      if (pending.size === 0) {
        debugLog('auto-continue: all sessions continued')
        finish()
      }
      return
    }
    // 队列里已经排着真实用户输入时不再注入「继续」: 用户消息本身就是唤醒源, 先注入只会让
    // agent 跑一轮空转、把用户消息挤到下一轮(用户看到的「收到两个消息, 回送那条在后面」)。
    if (hasUserPending(agent as never)) {
      debugLog(`auto-continue: user input already queued for ${sessionId}, skipping the continuation prompt`)
      pending.delete(sessionId)
      if (pending.size === 0) {
        debugLog('auto-continue: all sessions continued')
        finish()
      }
      return
    }
    debugLog(`auto-continue: agent for ${sessionId} is live (${via}), following up`)
    try {
      ;(agent as { followup: (message: unknown) => unknown }).followup(createUserMessage({
        content: [{ type: 'text', text: configOf().continuePrompt }],
        source: { kind: 'plugin:dsh-restart', form: 'instructions' },
      }))
    } catch (error) {
      console.error('[dsh-restart] auto-continue failed:', error)
      debugLog(`auto-continue: followup error for ${sessionId}: ${String(error)}`)
      return
    }
    pending.delete(sessionId)
    if (pending.size === 0) {
      debugLog('auto-continue: all sessions continued')
      finish()
    }
  }

  // Primary path: the client may re-open an interrupted session at any later time.
  const onCreate = ctx.on as unknown as (
    event: string,
    listener: (payload: { agent?: unknown }) => void,
  ) => () => void
  stopCreated = onCreate('agent/created', (payload) => {
    const sessionId = sessionIdOf(payload?.agent)
    if (sessionId === undefined || !pending.has(sessionId)) return
    deliver(payload.agent, sessionId, 'agent/created')
  })

  const scan = (): void => {
    for (const sessionId of [...pending]) {
      const agent = ctx.agents.get(sessionId as never)
      if (agent !== undefined) deliver(agent as unknown, sessionId, 'poll')
    }
  }

  scan()
  if (pending.size > 0) {
    const deadline = Date.now() + (configOf().resumeWaitMs ?? DEFAULT_CONFIG.resumeWaitMs)
    const tick = (): void => {
      scan()
      if (pending.size === 0 || done) return
      if (Date.now() >= deadline) {
        debugLog(`auto-continue: polling window over, still waiting for a re-open of ${pending.size} session(s) ${JSON.stringify([...pending])}`)
        return
      }
      timers.add(setTimeout(tick, 500))
    }
    timers.add(setTimeout(tick, 500))
    // Final safety net: drop a marker that no session ever claimed.
    timers.add(setTimeout(() => {
      if (pending.size === 0) return
      debugLog(`auto-continue: gave up after ${Math.round(maxAgeMs / 1000)}s, ${pending.size} session(s) never resumed: ${JSON.stringify([...pending])}`)
      finish()
    }, Math.max(0, maxAgeMs - ageMs)))
  }

  ctx.effect(() => () => dispose())
}

/** Quote one argv element for a cmd-runnable command line. */
function quoteArg(value: string): string {
  return /[\s"]/.test(value) ? '"' + value.replace(/"/g, '\\"') + '"' : value
}

/** Reconstruct the launch command line from the running node process. */
function launchCommandLine(): string {
  return [process.execPath, ...process.execArgv, ...process.argv.slice(1)]
    .map(quoteArg)
    .join(' ')
}

/** Write pid + cwd + command line at boot (kept for external inspection). */
function writeProcessIndex(): void {
  try {
    const file = indexFilePath()
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify({
      pid: process.pid,
      cwd: process.cwd(),
      commandLine: launchCommandLine(),
      execPath: process.execPath,
      execArgv: process.execArgv,
      argv: process.argv.slice(1),
      startedAt: PROCESS_STARTED_AT,
    }, null, 2) + '\n', 'utf8')
  } catch (error) {
    console.error('[dsh-restart] failed to write process index:', error)
  }
}

interface RestartInfo {
  ok: boolean
  pid: number
  cwd: string
  commandLine: string
  delayMs: number
  logOut: string
  logErr: string
  via?: 'launchd'
  launchdLabel?: string
}

const restartCoordinator = new RestartCoordinator<RestartInfo>()

/**
 * launchd 托管检测。
 *
 * 背景: 本机 web profile 由 launchd KeepAlive 托管(com.lanws.dsh-web)。若按
 * 插件原生的「派生 detached helper 抢端口」路径重启, 新进程与 launchd 拉起的
 * 进程会同时争抢监听端口(EADDRINUSE), 且插件的 supervisor 探测只覆盖 systemd,
 * 认不出 launchd, 检测救不了。
 *
 * 判据: launchd 派生的进程环境里带 XPC_SERVICE_NAME=<label>, 这是 launchd 托管的
 * 权威标记 —— 比「探 launchctl print 是否存在该 label」更准(后者在进程并非由
 * 该 label 拉起时会误判), 也无需猜测 label 名。
 */
function launchdServiceName(): string | undefined {
  const name = process.env.XPC_SERVICE_NAME
  return typeof name === 'string' && name !== '' ? name : undefined
}

/**
 * 重启元信息(不调度任何重启)。给「等轮末再重启」的路径用: 工具要立刻把结果交回模型,
 * 但真正的 kickstart 必须等到本轮结束之后。
 */
function pendingRestartInfo(): RestartInfo {
  const label = launchdServiceName()
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined
  const target = label === undefined ? undefined : uid === undefined ? label : `gui/${uid}/${label}`
  return {
    ok: true,
    pid: process.pid,
    cwd: process.cwd(),
    commandLine: launchCommandLine(),
    delayMs: 0,
    logOut: path.join(homeDir(), 'logs', 'dsh-web-stdout.log'),
    logErr: path.join(homeDir(), 'logs', 'dsh-web-stderr.log'),
    via: target === undefined ? undefined : 'launchd',
    launchdLabel: target,
  }
}

/**
 * 经 launchd 重启: kickstart -k 会让 launchd 停掉当前进程并按原样拉起新的,
 * 环境由 service.sh 从钥匙串重建。插件不派生任何替代进程, 因此不会与 launchd
 * 抢端口 —— 这正是本机 web profile 需要的唯一正确路径(与 dsh-web-restart 同源)。
 */
function launchRestartViaLaunchd(delayMs: number): RestartInfo | undefined {
  const label = launchdServiceName()
  if (label === undefined)
    return undefined
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined
  const target = uid === undefined ? label : `gui/${uid}/${label}`
  // 预检 label 是否可寻址: 不可寻址就别等了, 直接退回原生路径。
  const probe = spawnSync('launchctl', ['print', target], {
    encoding: 'utf8',
    timeout: 5000,
  })
  if (probe.error || probe.status !== 0) {
    const detail = probe.error ? String(probe.error) : `exit=${probe.status} ${probe.stderr ?? ''}`
    debugLog('launchd label not addressable: ' + detail)
    return undefined
  }
  // 必须延迟再 kickstart: kickstart -k 会把本进程 SIGKILL 掉, 立即执行的话
  // 工具结果与本轮回复都来不及送达(实测: 消息没回送, 只能靠人再发一条)。
  // delayMs 正是为此存在的 —— 先把结果交出去, 到点再重启。
  const wait = Math.max(0, delayMs)
  const timer = setTimeout(() => {
    try {
      const result = spawnSync('launchctl', ['kickstart', '-k', target], {
        encoding: 'utf8',
        timeout: 30000,
      })
      if (result.error || result.status !== 0) {
        const detail = result.error ? String(result.error) : `exit=${result.status} ${result.stderr ?? ''}`
        debugLog('launchd kickstart failed: ' + detail)
      }
    }
    catch (error) {
      debugLog('launchd kickstart threw: ' + String(error))
    }
  }, wait)
  // 定时器不阻止进程退出 —— 但它必须触发, 所以不能 unref; 进程本来就要被 kickstart 杀掉。
  void timer
  debugLog(`launchd kickstart scheduled in ${wait}ms: ${target}`)
  return {
    ok: true,
    pid: process.pid,
    cwd: process.cwd(),
    commandLine: launchCommandLine(),
    delayMs: wait,
    logOut: path.join(homeDir(), 'logs', 'dsh-web-stdout.log'),
    logErr: path.join(homeDir(), 'logs', 'dsh-web-stderr.log'),
    via: 'launchd',
    launchdLabel: target,
  }
}

/**
 * Node-native self-restart. Spawns a detached helper that relaunches DSH after
 * the current process has exited and released its port, then schedules the
 * current process's own exit.
 */
function launchRestart(delayMs: number): RestartInfo {
  const argv = [...process.execArgv, ...process.argv.slice(1)]
  const cwd = process.cwd()
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
  const logOut = path.join(os.tmpdir(), `dsh-restart-${stamp}.out.log`)
  const logErr = path.join(os.tmpdir(), `dsh-restart-${stamp}.err.log`)
  const helperPath = path.join(os.tmpdir(), `dsh-restart-helper-${process.pid}-${Date.now()}.cjs`)

  // Detached helper: waits for the old process to release its port, then spawns
  // the new DSH with the same argv + cwd, output appended to the log files.
  // Written to a temp .cjs rather than passed via `node -e`, because the shared
  // relaunch helper contains quoting that does not survive an inline argument.
  const helperCode = [
    "const { spawn, spawnSync } = require('node:child_process')",
    "const fs = require('node:fs')",
    "const os = require('node:os')",
    "const path = require('node:path')",
    relaunchHelperSource(),
    `const argv = ${JSON.stringify(argv)}`,
    `const cwd = ${JSON.stringify(cwd)}`,
    `const logOut = ${JSON.stringify(logOut)}`,
    `const logErr = ${JSON.stringify(logErr)}`,
    `const selfPath = ${JSON.stringify(helperPath)}`,
    `const delay = ${delayMs + 800}`,
    'setTimeout(() => {',
    '  try {',
    '    relaunchDsh(process.execPath, argv, cwd, logOut, logErr)',
    '  } catch (e) {',
    "    try { fs.appendFileSync(logErr, new Date().toISOString() + ' relaunch failed: ' + String(e && e.stack || e) + '\\n', 'utf8') } catch {}",
    '  } finally {',
    '    try { fs.unlinkSync(selfPath) } catch {}',
    '    process.exit(0)',
    '  }',
    '}, delay)',
  ].join('\n')

  fs.writeFileSync(helperPath, helperCode, 'utf8')
  const helper = spawn(process.execPath, [helperPath], {
    detached: true,
    stdio: 'ignore',
    env: process.env,
    windowsHide: true,
  })
  const info: RestartInfo = {
    ok: true,
    pid: process.pid,
    cwd,
    commandLine: launchCommandLine(),
    delayMs,
    logOut,
    logErr,
  }
  superviseRestartHelper(helper, {
    delayMs,
    exit: () => process.exit(0),
    onError: (error) => {
      restartCoordinator.release(info)
      try { fs.unlinkSync(helperPath) } catch { /* helper never owned cleanup */ }
      console.error('[dsh-restart] failed to spawn restart helper:', error)
      debugLog(`restart helper spawn failed: ${String(error)}`)
    },
  })
  return info
}

function restart(delayMs: number): RestartInfo {
  return restartCoordinator.claim(() => {
    // launchd 托管时必须让 launchd 来重启 —— 自派生进程会与 KeepAlive 抢端口。
    if (launchdServiceName() !== undefined) {
      const viaLaunchd = launchRestartViaLaunchd(delayMs)
      if (viaLaunchd !== undefined)
        return viaLaunchd
      // kickstart 失败时退回原生路径, 至少让用户拿到可用的重启路径。
    }
    return launchRestart(delayMs)
  }).value
}

interface WebRestartRequest {
  socket: { remoteAddress?: string }
  headers: { origin?: string; host?: string }
}

function isLoopbackWebRequest(req: WebRestartRequest): boolean {
  const address = req.socket.remoteAddress
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

/** Accept the privileged restart action only from this Web host on loopback. */
function isTrustedWebRestart(req: WebRestartRequest): boolean {
  if (!isLoopbackWebRequest(req)) return false
  const { origin, host } = req.headers
  if (typeof origin !== 'string' || typeof host !== 'string') return false
  try {
    const parsed = new URL(origin)
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.host === host
  } catch {
    return false
  }
}

/** 重启后需要注入「继续」提示的会话：跑过任务、且当前轮仍在运行。 */
function runningSessionIds(ctx: Context): string[] {
  // 正在跑 = 有轮次在跑 = 跑过任务。空白会话与已结束的会话恒为 idle, 不会被恢复,
  // 也就不会在重启后凭空多出一个未命名会话。
  return [...new Set(
    ctx.agents.roots()
      .filter(agent => needsResume(agent.status))
      .map(agent => String(agent.id)),
  )]
}

/**
 * 等「发起重启的那个会话的当前轮」结束后再重启(2026-11-04 三次修正)。
 *
 * 只等发起会话, 不等所有会话: 本机常同时有多个会话在跑(后台任务、子代理、另一个窗口的
 * 对话), 等它们全部空闲会把重启无限推迟。其他会话若被打断, 由重启后的 auto-continue 按
 * 「跑过任务且轮在运行中」的判据恢复 —— 那正是 continue 提示存在的意义。
 *
 * 触发点用 `turn/end` 而不是 `agent/turn-stopping`: 后者在最后一个 step 结束时触发, 此时
 * agent-loop 还没 append `turn/end`, 从这里起倒计时会让进程在本轮落盘与回送之前退出。
 *
 * 后续轮消息在排程时(工具 execute 的同步栈)就被扣下并冻结 inbox 入口, 而不是等 fire:
 * 宿主在发布 turn/end 的 session/event 观察者期间禁止 session.append 重入, 而 inbox.splice
 * 必须写 agent/inbox/spliced 事件, 在 fire 里清空队列必然抛错(2026-11-06 实测日志:
 * 「session append cannot reenter while another append is being published」)。队列没清掉时
 * agent-loop 在 turn/end 之后看到「inbox.hasPending」会立刻开下一轮, 那一轮被重启掐断。
 *
 * 因此 fire 之后只留 RESTART_DELIVERY_SETTLE_MS 的送达余量, **不再等 whenIdle**: 用户
 * 口径是「只等当前轮跑完就触发」, turn/end 就是当前轮结束, 后续轮入口已冻结, 不需要也
 * 不应该再等一轮。maxWaitMs 只作兜底。
 *
 * 没有发起会话(UI 触发)或它当前没在跑时直接排程 —— 没有需要等的轮次。
 *
 * 恢复名单在发出 fire 的那一刻统计: 调度时的快照会过时(调度到 fire 之间可能有人开跑),
 * 等到收尾之后再算又太晚(agent 已切回 idle, 被打断的会话会被漏掉)。名单即「fire 时仍在跑」
 * 的会话 —— 它们正是这次重启会打断、需要注入「继续」的任务。
 */
function scheduleRestartAfterTurnEnd(ctx: Context, initiatorId: string | undefined, maxWaitMs: number): void {
  let fired = false
  let settled = false
  let dispose: (() => void) | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let settleTimer: ReturnType<typeof setTimeout> | undefined
  let restoreInboxGate: (() => void) | undefined

  const initiator = initiatorId === undefined ? undefined : ctx.agents.get(initiatorId as never) as {
    id?: unknown
    status?: string
    session?: unknown
    inbox?: {
      readonly nextTurn: readonly unknown[]
      readonly nextStep: readonly unknown[]
      splice: (target: 'next-turn' | 'next-step', start: number, deleteCount: number, inserted: unknown[]) => unknown[]
    }
    send?: (message: unknown, target: unknown, wakeup: unknown) => void
  } | undefined
  const heldSessionId = String(initiator?.id ?? initiatorId ?? '')
  const originalSend = initiator?.send

  /**
   * 重启已排程: 拦下这个会话经 Agent.send 进来的新消息。
   *
   * send 还会 wakeDriver, 在 idle 时直接开一轮; 整条替换掉才不会留下一个必然被重启掐断的空轮。
   * 不经过 send 的插入由 holdPendingInbox 的 inbox 闸门兜住。拦下的消息落盘, 由重启后的
   * auto-continue 按原顺序重放。
   */
  const holdIncoming = (): void => {
    if (initiator === undefined || typeof originalSend !== 'function') return
    initiator.send = function (this: unknown, message: unknown): void {
      appendHeld(heldSessionId, message)
      debugLog('restart-after-turn-end: held a message while the restart is pending')
    }
  }

  /**
   * 排程时扣下已排队等待后续轮的消息, 并冻结后续轮入口。
   *
   * 这一步必须在工具 execute 的同步栈里做: turn/end 的 session/event 监听器正处于
   * session.append 的发布期, inbox.splice 会撞上重入保护(见本函数 JSDoc)。冻结后排程期间
   * 任何 next-turn 插入都不写 inbox, 本轮结束时 hasPending 为 false, agent-loop 不会再开一轮。
   */
  const holdPendingInbox = (): void => {
    if (initiator?.inbox === undefined) return
    try {
      const held = drainNextTurnMessages(initiator.inbox)
      for (const message of held) appendHeld(heldSessionId, message)
      if (held.length > 0) {
        debugLog(`restart-after-turn-end: held ${held.length} queued message(s) at schedule time`)
      }
    } catch (error) {
      debugLog('restart-after-turn-end: failed to drain the next-turn inbox: ' + String(error))
    }
    restoreInboxGate = freezeNextTurnInbox(initiator.inbox, (message) => {
      appendHeld(heldSessionId, message)
      debugLog('restart-after-turn-end: held an incoming message while the restart is pending')
    })
  }

  /** 重启没发生: 先恢复投递通道, 再把拦下的消息放回队列, 不让它们滞留在暂存里。 */
  const releaseHeld = (): void => {
    if (initiator !== undefined && typeof originalSend === 'function') initiator.send = originalSend
    // 必须先解冻: 回放走 send → inbox.splice, 闸门还在会把消息又拦回暂存。
    restoreInboxGate?.()
    restoreInboxGate = undefined
    for (const message of takeHeld(heldSessionId)) {
      try {
        originalSend?.call(initiator, message, 'next-turn', true)
      } catch {
        // 队列可能已随宿主收尾关闭; 消息已落盘, 下次启动重放。
      }
    }
  }

  const restartNow = (reason: string): void => {
    if (settled) return
    settled = true
    if (settleTimer !== undefined) clearTimeout(settleTimer)
    debugLog('restart-after-turn-end: restarting (' + reason + ')')
    try {
      restart(0)
    } catch (error) {
      debugLog('restart-after-turn-end: restart failed: ' + String(error))
      releaseHeld()
    }
  }

  const fire = (reason: string): void => {
    if (fired) return
    fired = true
    try {
      dispose?.()
    } catch {
      // 监听器可能已随宿主收尾释放, 不影响重启。
    }
    if (timer !== undefined) clearTimeout(timer)
    debugLog('restart-after-turn-end: firing (' + reason + ')')
    // 恢复名单在发出 fire 的这一刻统计: 调度时的快照会过时(调度到 fire 之间可能有人开跑),
    // 等到收尾之后再算又太晚(agent 已切回 idle, 被打断的会话会被漏掉)。名单即「fire 时仍在
    // 跑」的会话 —— 它们正是这次重启会打断、需要注入「继续」的任务。
    try {
      // 有暂存消息的会话也要进恢复名单: auto-continue 靠它重放, 漏掉会让消息滞留。
      const heldSessions = Object.keys(readHeld().sessions)
      const latest = [...new Set([...runningSessionIds(ctx), ...heldSessions])]
      if (latest.length > 0) writeResumeMarker(latest)
      else clearResumeMarker()
      debugLog('restart-after-turn-end: resume marker set ' + JSON.stringify(latest))
    } catch (error) {
      debugLog('restart-after-turn-end: marker refresh failed: ' + String(error))
    }
    // 主路径: turn/end 已到 = 当前轮结束。不再等 whenIdle(它会把后续轮次也算进来),
    // 只留一个送达余量让本轮回复写进 SSE 并渲染; 后续轮入口已冻结, 不会再有下一轮。
    const settleThenRestart = (): void => {
      if (settled) return
      settleTimer = setTimeout(() => {
        if (!settled) restartNow('idle')
      }, RESTART_DELIVERY_SETTLE_MS)
    }
    settleThenRestart()
    // 兜底: 当前轮长时间不结束(死循环/超长任务)时, 到点强制重启。
    timer = setTimeout(() => restartNow('timeout'), Math.max(6000, Math.floor(maxWaitMs)))
  }

  holdPendingInbox()
  holdIncoming()
  if (initiator === undefined || initiator.session === undefined || initiator.status !== 'running') {
    fire('no-active-turn')
    return
  }
  const session = initiator.session
  dispose = (ctx.on as (event: string, listener: (...args: unknown[]) => void) => () => void)(
    'session/event',
    (candidate: unknown, event: unknown) => {
      if (candidate !== session) return
      if ((event as { type?: string } | undefined)?.type !== 'turn/end') return
      fire('turn-end')
    },
  )
  timer = setTimeout(() => fire('timeout'), Math.max(6000, Math.floor(maxWaitMs)))
}

/**
 * Legacy restart (PowerShell + WMI + taskkill), kept for compatibility: reads
 * the process index, writes a helper .ps1, launches it detached via WMI, and
 * lets it taskkill the tree before relaunching via cmd /c.
 */
function buildLegacyScript(indexPath: string, delayMs: number): string {
  const indexPathLiteral = indexPath.replace(/'/g, "''")
  return `$ErrorActionPreference = 'Stop'
$indexPath = '${indexPathLiteral}'
if (-not (Test-Path -LiteralPath $indexPath)) { throw "process index not found: $indexPath" }
$idx = Get-Content -LiteralPath $indexPath -Raw | ConvertFrom-Json
$pid0 = [int]$idx.pid
$cwd = [string]$idx.cwd
$cmdline = [string]$idx.commandLine
if (-not (Get-Process -Id $pid0 -ErrorAction SilentlyContinue)) { throw "recorded pid $pid0 is not alive" }
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$logOut = Join-Path $env:TEMP ("dsh-restart-" + $stamp + ".out.log")
$logErr = Join-Path $env:TEMP ("dsh-restart-" + $stamp + ".err.log")
$cwdB64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($cwd))
$cmdB64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($cmdline))
$logOutB64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($logOut))
$logErrB64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($logErr))
$helperTemplate = @'
$ErrorActionPreference = 'Continue'
$nodePid = __PID__
$cwdB64 = '__CWDB64__'
$cmdB64 = '__CMDB64__'
$logOutB64 = '__LOGOUTB64__'
$logErrB64 = '__LOGERRB64__'
$delayMs = __DELAY__
$cwd = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($cwdB64))
$cmdline = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($cmdB64))
$logOut = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($logOutB64))
$logErr = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($logErrB64))
Start-Sleep -Milliseconds $delayMs
taskkill /F /T /PID $nodePid 2>&1 | Out-Null
Start-Sleep -Milliseconds 500
try {
  Start-Process -FilePath 'cmd.exe' -ArgumentList '/d','/s','/c', $cmdline -WorkingDirectory $cwd -WindowStyle Hidden -RedirectStandardOutput $logOut -RedirectStandardError $logErr
} catch {
  Invoke-CimMethod Win32_Process -MethodName Create -Arguments @{ CommandLine = $cmdline; CurrentDirectory = $cwd } | Out-Null
}
'@
$helper = $helperTemplate.Replace('__PID__', [string]$pid0).Replace('__CWDB64__', $cwdB64).Replace('__CMDB64__', $cmdB64).Replace('__LOGOUTB64__', $logOutB64).Replace('__LOGERRB64__', $logErrB64).Replace('__DELAY__', [string]${delayMs})
$helperPath = Join-Path $env:TEMP 'dsh-restart-helper.ps1'
Set-Content -LiteralPath $helperPath -Value $helper -Encoding UTF8
$launch = 'pwsh.exe -NoProfile -NonInteractive -File "' + $helperPath + '"'
$r = Invoke-CimMethod Win32_Process -MethodName Create -Arguments @{ CommandLine = $launch }
$result = [ordered]@{ pid = $pid0; cwd = $cwd; commandLine = $cmdline; delayMs = ${delayMs}; helperReturnValue = [int]$r.ReturnValue; helperPid = [int]$r.ProcessId; logOut = $logOut; logErr = $logErr }
$result | ConvertTo-Json -Compress`
}

/** Run the legacy PowerShell/WMI restart through the shell service. */
async function restartLegacy(ctx: Context, delayMs: number, policy: unknown): Promise<unknown> {
  const request: Record<string, unknown> = {
    command: buildLegacyScript(indexFilePath(), delayMs),
    timeoutMs: 30000,
  }
  if (policy !== undefined) request.sandboxPolicy = policy
  const spec = ctx.shell.resolve(request as never)
  // DSH 0.2 的 shell 服务把执行拆成 prepare/execute: resolve 补默认值,
  // execute 返回句柄, 前台结果由句柄的 result() 投影给出。
  const execution = await ctx.shell.execute(spec)
  const result = await execution.result()
  const stdout = result.stdout && typeof result.stdout.text === 'string' ? result.stdout.text : ''
  const stderr = result.stderr && typeof result.stderr.text === 'string' ? result.stderr.text : ''
  if (result.exitCode !== 0) {
    return { ok: false, error: 'legacy restart failed', exitCode: result.exitCode, stdout, stderr }
  }
  try {
    return { ok: true, ...JSON.parse(stdout.trim()) }
  } catch {
    return { ok: false, error: 'failed to parse legacy restart output', stdout, stderr }
  }
}

export function apply(ctx: Context, config: RestartConfig): void {
  debugLog(`apply: start pid=${process.pid}`)
  try {
    writeProcessIndex()
    debugLog('apply: index written')
  } catch (error) {
    debugLog('apply: writeProcessIndex THREW: ' + String(error))
  }
  disableLegacyWatchdog()
  // 宿主从本插件导出的 Config schema 派生配置页, 并把解析后的配置作为第二个参数传进来;
  // 配置变化会让该 fiber 重新 apply, 所以闭包读到的始终是当前值。旧 installSection 已随
  // DSH 0.2 移除, 保留它只会抛错并被吞掉、让配置恒为默认值。
  const dynamic = (): RestartConfig => {
    // config 来自宿主解析结果：两个 volatile 字段是带 .get() 的引用对象，先解包成裸值，
    // 下游的布尔判断与 createUserMessage 才是普通数据。config 缺省时退回默认值。
    const source = (config ?? DEFAULT_CONFIG) as RestartConfig
    return {
      ...DEFAULT_CONFIG,
      ...source,
      legacyRestart: readVolatile(source.legacyRestart),
      continuePrompt: readVolatile(source.continuePrompt),
    }
  }

  try {
    tryAutoContinue(ctx, dynamic)
    debugLog('apply: auto-continue scheduled')
  } catch (error) {
    debugLog('apply: tryAutoContinue THREW: ' + String(error))
  }
  // The restart bundle may mount before the Web host. A one-shot ctx.get()
  // therefore makes the Settings button permanently unavailable on that boot.
  // Inject the optional service so the route follows the Web server lifetime.
  ctx.inject(['webServer'], (webCtx) => {
    const webServer = webCtx.webServer as { register: (route: WebRoute) => () => void }
    webCtx.effect(() => webServer.register({
      kind: 'exact',
      path: '/plugins/dsh-restart/restart',
      handler: (req, res) => {
        if (req.method === 'GET') {
          if (!isLoopbackWebRequest(req)) {
            res.writeHead(403)
            res.end('forbidden')
            return
          }
          res.writeHead(200, {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
          })
          res.end(JSON.stringify({ pid: process.pid, startedAt: PROCESS_STARTED_AT }))
          return
        }
        if (req.method !== 'POST') {
          res.writeHead(405, { allow: 'GET, POST' })
          res.end('method not allowed')
          return
        }
        if (!isTrustedWebRestart(req)) {
          res.writeHead(403)
          res.end('forbidden')
          return
        }
        const sessionIds = runningSessionIds(ctx)
        if (sessionIds.length > 0) writeResumeMarker(sessionIds)
        const result = restart(2000)
        res.writeHead(202, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        })
        res.end(JSON.stringify({ ...result, sessionIds }))
      },
    }), 'dsh-restart: restart route')
  })

  try {
    ctx.tools.register(defineTool({
    name: 'restart_harness',
    description:
      '重启整个 DeepSeek Harness 进程，用于重新加载插件与配置（profile 的 cordis 组合、settings 等）。'
      + '**无必填参数**：直接调用（传空对象）即按推荐默认执行，无需先想传什么。'
      + '默认 waitForTurnEnd=true：本工具立即返回，真正的重启排在发起重启的会话当前轮结束之后，'
      + '因此不会掐断本轮；其他正在跑的会话会被打断，重启后自动注入继续提示恢复。'
      + '重启完成后自动注入「请继续之前未完成的工作」恢复会话。'
      + 'waitForTurnEnd=false 退回旧的固定延迟行为（此时调用后本轮不要再发起工具调用）。'
      + '返回旧进程 pid、cwd、命令行与日志文件路径。',
    parameters: {
      waitForTurnEnd: { type: 'boolean', description: '等本轮结束再重启（默认 true）：工具立即返回，重启排在发起重启的会话当前轮结束之后；其他正在跑的会话会被打断，重启后自动继续。' },
      maxWaitMs: { type: 'number', description: 'waitForTurnEnd 的最长等待毫秒数，超时强制重启，默认 300000（5 分钟；长轮次与后台任务需要更长等待，过早强制会掐断执行）。' },
      delayMs: { type: 'number', description: '固定延迟重启（仅 waitForTurnEnd=false 时生效），默认且不低于 6000。' },
    },
    output: {
      schema: { type: 'json' },
      render(_args, value) {
        return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
      },
    },
    async execute(args, exec) {
      const a = (args ?? {}) as { delayMs?: number; waitForTurnEnd?: boolean; maxWaitMs?: number }
      // 下限 6000ms: 工具结果送达后还要留出模型生成这一轮文字回复并推到客户端的
      // 时间 —— 太短会出现「重启已执行, 但本轮消息没回送」, 只能靠人再发一条。
      const delayMs = Number(a.delayMs) > 0 ? Math.max(6000, Math.floor(Number(a.delayMs))) : 6000
      // 恢复「正在跑」或「inbox 还留有排队待办」的会话；完全 idle 且无待办的会话
      // 留给客户端重开时处理（它们没有未完成的工作需要续）。
      const sessionIds = runningSessionIds(ctx)
      if (sessionIds.length > 0) writeResumeMarker(sessionIds)
      // 默认路径(2026-10-30): 等当前轮结束即重启 —— 比固定延迟灵敏(短回复不必白等),
      // 也比 whenIdle 稳(排程后新消息被暂存, 不会拖住重启, 重启后按原顺序重放)。
      const waitForTurnEnd = a.waitForTurnEnd !== false
      if (waitForTurnEnd && !dynamic().legacyRestart) {
        const maxWaitMs = Number(a.maxWaitMs) > 0 ? Math.floor(Number(a.maxWaitMs)) : 300000
        scheduleRestartAfterTurnEnd(ctx, sessionIdOf(exec?.agent), maxWaitMs)
        return { ...pendingRestartInfo(), sessionIds, mode: 'after-turn-end', maxWaitMs }
      }
      if (dynamic().legacyRestart) {
        let policy: unknown
        if (exec?.agent?.session) {
          try { policy = ctx.sandboxPolicy.resolve({ session: exec.agent.session }) } catch { policy = undefined }
        }
        const result = await restartLegacy(ctx, delayMs, policy)
        return { ...(result as object), sessionIds }
      }
      return { ...restart(delayMs), sessionIds }
    },
  }))
    debugLog('apply: restart_harness tool registered')
  } catch (error) {
    debugLog('apply: tools.register THREW: ' + String(error))
  }

  try {
    ctx.commands.register({
    name: 'restart',
    description: '重启 DeepSeek Harness（重载插件与配置）',
    recordInput: false,
    async handler(invocation) {
      // Only resume sessions that were mid-turn (running); idle conversations stay put.
      const sessionIds = runningSessionIds(ctx)
      if (sessionIds.length > 0) writeResumeMarker(sessionIds)
      let result: unknown
      if (dynamic().legacyRestart) {
        let policy: unknown
        if (invocation?.agent?.session) {
          try { policy = ctx.sandboxPolicy.resolve({ session: invocation.agent.session }) } catch { policy = undefined }
        }
        result = await restartLegacy(ctx, 2000, policy)
      } else {
        result = restart(2000)
      }
      const r = result as {
        ok?: boolean
        pid?: number
        delayMs?: number
        logOut?: string
        error?: string
        via?: 'launchd' | 'native'
        launchdLabel?: string
      }
      if (r.ok === false) {
        return { kind: 'error', text: r.error ?? '重启失败' }
      }
      return {
        kind: 'success',
        text: r.via === 'launchd'
          ? `重启已安排：launchd 将重启 DSH（${r.launchdLabel}），PID ${r.pid} 即将退出，将恢复 ${sessionIds.length} 个会话`
          : `重启已安排：DSH 进程 PID ${r.pid} 将在约 ${r.delayMs}ms 后重启，将恢复 ${sessionIds.length} 个会话，新进程日志见 ${r.logOut}`,
      }
    },
  })
    debugLog('apply: restart command registered')
  } catch (error) {
    debugLog('apply: commands.register THREW: ' + String(error))
  }

  debugLog('apply: complete')
}
