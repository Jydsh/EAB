export interface CapabilityDevKey {
  id: string
  label: string
  publicKey: string
  fingerprint: string
  privateKeyPath: string
  algorithm: string
}

export interface CapabilityEntry {
  id: string
  name?: string
  activeVersion?: string
  versions?: string[]
  publisher?: string
  [key: string]: unknown
}

export class CapabilityError extends Error {
  code: string
  details?: Record<string, unknown>
}

export function ensureDevKey(userDataDir: string): Promise<CapabilityDevKey>
export function addTrustKey(userDataDir: string, key: CapabilityDevKey): Promise<void>
export function trustKeysOf(userDataDir: string): Promise<Array<Record<string, unknown>>>
export function listCapabilities(userDataDir: string): Promise<CapabilityEntry[]>
export function installCapability(
  userDataDir: string,
  archivePath: string,
  options?: { overwrite?: boolean },
): Promise<CapabilityEntry>
