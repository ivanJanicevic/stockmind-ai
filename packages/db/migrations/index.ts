// Every migration in order. A static list (not a folder scan) so the same
// code runs from tsx and from the compiled dist/. Parallel branches must not
// add numbered migrations; if one is truly needed, use a timestamp-named file
// and allowUnorderedMigrations (plan E03, Branches).

import type { Migration } from 'kysely';

import * as roles from './0001_roles.js';
import * as tenancy from './0002_tenancy.js';
import * as masterData from './0003_master_data.js';
import * as platform from './0004_platform.js';
import * as documents from './0005_documents.js';
import * as receiving from './0006_receiving.js';
import * as ap from './0007_ap.js';
import * as posAnalytics from './0008_pos_analytics.js';
import * as grantsTriggers from './0009_grants_triggers.js';
import * as hardening from './0010_hardening.js';
import * as e02t4AgentOutput from './20261218_e02t4_agent_output.js';
import * as e07t4ItemMappingProposal from './20261218_e07t4_item_mapping_proposal.js';
import * as e07t3PriceListLines from './20261218_e07t3_price_list_lines.js';
import * as e07t2SupplierAccountWorkflow from './20261218_e07t2_supplier_account_workflow.js';
import * as e10t2CaseReceipt from './20261218_e10t2_case_receipt.js';
import * as fixCheckResultUnique from './20261218_fix_check_result_unique.js';
import * as e07t6PriceListProposal from './20261218_e07t6_price_list_proposal.js';
import * as e10t5ClaimsExplanations from './20261218_e10t5_claims_explanations.js';
import * as e10t4DecisionAmount from './20261218_e10t4_decision_amount.js';
import * as e13t1PaymentBatches from './20261218_e13t1_payment_batches.js';
import * as e04t1Auth from './20261219_e04t1_auth.js';
import * as e04t2AccessSettings from './20261219_e04t2_access_settings.js';
import * as e04t4ApprovalIdentity from './20261219_e04t4_approval_identity.js';
import * as e07t1CompanyOnboarding from './20261219_e07t1_company_onboarding.js';
import * as e04t3Invitations from './20261219_e04t3_invitations.js';
import * as e11t5PeriodLock from './20261219_e11t5_period_lock.js';
import * as e12t3Notifications from './20261219_e12t3_notifications.js';
import * as fixDocumentNumberDup from './20261219_fix_document_number_dup.js';

export const migrations: Record<string, Migration> = {
  '0001_roles': roles,
  '0002_tenancy': tenancy,
  '0003_master_data': masterData,
  '0004_platform': platform,
  '0005_documents': documents,
  '0006_receiving': receiving,
  '0007_ap': ap,
  '0008_pos_analytics': posAnalytics,
  '0009_grants_triggers': grantsTriggers,
  '0010_hardening': hardening,
  '20261218_e02t4_agent_output': e02t4AgentOutput,
  '20261218_e07t4_item_mapping_proposal': e07t4ItemMappingProposal,
  '20261218_e07t3_price_list_lines': e07t3PriceListLines,
  '20261218_e07t2_supplier_account_workflow': e07t2SupplierAccountWorkflow,
  '20261218_e10t2_case_receipt': e10t2CaseReceipt,
  '20261218_fix_check_result_unique': fixCheckResultUnique,
  '20261218_e07t6_price_list_proposal': e07t6PriceListProposal,
  '20261218_e10t5_claims_explanations': e10t5ClaimsExplanations,
  '20261218_e10t4_decision_amount': e10t4DecisionAmount,
  '20261218_e13t1_payment_batches': e13t1PaymentBatches,
  '20261219_e04t1_auth': e04t1Auth,
  '20261219_e04t2_access_settings': e04t2AccessSettings,
  '20261219_e04t4_approval_identity': e04t4ApprovalIdentity,
  '20261219_e07t1_company_onboarding': e07t1CompanyOnboarding,
  '20261219_e04t3_invitations': e04t3Invitations,
  '20261219_e11t5_period_lock': e11t5PeriodLock,
  '20261219_e12t3_notifications': e12t3Notifications,
  '20261219_fix_document_number_dup': fixDocumentNumberDup,
};
