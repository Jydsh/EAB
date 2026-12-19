import { describe, expect, it } from 'vitest'
import { EC, EabError } from '@eab/domain'
import { classifyRuntimeError, runtimeErrorCategoryLabel } from '../src/runtime/error-classifier.js'

describe('Runtime 错误分类', () => {
  it('429/5xx/网络错误算瞬时，可重试且计入熔断', () => {
    const rateLimited = Object.assign(new Error('rate limit'), { status: 429 })
    expect(classifyRuntimeError(rateLimited, { kind: 'model' })).toMatchObject({
      category: 'transient',
      retryable: true,
      breakerEligible: true,
    })
    expect(classifyRuntimeError(new Error('fetch failed: ECONNRESET'), { kind: 'model' }).category)
      .toBe('transient')
  })

  it('参数校验只允许修复，不计入熔断', () => {
    const error = new EabError(EC.VALIDATION, '缺少必填参数：userId')
    expect(classifyRuntimeError(error, { kind: 'tool' })).toMatchObject({
      category: 'fixable',
      retryable: false,
      breakerEligible: false,
    })
  })

  it('401/403/404 是永久错误，不重试不计熔断', () => {
    const error = Object.assign(new Error('forbidden'), { status: 403 })
    expect(classifyRuntimeError(error, { kind: 'model' })).toMatchObject({
      category: 'permanent',
      retryable: false,
      breakerEligible: false,
    })
  })

  it('写工具/外部 API 超时是副作用未知，不能自动重放', () => {
    const timeout = new Error('request timeout after 30000ms')
    expect(classifyRuntimeError(timeout, { kind: 'tool', effect: 'write' })).toMatchObject({
      category: 'unknown_side_effect',
      retryable: false,
      needsReconcile: true,
      breakerEligible: true,
    })
  })

  it('只读工具超时仍然可以按瞬时错误处理', () => {
    const timeout = new Error('request timeout after 30000ms')
    expect(classifyRuntimeError(timeout, { kind: 'tool', effect: 'read' }).category).toBe('transient')
  })

  it('用户取消不计入熔断，也不重试', () => {
    const abort = new Error('用户停止了本轮回复')
    abort.name = 'AbortError'
    expect(classifyRuntimeError(abort, { kind: 'model' })).toMatchObject({
      category: 'cancelled',
      retryable: false,
      breakerEligible: false,
    })
  })

  it('分类名是面向人的短句，不直接暴露原始错误', () => {
    expect(runtimeErrorCategoryLabel('unknown_side_effect')).toContain('对账')
  })
})
