import type { ReactNode } from 'react';
import { Route, Routes } from 'react-router-dom';

import { ApprovalsPage } from './approvals/ApprovalsPage';
import { LocaleProvider } from './i18n/LocaleProvider';
import { AppLayout } from './layout/AppLayout';
import { PublicLayout } from './layout/PublicLayout';
import { RootLayout } from './layout/RootLayout';
import { ROUTES } from './nav/menu';
import { InboxPage } from './pages/Inbox';
import { OwnerCase } from './owner/OwnerCase';
import { OwnerHome } from './owner/OwnerHome';
import { InviteLanding } from './pages/InviteLanding';
import { MagicLinkLanding } from './pages/MagicLinkLanding';
import { OnboardingWizard } from './pages/onboarding/OnboardingWizard';
import { MasterData } from './pages/masterData/MasterData';
import { MonthEnd } from './pages/MonthEnd';
import { HomeRedirect, NotFound, Placeholder } from './pages/Placeholder';
import { SignIn } from './pages/SignIn';
import { Team } from './pages/Team';
import { TotpEnrol, TotpVerify } from './pages/Totp';
import { RequireSession } from './session/RequireSession';
import { NotificationSettings } from './settings/NotificationSettings';
import { SessionProvider } from './session/SessionProvider';

export function Providers({ children }: { children: ReactNode }) {
  return (
    <LocaleProvider>
      <SessionProvider>{children}</SessionProvider>
    </LocaleProvider>
  );
}

export function AppRoutes() {
  return (
    <Routes>
      <Route element={<RootLayout />}>
        <Route element={<PublicLayout />}>
          <Route path={ROUTES.signIn} element={<SignIn />} />
          <Route path={ROUTES.magicLink} element={<MagicLinkLanding />} />
          <Route path={ROUTES.invite} element={<InviteLanding />} />
          <Route path={ROUTES.totpVerify} element={<TotpVerify />} />
          <Route element={<RequireSession enrolment />}>
            <Route path={ROUTES.totpEnrol} element={<TotpEnrol />} />
          </Route>
        </Route>

        <Route element={<RequireSession />}>
          <Route element={<AppLayout />}>
            <Route index element={<HomeRedirect />} />
            <Route path={ROUTES.inbox} element={<InboxPage />} />
            <Route path={ROUTES.caseDetail} element={<Placeholder titleKey="page.case" task="E11-T3" />} />
            <Route path={ROUTES.masterData} element={<MasterData />} />
            <Route path={ROUTES.monthEnd} element={<Placeholder titleKey="nav.monthEnd" task="E11-T5" />} />
            <Route path={ROUTES.ownerHome} element={<OwnerHome />} />
            <Route path={ROUTES.masterData} element={<Placeholder titleKey="nav.masterData" task="E11-T4" />} />
            <Route path={ROUTES.monthEnd} element={<MonthEnd />} />
            <Route path={ROUTES.ownerHome} element={<Placeholder titleKey="nav.ownerHome" task="E12-T1" />} />
            <Route path={ROUTES.ownerCase} element={<OwnerCase />} />
            <Route path={ROUTES.approvals} element={<Placeholder titleKey="nav.approvals" task="E12-T2" />} />
            <Route path={ROUTES.approvals} element={<ApprovalsPage />} />
            <Route path={ROUTES.receive} element={<Placeholder titleKey="nav.receive" task="E12-T4" />} />
            <Route path={ROUTES.onboardingNew} element={<OnboardingWizard />} />
            <Route path={ROUTES.onboarding} element={<OnboardingWizard />} />
            <Route path={ROUTES.team} element={<Team />} />
            <Route path={ROUTES.notificationSettings} element={<NotificationSettings />} />
            <Route path="*" element={<NotFound />} />
          </Route>
        </Route>
      </Route>
    </Routes>
  );
}
