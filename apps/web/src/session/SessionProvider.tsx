import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';

import { isLocale } from '../i18n/i18n';
import { useT } from '../i18n/LocaleProvider';
import { fetchMe, setOrgId, setUnauthorizedHandler, UnauthorizedError, type Me, type Membership } from './api';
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
  signOut: () => Promise<void>;
};

const STORAGE_KEY = 'stockmind.membership';

export const membershipKey = (m: Membership) => `${m.scope}:${m.id}`;

const SessionContext = createContext<SessionValue | null>(null);

function storedKey(): string | null {
  try {
    return localStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
}

export function SessionProvider({ children }: { children: ReactNode }) {
  const { setLocale } = useT();
  const [state, setState] = useState<SessionState>({ status: 'loading' });
  const [selectedKey, setSelectedKey] = useState<string | null>(storedKey);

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
    void reload();
    return () => setUnauthorizedHandler(null);
  }, [reload]);

  const memberships = state.status === 'ready' ? state.me.memberships : [];
  const selected = memberships.find((m) => membershipKey(m) === selectedKey) ?? memberships[0] ?? null;

  // Set during render, not in an effect: child pages fetch in their own
  // effects, which run before this component's, and must already send the
  // right org. Only org memberships carry an org id in the /api/me contract.
  setOrgId(selected?.scope === 'org' ? selected.id : null);

  const select = useCallback((key: string) => {
    setSelectedKey(key);
    try {
      localStorage.setItem(STORAGE_KEY, key);
    } catch {
      // Private mode: the choice lasts until reload.
    }
  }, []);

  const signOut = useCallback(async () => {
    await authClient.signOut();
    setState({ status: 'anonymous' });
  }, []);

  const value = useMemo<SessionValue>(
    () => ({ state, reload, selected, select, signOut }),
    [state, reload, selected, select, signOut]
  );
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): SessionValue {
  const value = useContext(SessionContext);
  if (!value) throw new Error('useSession must be used inside SessionProvider');
  return value;
}
