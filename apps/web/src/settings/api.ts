// The notification settings (apps/api/src/routes/notifications.ts, E12-T3):
// the user's own preferences in the selected organisation, and this
// browser's web-push subscription.

import type { Locale } from '../i18n/i18n';
import { api } from '../session/api';

export type NotificationPreferences = {
  locale: Locale; // the language of the emails
  approvalEmail: 'immediate' | 'digest';
  digestEmail: boolean;
  pushEnabled: boolean;
};

export type NotificationSettings = {
  preferences: NotificationPreferences;
  push: { publicKey: string | null }; // null: web push is not configured
};

const json = (method: string, body: unknown): RequestInit => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

export const fetchNotificationSettings = () => api<NotificationSettings>('/api/notifications/preferences');

export const saveNotificationPreferences = (preferences: NotificationPreferences) => api<NotificationSettings>('/api/notifications/preferences', json('PUT', preferences));

export const savePushSubscription = (subscription: PushSubscriptionJSON) => api<{ ok: true }>('/api/notifications/push-subscriptions', json('POST', subscription));

export const removePushSubscription = (endpoint: string) => api<{ ok: true }>('/api/notifications/push-subscriptions', json('DELETE', { endpoint }));
