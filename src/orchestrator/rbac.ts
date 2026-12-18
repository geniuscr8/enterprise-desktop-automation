/**
 * Role-based access control (src/orchestrator/rbac.ts)
 *
 * Three fixed local roles with explicit permission sets. Multi-user mapping
 * is out of scope: the single local user's role comes from the signed policy
 * (`roles` map) when present, else from a fallback.
 */

import type { PolicyEngine } from '../security/policyEngine';

export type Role = 'Admin' | 'Operator' | 'Viewer';

/** Every permission the platform can gate. */
export const PERMISSIONS = [
  'run.start',
  'run.stop',
  'config.read',
  'config.write',
  'config.revert',
  'secrets.read-status',
  'secrets.write',
  'audit.export',
  'policy.manage',
  'license.view',
  'healthcheck.run',
  'gallery.read',
] as const;

export type Permission = (typeof PERMISSIONS)[number];

/** Role → permission set. Admin gets everything. */
export const ROLE_PERMISSIONS: Record<Role, Permission[]> = {
  Admin: [...PERMISSIONS],
  Operator: [
    'run.start',
    'run.stop',
    'config.read',
    'config.write',
    'config.revert',
    'healthcheck.run',
    'gallery.read',
    'license.view',
    'secrets.read-status',
  ],
  Viewer: ['config.read', 'gallery.read', 'license.view', 'secrets.read-status'],
};

/** Whether `role` holds `permission`. */
export function can(role: Role, permission: Permission): boolean {
  return ROLE_PERMISSIONS[role].includes(permission);
}

/** Throws unless `role` holds `permission`. */
export function assertCan(role: Role, permission: Permission): void {
  if (!can(role, permission)) {
    throw new Error(`Role ${role} is not permitted to ${permission}`);
  }
}

/**
 * Resolve the effective single-local-user role from the signed policy. When
 * the policy's `roles` map names any of Admin/Operator/Viewer, the most
 * privileged present one wins (Admin > Operator > Viewer); otherwise the
 * fallback (default 'Operator') applies.
 */
export function roleFromPolicy(policy: PolicyEngine | null, fallback?: Role): Role {
  const roles = policy?.policy?.roles;
  if (roles) {
    for (const candidate of ['Admin', 'Operator', 'Viewer'] as const) {
      if (Object.prototype.hasOwnProperty.call(roles, candidate)) return candidate;
    }
  }
  return fallback ?? 'Operator';
}
