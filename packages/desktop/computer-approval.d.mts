export interface ApprovalRecord {
  expiresAt: number
  mode: 'allow' | 'smart'
}

export declare function cleanApprovalExpiries(
  raw: unknown,
  now?: number,
): Record<string, ApprovalRecord>

export declare function resolveComputerApprovalOverride(input: {
  approvalMode?: string
  approvals?: Record<string, number | ApprovalRecord>
  sessionId?: string
  now?: number
}): { override: boolean; trust: string; expiresAt: number }

export declare function resolveOneShotGrant(input: {
  grantId?: string
  oneShotGrants?: Record<string, unknown> | null
  sessionId?: string
  now?: number
}): { override: boolean; grantId: string | null; expiresAt: number }

export declare function cleanOneShotGrants(
  oneShotGrants?: Record<string, unknown> | null,
  now?: number,
): Record<string, unknown>
