# ADR 006: Authentication

**Status:** proposed · **Epic:** [E04](../epics/E04-identity-access-audit.md)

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

## Consequences
- We own password reset, rate limiting and session security: covered in E04-T1 and the security baseline in E05.
