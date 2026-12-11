export declare function cleanApprovalExpiries(
  raw: unknown,
  now?: number,
): Record<string, number>

export declare function resolveComputerApprovalOverride(input: {
  approvalMode?: string
  approvals?: Record<string, number>
  sessionId?: string
  now?: number
}): { override: boolean; expiresAt: number }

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
