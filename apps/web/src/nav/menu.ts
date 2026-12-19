// Role-aware navigation. The menu follows the role of the membership the
// user is working in (E04-T2 role names). It only decides what is shown;
// the API decides what is allowed.

import type { MessageKey } from '../i18n/i18n';

export type MenuItem = { path: string; label: MessageKey };

export const ROUTES = {
  inbox: '/inbox',
  caseDetail: '/cases/:caseId',
  masterData: '/master-data',
  monthEnd: '/month-end',
  ownerHome: '/home',
  approvals: '/approvals',
  receive: '/receive',
  onboardingNew: '/onboarding/new',
  onboarding: '/onboarding/:companyId',
  notificationSettings: '/settings/notifications',
  signIn: '/sign-in',
  magicLink: '/auth/magic-link',
  totpVerify: '/auth/totp',
  totpEnrol: '/auth/totp/enrol',
} as const;

const inbox: MenuItem = { path: ROUTES.inbox, label: 'nav.inbox' };
const masterData: MenuItem = { path: ROUTES.masterData, label: 'nav.masterData' };
const monthEnd: MenuItem = { path: ROUTES.monthEnd, label: 'nav.monthEnd' };
const ownerHome: MenuItem = { path: ROUTES.ownerHome, label: 'nav.ownerHome' };
const approvals: MenuItem = { path: ROUTES.approvals, label: 'nav.approvals' };
const receive: MenuItem = { path: ROUTES.receive, label: 'nav.receive' };

const MENUS: Record<string, MenuItem[]> = {
  agency_admin: [inbox, masterData, monthEnd],
  bookkeeper: [inbox, masterData, monthEnd],
  client_owner: [ownerHome, approvals],
  client_approver: [ownerHome, approvals],
  client_viewer: [ownerHome],
  // Café staff see only the receiving flow and land straight on it.
  receiver: [receive],
};

// The first item is the role's start page. An unknown role gets no menu.
export const menuFor = (role: string | undefined): MenuItem[] => (role ? (MENUS[role] ?? []) : []);

const ROLE_LABELS: Record<string, MessageKey> = {
  agency_admin: 'role.agency_admin',
  bookkeeper: 'role.bookkeeper',
  client_owner: 'role.client_owner',
  client_approver: 'role.client_approver',
  client_viewer: 'role.client_viewer',
  receiver: 'role.receiver',
};

export const roleLabel = (role: string): MessageKey | undefined => ROLE_LABELS[role];
