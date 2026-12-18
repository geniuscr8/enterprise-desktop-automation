import { describe, expect, it } from 'vitest';
import { PERMISSIONS, assertCan, can, roleFromPolicy } from '../../src/orchestrator/rbac';
import type { Role } from '../../src/orchestrator/rbac';
import { PolicyEngine } from '../../src/security/policyEngine';

describe('rbac permission matrix', () => {
  it('Admin holds every permission including policy.manage', () => {
    expect(can('Admin', 'policy.manage')).toBe(true);
    for (const permission of PERMISSIONS) expect(can('Admin', permission)).toBe(true);
  });

  it('Operator can run runs but not manage policy', () => {
    expect(can('Operator', 'run.start')).toBe(true);
    expect(can('Operator', 'run.stop')).toBe(true);
    expect(can('Operator', 'policy.manage')).toBe(false);
    expect(can('Operator', 'audit.export')).toBe(false);
  });

  it('Viewer is read-only: config.read yes, run.start no', () => {
    expect(can('Viewer', 'config.read')).toBe(true);
    expect(can('Viewer', 'gallery.read')).toBe(true);
    expect(can('Viewer', 'run.start')).toBe(false);
    expect(can('Viewer', 'secrets.write')).toBe(false);
  });
});

describe('assertCan', () => {
  it('throws a descriptive error when the role lacks the permission', () => {
    expect(() => assertCan('Viewer', 'run.start')).toThrow();
    try {
      assertCan('Viewer', 'run.start');
    } catch (err) {
      const message = (err as Error).message;
      expect(message).toContain('Viewer');
      expect(message).toContain('run.start');
    }
  });

  it('does not throw when the role holds the permission', () => {
    expect(() => assertCan('Operator', 'run.start')).not.toThrow();
    expect(() => assertCan('Admin', 'policy.manage')).not.toThrow();
  });
});

describe('roleFromPolicy', () => {
  it('falls back when the policy has no roles map or an empty one', () => {
    const emptyRoles = new PolicyEngine({ version: 1, domains: { allow: [] }, roles: {} });
    expect(roleFromPolicy(emptyRoles)).toBe('Operator'); // default fallback
    expect(roleFromPolicy(emptyRoles, 'Viewer')).toBe('Viewer'); // explicit fallback
    expect(roleFromPolicy(null)).toBe('Operator');
    expect(roleFromPolicy(null, 'Admin')).toBe('Admin');
  });

  it('picks the most privileged role present in the policy roles map', () => {
    const mixed = new PolicyEngine({
      version: 1,
      domains: { allow: [] },
      roles: { Viewer: ['config.read'], Admin: ['*'] },
    } as never);
    expect(roleFromPolicy(mixed)).toBe('Admin');

    const operatorOnly = new PolicyEngine({
      version: 1,
      domains: { allow: [] },
      roles: { Viewer: [], Operator: [] },
    } as never);
    expect(roleFromPolicy(operatorOnly)).toBe('Operator');

    const viewerOnly = new PolicyEngine({
      version: 1,
      domains: { allow: [] },
      roles: { Viewer: [] },
    } as never);
    expect(roleFromPolicy(viewerOnly)).toBe('Viewer');
  });
});
