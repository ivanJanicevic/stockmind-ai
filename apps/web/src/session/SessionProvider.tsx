import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';

import { isLocale } from '../i18n/i18n';
import { useT } from '../i18n/LocaleProvider';
import { fetchMe, setMfaRequiredHandler, setOrgId, setUnauthorizedHandler, UnauthorizedError, type Me, type Membership } from './api';
import { authClient } from './authClient';

export type SessionState =
  | { status: 'loading' }
  | { status: 'anonymous' }
  | { status: 'error' }
  | { status: 'ready'; me: Me };

type SessionValue = {
  state: SessionState;
  reload: () => Promise<void>;
  // The membership the user is working in (org, company or location).
  selected: Membership | null;
  select: (key: string) => void;
  // The company chosen in the company switcher (org memberships only);
  // null = all the companies the user can see.
  companyId: string | null;
  selectCompany: (id: string | null) => void;
  signOut: () => Promise<void>;
};

const STORAGE_KEY = 'stockmind.membership';
const COMPANY_KEY = 'stockmind.company';

export const membershipKey = (m: Membership) => `${m.scope}:${m.id}`;

const SessionContext = createContext<SessionValue | null>(null);

function stored(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function store(key: string, value: string | null) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // Private mode: the choice lasts until reload.
  }
}

export function SessionProvider({ children }: { children: ReactNode }) {
  const { setLocale } = useT();
  const [state, setState] = useState<SessionState>({ status: 'loading' });
  const [selectedKey, setSelectedKey] = useState<string | null>(() => stored(STORAGE_KEY));
  const [companyId, setCompanyId] = useState<string | null>(() => stored(COMPANY_KEY));

  const reload = useCallback(async () => {
    setState({ status: 'loading' });
    try {
      const me = await fetchMe();
      if (isLocale(me.locale)) setLocale(me.locale);
      setState({ status: 'ready', me });
    } catch (error) {
      setState(error instanceof UnauthorizedError ? { status: 'anonymous' } : { status: 'error' });
    }
  }, [setLocale]);

  useEffect(() => {
    setUnauthorizedHandler(() => setState({ status: 'anonymous' }));
    setMfaRequiredHandler(() => void reload());
    void reload();
    return () => {
      setUnauthorizedHandler(null);
      setMfaRequiredHandler(null);
    };
  }, [reload]);

  const memberships = state.status === 'ready' ? state.me.memberships : [];
  const selected = memberships.find((m) => membershipKey(m) === selectedKey) ?? memberships[0] ?? null;

  // Set during render, not in an effect: child pages fetch in their own
  // effects, which run before this component's, and must already send the
  // right org. Every membership carries its org id.
  setOrgId(selected?.orgId ?? null);

  const select = useCallback((key: string) => {
    setSelectedKey(key);
    store(STORAGE_KEY, key);
    // A company of the previous context means nothing in the new one.
    setCompanyId(null);
    store(COMPANY_KEY, null);
  }, []);

  const selectCompany = useCallback((id: string | null) => {
    setCompanyId(id);
    store(COMPANY_KEY, id);
  }, []);

  const signOut = useCallback(async () => {
    await authClient.signOut();
    setState({ status: 'anonymous' });
  }, []);

  const value = useMemo<SessionValue>(
    () => ({ state, reload, selected, select, companyId, selectCompany, signOut }),
    [state, reload, selected, select, companyId, selectCompany, signOut]
  );
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): SessionValue {
  const value = useContext(SessionContext);
  if (!value) throw new Error('useSession must be used inside SessionProvider');
  return value;
}
