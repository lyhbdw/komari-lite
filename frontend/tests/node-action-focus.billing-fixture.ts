export const EXPIRE_THRESHOLDS = { critical: 7, warning: 30, theme_warning: 15, long_term: 36500 };
export function isNodeExpiringSoon() { return false; }
export function calculateNextRenewalDate(expiredAt?: string | number | Date | null, billingCycle?: number) {
  const base = expiredAt ? new Date(expiredAt) : new Date();
  const days = Number(billingCycle) > 0 ? Number(billingCycle) : 30;
  return new Date(base.getTime() + days * 24 * 60 * 60 * 1000);
}
export function getBillingCycleI18nKey() { return null; }
export function getDaysUntilExpired() { return 365; }
export function getExpireStatus() { return "normal"; }
