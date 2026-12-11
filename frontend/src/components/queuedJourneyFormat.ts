import type { QueuedChainJourney } from '../services/api';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "2026-12-10" / ISO timestamp → "10-Dec-2026"; legacy "7-Jan-2026" strings pass through. */
export function formatChainDate(value?: string | null): string {
  if (!value) return '';
  const iso = String(value).match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) {
    const m = MONTHS[parseInt(iso[2], 10) - 1];
    if (m) return `${parseInt(iso[3], 10)}-${m}-${iso[1]}`;
  }
  return String(value);
}

export function journeyRoute(j: Pick<QueuedChainJourney, 'from' | 'to'>): string {
  const from = j.from || '?';
  const to = j.to || '?';
  return `${from} → ${to}`;
}

export function positionLabel(j: QueuedChainJourney): string {
  if (j.journeyStatus === 'active') return 'Current (Active)';
  return j.queueOrder != null ? `Queued #${j.queueOrder}` : 'Queued';
}
