import { useEffect, useMemo, useState } from 'react'
import type { LocalProjectView, MyPlugin, MySkill, ScheduleView, SessionSummary } from './api'
import type { createClient } from './api'
import { Icon } from './Icons'

type Client = ReturnType<typeof createClient>

interface WorkspacePageProps {
  client: Client
  personName?: string
  projects: LocalProjectView[]
  sessions: SessionSummary[]
  onClose: () => void
  onOpenProject: (project: LocalProjectView) => void
  onOpenSession: (sessionId: string) => void
  onOpenTasks: () => void
  onNewTask: () => void
  onNewChat: () => void
  onCreateProject: () => void
  onOpenCloud: () => void
  onOpenSchedules: () => void
  onOpenPlugins: () => void
  onOpenSettings: () => void
  onRefresh: () => Promise<void> | void
}

export function WorkspacePage(props: WorkspacePageProps) {
  const [plugins, setPlugins] = useState<MyPlugin[]>([])
  const [skills, setSkills] = useState<MySkill[]>([])
  const [schedules, setSchedules] = useState<ScheduleView[]>([])
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState('')

  async function loadSummary() {
    const [pluginResult, skillResult, scheduleResult] = await Promise.allSettled([
      props.client.listMyPlugins(),
      props.client.listMySkills(),
      props.client.listSchedules(),
    ])
    setPlugins(pluginResult.status === 'fulfilled' ? pluginResult.value.plugins || [] : [])
    setSkills(skillResult.status === 'fulfilled' ? skillResult.value.skills || [] : [])
    setSchedules(scheduleResult.status === 'fulfilled' ? scheduleResult.value.schedules || [] : [])
    if ([pluginResult, skillResult, scheduleResult].every((item) => item.status === 'rejected')) {
      setError('个人能力数据暂时读取失败')
    } else {
      setError('')
    }
  }

  useEffect(() => {
    void loadSummary()
    // 只在进入工作台时拉一次能力统计；刷新按钮显式重读。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const activeSchedules = useMemo(
    () => schedules.filter((item) => item.status === 'active' || item.status === 'running').length,
    [schedules],
  )
  const activeTasks = useMemo(
    () => props.sessions.filter((session) => {
      const status = session.workTask?.aggregateStatus
      return Boolean(status && !['completed', 'cancelled'].includes(status))
    }).length,
    [props.sessions],
  )
  const recent = useMemo(
    () => [...props.sessions]
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
      .slice(0, 6),
    [props.sessions],
  )
  const greeting = useMemo(() => workspaceGreeting(props.personName), [props.personName])
  const today = useMemo(workspaceTodayDate, [])

  async function refresh() {
    if (refreshing) return
    setRefreshing(true)
    try {
      await props.onRefresh()
      await loadSummary()
      setError('')
    } catch (failed) {
      setError((failed as Error).message || '刷新失败')
    } finally {
      setRefreshing(false)
    }
  }

  return (
    <section className="workbench-page workspace-page" aria-label="工作台">
      <header className="wb-head">
        <div className="wb-head-left">
          <button type="button" className="icon-button" title="返回对话" onClick={props.onClose}>
            <Icon name="back" />
          </button>
          <div>
            <h1>工作台</h1>
            <small>个人空间 · 项目、对话与能力</small>
          </div>
        </div>
        <div className="wb-head-right">
          {(error) && <span className="wb-banner is-error" role="alert">{error}</span>}
          <button type="button" className="wb-text-button" disabled={refreshing} onClick={() => void refresh()}>
            <Icon name="refresh" />{refreshing ? '刷新中' : '刷新'}
          </button>
        </div>
      </header>

      <div className="workspace-page-body">
        <div className="workspace-home">
          <section className="workspace-home-hero">
            <div className="workspace-home-hero-copy">
              <span className="workspace-home-kicker">PERSONAL WORKSPACE</span>
              <h1>{greeting}</h1>
              <p>从这里继续最近的项目和对话，或者直接开始一件新任务。</p>
              <div className="workspace-home-actions">
                <button type="button" className="workspace-home-primary" onClick={props.onNewTask}>
                  新工作任务<span aria-hidden="true">→</span>
                </button>
                <button type="button" className="workspace-home-button" onClick={props.onNewChat}>新对话</button>
                <button type="button" className="workspace-home-button" onClick={props.onCreateProject}>创建项目</button>
              </div>
            </div>
            <aside className="workspace-home-today" aria-label="今日概览">
              <span className="workspace-home-today-label">今天</span>
              <strong>{today}</strong>
              <div className="workspace-home-today-stats">
                <button type="button" className="workspace-home-stat" onClick={props.onOpenTasks}>
                  <span>进行中任务</span><b>{activeTasks}</b>
                </button>
                <div><span>最近对话</span><b>{props.sessions.length}</b></div>
              </div>
            </aside>
          </section>

          <div className="workspace-home-columns">
            <section className="workspace-home-main" aria-label="个人工作内容">
              <div className="workspace-home-block">
                <div className="workspace-home-block-head">
                  <div>
                    <h2>我的项目</h2>
                    <span>{props.projects.length ? `${props.projects.length} 个可用项目` : '还没有项目'}</span>
                  </div>
                  <button type="button" className="workspace-home-link" onClick={props.onCreateProject}>新建项目</button>
                </div>
                {props.projects.length === 0 ? (
                  <div className="workspace-home-empty">
                    <strong>还没有项目</strong>
                    <span>把本机目录绑定成项目，文件、对话和工作任务会归到一起。</span>
                    <button type="button" className="workspace-home-empty-action" onClick={props.onCreateProject}>创建第一个项目</button>
                  </div>
                ) : (
                  <div className="workspace-home-projects">
                    {props.projects.slice(0, 6).map((project) => {
                      const sessionCount = props.sessions.filter((session) => session.spaceId === project.id).length
                      const online = project.deviceOnline !== false
                      const path = project.rootPath || project.projectPath || ''
                      return (
                        <button type="button" className="workspace-home-project" key={project.id} title={path || project.name} onClick={() => props.onOpenProject(project)}>
                          <span className="workspace-home-project-top">
                            <span className="workspace-home-project-icon"><Icon name="folder" /></span>
                            <span className={`workspace-home-project-state${online ? '' : ' is-offline'}`}>{online ? '桌面在线' : '桌面离线'}</span>
                          </span>
                          <strong>{project.name}</strong>
                          <span className="workspace-home-project-path">{path || (project.origin === 'cloud' ? '云空间项目' : '本机项目目录')}</span>
                          <span className="workspace-home-project-foot">{sessionCount} 个会话 <em>打开 →</em></span>
                        </button>
                      )
                    })}
                  </div>
                )}
              </div>

              <div className="workspace-home-block">
                <div className="workspace-home-block-head">
                  <div>
                    <h2>最近对话</h2>
                    <span>{recent.length ? `最近 ${recent.length} 条会话` : '还没有对话'}</span>
                  </div>
                  <button type="button" className="workspace-home-link" onClick={props.onNewChat}>新建对话</button>
                </div>
                {recent.length === 0 ? (
                  <div className="workspace-home-empty">
                    <strong>还没有对话</strong>
                    <span>开一个新对话，或者从工作任务开始。</span>
                    <button type="button" className="workspace-home-empty-action" onClick={props.onNewChat}>开始对话</button>
                  </div>
                ) : (
                  <div className="workspace-home-recent">
                    {recent.map((session) => {
                      const task = session.projectMode === 'task'
                      return (
                        <button type="button" className="workspace-home-recent-row" key={session.id} title={session.title} onClick={() => props.onOpenSession(session.id)}>
                          <span className={`workspace-home-recent-icon${task ? ' is-task' : ''}`}>
                            <Icon name={task ? 'compose' : 'chat'} />
                          </span>
                          <span className="workspace-home-recent-copy">
                            <strong>{session.title || '未命名对话'}</strong>
                            <em>{workspaceSessionLabel(session)}</em>
                          </span>
                          <span className="workspace-home-recent-time">{formatSessionTime(session.updatedAt)}</span>
                        </button>
                      )
                    })}
                  </div>
                )}
              </div>
            </section>

            <aside className="workspace-home-side" aria-label="个人快捷入口">
              <section className="workspace-home-quick">
                <div className="workspace-home-block-head">
                  <div>
                    <h2>快捷入口</h2>
                    <span>常用空间与设置</span>
                  </div>
                </div>
                <div className="workspace-home-quick-grid">
                  <button type="button" className="workspace-home-quick-card" onClick={props.onOpenCloud}>
                    <span className="workspace-home-quick-icon"><Icon name="cloud" /></span>
                    <strong>云空间</strong>
                    <span>文件与附件</span>
                  </button>
                  <button type="button" className="workspace-home-quick-card" onClick={props.onOpenSchedules}>
                    <span className="workspace-home-quick-icon"><Icon name="clock" /></span>
                    <strong>定时任务</strong>
                    <span>{activeSchedules} 个进行中</span>
                  </button>
                  <button type="button" className="workspace-home-quick-card" onClick={props.onOpenPlugins}>
                    <span className="workspace-home-quick-icon"><Icon name="layers" /></span>
                    <strong>插件与技能</strong>
                    <span>{plugins.length} 个插件 · {skills.length} 个技能</span>
                  </button>
                  <button type="button" className="workspace-home-quick-card" onClick={props.onOpenSettings}>
                    <span className="workspace-home-quick-icon"><Icon name="gear" /></span>
                    <strong>设置</strong>
                    <span>账户与偏好</span>
                  </button>
                </div>
              </section>

              <section className="workspace-home-capability">
                <div className="workspace-home-block-head">
                  <div>
                    <h2>个人能力</h2>
                    <span>只统计你自己安装的能力</span>
                  </div>
                </div>
                <div className="workspace-home-capability-stats">
                  <div><strong>{plugins.length}</strong><span>已装插件</span></div>
                  <div><strong>{skills.length}</strong><span>已装技能</span></div>
                </div>
                <button type="button" className="workspace-home-capability-link" onClick={props.onOpenPlugins}>
                  管理插件与技能
                  <span aria-hidden="true">→</span>
                </button>
              </section>
            </aside>
          </div>
        </div>
      </div>
    </section>
  )
}

function workspaceGreeting(name?: string) {
  const hour = new Date().getHours()
  const prefix = hour < 6 ? '夜深了' : hour < 12 ? '上午好' : hour < 14 ? '中午好' : hour < 18 ? '下午好' : '晚上好'
  const display = String(name || '').trim()
  return display ? `${prefix}，${display}` : prefix
}

function workspaceTodayDate() {
  const now = new Date()
  const week = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][now.getDay()]
  return `${now.getMonth() + 1}月${now.getDate()}日 · ${week}`
}

function workspaceSessionLabel(session: SessionSummary) {
  if (session.projectMode === 'task') return '工作任务'
  if (session.source === 'dingtalk') return '钉钉'
  if (session.spaceKind === 'local') return session.projectName || '项目'
  return '对话'
}

function formatSessionTime(value?: string) {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  const now = new Date()
  if (date.toDateString() === now.toDateString()) {
    return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
  }
  return `${date.getMonth() + 1}月${date.getDate()}日`
}
