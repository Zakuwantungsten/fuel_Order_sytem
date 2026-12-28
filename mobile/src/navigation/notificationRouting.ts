import type { router as expoRouter } from 'expo-router';
import type { AppNotification } from '../api/notifications';

type Router = Pick<typeof expoRouter, 'replace'>;

const LPO_TYPES = new Set(['lpo_created', 'lpo_amended', 'lpo_cancelled']);

export function resolveHighlightTruck(type: string, truckNo?: string): string | undefined {
  if (!truckNo) return undefined;
  if (type === 'lpo_created') return truckNo.split(',')[0]?.trim() || undefined;
  return truckNo.trim() || undefined;
}

/** Marks each tap as new, so tapping the same notification again works. */
function tapParams(type: string): Record<string, string> {
  return {
    highlightTap: String(Date.now()),
    // A cancelled or amended notice is about one truck, so open its details.
    ...(type === 'lpo_created' ? {} : { highlightOpen: '1' }),
  };
}

type NotificationSource = Pick<AppNotification, 'type' | 'metadata' | 'relatedId'>;

function lpoRouteParams(source: NotificationSource): Record<string, string> | null {
  if (!LPO_TYPES.has(source.type) || source.metadata?.lpoNo == null) return null;
  const truckNo = resolveHighlightTruck(source.type, source.metadata.truckNo);
  return {
    highlightLpoNo: String(source.metadata.lpoNo),
    ...(truckNo ? { highlightTruckNo: truckNo } : {}),
    ...tapParams(source.type),
  };
}

function parseLpoNo(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
}

/** Find the list index for a highlighted LPO truck row. */
export function findLpoHighlightIndex<T extends { lpoNo?: string | number; truckNo?: string }>(
  entries: T[],
  lpoNo: string,
  truckNo?: string
): number {
  return entries.findIndex((e) => {
    if (String(e.lpoNo) !== String(lpoNo)) return false;
    if (truckNo) return (e.truckNo || '').toLowerCase() === truckNo.toLowerCase();
    return true;
  });
}

/** Navigate to the screen/content for this notification. Returns true if handled. */
export function navigateFromNotification(router: Router, source: NotificationSource): boolean {
  const params = lpoRouteParams(source);
  if (!params) return false;
  // replace (not push) so params reach the existing home screen in the stack.
  router.replace({ pathname: '/(app)/home', params });
  return true;
}

/** Navigate from Expo push `data` payload. Returns true if handled. */
export function navigateFromPushData(router: Router, data: Record<string, unknown>): boolean {
  const type = typeof data.type === 'string' ? data.type : '';
  const lpoNo = parseLpoNo(data.lpoNo);
  if (!LPO_TYPES.has(type) || !lpoNo) return false;
  const truckNo = typeof data.truckNo === 'string' ? data.truckNo : undefined;
  router.replace({
    pathname: '/(app)/home',
    params: {
      highlightLpoNo: lpoNo,
      ...(truckNo ? { highlightTruckNo: truckNo } : {}),
      ...tapParams(type),
    },
  });
  return true;
}
