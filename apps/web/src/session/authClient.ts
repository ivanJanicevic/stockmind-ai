// better-auth client (ADR 006). The API mounts better-auth at /api/auth/*;
// in development Vite proxies it, so the session cookie is first-party.

import { magicLinkClient, twoFactorClient } from 'better-auth/client/plugins';
import { createAuthClient } from 'better-auth/react';

export const authClient = createAuthClient({
  baseURL: window.location.origin,
  basePath: '/api/auth',
  plugins: [
    magicLinkClient(),
    twoFactorClient({
      // A sign-in that still needs the TOTP code lands on the verify screen.
      onTwoFactorRedirect() {
        window.location.assign('/auth/totp');
      },
    }),
  ],
});
