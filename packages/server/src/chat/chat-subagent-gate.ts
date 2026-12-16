/**
 * 子 Agent 工程门禁 / 决策 / 报错判定纯函数簇。
 *
 * 从 routes/chat.ts 外迁：纯正则、字符串模板与轨迹投影，不碰 DB、模块级 Map 或全局状态；
 * 轨迹类型来自 chat-agent-types，运行模式解析来自 project-runner。
 */
import type { AgentToolTrace } from './chat-agent-types.js'
import type { TaskPhase } from '../agent/agent-protocol.js'
import { resolveProjectExecMode } from '../project/project-runner.js'

export function formatAskParentMessage(input: {
  question: string
  context?: string
  options?: string
  recommendation?: string
  target?: string
}): string {
  const question = String(input.question ?? '').trim()
  if (!question) return ''
  const lines = [input.target ? `【申请协作】希望「${input.target.trim()}」配合` : '【需要主 Agent 决策】', `【问题】${question}`]
  const context = String(input.context ?? '').trim()
  if (context) lines.push(`【当前进度与卡点】${context}`)
  const options = String(input.options ?? '').trim()
  if (options) lines.push(`【可选方向】${options}`)
  const recommendation = String(input.recommendation ?? '').trim()
  if (recommendation) lines.push(`【我的建议】${recommendation}`)
  lines.push('【需要你给出】明确判断、下一步动作、不要做什么、以及怎么验收')
  return lines.join('\n')
}

/**
 * 工程类子任务必须拿到“测试/构建通过”的可核验证据才算交付。
 * 这里只识别会改动产物或运行工程的意图；资料检索、对比、总结不进入门禁。
 */
export function shouldRequireEngineeringVerification(prompt: string, acceptance = ''): boolean {
  if (resolveProjectExecMode() !== 'local') return false
  const text = `${prompt}\n${acceptance}`
  /**
   * 只读任务优先判非工程：提示里出现“部署备忘”“脚本说明”“接口文档”这类
   * 文件名/文档名，不能把“读文件并给建议”误判成要改代码、跑构建。
   * 只有同时出现真正的写/跑动作时才保留工程门禁。
   */
  const readOnly =
    /(只读|仅读|只做读取|仅做读取|只检查|仅检查|不要修改|禁止修改|严禁修改|不得修改|不可修改|不要改动|不要创建|不要删除|不修改任何文件)/i.test(
      text,
    )
  const actualWriteOrRun =
    /(改代码|修改代码|改这个|修改文件|写入文件|创建文件|删除文件|移动文件|重命名文件|写代码|生成代码|跑测试|运行测试|执行测试|执行构建|跑构建|编译代码|启动服务|部署服务|部署应用|修复(?:代码|实现|文件|bug|问题))/i.test(
      text,
    )
  if (readOnly && !actualWriteOrRun) return false
  // 只认真实的工程动作，不能因为正文里出现“测试夹具/测试数据”这类名词就把
  // 资料读取任务误判成必须跑构建。否则文档任务会被自检门禁反复拦截并标 failed。
  return /(开发|实现|编写|新增|修复|改造|重构|搭建|创建|写代码|生成代码|接口|页面|组件|脚本|跑测试|运行测试|测试通过|写测试|补测试|构建|编译|部署|启动服务|启动项目|启动应用|bug|报错)/i.test(text)
}

/**
 * 后台“回答问题/跨岗协作”轮里，父 Agent 用 agent_task 答复等待中的员工时必须
 * 转入后台续跑：父回合不能同步等到员工做完，否则旧任务被收尾、新 run 没有
 * 任务行，团队面板会误判为失败；也没有独立汇总轮，结论只能整段弹出。
 * 普通前台对话仍保留调用方原本的同步/后台选择，避免改变既有行为。
 */
export function shouldRunAgentTaskInBackground(
  requested: unknown,
  forceFromWake = false,
  engineeringTask = false,
): boolean {
  // 工程任务可能反复改代码、跑测试、自修到通过，不能占住父 Agent 的前台工具调用
  // 让界面一直停在“执行中”。默认转后台，由完成/失败事件唤醒父 Agent 处理；
  // 普通问答/资料任务仍保留同步续跑，父 Agent 可以当轮直接拿结果。
  return engineeringTask || forceFromWake || requested === true || requested === 'true'
}

function isVerificationCommand(command: string): boolean {  const trimmed = command.trim()
  if (!trimmed) return false
  // 允许先 cd 到子目录再跑，例如 `cd packages/server && pnpm test`。
  const runner = /(?:^|&&|;|\|\|)\s*(?:sudo\s+)?(?:npm|pnpm|yarn|npx|bun|node|go|cargo|mvn|gradle|dotnet|pytest|vitest|jest|tsc|eslint|ruff|mypy|make)\b/i.test(trimmed)
  if (!runner) return false
  return /(test|build|typecheck|lint|check|verify|vet)/i.test(trimmed)
}

function traceResultRecord(trace: AgentToolTrace): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(trace.summary)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null
  } catch {
    return null
  }
}

