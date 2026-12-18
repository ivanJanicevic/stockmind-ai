# ADR 001: Hosting

**Status:** proposed · **Epic:** [E05](../epics/E05-platform-ops.md)

## Context
We store Serbian companies' financial documents and personal data. That data should stay in the EU (see [E06](../epics/E06-legal-compliance.md)). We need:
- managed Postgres with point-in-time recovery;
- versioned object storage with object lock;
- a key-management service for encrypting SEF keys;
- transactional e-mail;
- a place to run two containers (`api`, `worker`).

The team is 2–4 developers and nobody does ops full time.

## Options
1. **A large cloud in an EU region** (for example AWS eu-central-1: RDS, S3, KMS, SES, ECS Fargate). Covers every need, mature compliance documentation, more setup.
2. **An EU PaaS plus managed Postgres** (Render/Fly-style). Faster start; key management, object lock and private networking may be weaker or need extra vendors.
3. **A Serbian data centre.** Data stays local, but there are fewer managed services and we would carry more ops ourselves.

## Recommendation
Option 1 in an EU region, set up with infrastructure as code from day one.

Revisit if a pilot agency or the lawyer requires data to stay inside Serbia (**verify** in [open-questions](../open-questions.md)).

## Consequences
- Setup takes about 1–2 weeks of E05 work.
- Every vendor (cloud, e-mail, error tracking) goes on the DPA's sub-processor list.
