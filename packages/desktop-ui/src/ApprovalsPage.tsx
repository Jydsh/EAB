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

function requestStageText(request: PermissionRequestView) {
  if (request.status === 'approved') return '流程已完成'
  if (request.status === 'rejected') return '流程已拒绝'
  if (request.status === 'cancelled') return '流程已撤回'
  if (request.status === 'expired') return '流程已超时'
  const nodeTitle = request.steps.find((step) => step.stepNo === request.currentStep)?.nodeTitle
  if (request.status === 'pending') return `当前：${nodeTitle || `第 ${request.currentStep} 级`}`
  return '流程已结束'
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
    return selectedId ? [...mine, ...todo].find((item) => item.id === selectedId) || null : null
  }, [mine, todo, selectedId])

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
    setSelectedId('')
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
      <header className="perm-pane-head tab-page-bar">
        {!props.embedded && (
          <button type="button" className="page-stage-back" onClick={props.onClose} aria-label="返回">
            <Icon name="back" />
          </button>
        )}
        <div className="perm-page-title">
          <span className="perm-page-icon" aria-hidden="true"><Icon name="shield" /></span>
          <strong>权限审批</strong>
        </div>
        <div className="perm-switch" role="tablist" aria-label="权限审批视图" ref={modeTabsRef} onKeyDown={(event) => tablistKeyDown(event, modeTabsRef.current)}>
          <button type="button" role="tab" aria-selected={mode === 'apply'} tabIndex={mode === 'apply' ? 0 : -1} className={`perm-switch-btn${mode === 'apply' ? ' is-active' : ''}`} onClick={() => switchMode('apply')}>
            申请权限
          </button>
          <button type="button" role="tab" aria-selected={mode === 'mine'} tabIndex={mode === 'mine' ? 0 : -1} className={`perm-switch-btn${mode === 'mine' ? ' is-active' : ''}`} onClick={() => switchMode('mine')}>
            我的申请
          </button>
          <button type="button" role="tab" aria-selected={mode === 'todo'} tabIndex={mode === 'todo' ? 0 : -1} className={`perm-switch-btn${mode === 'todo' ? ' is-active' : ''}`} onClick={() => switchMode('todo')}>
            待我审批{todo.length > 0 && <span className="perm-switch-count">{todo.length}</span>}
          </button>
        </div>
        {(error || notice) && <span className={`wb-banner${error ? ' is-error' : ''}`} role={error ? 'alert' : 'status'}>{error || notice}</span>}
        <button type="button" className="wb-text-button perm-refresh" onClick={() => void load()}>
          <Icon name="refresh" />刷新
        </button>
      </header>

      <div className="perm-body" aria-live="polite">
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
        ) : selected ? (
          <div className="perm-detail">
            <div className="perm-detail-head">
              <div className="perm-detail-title">
                <strong>{requestTitle(selected, config?.scopes)}</strong>
                <span className={`wb-status is-${statusTone(selected.status)}`}>{STATUS_LABEL[selected.status] || selected.status}</span>
                <button type="button" className="icon-button" title="返回列表" aria-label="返回列表" onClick={() => { setSelectedId(''); setComment('') }}>
                  <Icon name="back" />
                </button>
              </div>
              <dl className="perm-detail-facts">
                <dt>申请人</dt><dd>{selected.requesterName}</dd>
                <dt>申请类型</dt><dd>{selected.requestType === 'role' ? '角色' : '权限点（通过后只授予所选权限，不新增角色）'}</dd>
                <dt>申请权限</dt><dd>{selected.scopes.length ? selected.scopes.map((code) => config?.scopes.find((item) => item.code === code)?.label || code).join('、') : '—'}</dd>
                <dt>当前节点</dt><dd>{selected.steps.find((step) => step.stepNo === selected.currentStep)?.nodeTitle ? `第 ${selected.currentStep} / ${selected.totalSteps} 节点 · ${selected.steps.find((step) => step.stepNo === selected.currentStep)?.nodeTitle}` : '流程已结束'}</dd>
                <dt>当前处理人</dt><dd>{selected.steps.filter((step) => step.stepNo === selected.currentStep && step.status === 'active').map((step) => step.approverName).join('、') || (selected.status === 'pending' ? '—' : '已处理')}</dd>
                <dt>处理时限</dt><dd>{formatTime(selected.requestDeadline)}</dd>
                <dt>有效期</dt><dd>{selected.durationHours / 24 || 1} 天</dd>
                <dt>申请原因</dt><dd>{selected.reason || '未填写'}</dd>
                <dt>提交时间</dt><dd>{formatTime(selected.createdAt)}</dd>
              </dl>
            </div>

            <section className="perm-flow">
              <div className="perm-flow-head">
                <div>
                  <span className="perm-flow-kicker">审批链</span>
                  <strong>{requestTitle(selected, config?.scopes)}</strong>
                </div>
                <span className="perm-flow-fraction">{selected.steps.filter((step) => step.status === 'approved').length}/{selected.steps.length || selected.totalSteps}</span>
              </div>
              <div className="approval-steps">
                {selected.steps.map((step) => (
                  <div key={step.id} className={`approval-step is-${step.status}`}>
                    <span className="approval-step-index">{step.stepNo}</span>
                    <div>
                      <strong>{step.nodeTitle || `第 ${step.stepNo} 级审批`}</strong>
                      <p>{step.approverName}{step.approverRoleName ? ` · ${step.approverRoleName}` : ''}</p>
                      {step.comment && <small>意见：{step.comment}</small>}
                    </div>
                    <span className={`wb-status is-${stepStatusTone(step.status)}`}>{stepStatusLabel(step.status)}</span>
                  </div>
                ))}
                {!selected.steps.length && <p className="lib-muted">还没有生成审批步骤。</p>}
              </div>
            </section>

            {mode === 'todo' && myCurrentStep && (
              <div className="approval-block">
                <h3>审批意见</h3>
                <textarea className="approval-comment" value={comment} maxLength={500} placeholder="可以留空；拒绝时建议写明原因。" onChange={(event) => setComment(event.target.value)} />
                {myCurrentStep.cardStatus !== 'sent' && (
                  <div className="approval-resend">
                    <span>钉钉卡状态：{CARD_STATUS_LABEL[myCurrentStep.cardStatus] || myCurrentStep.cardStatus || '未发送'}{myCurrentStep.cardError ? ` · ${myCurrentStep.cardError}` : ''}</span>
                    <button type="button" className="wb-text-button" disabled={Boolean(busy)} onClick={() => void resendCard()}>{busy === 'resend' ? '重发中…' : '重发钉钉卡'}</button>
                  </div>
                )}
              </div>
            )}

            {((mode === 'todo' && myCurrentStep) || (isRequester && selected.status === 'pending')) && (
              <div className="perm-detail-actions">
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
                {isRequester && selected.status === 'pending' && (
                  <>
                    <button type="button" disabled={Boolean(busy)} onClick={() => void urgeRequest()}>{busy === 'urge' ? '催办中…' : '催办当前审批人'}</button>
                    <button type="button" className="is-danger" disabled={Boolean(busy)} onClick={() => { cancelTriggerRef.current = captureOverlayTrigger(); setCancelTarget(selected) }}>撤回申请</button>
                  </>
                )}
              </div>
            )}

            {selected.urge?.count > 0 && (
              <div className="perm-urge-note">已催办 {selected.urge.count} 次，最近 {formatTime(selected.urge.lastAt)}，下次可催 {formatTime(selected.urge.nextAt)}。</div>
            )}
          </div>
        ) : list.length === 0 ? (
          <div className="perm-empty">
            <span className="perm-empty-title">{mode === 'todo' ? '没有待你审批的申请' : '还没有发起过申请'}</span>
            {mode === 'todo' ? '当前步骤轮到你时，钉钉会收到审批卡，也会出现在这里。' : '切到「申请权限」，勾选当前缺少的权限点提交即可。'}
          </div>
        ) : (
          <div className="perm-list">
            {list.map((request) => {
              const total = Math.max(1, request.steps.length || request.totalSteps || 1)
              const done = request.steps.filter((step) => step.status === 'approved').length
              const width = request.status === 'approved' ? 100 : Math.min(100, Math.round((done / total) * 100))
              return (
                <button type="button" key={request.id} className="perm-card" onClick={() => { setSelectedId(request.id); setComment('') }}>
                  <span className="perm-card-top">
                    <span className="perm-card-role">{requestTitle(request, config?.scopes)}</span>
                    <span className={`wb-status is-${statusTone(request.status)}`}>{STATUS_LABEL[request.status] || request.status}</span>
                  </span>
                  <span className="perm-card-meta">{request.requesterName} · {formatTime(request.createdAt)} · {request.durationHours / 24 || 1} 天</span>
                  <span className="perm-card-stage">{requestStageText(request)}</span>
                  <span className="perm-card-progress">
                    <span className="perm-progress-track"><span className="perm-progress-fill" style={{ width: `${width}%` }} /></span>
                    <span>{done}/{total} 节点</span>
                  </span>
                </button>
              )
            })}
          </div>
        )}
      </div>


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

