// Role-based authorization. This file is the single source of truth for
// which role may do what; route handlers declare a permission and
// `requirePermission` enforces it server-side. The browser never decides.

import type { NextFunction, Request, Response } from 'express';

export const ROLES = [
  'org_admin',
  'arch_admin',
  'architect',
  'reviewer',
  'contributor',
  'viewer',
] as const;
export type Role = (typeof ROLES)[number];

export const PERMISSIONS = [
  'ai:invoke', // call AI planning endpoints (spends provider budget)
  'project:read',
  'project:write', // propose / apply mutations
  'plan:approve', // approve a proposed plan
  'policy:manage', // edit organization validation policies
  'audit:read',
  'org:manage', // members, roles, org settings
] as const;
export type Permission = (typeof PERMISSIONS)[number];

const MATRIX: Record<Role, readonly Permission[]> = {
  org_admin: PERMISSIONS,
  arch_admin: ['ai:invoke', 'project:read', 'project:write', 'plan:approve', 'policy:manage', 'audit:read'],
  architect: ['ai:invoke', 'project:read', 'project:write', 'plan:approve'],
  reviewer: ['project:read', 'plan:approve', 'audit:read'],
  contributor: ['ai:invoke', 'project:read', 'project:write'],
  viewer: ['project:read'],
};

export function isRole(v: unknown): v is Role {
  return typeof v === 'string' && (ROLES as readonly string[]).includes(v);
}

export function permissionsFor(roles: readonly Role[]): Set<Permission> {
  const out = new Set<Permission>();
  for (const r of roles) for (const p of MATRIX[r]) out.add(p);
  return out;
}

export function can(roles: readonly Role[], perm: Permission): boolean {
  return permissionsFor(roles).has(perm);
}

export interface Principal {
  sub: string;
  roles: Role[];
  authMode: 'none' | 'oidc';
  /** Raw issuer + subject, used for audit attribution. */
  issuer?: string;
}

export function requirePermission(perm: Permission) {
  return (req: Request, res: Response, next: NextFunction) => {
    const p = res.locals.principal as Principal | undefined;
    if (!p) {
      res.status(401).json({ error: 'unauthenticated', correlationId: res.locals.correlationId });
      return;
    }
    if (!can(p.roles, perm)) {
      res.status(403).json({ error: 'forbidden', permission: perm, correlationId: res.locals.correlationId });
      return;
    }
    next();
  };
}
