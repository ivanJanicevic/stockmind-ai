# E04 — Identity, access and audit

**Phase:** 0 (Foundations) · **Depends on:** E03 · **Owner:** Dev C (web, auth, ops)

## Goal

Real user accounts, mandatory MFA for agency staff, a clear role model for agencies, client companies and café locations, invitations, and approvals tied to a person. These replace the prototype's localhost dashboard with no login and its anonymous in-memory approvals.

## Why now

The prototype's only protection is a per-run CSRF token and binding to `127.0.0.1`. `GET /state` and the PDF routes are open. Approvals are a `Set` of invoice numbers with the note "dashboard at <time>". Agencies handle many clients' finances. Before any real data enters the system we need to know who each user is, what they may see, and who did what.

## Exit criteria

- Users sign in with email plus password or a magic link; agency roles must use TOTP MFA.
- A bookkeeper sees only the companies assigned to them; an agency admin sees all of the agency's companies; a café receiver sees only the receiving screen for their location.
- One `can(user, action, resource)` policy module decides every access check and has full test coverage.
- Agencies invite bookkeepers; agencies invite owners, approvers and receivers for client companies.
- Every approval is an `approval` row with a user id. Approving a held invoice is impossible, as in the prototype.

## Tasks

| ID | Task | Size | Depends on |
|---|---|---|---|
| E04-T1 | Authentication | M | E03-T1 |
| E04-T2 | Roles, memberships and the `can()` policy | M | E04-T1 |
| E04-T3 | Invitations | S | E04-T2 |
| E04-T4 | Approvals with identity | S | E04-T2, E03-T6 |

---

### E04-T1 — Authentication

**Goal:** Secure sign-in for agency staff, owners and café staff.

**Why:** There is no authentication today. Agency staff will see dozens of companies' invoices and trigger actions in SEF, so a stolen password must not be enough.

**Scope:**
- Email plus password (strong hashing, e.g. argon2id) and magic-link sign-in.
- Sessions in httpOnly, Secure, SameSite cookies; server-side session store in Postgres so sessions can be revoked.
- TOTP MFA: required for `agency_admin` and `bookkeeper`, optional for owners, not used for receivers (receivers use a simple PIN-protected session on a café device, scoped to one location).
- Password reset, email verification, rate limiting and lockout on sign-in.
- Step-up re-authentication for sensitive actions (SEF accept/reject in bulk, approvals above a threshold, bank-account confirmation).
- Library choice in [../decisions/006-auth.md](../decisions/006-auth.md). Recommendation: a self-hosted auth library in `apps/api`, so personal data stays in our EU database. **verify** that the chosen library supports TOTP, magic links and Postgres session storage.

**Reuse / change:** Replaces the per-run token in `src/dashboard.ts` (keep the CSRF idea: a token on all state-changing requests, see [E05-T5](E05-platform-ops.md)).

**Acceptance criteria:**
- An agency user without MFA set up can't reach any company data; they are sent to MFA setup.
- 10 failed sign-ins in a row lock the account for a period and notify the user.
- Revoking a session (sign out everywhere) takes effect on the next request.
- Security tests: no user enumeration on sign-in or reset; session cookie flags are set.

**Dependencies:** E03-T1.

**Size:** M

**Risks / open questions:** Café staff change often and share devices. The location PIN session must be easy to reset by the owner.

---

### E04-T2 — Roles, memberships and the `can()` policy

**Goal:** One place that decides what each user may do, matching how agencies actually work.

**Why:** An agency has admins and bookkeepers; each bookkeeper handles a set of client companies; each company has an owner (and maybe other approvers); each café location has receiving staff. Each needs a different view and different powers.

**Scope:**
- Roles:
  - org level (`org_membership`): `agency_admin`, `bookkeeper`;
  - bookkeeper ↔ company (`company_assignment`);
  - company level (`company_membership`): `client_owner`, `client_approver`, `client_viewer`;
  - location level (`location_membership`): `receiver`.
