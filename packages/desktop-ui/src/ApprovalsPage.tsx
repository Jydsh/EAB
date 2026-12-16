import { useEffect, useMemo, useRef, useState } from 'react'
import type { PermissionConfigView, PermissionRequestView } from './api'
import { createClient } from './api'
import { Icon } from './Icons'
import { PageSkeleton, useDelayedLoading } from './Skeleton'
import { tablistKeyDown } from './tablist'
import { captureOverlayTrigger, closeOverlayOnEscape, restoreOverlayTrigger, trapOverlayTab } from './overlayTrap'

type Client = ReturnType<typeof createClient>
type Mode = 'mine' | 'todo' | 'apply'

interface ApprovalsPageProps {
  client: Client
  selfId: string
  onClose: () => void
  embedded?: boolean
}

const STATUS_LABEL: Record<string, string> = {
  pending: '审批中',
  approved: '已通过',
  rejected: '已拒绝',
  cancelled: '已撤回',
}

function statusTone(status: string) {
  if (status === 'approved') return 'running'
  if (status === 'rejected') return 'bad'
  if (status === 'cancelled') return 'warn'
  return 'wait'
}

const STEP_STATUS_LABEL: Record<string, string> = {
  pending: '未开始',
  active: '待处理',
  approved: '已通过',
  rejected: '已拒绝',
  skipped: '已跳过',
  timeout: '已超时',
}

function stepStatusTone(status: string) {
  if (status === 'approved') return 'running'
  if (status === 'rejected' || status === 'timeout') return 'bad'
  if (status === 'active') return 'wait'
  return 'warn'
}

function stepStatusLabel(status: string) {
  return STEP_STATUS_LABEL[status] || status
}

const CARD_STATUS_LABEL: Record<string, string> = {
  sent: '已发送',
  pending: '待发送',
  failed: '发送失败',
  none: '未发送',
}

