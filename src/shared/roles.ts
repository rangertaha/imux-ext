// Roles as imux has them: each allows what the one before does and more.

export type Role = 'viewer' | 'operator' | 'admin'

const RANK: Record<Role, number> = { viewer: 0, operator: 1, admin: 2 }

export function atLeast(role: Role, needed: Role): boolean {
  return RANK[role] >= RANK[needed]
}

export function isRole(role: unknown): role is Role {
  return typeof role === 'string' && Object.hasOwn(RANK, role)
}
