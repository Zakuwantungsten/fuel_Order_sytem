import axios from 'axios';
import apiClient from './api';
import { API_TIMEOUT_MS } from './networkSignals';
import type { LPOSummary } from '../types';

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || '/api/v1';

/** What the print templates draw at the bottom of each LPO page. */
export interface LPOVerificationStamp {
  displayCode: string;
  manualUrl: string;
  /** QR modules per side; draw at a whole number of pixels per module. */
  qrSize: number;
  qrDataUrl: string;
}

export interface LPOCheckRow {
  truckNo: string;
  doNo: string;
  liters: number;
  printedLiters: number | null;
  status: 'same' | 'changed' | 'cancelled' | 'added';
}

export interface LPOCheckDetails {
  status: 'genuine' | 'amended' | 'cancelled';
  checkedAt: string;
  displayCode: string;
  lpoNo: string;
  date: string;
  station: string;
  currency: 'USD' | 'TZS';
  rows: LPOCheckRow[];
  totalLiters: number;
  totalAmount: number;
  printed: { date: string; station: string; totalLiters: number; totalAmount: number };
  cancelledAt: string | null;
  contactPhone: string;
}

export type LPOCheckResult =
  | LPOCheckDetails
  | { status: 'not_found'; checkedAt: string; contactPhone: string };

const PX_PER_MODULE = 8;

const drawQr = (size: number, bits: string): string => {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size * PX_PER_MODULE;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Could not draw the verification code');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = '#000';
  for (let i = 0; i < bits.length; i++) {
    if (bits[i] === '1') {
      ctx.fillRect(
        (i % size) * PX_PER_MODULE,
        Math.floor(i / size) * PX_PER_MODULE,
        PX_PER_MODULE,
        PX_PER_MODULE
      );
    }
  }
  return canvas.toDataURL('image/png');
};

/**
 * Get the verification block for an LPO about to be exported. The server compares
 * these rows with the saved LPO and refuses if they differ. Resolves to undefined when
 * there is no saved LPO document (old driver-account rows), which cannot carry a code.
 */
export const issueLPOVerification = async (
  lpo: Pick<LPOSummary, 'lpoNo' | 'date' | 'station'> & {
    entries: Array<{ truckNo: string; liters: number; amount: number; isCancelled?: boolean }>;
  }
): Promise<LPOVerificationStamp | undefined> => {
  try {
    const response = await apiClient.post('/lpo-verification/issue', {
      lpoNo: lpo.lpoNo,
      date: lpo.date,
      station: lpo.station,
      rows: lpo.entries.map(({ truckNo, liters, amount, isCancelled }) => ({
        truckNo, liters, amount, isCancelled: !!isCancelled,
      })),
    });
    const { displayCode, manualUrl, qrSize, qrBits } = response.data.data;
    return { displayCode, manualUrl, qrSize, qrDataUrl: drawQr(qrSize, qrBits) };
  } catch (error) {
    // Export menus show error.message, so surface the server's reason
    if (axios.isAxiosError(error)) {
      if (error.response?.status === 404) return undefined;
      throw new Error(
        error.response?.data?.message ||
          'Could not get the verification code. Check your connection and try again.'
      );
    }
    throw error;
  }
};

/** Public check. Uses plain axios: no sign-in, CSRF or redirect handling applies. */
export const checkLPOCode = async (code: string): Promise<LPOCheckResult> => {
  const response = await axios.get(
    `${API_BASE_URL}/lpo-verification/check/${encodeURIComponent(code)}`,
    { timeout: API_TIMEOUT_MS }
  );
  const data = response.data?.data;
  if (!data?.status) throw new Error('Unexpected response');
  return data;
};
