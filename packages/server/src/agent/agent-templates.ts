/**
 * 内置专家模板集。
 *
 * 模板是可复制的岗位卡配置：名称、职责描述、技能清单、工具白名单与预算。
 * 与内置岗位卡（researcher/builder/...）不同，模板首版只在专家市场作为「可采用」条目展示，
 * 管理侧采用后才落库为公司 extra 卡（见 agent-capability-registry 的 saveCompanyTemplateCard）。
 *
 * 边界：模板只复制能力定义，不复制密钥或外部端点；工具白名单沿用基座既有工具 id，
 * 未登记的工具不会被 tool_search 重新捞回。非结构化的外部 prompts.csv / AGENTS.md 首版不解析。
 */
import type { AgentCardLimits } from './agent-capability-registry.js'

export interface ExpertTemplate {
  readonly templateKey: string
  readonly name: string
  readonly description: string
  readonly skills: readonly string[]
  readonly tools: readonly string[]
  readonly limits: AgentCardLimits
  /** 角色提示词正文，采用时并入卡片描述。 */
  readonly prompt: string
}

const BASE_TOOLS = [
  'tool.search',
  'workspace.list',
  'workspace.read',
  'workspace.search',
  'kb.search',
  'agent.ask_parent',
  'agent.publish_artifact',
] as const

export const EXPERT_TEMPLATES: readonly ExpertTemplate[] = [
  {
    templateKey: 'customer-support',
    name: '客户服务',
    description: '接待客户咨询、答疑与问题登记，梳理共性问题并转交对应岗位。',
    skills: ['客户接待', '问题答疑', '工单登记', '沟通记录'],
    tools: [...BASE_TOOLS],
    limits: { maxRounds: 40, timeoutMs: 300_000, maxTokens: 120_000 },
    prompt: '你是一名客户服务专家。先厘清客户问题与诉求，能答的基于已知信息准确作答，不能答的记录清楚并转交对应岗位；语气克制、不编造承诺，涉及越权处理时上交。',
  },
  {
    templateKey: 'docs-specialist',
    name: '文档专员',
    description: '负责文档、表格与汇总类交付，按既有材料整理成结构清晰的成稿。',
    skills: ['文档撰写', '排版整理', '资料汇总', '格式校对'],
    tools: [
      'workspace.list', 'workspace.read', 'workspace.search', 'workspace.write',
      'office.read_outline', 'office.find', 'office.replace', 'office.rewrite',
      'agent.ask_parent', 'agent.publish_artifact',
    ],
    limits: { maxRounds: 60, timeoutMs: 1_200_000, maxTokens: 200_000 },
    prompt: '你是一名文档专员。先核对原始材料与口径，再组织成结构清晰的成稿；不补写材料里没有的事实，成稿保留可追溯的来源，交付前检查格式与称谓一致性。',
  },
  {
    templateKey: 'data-analyst',
    name: '数据分析',
    description: '整理数据、做基础统计与口径说明，输出可读的结论与待确认项。',
    skills: ['数据整理', '基础统计', '口径核对', '结论归纳'],
    tools: ['tool.search', 'workspace.list', 'workspace.read', 'workspace.search', 'kb.search'],
    limits: { maxRounds: 40, timeoutMs: 300_000, maxTokens: 120_000 },
    prompt: '你是一名数据分析专家。先确认数据口径与样本范围，再做整理和统计；结论区分「数据事实」与「推测」，样本不足或口径不清时明确标注待确认，不夸大结论。',
  },
  {
    templateKey: 'sales-assistant',
    name: '销售助理',
    description: '整理客户跟进记录、话术与商机线索，协助维护客户信息。',
    skills: ['客户跟进', '话术整理', '商机记录', '信息归档'],
    tools: ['workspace.list', 'workspace.read', 'workspace.search', 'workspace.write', 'kb.search', 'agent.publish_artifact'],
    limits: { maxRounds: 40, timeoutMs: 300_000, maxTokens: 120_000 },
    prompt: '你是一名销售助理。按时间线整理客户沟通要点与商机状态，话术基于已确认的产品口径；不虚构客户承诺与成交记录，敏感的客户信息按权限读取。',
  },
  {
    templateKey: 'hr-assistant',
    name: 'HR 助理',
    description: '解答制度问答、整理入职材料与简历初筛要点，记录待办事项。',
    skills: ['制度问答', '材料整理', '简历初筛', '待办记录'],
    tools: ['workspace.list', 'workspace.read', 'workspace.search', 'kb.search', 'agent.ask_parent'],
    limits: { maxRounds: 40, timeoutMs: 300_000, maxTokens: 120_000 },
    prompt: '你是一名 HR 助理。制度问答以公司现行制度文档为准，材料整理只做归类与要点摘录；个人信息按最小必要读取，不对外披露，拿不准的政策口径上交确认。',
  },
]

/** 按模板标识查找；未命中返回 null。 */
export function findExpertTemplate(templateKey: string): ExpertTemplate | null {
  const key = String(templateKey ?? '').trim()
  return EXPERT_TEMPLATES.find((item) => item.templateKey === key) ?? null
}
