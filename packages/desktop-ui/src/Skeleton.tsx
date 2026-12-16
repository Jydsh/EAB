import { useEffect, useState } from 'react'

/**
 * 数据请求超过 delay 毫秒才显示骨架，避免快网闪一下。
 * 请求结束立即收起，不做最小展示时长，避免拖慢真实数据出现。
 */
export function useDelayedLoading(loading: boolean, delay = 220) {
  const [visible, setVisible] = useState(false)
  useEffect(() => {
    if (!loading) {
      setVisible(false)
      return
    }
    const timer = window.setTimeout(() => setVisible(true), delay)
    return () => window.clearTimeout(timer)
  }, [loading, delay])
  return visible
}

function Line({ width, strong }: { width: string; strong?: boolean }) {
  return <span className={`sk-line${strong ? ' is-strong' : ''}`} style={{ width }} />
}

function SidebarSkeleton() {
  return (
    <aside className="sk-sidebar" aria-hidden="true">
      <div className="sk-brand">
        <span className="sk-avatar is-logo" />
        <Line width="118px" strong />
      </div>
      <div className="sk-user">
        <span className="sk-avatar" />
        <div><Line width="68px" strong /><Line width="108px" /></div>
      </div>
      {[0, 1, 2, 3, 4].map((item) => (
        <div className="sk-nav-row" key={item}>
          <span className="sk-dot" />
          <Line width={item === 4 ? '42px' : item === 2 ? '64px' : '78px'} />
        </div>
      ))}
      <div className="sk-side-title"><Line width="34px" /></div>
      {[0, 1, 2, 3].map((item) => (
        <div className="sk-session" key={item}>
          <span className="sk-dot" />
          <div>
            <Line width={`${88 - item * 7}%`} strong />
            <Line width={`${62 - item * 6}%`} />
          </div>
        </div>
      ))}
    </aside>
  )
}

export function ConversationSkeleton() {
  return (
    <div className="conversation-skeleton" role="status" aria-live="polite" aria-label="正在加载会话内容">
      <div className="sk-msg is-user">
        <div className="sk-bubble">
          <Line width="82%" />
          <Line width="54%" />
        </div>
      </div>
      <div className="sk-msg is-assistant">
        <span className="sk-avatar is-eab">E</span>
        <div className="sk-msg-body">
          <div className="sk-msg-meta"><Line width="46px" /><Line width="72px" /></div>
          <Line width="90%" />
          <Line width="76%" />
          <div className="sk-card">
            <Line width="34%" strong />
            <Line width="88%" />
            <Line width="66%" />
          </div>
        </div>
      </div>
      <div className="sk-msg is-user">
        <div className="sk-bubble is-short">
          <Line width="68%" />
        </div>
      </div>
      <div className="sk-msg is-assistant">
        <span className="sk-avatar is-eab">E</span>
        <div className="sk-msg-body">
          <div className="sk-msg-meta"><Line width="46px" /><Line width="64px" /></div>
          <Line width="84%" />
          <Line width="92%" />
          <Line width="58%" />
        </div>
      </div>
    </div>
  )
}

export function BootSkeleton() {
  return (
    <div className="boot-skeleton" role="status" aria-live="polite" aria-label="正在连接 EAB 服务">
      <SidebarSkeleton />
      <main className="sk-boot-main">
        <header className="sk-chat-head">
          <div className="sk-head-nav"><span className="sk-dot" /><span className="sk-dot" /><span className="sk-dot" /></div>
          <div className="sk-title"><Line width="210px" strong /><Line width="260px" /></div>
          <span className="sk-pill" />
        </header>
        <div className="sk-boot-conversation"><ConversationSkeleton /></div>
        <div className="sk-composer"><Line width="88%" /><div className="sk-composer-foot"><Line width="84px" /><span className="sk-round" /></div></div>
      </main>
    </div>
  )
}

export function PageSkeleton({ kind }: { kind: 'workbench' | 'library' | 'schedules' | 'cloud' | 'approvals' }) {
  if (kind === 'cloud') return <CloudSkeleton />
  if (kind === 'approvals') return <ApprovalSkeleton />
  return <ListSkeletonPage kind={kind} />
}

function PageHeadSkeleton({ tabs = false }: { tabs?: boolean }) {
  return (
    <>
      <header className="wb-head sk-page-head" aria-hidden="true">
        <div className="wb-head-left">
          <span className="sk-icon" />
          <div className="sk-head-copy">
            <Line width="118px" strong />
            <Line width="280px" />
          </div>
        </div>
        <div className="wb-head-right">
          <span className="sk-button" />
          <span className="sk-button is-wide" />
        </div>
      </header>
      {tabs && (
        <div className="sk-page-tabs" aria-hidden="true">
          {[0, 1, 2].map((item) => <span className="sk-tab" key={item} />)}
        </div>
      )}
    </>
  )
}

