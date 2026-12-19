import { describe, expect, it } from 'vitest';

import { menuFor, roleLabel, ROUTES } from '../src/nav/menu';

const paths = (role: string | undefined) => menuFor(role).map((item) => item.path);

describe('role-based menu', () => {
  it('gives agency admins and bookkeepers the bookkeeping screens', () => {
    for (const role of ['agency_admin', 'bookkeeper']) {
      expect(paths(role)).toEqual([ROUTES.inbox, ROUTES.masterData, ROUTES.monthEnd, ROUTES.team]);
    }
  });

  it('gives owners and approvers their home and approvals', () => {
    expect(paths('client_owner')).toEqual([ROUTES.ownerHome, ROUTES.approvals, ROUTES.team]);
    expect(paths('client_approver')).toEqual([ROUTES.ownerHome, ROUTES.approvals]);
    expect(paths('client_viewer')).toEqual([ROUTES.ownerHome]);
  });

  it('gives receivers only the receiving flow', () => {
    expect(paths('receiver')).toEqual([ROUTES.receive]);
  });

  it('shows nothing for an unknown or missing role', () => {
    expect(paths('superuser')).toEqual([]);
    expect(paths(undefined)).toEqual([]);
  });

  it('has a label for every known role', () => {
    for (const role of ['agency_admin', 'bookkeeper', 'client_owner', 'client_approver', 'client_viewer', 'receiver']) {
      expect(roleLabel(role)).toBe(`role.${role}`);
    }
    expect(roleLabel('superuser')).toBeUndefined();
  });
});