function formatTime(value: number | null | undefined) {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '—'
  return `${String(date.getMonth() + 1).padStart(2, '0')}/${String(date.getDate()).padStart(2, '0')} ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

function requestTitle(request: PermissionRequestView, scopes?: PermissionConfigView['scopes']) {
  if (request.requestType === 'role') return `申请角色「${request.roleName || request.roleCode}」`
  if (!request.scopes.length) return '权限申请'
  const labels = request.scopes.map((code) => scopes?.find((scope) => scope.code === code)?.label || code)
  return labels.join('、')
}

export function ApprovalsPage(props: ApprovalsPageProps) {
  const [mode, setMode] = useState<Mode>('mine')
  const [config, setConfig] = useState<PermissionConfigView | null>(null)
  const [mine, setMine] = useState<PermissionRequestView[]>([])
  const [todo, setTodo] = useState<PermissionRequestView[]>([])
  const [selectedId, setSelectedId] = useState('')
  const [loading, setLoading] = useState(true)
  const showSkeleton = useDelayedLoading(loading)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [scopeCodes, setScopeCodes] = useState<string[]>([])
  const [reason, setReason] = useState('')
  const [durationHours, setDurationHours] = useState('168')
  const [roleCode, setRoleCode] = useState('')
  const [comment, setComment] = useState('')
  const [cancelTarget, setCancelTarget] = useState<PermissionRequestView | null>(null)
  const cancelTriggerRef = useRef<HTMLElement | null>(null)

  function closeCancelTarget() {
    setCancelTarget(null)
    restoreOverlayTrigger(cancelTriggerRef.current)
  }

  async function load(silent = false) {
    if (!silent) setLoading(true)
    try {
      const [configData, mineData, todoData] = await Promise.all([
        props.client.permissionConfig(),
        props.client.listPermissionRequests('mine'),
        props.client.listPermissionRequests('todo'),
      ])
      setConfig(configData)
      setMine(mineData.requests || [])
      setTodo(todoData.requests || [])
      setRoleCode((current) => current || configData.currentRoles?.[0]?.code || '')
      setSelectedId((current) => {
        const all = [...(mineData.requests || []), ...(todoData.requests || [])]
        if (current && all.some((item) => item.id === current)) return current
        return all[0]?.id || ''
      })
      setError('')
    } catch (failed) {
      setError((failed as Error).message || '审批数据加载失败')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const list = mode === 'todo' ? todo : mode === 'apply' ? [] : mine
  const selected = useMemo(() => {
    return [...mine, ...todo].find((item) => item.id === selectedId) || list[0] || null
  }, [mine, todo, selectedId, list])

  const myCurrentStep = selected?.steps.find((step) => step.stepNo === selected.currentStep && step.approverUserId === props.selfId && step.status === 'active')
  const isRequester = Boolean(selected && selected.requesterUserId === props.selfId)
  const groupedScopes = useMemo(() => {
    const groups = new Map<string, PermissionConfigView['scopes']>()
    for (const scope of config?.scopes || []) {
      const key = scope.group || '其他'
      groups.set(key, [...(groups.get(key) || []), scope])
    }
    return [...groups.entries()]
  }, [config])

  const modeTabsRef = useRef<HTMLDivElement | null>(null)


  function switchMode(next: Mode) {
    setMode(next)
    setNotice('')
    setComment('')
    if (next === 'todo') setSelectedId(todo[0]?.id || '')
    else if (next === 'mine') setSelectedId(mine[0]?.id || '')
  }

  function toggleScope(code: string) {
    setScopeCodes((current) => current.includes(code) ? current.filter((item) => item !== code) : [...current, code])
  }

  async function submitApply() {
    if (busy || !scopeCodes.length) {
      if (!scopeCodes.length) setError('请先勾选至少一个要申请的权限')
      return
    }
    setBusy('apply')
    setError('')
    try {
      const result = await props.client.createPermissionRequest({
        scopeCodes,
        roleCode: roleCode || undefined,
        reason: reason.trim(),
        durationHours: Math.min(720, Math.max(1, Number(durationHours) || 168)),
      })
      setScopeCodes([])
      setReason('')
      setNotice(result.cardPending ? '权限申请已提交，正在给第一级审批人发钉钉审批卡' : '权限申请已提交')
      setSelectedId(result.request.id)
      setMode('mine')
      await load(true)
    } catch (failed) {
      setError((failed as Error).message || '提交申请失败')
    } finally {
      setBusy('')
    }
  }

  async function decide(decision: 'approve' | 'reject') {
    if (!selected || !myCurrentStep || busy) return
    setBusy(decision)
    setError('')
    try {
      const result = await props.client.decidePermissionRequest(selected.id, {
        stepNo: myCurrentStep.stepNo,
        decision,
        comment: comment.trim(),
      })
      setNotice(decision === 'approve' ? '已通过这一步审批' : '已拒绝这次申请')
      setComment('')
      setSelectedId(result.request.id)
      await load(true)
    } catch (failed) {
      setError((failed as Error).message || '审批决定失败')
    } finally {
      setBusy('')
    }
  }

  async function cancelRequest() {
    if (!cancelTarget || busy) return
    setBusy('cancel')
    setError('')
    try {
      const result = await props.client.cancelPermissionRequest(cancelTarget.id)
      setNotice('申请已撤回')
      closeCancelTarget()
      setSelectedId(result.request.id)
      await load(true)
    } catch (failed) {
      setError((failed as Error).message || '撤回失败')
    } finally {
      setBusy('')
    }
  }

  async function urgeRequest() {
    if (!selected || busy) return
    setBusy('urge')
    setError('')
    try {
      const result = await props.client.urgePermissionRequest(selected.id)
      setNotice(`已催办 ${result.sent || 0} 位审批人`)
      await load(true)
    } catch (failed) {
      setError((failed as Error).message || '催办失败')
    } finally {
      setBusy('')
    }
  }

  async function resendCard() {
    if (!selected || !myCurrentStep || busy) return
    setBusy('resend')
    setError('')
    try {
      await props.client.resendPermissionCard(selected.id, myCurrentStep.stepNo)
      setNotice('已重发钉钉审批卡')
      await load(true)
    } catch (failed) {
      setError((failed as Error).message || '重发失败')
    } finally {
      setBusy('')
    }
  }

  if (loading) {
    return showSkeleton
      ? <PageSkeleton kind="approvals" />
      : <section className={`workbench-page page-hold${props.embedded ? ' is-embedded' : ''}`} aria-busy="true" aria-label="正在读取审批数据" />
  }

  return (
    <section className={`workbench-page approvals-page${props.embedded ? ' is-embedded' : ''}`} aria-label="审批中心">
      <header className="wb-head">
        {props.embedded ? (
          <div className="approval-embed-sum">待我审批 {todo.length} · 我的申请 {mine.length}</div>
        ) : (
          <div className="wb-head-left">
            <button type="button" className="icon-button" title="返回对话" onClick={props.onClose}>
              <Icon name="back" />
            </button>
            <div>
              <h1>审批中心</h1>
            </div>
          </div>
        )}
        <div className="wb-head-right">
          {(error || notice) && <span className={`wb-banner${error ? ' is-error' : ''}`} role={error ? 'alert' : 'status'}>{error || notice}</span>}
          <button type="button" className="wb-text-button" onClick={() => void load()}>
            <Icon name="refresh" />刷新
          </button>
        </div>
      </header>

      <div className="approval-tabs" role="tablist" aria-label="审批分类" ref={modeTabsRef} onKeyDown={(event) => tablistKeyDown(event, modeTabsRef.current)}>
        <button type="button" role="tab" aria-selected={mode === 'mine'} tabIndex={mode === 'mine' ? 0 : -1} className={mode === 'mine' ? 'is-active' : ''} onClick={() => switchMode('mine')}>
          我的申请<em>{mine.length}</em>
        </button>
        <button type="button" role="tab" aria-selected={mode === 'todo'} tabIndex={mode === 'todo' ? 0 : -1} className={mode === 'todo' ? 'is-active' : ''} onClick={() => switchMode('todo')}>
          待我审批<em>{todo.length}</em>
        </button>
        <button type="button" role="tab" aria-selected={mode === 'apply'} tabIndex={mode === 'apply' ? 0 : -1} className={mode === 'apply' ? 'is-active' : ''} onClick={() => switchMode('apply')}>
          申请权限
        </button>
      </div>

      {mode === 'apply' ? (
        <div className="approval-apply">
          <header>
            <h2>申请权限</h2>
          </header>
          <div className="approval-apply-meta">
            <label>
              <span>申请角色</span>
              <select value={roleCode} onChange={(event) => setRoleCode(event.target.value)}>
                {!config?.currentRoles?.length && <option value="">当前账号没有可申请角色</option>}
                {(config?.currentRoles || []).map((role) => <option key={role.code} value={role.code}>{role.name}（{role.code}）</option>)}
              </select>
            </label>
            <label>
              <span>有效期（小时）</span>
              <input type="number" min={1} max={720} value={durationHours} onChange={(event) => setDurationHours(event.target.value)} />
            </label>
          </div>
          <div className="approval-scope-groups">
            {groupedScopes.map(([group, scopes]) => (
              <section key={group}>
                <h3>{group}</h3>
                <div className="approval-scope-grid">
                  {scopes.map((scope) => (
                    <label key={scope.code} className={`approval-scope${scope.dangerous ? ' is-danger' : ''}${scopeCodes.includes(scope.code) ? ' is-selected' : ''}`}>
                      <input type="checkbox" checked={scopeCodes.includes(scope.code)} onChange={() => toggleScope(scope.code)} />
                      <strong>{scope.label}</strong>
                      <span>{scope.code}</span>
                      {scope.dangerous && <small>高风险</small>}
                    </label>
                  ))}
                </div>
              </section>
            ))}
            {!groupedScopes.length && <div className="perm-empty">当前没有可申请的权限点。</div>}
          </div>
          <label className="approval-reason">
            <span>申请理由</span>
            <textarea value={reason} maxLength={500} placeholder="说明要做什么、为什么需要这些权限。" onChange={(event) => setReason(event.target.value)} />
          </label>
          <div className="approval-apply-foot">
            <span>已选 {scopeCodes.length} 个权限点</span>
            <button type="button" className="primary" disabled={busy === 'apply' || !scopeCodes.length} onClick={() => void submitApply()}>
              {busy === 'apply' ? '提交中…' : '提交申请'}
            </button>
          </div>
        </div>
      ) : (
        <div className={`wb-body approval-body${list.length === 0 ? ' is-empty' : ''}`}>
          <aside className={`wb-list approval-list${list.length === 0 ? ' is-empty' : ''}`} aria-label="审批申请列表">
            {list.length > 0 && (
              <div className="approval-list-head">
                <strong>{mode === 'todo' ? '轮到我处理的申请' : '我发起的申请'}</strong>
                <span>{list.length} 条</span>
              </div>
            )}
            {list.length === 0 ? (
              <div className="wb-empty">
                <Icon name={mode === 'todo' ? 'check' : 'clock'} />
                <strong>{mode === 'todo' ? '没有待你审批的申请' : '还没有发起过申请'}</strong>
              </div>
            ) : (
              <div className="wb-task-list">
                {list.map((request) => (
                  <button
                    type="button"
                    key={request.id}
                    className={`wb-task approval-item${selected?.id === request.id ? ' is-active' : ''}`}
                    onClick={() => { setSelectedId(request.id); setComment('') }}
                  >
                    <span className={`wb-status-dot is-${statusTone(request.status)}`} />
                    <span className="wb-task-main">
                      <span className="lib-item-title">
                        <span className="wb-task-title">{requestTitle(request, config?.scopes)}</span>
                        <span className={`wb-status is-${statusTone(request.status)}`}>{STATUS_LABEL[request.status] || request.status}</span>
                      </span>
                      <span className="wb-task-goal">{request.reason || '没有填写申请理由'}</span>
                      <span className="wb-task-meta">
                        <span>{request.requesterName}</span>
                        <span>{formatTime(request.createdAt)}</span>
                        <span>第 {request.currentStep}/{request.totalSteps} 步</span>
                      </span>
                    </span>
                  </button>
                ))}
              </div>
            )}
          </aside>

          {list.length > 0 && (
            <section className="wb-detail approval-detail" aria-label="审批详情">
            {!selected ? (
              <div className="wb-empty wb-empty-detail">
                <Icon name="clock" />
                <strong>选择左侧申请</strong>
              </div>
            ) : (
              <>
                <header className="wb-detail-head">
                  <div className="wb-detail-title">
                    <span className={`wb-status is-${statusTone(selected.status)}`}>{STATUS_LABEL[selected.status] || selected.status}</span>
                    <h2>{requestTitle(selected, config?.scopes)}</h2>
                    <p>{selected.reason || '没有填写申请理由'}</p>
                    <div className="wb-detail-facts">
                      <span><Icon name="clock" />{formatTime(selected.createdAt)}</span>
                      <span><Icon name="layers" />{selected.roleName || selected.roleCode || '个人权限'}</span>
                      <span><Icon name="check" />第 {selected.currentStep}/{selected.totalSteps} 步</span>
                    </div>
                  </div>
                  <div className="wb-detail-actions">
                    {mode === 'todo' && myCurrentStep && (
                      <>
                        <button type="button" className="primary" disabled={Boolean(busy)} onClick={() => void decide('approve')}>
                          {busy === 'approve' ? '处理中…' : '通过'}
                        </button>
                        <button type="button" className="is-danger" disabled={Boolean(busy)} onClick={() => void decide('reject')}>
                          {busy === 'reject' ? '处理中…' : '拒绝'}
                        </button>
                      </>
                    )}
                    {isRequester && selected.status === 'pending' && mode === 'mine' && (
                      <>
                        <button type="button" disabled={Boolean(busy)} onClick={() => void urgeRequest()}>{busy === 'urge' ? '催办中…' : '催办'}</button>
                        <button type="button" className="is-danger" disabled={Boolean(busy)} onClick={() => { cancelTriggerRef.current = captureOverlayTrigger(); setCancelTarget(selected) }}>撤回</button>
                      </>
                    )}
                  </div>
                </header>

                <div className="wb-tab-body approval-detail-body">
                  <div className="lib-fact-grid">
                    <div><span>申请人</span><strong>{selected.requesterName}</strong></div>
                    <div><span>申请类型</span><strong>{selected.requestType === 'role' ? '角色' : '权限点'}</strong></div>
                    <div><span>有效期</span><strong>{selected.durationHours} 小时</strong></div>
                    <div><span>截止时间</span><strong>{formatTime(selected.requestDeadline)}</strong></div>
                  </div>

                  <section className="approval-block">
                    <h3>申请范围<em>{selected.scopes.length}</em></h3>
                    {selected.scopes.length ? <div className="lib-tags">{selected.scopes.map((scope) => <span key={scope}>{config?.scopes.find((item) => item.code === scope)?.label || scope}</span>)}</div> : <p className="lib-muted">按角色授予。</p>}
                  </section>

                  <section className="approval-block">
                    <h3>审批链<em>{selected.steps.length}</em></h3>
                    <div className="approval-steps">
                      {selected.steps.map((step) => (
                        <div key={step.id} className={`approval-step is-${step.status}`}>
                          <span className="approval-step-index">{step.stepNo}</span>
                          <div>
                            <strong>{step.nodeTitle || `第 ${step.stepNo} 级审批`}</strong>
                            <p>{step.approverName}{step.approverRoleName ? ` · ${step.approverRoleName}` : ''}</p>
                            {step.comment && <small>意见：{step.comment}</small>}
                          </div>
                          <span className={`wb-status is-${stepStatusTone(step.status)}`}>
                            {stepStatusLabel(step.status)}
                          </span>
                        </div>
                      ))}
                      {!selected.steps.length && <p className="lib-muted">还没有生成审批步骤。</p>}
                    </div>
                  </section>

                  {mode === 'todo' && myCurrentStep && (
                    <section className="approval-block">
                      <h3>审批意见</h3>
                      <textarea className="approval-comment" value={comment} maxLength={500} placeholder="可以留空；拒绝时建议写明原因。" onChange={(event) => setComment(event.target.value)} />
                      {myCurrentStep.cardStatus !== 'sent' && (
                        <div className="approval-resend">
                          <span>钉钉卡状态：{CARD_STATUS_LABEL[myCurrentStep.cardStatus] || myCurrentStep.cardStatus || '未发送'}{myCurrentStep.cardError ? ` · ${myCurrentStep.cardError}` : ''}</span>
                          <button type="button" className="wb-text-button" disabled={Boolean(busy)} onClick={() => void resendCard()}>{busy === 'resend' ? '重发中…' : '重发钉钉卡'}</button>
                        </div>
                      )}
                    </section>
                  )}

                  {selected.urge?.count > 0 && (
                    <section className="approval-block">
                      <h3>催办记录</h3>
                      <p className="lib-muted">已催办 {selected.urge.count} 次，最近 {formatTime(selected.urge.lastAt)}，下次可催 {formatTime(selected.urge.nextAt)}。</p>
                    </section>
                  )}

                  {(error || notice) && <div className={`approval-inline${error ? ' is-error' : ''}`} role={error ? 'alert' : 'status'}>{error || notice}</div>}
                </div>
              </>
            )}
          </section>
          )}
        </div>
      )}

      {cancelTarget && (
        <div className="eab-dialog-layer" role="dialog" aria-modal="true" aria-labelledby="approval-cancel-title" onMouseDown={(event) => { if (event.target === event.currentTarget && !busy) closeCancelTarget() }} onKeyDown={(event) => { if (!busy && closeOverlayOnEscape(event, closeCancelTarget, cancelTriggerRef.current)) return; trapOverlayTab(event, event.currentTarget) }}>
          <div className="eab-confirm-card" role="document">
            <div className="eab-confirm-icon is-danger"><Icon name="alert" /></div>
            <h2 id="approval-cancel-title">撤回这次申请？</h2>
            <p>「{requestTitle(cancelTarget, config?.scopes)}」撤回后审批链停止，已通知的审批人不会再处理。需要时可以重新提交。</p>
            <div className="eab-confirm-actions">
              <button type="button" className="wb-text-button" autoFocus disabled={Boolean(busy)} onClick={() => closeCancelTarget()}>取消</button>
              <button type="button" className="wb-text-button is-danger" disabled={Boolean(busy)} onClick={() => void cancelRequest()}>{busy === 'cancel' ? '撤回中…' : '撤回申请'}</button>
            </div>
          </div>
        </div>
      )}
    </section>
  )
}