- `can(user, action, resource)` in `packages/domain` (pure, testable). Actions include:
  - `case.view`, `case.accept_in_sef`, `case.reject_in_sef`, `claim.send`;
  - `approval.decide`;
  - `receipt.create`, `receipt.confirm`, `receipt.adjust`;
  - `supplier.edit`, `bank_account.confirm`, `price_list.edit`;
  - `payment_batch.create`, `payment_batch.export`;
  - `period.close`;
  - `company.settings`, `user.invite`.
- Separation of duties:
  - the person who adjusts a confirmed receipt can't be the one who confirmed it;
  - bank-account confirmation and payment export by the same person is allowed only if the policy permits it (configurable per company).
- The API checks `can()` on every endpoint; RLS ([E03-T2](E03-data-platform-pipeline.md)) is the safety net at the org level.

**Reuse / change:** New code; the role names appear in the UI in [E11](E11-bookkeeper-workspace.md) and [E12](E12-owner-app-approvals.md).

**Acceptance criteria:**
- A table-driven test covers every (role × action) pair with the expected allow or deny.
- A bookkeeper requesting an unassigned company's case gets 404 (not 403, to avoid revealing that it exists).
- A receiver can create and confirm receipts only at their own location, and can't see invoices or amounts.
- An owner can approve but can't accept or reject in SEF unless the agency gives them that right.

**Dependencies:** E04-T1.

**Size:** M

**Risks / open questions:** Some agencies may want the owner to accept invoices in SEF themselves. Keep it a per-company setting, not a hard rule.

---

### E04-T3 — Invitations

**Goal:** Agencies bring their own people and their clients' people into the system without our help.

**Why:** Onboarding must be self-service for agencies, and owners and staff must join with the right role and scope from the start.

**Scope:**
- Invite flows: agency admin → bookkeeper; agency admin or bookkeeper → client owner, approver or viewer (company scope); owner or bookkeeper → receiver (location scope).
- Single-use invite links with an expiry (for example 7 days), revocable; the role and scope are fixed in the invite, not chosen by the invitee.
- Serbian email templates (Latin script), English as a second language.
- Removing a member revokes their sessions immediately.

**Reuse / change:** Email sending from [E12-T3](E12-owner-app-approvals.md) (can start with a simple SES template here).

**Acceptance criteria:**
- An expired or used invite link shows a clear message and grants nothing.
- An invitee can't change the role or scope in the request (test against tampering).
- All invites and removals appear in the audit log.

**Dependencies:** E04-T2.

**Size:** S

**Risks / open questions:** Owners may not read email. Allow sharing an invite link through Viber or SMS as plain text (the link alone is enough to join).

---

### E04-T4 — Approvals with identity

**Goal:** Replace the prototype's anonymous approval set with stored, attributable decisions that feed `decide()`.

**Why:** Today `--approve` and the dashboard's `approveInvoice` add invoice numbers to an in-memory `Set`. Nothing records who approved, and the decisions are lost on restart. "Agents never decide alone" only holds if we can show which human decided (see [../invariants.md](../invariants.md)).

**Scope:**
- `approval` table (append-only): case id, case version, user id, decision (`approve | reject`), comment, IP, timestamp.
- `decide()` (see [E01-T2](E01-domain-extraction.md) and [E10-T4](E10-ap-pipeline.md)) reads the approvals for the current case version. A new invoice version (correction) needs a new approval.
- Rules kept from the prototype:
  - approving a `held` case is refused (an approval can never release a hold);
  - approval below the limit is "not needed";
  - only users with `approval.decide` for that company may approve.
- Optional four-eyes approval above a second threshold (two different approvers), configured per company in `approval_policy`.
- Remove the `--approve` CLI path from the production app (keep it in the prototype only).

**Reuse / change:**
- `src/index.ts`: `approveInvoice` (rules to port).
- `src/config.ts`: `parseApprovals` (prototype only).
- `src/ap.ts`: `decide` (reads approvals from its inputs).

**Acceptance criteria:**
- Test: approving a held case returns an error and writes no approval row.
- Test: after a correction (version 2) the previous approval no longer counts.
- Every approval appears in the audit log and in the case timeline with the user's name.

**Dependencies:** E04-T2, E03-T6.

**Size:** S

**Risks / open questions:** Decide whether a rejected approval (owner says no) closes the case or sends it back to the bookkeeper. Recommendation: back to the bookkeeper, with the comment.