/** 只有前台执行、命令是 test/build/typecheck/lint 且 exitCode=0 才算一次通过的验证。 */
export function hasPassingVerification(traces: AgentToolTrace[]): boolean {
  return traces.some((trace) => {
    // 后台跑测试也是真实证据：project.exec 只拿到 jobId，随后 project.job output
    // 会带回 command/status/exitCode。命令判定必须针对 job 自己的命令，不能
    // 因为“后台”就否定已经通过的测试。
    if (trace.toolId === 'project.job') {
      if (trace.status !== 'done') return false
      const record = traceResultRecord(trace)
      if (!record) return false
      if (String(trace.args.action ?? '') !== 'output') return false
      return record.status === 'completed'
        && Number(record.exitCode) === 0
        && isVerificationCommand(String(record.command ?? ''))
    }
    if (trace.toolId !== 'project.exec' || trace.status !== 'done') return false
    const command = String(trace.args.command ?? '')
    if (!isVerificationCommand(command)) return false
    if (trace.args.runInBackground === true || String(trace.args.runInBackground ?? '').toLowerCase() === 'true') return false
    const record = traceResultRecord(trace)
    if (!record || record.mode === 'background') return false
    return record.status === 'completed' && Number(record.exitCode) === 0
  })
}

export function engineeringTaskPrompt(prompt: string, acceptance = ''): string {
  return [
    '【执行合同｜必须自己完成闭环】',
    '1. 先理解目标并检查现有代码/文件，再动手；不要先写方案就停。',
    '2. 改动要最小、完整，并自己补测试或运行验证。',
    '3. 测试/构建失败必须自己读报错、修复、重新运行，直到通过；不要把错误丢回父 Agent。',
    '4. 失败断言通常暴露的是实现错误：优先读被测试的实现文件（如 calc.mjs），不要反复读测试文件；同一文件读一次拿到内容就够。',
    '5. 只有拿到实际通过证据（exitCode=0）才允许结束；无法验证要写明阻塞点和已尝试命令。',
    `【验收标准】${acceptance.trim() || '实现目标行为，并有可复现的测试/构建通过证据。'}`,
    '【任务】',
    prompt,
  ].join('\n')
}

export function verificationGateMessage(attempt: number, traces: AgentToolTrace[]): string {
  const attempted = traces
    .filter((trace) => trace.toolId === 'project.exec' && isVerificationCommand(String(trace.args.command ?? '')))
    .slice(-3)
    .map((trace) => `- ${String(trace.args.command ?? '').slice(0, 160)} → ${trace.status}`)
  return [
    '【交付前自检门禁】现在还不能结束：你尚未取得“测试/构建通过”的可核验证据。',
    ...(attempted.length > 0 ? ['你最近运行过：', ...attempted] : []),
    `这是第 ${attempt + 1} 次自检要求。请立即继续，不要只写总结：`,
    '1. 逐条对照验收标准检查实现，找出缺失或回归；',
    '2. 用 project_exec 在前台运行真实测试/构建/类型检查命令（runInBackground 不算通过证据）；',
    '3. 读取 stdout/stderr/exitCode。失败就改代码、补测试，再重新运行同一条命令；',
    '4. 重复修复和复测，直到 exitCode=0；',
    '5. 最后再检查启动/关键路径，回报“改了什么、验证命令、实际结果、剩余风险”。',
    '如果外部凭据或环境确实不可用，必须写明阻塞点和已经尝试过的命令，不能假装通过。',
  ].join('\n')
}

export function verificationStagnationSignature(traces: AgentToolTrace[]): string {
  const last = [...traces]
    .reverse()
    .find((trace) => trace.toolId === 'project.exec' || trace.toolId === 'project.job')
  if (!last) return 'none'
  return [
    last.toolId,
    last.status,
    String(last.args.command ?? '').slice(0, 200),
    last.summary.slice(0, 400),
  ].join('|')
}

/**
 * 工程交付门禁的纯决策：没有通过证据就继续做，不设“5 轮自检后强制收口”。
 * 轮次上限由任务总超时和工具循环上限兜底，避免固定自检次数把还没做完的任务判死。
 */
export function engineeringVerificationGate(params: {
  traces: AgentToolTrace[]
  verificationPrompts: number
  stagnantRounds?: number
}): { action: 'finish' | 'continue'; verificationPrompts: number; message?: string } {
  if (hasPassingVerification(params.traces)) {
    return { action: 'finish', verificationPrompts: params.verificationPrompts }
  }
  // 不设固定自检次数，但必须识别“原地打转”：模型连续多轮没有产生任何新的
  // 验证结果（同样的命令、同样的报错，或干脆不再调工具），再继续只会空转到
  // 轮次上限。此时结束本批，由父 Agent 接管换思路/换指令重派，而不是假装完成。
  if ((params.stagnantRounds ?? 0) >= 3) {
    return { action: 'finish', verificationPrompts: params.verificationPrompts }
  }
  return {
    action: 'continue',
    verificationPrompts: params.verificationPrompts + 1,
    message: verificationGateMessage(params.verificationPrompts, params.traces),
  }
}

export function isNonRetryableSubAgentError(message: string): boolean {
  return /模型不可用|未对当前员工开放|模型已下线|Sign up for free|invalid api key|incorrect api key|401|403|404/i.test(
    message,
  )
}

/** 子 Agent 提问暂停时，按问题文案判定是等权限授权还是等补充输入。 */
export function pauseReasonOfQuestion(
  question: string,
): Exclude<TaskPhase, 'none' | 'rejected'> {
  const text = question.trim()
  if (/权限|授权|审批|登录|凭证|密钥/.test(text)) return 'auth_required'
  return 'input_required'
}
