# ADR 006: Authentication

**Status:** accepted (2026-12-19) · **Epic:** [E04](../epics/E04-identity-access-audit.md)

## Context
Users: agency admins and bookkeepers (desktop, all day), and owners and café staff (phone, occasionally). Agency roles see many companies' financial data, so we need MFA. We want personal data to stay in our database in the EU, and no per-user fees that grow with café staff numbers.

## Options
1. **A self-hosted auth library inside our API.**
   - Sessions in httpOnly cookies;
   - email and password, or magic link;
   - TOTP MFA;
   - no extra vendor.
2. **A hosted auth service.** Fast to integrate, polished UI, but per-user pricing and another sub-processor holding personal data, possibly outside the EU.
3. **Building auth from scratch.** Full control, high risk of security mistakes.

## Recommendation
Option 1, using a maintained library (candidate to evaluate in E04-T1, for example better-auth; **verify** that it fits). Rules:
- MFA is mandatory for `agency_admin` and `bookkeeper`.
- Receivers sign in with a magic link or an invite link tied to a single location.

## Decision (2026-12-19)
- Library: **better-auth 1.7** inside `apps/api` (Hono), with sessions in our Postgres through its Kysely adapter.
- Sign-in:
  - **Google OAuth 2.0** for anyone with a Google account;
  - **email magic links** for owners and café staff without one.
  - Invites work with both.
- MFA: agency admins and bookkeepers must set up an **in-app TOTP code** (better-auth `two-factor`, with backup codes) after signing in, with Google too. We don't rely on Google's own 2-step verification, because we can't check or enforce it.
- Google becomes an identity provider for us, so it goes on the sub-processor list (E06; see OQ-43). The Google OAuth client ID and secret live in `.env`, never in the repo.

## Consequences
- We own password reset, rate limiting and session security: covered in E04-T1 and the security baseline in E05.