function ListSkeletonPage({ kind }: { kind: 'workbench' | 'library' | 'schedules' }) {
  return (
    <section className={`workbench-page sk-page is-${kind}`} aria-busy="true" aria-label="正在加载页面">
      <PageHeadSkeleton />
      <div className="wb-body">
        <aside className="wb-list" aria-hidden="true">
          {kind === 'schedules' ? (
            <div className="sk-filter-row"><span className="sk-chip is-active" /><span className="sk-chip" /><span className="sk-chip" /></div>
          ) : (
            <div className="sk-search"><span className="sk-dot" /><Line width="120px" /></div>
          )}
          {kind === 'library' && (
            <div className="sk-filter-row"><span className="sk-chip is-active" /><span className="sk-chip" /><span className="sk-chip" /></div>
          )}
          {kind === 'workbench' && (
            <div className="sk-filter-row"><span className="sk-chip is-active" /><span className="sk-chip" /><span className="sk-chip" /><span className="sk-chip" /></div>
          )}
          {[0, 1, 2, 3, 4, 5].map((item) => (
            <div className="sk-list-row" key={item}>
              <span className="sk-dot is-status" />
              <div>
                <Line width={`${78 - item * 4}%`} strong />
                <Line width={`${94 - item * 5}%`} />
                <div className="sk-meta"><Line width="46px" /><Line width="52px" /></div>
              </div>
            </div>
          ))}
        </aside>

        <section className="wb-detail" aria-hidden="true">
          <header className="wb-detail-head sk-detail-head">
            <div>
              <span className="sk-badge" />
              <Line width="260px" strong />
              <Line width="360px" />
              <div className="sk-meta"><Line width="90px" /><Line width="120px" /></div>
            </div>
            <span className="sk-button is-wide" />
          </header>
          <div className="sk-progress">
            {[0, 1, 2, 3].map((item) => (
              <div key={item}><Line width="28px" strong /><Line width="56px" /></div>
            ))}
          </div>
          <div className="sk-page-tabs is-inline">
            {[0, 1, 2, 3, 4].map((item) => <span className={`sk-tab${item === 0 ? ' is-active' : ''}`} key={item} />)}
          </div>
          <div className="sk-detail-body">
            {[0, 1, 2].map((item) => (
              <div className="sk-detail-row" key={item}>
                <span className="sk-dot is-status" />
                <div>
                  <Line width={`${58 - item * 6}%`} strong />
                  <Line width={`${86 - item * 5}%`} />
                </div>
              </div>
            ))}
          </div>
        </section>
      </div>
    </section>
  )
}

function CloudSkeleton() {
  return (
    <section className="workbench-page cloud-page sk-page is-cloud" aria-busy="true" aria-label="正在加载云空间">
      <PageHeadSkeleton />
      <div className="cloud-toolbar sk-cloud-toolbar" aria-hidden="true">
        <div className="sk-crumbs"><Line width="58px" /><Line width="72px" /><Line width="54px" /></div>
        <div className="sk-cloud-tools"><span className="sk-search is-small" /><span className="sk-button" /><span className="sk-button" /></div>
      </div>
      <div className="cloud-body">
        <div className="cloud-main" aria-hidden="true">
          <div className="sk-cloud-head"><Line width="40px" /><Line width="54px" /><Line width="62px" /><Line width="40px" /></div>
          {[0, 1, 2, 3, 4, 5].map((item) => (
            <div className="sk-cloud-row" key={item}>
              <div className="sk-cloud-name"><span className="sk-file-icon" /><div><Line width={`${58 - item * 3}%`} strong /><Line width={`${42 - item * 2}%`} /></div></div>
              <Line width="40px" />
              <Line width="72px" />
              <Line width="36px" />
              <span className="sk-dot" />
            </div>
          ))}
        </div>
      </div>
    </section>
  )
}

function ApprovalSkeleton() {
  return (
    <section className="workbench-page approvals-page sk-page is-approvals" aria-busy="true" aria-label="正在读取审批">
      <PageHeadSkeleton />
      <div className="approval-tabs sk-approval-tabs" aria-hidden="true">
        {[0, 1, 2].map((item) => <span className={`sk-tab${item === 0 ? ' is-active' : ''}`} key={item} />)}
      </div>
      <div className="wb-body">
        <aside className="wb-list" aria-hidden="true">
          {[0, 1, 2, 3].map((item) => (
            <div className="sk-list-row" key={item}>
              <span className="sk-dot is-status" />
              <div>
                <Line width={`${70 - item * 5}%`} strong />
                <Line width={`${88 - item * 4}%`} />
                <div className="sk-meta"><Line width="44px" /><Line width="58px" /></div>
              </div>
            </div>
          ))}
        </aside>
        <section className="wb-detail approval-detail" aria-hidden="true">
          <header className="wb-detail-head sk-detail-head">
            <div><span className="sk-badge" /><Line width="230px" strong /><Line width="330px" /></div>
            <span className="sk-button is-wide" />
          </header>
          <div className="sk-detail-body">
            <div className="sk-fact-grid">
              {[0, 1, 2, 3].map((item) => <div key={item}><Line width="42px" /><Line width="64px" strong /></div>)}
            </div>
            <div className="sk-detail-row"><span className="sk-dot is-status" /><div><Line width="42%" strong /><Line width="70%" /></div></div>
            <div className="sk-detail-row"><span className="sk-dot is-status" /><div><Line width="54%" strong /><Line width="82%" /></div></div>
          </div>
        </section>
      </div>
    </section>
  )
}

export function SidebarLoadingRows() {
  return (
    <div className="sk-sidebar-rows" aria-hidden="true">
      {[0, 1, 2, 3].map((item) => (
        <div className="sk-session" key={item}>
          <span className="sk-dot" />
          <div><Line width={`${86 - item * 8}%`} strong /><Line width={`${60 - item * 6}%`} /></div>
        </div>
      ))}
    </div>
  )
}
