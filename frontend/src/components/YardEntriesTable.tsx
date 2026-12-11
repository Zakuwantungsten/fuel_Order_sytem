/**
 * Yard-station entries UI for LPODetailForm (Tanga Yard / Dar Yard).
 * Truck fetch uses the same journey lookup as regular stations, but defaults
 * to Queued (Q1…) before Active. Tanga/Dar tab forms keep their own yard
 * candidate fetch — this component is LPODetailForm-only.
 */
import { useState, useCallback, useEffect, useImperativeHandle, forwardRef, useRef, type CSSProperties } from 'react';
import { Plus, Trash2, Loader2, Search, Eye, CheckCircle, UserPlus } from 'lucide-react';
import { toast } from 'react-toastify';
import { configAPI, fuelRecordsAPI, lpoDocumentsAPI } from '../services/api';
import { YARD_STATION } from '../utils/yardStations';
import FuelRecordInspectModal from './FuelRecordInspectModal';
import { useGridNav } from '../hooks/useGridNav';
import {
  fetchYardJourneysForTruck,
  fetchYardJourneyByDo,
  applyJourneyToEntryFields,
  yardColumnLiters,
  fuelRecordIdOf,
  type YardJourneyWarning,
} from '../utils/yardJourneyLookup';
import type { YardKey } from '../services/yardLpoFetchService';
import type { FuelRecord } from '../types';
import { shouldOfferPendingGoingCreate, isPendingGoingCreateMonth } from '../utils/pendingDo';
import { connectionFromError, connectionStatusLabel, preemptLookup } from '../utils/connectivityError';
import { NETWORK_RECOVERED_EVENT } from '../services/networkSignals';
import { LookupWaitHint } from './LookupWaitHint';
import { formatTruckNumber } from '../utils/dataCleanup';
import ConfirmModal from './SuperAdmin/ConfirmModal';
import {
  CheckpointProgressPill,
  CheckpointColumnPicker,
  CheckpointLegend,
  JourneyHoverCard,
  useYardCheckpointColumns,
  getCheckpoint,
  checkpointLiters,
} from './YardCheckpointProgress';

// ── Types exposed to the parent (LPODetailForm) ─────────────────────────────

export interface YardEntryPayload {
  doNo: string;
  truckNo: string;
  liters: number;
  rate: number;
  amount: number;
  dest: string;
  dispenseLiters: number | null;
  context: string | null;
}

export interface YardLinkSelection {
  index: number;
  fuelRecordId: string;
  topUp: boolean;
  /** Override liters written to the fuel-record yard column on bulk-link. */
  dispenseLiters?: number;
}

export interface YardSubmission {
  entries: YardEntryPayload[];
  linkSelections: YardLinkSelection[];
}

export interface YardEntriesTableHandle {
  getSubmission: () => YardSubmission | null;
  hasPendingChoice: () => boolean;
}

interface DraftEntry {
  doNo: string;
  truckNo: string;
  liters: number;
  rate: number;
  amount: number;
  dest: string;
  /** Liters applied to the fuel record; null = dispense full billed liters. */
  dispenseLiters: number | null;
  /** Required when billed liters differ from dispense. */
  context: string | null;
}

export type YardDraftEntry = DraftEntry;

interface RowState {
  autoFetching: boolean;
  fetched: boolean;
  fuelRecord: FuelRecord | null;
  fuelRecordId?: string;
  alreadyDispensed: number;
  warningType?: YardJourneyWarning;
  warningMessage?: string;
  linked: boolean;
  allJourneys: { active: FuelRecord | null; queued: FuelRecord[] };
  selectedJourneyType: 'active' | 'queued' | null;
  selectedJourneyIndex: number;
  creatingPendingDo?: boolean;
}

const makeEmptyEntry = (rate = 0): DraftEntry => ({
  doNo: '', truckNo: '', liters: 0, rate, amount: 0, dest: '',
  dispenseLiters: null, context: null,
});

const makeEmptyRow = (): RowState => ({
  autoFetching: false,
  fetched: false,
  fuelRecord: null,
  alreadyDispensed: 0,
  warningType: null,
  linked: false,
  allJourneys: { active: null, queued: [] },
  selectedJourneyType: null,
  selectedJourneyIndex: -1,
});

/**
 * Content-fit input width: grows with the value (in `ch`) between min and max,
 * so short columns (rate, liters) stay compact and spare room flows to
 * Status / Context. The table uses auto layout with no min width — no
 * horizontal scrolling at normal desktop widths.
 */
function fitWidth(value: string | number | null | undefined, minCh: number, maxCh: number): CSSProperties {
  const len = value == null ? 0 : String(value).length;
  const ch = Math.min(maxCh, Math.max(minCh, len + 1));
  return { width: `calc(${ch}ch + 18px)` };
}

/** Scoped to this table so other LPO stations keep their existing look. */
const YARD_TABLE_CSS = `
.lpo-rd .yard-tbl{table-layout:auto;min-width:0;}
.lpo-rd .yard-tbl .lpo-th{padding:9px 6px;font-size:10px;}
.lpo-rd .yard-tbl .lpo-row td{padding:7px 6px;}
.lpo-rd .yard-tbl .lpo-th:first-child,.lpo-rd .yard-tbl .lpo-row td:first-child{padding-left:12px;}
.lpo-rd .yard-tbl .lpo-th:last-child,.lpo-rd .yard-tbl .lpo-row td:last-child{padding-right:12px;}
.lpo-rd .yard-tbl .cell-input{height:32px;padding:0 8px;font-size:12.5px;text-overflow:ellipsis;}
.lpo-rd .yard-tbl .cell-input.mono{font-size:12px;}
.lpo-rd .yard-tbl .cell-input.fit{width:auto;}
.lpo-rd .yard-tbl .ctx-input{min-width:11ch;}
.lpo-rd .yard-tbl input[type=number]{-moz-appearance:textfield;appearance:textfield;}
.lpo-rd .yard-tbl input[type=number]::-webkit-inner-spin-button,
.lpo-rd .yard-tbl input[type=number]::-webkit-outer-spin-button{-webkit-appearance:none;margin:0;}
.lpo-rd .yard-tbl .amount-cell{font-size:12.5px;white-space:nowrap;}
`;

function fmt(n: number) {
  return new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 }).format(n);
}

/** Standard T### XXX — matches regular LPODetailForm truck rows. */
const normalizeTruckInput = (raw: string) => formatTruckNumber(raw).toUpperCase();

/** Effective dispense = override or full billed liters. */
function effectiveDispense(e: DraftEntry): number {
  return e.dispenseLiters != null ? e.dispenseLiters : e.liters;
}

/** Billed − dispensed (positive = billed more than written to fuel record). */
function entryDiff(e: DraftEntry): number {
  return +(Number(e.liters) - effectiveDispense(e)).toFixed(2);
}

interface PriorYardLpo {
  lpoNo: string;
  liters: number;
  isDifferentAmount: boolean;
  newLiters: number;
}

interface Props {
  yard: YardKey;
  date: string;
  disabled?: boolean;
  /** Current LPO id when editing, so the row does not flag itself. */
  excludeLpoId?: string;
  initialEntries?: YardDraftEntry[];
  onSummaryChange?: (summary: { count: number; total: number; totalLiters: number }) => void;
  onEntriesChange?: (entries: YardDraftEntry[]) => void;
}

const YardEntriesTable = forwardRef<YardEntriesTableHandle, Props>(({
  yard, date, disabled, excludeLpoId, initialEntries, onSummaryChange, onEntriesChange,
}, ref) => {
  const [entries, setEntries] = useState<DraftEntry[]>(() =>
    initialEntries && initialEntries.length > 0
      ? initialEntries.map((e) => ({ ...makeEmptyEntry(), ...e }))
      : [makeEmptyEntry()]
  );
  const [rows, setRows] = useState<RowState[]>(() => {
    const n = initialEntries && initialEntries.length > 0 ? initialEntries.length : 1;
    return Array.from({ length: n }, () => makeEmptyRow());
  });
  const entriesRef = useRef(entries);
  entriesRef.current = entries;
  const [inspectModal, setInspectModal] = useState<{ isOpen: boolean; fuelRecordId: string | number; truckNumber?: string }>({
    isOpen: false, fuelRecordId: '',
  });
  const [pendingGoingConfirm, setPendingGoingConfirm] = useState<{
    open: boolean; index: number; truckNo: string; loading: boolean;
  }>({ open: false, index: -1, truckNo: '', loading: false });

  // Desktop grid nav: 0=Truck 1=DO 2=Liters 3=Disp 4=Rate 5=Context 6=Dest
  const _yardAddRowRef = useRef<() => void>(null!);
  const yardNav = useGridNav(7, 6, () => _yardAddRowRef.current());
  useEffect(() => { yardNav.flushPendingFocus(); }, [entries.length]);

  const accent = yard === 'darYard' ? '#16a34a' : '#1d6fc9';
  const yardLabel = yard === 'darYard' ? 'Dar Yard' : 'Tanga Yard';
  // Checkpoint litres the operator pinned as extra read-only columns (per yard).
  const [pinnedCols, setPinnedCols] = useYardCheckpointColumns(yard);
  const pinnedDefs = pinnedCols.map(getCheckpoint).filter((c): c is NonNullable<typeof c> => !!c);
  const [priorLpos, setPriorLpos] = useState<Record<number, PriorYardLpo | null>>({});

  useEffect(() => {
    const yardCode = yard === 'darYard' ? 'DAR' : 'TANGA';
    configAPI.getYardConfigs().then(configs => {
      const cfg = configs.find(c => c.yard === yardCode);
      if (cfg && cfg.rate > 0) {
        setEntries(prev => prev.map(e => (e.rate === 0 ? { ...e, rate: cfg.rate } : e)));
      }
    }).catch(() => {});
  }, [yard]);

  useEffect(() => {
    const station = yard === 'darYard' ? YARD_STATION.DAR : YARD_STATION.TANGA;
    let cancelled = false;
    const timer = setTimeout(async () => {
      const next: Record<number, PriorYardLpo | null> = {};
      await Promise.all(entries.map(async (entry, index) => {
        const truckNo = (entry.truckNo || '').trim();
        const doNo = (entry.doNo || '').trim();
        if (truckNo.length < 4 || !doNo || doNo.toUpperCase() === 'NIL') {
          next[index] = null;
          return;
        }
        try {
          const result = await lpoDocumentsAPI.checkDuplicateAllocation(
            truckNo,
            station,
            excludeLpoId,
            entry.liters,
            doNo,
            'going',
          );
          const existing = result.hasDuplicate ? result.existingLpos[0] : undefined;
          next[index] = existing
            ? {
                lpoNo: existing.lpoNo,
                liters: existing.entries[0]?.liters || 0,
                isDifferentAmount: result.isDifferentAmount,
                newLiters: entry.liters,
              }
            : null;
        } catch {
          next[index] = null;
        }
      }));
      if (!cancelled) setPriorLpos(next);
    }, 400);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [entries, yard, excludeLpoId]);

  const updateEntry = (idx: number, field: keyof DraftEntry, value: string | number | null) => {
    setEntries(prev => prev.map((e, i) => {
      if (i !== idx) return e;
      const u = { ...e, [field]: value } as DraftEntry;
      if (field === 'liters' || field === 'rate') {
        u.amount = +(Number(u.liters) * Number(u.rate)).toFixed(2);
      }
      return u;
    }));
  };

  const updateRow = (idx: number, patch: Partial<RowState>) => {
    setRows(prev => prev.map((r, i) => (i === idx ? { ...r, ...patch } : r)));
  };

  const handleTruckNoChange = (idx: number, raw: string) => {
    const formatted = normalizeTruckInput(raw);
    const prevFormatted = normalizeTruckInput(entries[idx]?.truckNo || '');
    updateEntry(idx, 'truckNo', formatted);
    // Re-fetch clears link; cosmetic spacing edits to the same truck do not.
    if (formatted !== prevFormatted && rows[idx]?.fetched) {
      updateRow(idx, {
        fetched: false,
        fuelRecord: null,
        fuelRecordId: undefined,
        linked: false,
        warningType: null,
        warningMessage: undefined,
        allJourneys: { active: null, queued: [] },
        selectedJourneyType: null,
        selectedJourneyIndex: -1,
        alreadyDispensed: 0,
      });
    }
  };

  const applySelectedJourney = useCallback((
    idx: number,
    record: FuelRecord,
    journeys: { active: FuelRecord | null; queued: FuelRecord[] },
    selectedType: 'active' | 'queued',
    selectedIndex: number,
    autoLink = true,
    alsoSetTruck = false,
  ) => {
    const { doNo, dest } = applyJourneyToEntryFields(record);
    const already = yardColumnLiters(record, yard);
    setEntries(prev => prev.map((e, i) => {
      if (i !== idx) return e;
      return {
        ...e,
        doNo,
        dest,
        ...(alsoSetTruck && record.truckNo
          ? { truckNo: normalizeTruckInput(String(record.truckNo)) }
          : {}),
      };
    }));
    updateRow(idx, {
      autoFetching: false,
      fetched: true,
      fuelRecord: record,
      fuelRecordId: fuelRecordIdOf(record),
      alreadyDispensed: already,
      warningType: null,
      warningMessage: undefined,
      linked: autoLink,
      allJourneys: journeys,
      selectedJourneyType: selectedType,
      selectedJourneyIndex: selectedIndex,
    });
  }, [yard]);

  const doFetchTimers = useRef<Record<number, ReturnType<typeof setTimeout>>>({});

  const fetchByDo = useCallback(async (idx: number, rawDo: string, truckHint?: string) => {
    const doUp = rawDo.trim().toUpperCase();
    if (!doUp || doUp === 'NIL' || doUp === 'N/A' || doUp.length < 3) return;

    const blocked = preemptLookup();
    if (blocked) {
      updateRow(idx, {
        autoFetching: false,
        fetched: true,
        warningType: 'connection',
        warningMessage: blocked.message,
        fuelRecord: null,
        linked: false,
      });
      return;
    }

    updateRow(idx, {
      autoFetching: true,
      fetched: false,
      warningType: null,
      warningMessage: undefined,
    });

    try {
      const result = await fetchYardJourneyByDo(doUp, truckHint);
      const journeys = { active: result.active, queued: result.queued };

      if (!result.selected || !result.selectedType) {
        updateRow(idx, {
          autoFetching: false,
          fetched: true,
          warningType: result.warningType,
          warningMessage: result.message,
          fuelRecord: null,
          fuelRecordId: undefined,
          linked: false,
          allJourneys: journeys,
          selectedJourneyType: null,
          selectedJourneyIndex: -1,
        });
        return;
      }

      if (result.ambiguous) {
        toast.info(`DO ${doUp} matched more than one truck — using ${result.truckNo || 'best match'}`);
      }

      applySelectedJourney(
        idx,
        result.selected,
        journeys,
        result.selectedType,
        result.selectedIndex,
        true,
        true, // fill truck from DO match
      );
    } catch (error) {
      const conn = connectionFromError(error);
      updateRow(idx, {
        autoFetching: false,
        fetched: true,
        warningType: conn ? 'connection' : 'not_found',
        warningMessage: conn?.message ?? `Failed to look up DO ${doUp}`,
        fuelRecord: null,
        linked: false,
      });
    }
  }, [applySelectedJourney]);

  const handleDoChange = (idx: number, value: string) => {
    const doUp = value.toUpperCase();
    updateEntry(idx, 'doNo', doUp);

    if (doFetchTimers.current[idx]) clearTimeout(doFetchTimers.current[idx]);

    const trimmed = doUp.trim();
    if (!trimmed || trimmed === 'NIL' || trimmed === 'N/A' || trimmed.length < 3) {
      return;
    }

    doFetchTimers.current[idx] = setTimeout(() => {
      const truckHint = entriesRef.current[idx]?.truckNo;
      fetchByDo(idx, trimmed, truckHint);
    }, 400);
  };

  const fetchTruck = useCallback(async (idx: number, rawTruckNo: string) => {
    const truckNo = normalizeTruckInput(rawTruckNo).trim();
    if (truckNo.length < 3) return;

    updateEntry(idx, 'truckNo', truckNo);

    const blocked = preemptLookup();
    if (blocked) {
      updateRow(idx, {
        autoFetching: false,
        fetched: true,
        warningType: 'connection',
        warningMessage: blocked.message,
        fuelRecord: null,
        linked: false,
        allJourneys: { active: null, queued: [] },
        selectedJourneyType: null,
        selectedJourneyIndex: -1,
      });
      return;
    }

    updateRow(idx, {
      autoFetching: true,
      fetched: false,
      fuelRecord: null,
      fuelRecordId: undefined,
      warningType: null,
      warningMessage: undefined,
      linked: false,
      allJourneys: { active: null, queued: [] },
      selectedJourneyType: null,
      selectedJourneyIndex: -1,
      alreadyDispensed: 0,
    });

    try {
      const result = await fetchYardJourneysForTruck(truckNo);
      const journeys = { active: result.active, queued: result.queued };

      if (!result.selected || !result.selectedType) {
        updateRow(idx, {
          autoFetching: false,
          fetched: true,
          warningType: result.warningType,
          warningMessage: result.message,
          fuelRecord: null,
          linked: false,
          allJourneys: journeys,
          selectedJourneyType: null,
          selectedJourneyIndex: -1,
        });
        return;
      }

      applySelectedJourney(
        idx,
        result.selected,
        journeys,
        result.selectedType,
        result.selectedIndex,
        true,
      );
    } catch (error) {
      const conn = connectionFromError(error);
      updateRow(idx, {
        autoFetching: false,
        fetched: true,
        warningType: conn ? 'connection' : 'not_found',
        warningMessage: conn?.message ?? 'Failed to look up truck journeys',
        fuelRecord: null,
        linked: false,
        allJourneys: { active: null, queued: [] },
        selectedJourneyType: null,
        selectedJourneyIndex: -1,
      });
    }
  }, [applySelectedJourney]);

  const restoredFetchDone = useRef(false);
  useEffect(() => {
    if (restoredFetchDone.current) return;
    restoredFetchDone.current = true;
    entries.forEach((e, i) => {
      if ((e.truckNo || '').trim().length >= 3) fetchTruck(i, e.truckNo);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fetchTruck]);

  useEffect(() => {
    const onRecovered = () => {
      entries.forEach((entry, idx) => {
        if (rows[idx]?.warningType === 'connection' && entry.truckNo.trim()) {
          void fetchTruck(idx, entry.truckNo);
        }
      });
    };
    window.addEventListener(NETWORK_RECOVERED_EVENT, onRecovered);
    return () => window.removeEventListener(NETWORK_RECOVERED_EVENT, onRecovered);
  }, [entries, rows, fetchTruck]);

  const handleJourneySelect = (idx: number, type: 'active' | 'queued', qIdx = 0) => {
    const row = rows[idx];
    if (!row) return;
    const record =
      type === 'active'
        ? row.allJourneys.active
        : row.allJourneys.queued[qIdx];
    if (!record) return;
    applySelectedJourney(idx, record, row.allJourneys, type, type === 'active' ? -1 : qIdx, true);
  };

  const requestCreatePendingGoingDo = (idx: number) => {
    const truckNo = normalizeTruckInput(entries[idx]?.truckNo || '').trim();
    if (!truckNo || truckNo.length < 4) {
      toast.error('Enter a valid truck number first');
      return;
    }
    if (!isPendingGoingCreateMonth(date)) {
      toast.error('Pending going DOs can only be created for the current calendar month');
      return;
    }
    setPendingGoingConfirm({ open: true, index: idx, truckNo, loading: false });
  };

  const confirmCreatePendingGoingDo = async () => {
    const { index } = pendingGoingConfirm;
    if (index < 0) return;
    setPendingGoingConfirm((prev) => ({ ...prev, loading: true }));
    try {
      await handleCreatePendingDo(index);
      setPendingGoingConfirm({ open: false, index: -1, truckNo: '', loading: false });
    } catch {
      setPendingGoingConfirm((prev) => ({ ...prev, loading: false }));
    }
  };

  const handleCreatePendingDo = async (idx: number) => {
    if (!isPendingGoingCreateMonth(date)) {
      toast.error('Pending going DOs can only be created for the current calendar month');
      return;
    }
    const truckNo = normalizeTruckInput(entries[idx]?.truckNo || '').trim();
    if (!truckNo || truckNo.length < 4) {
      toast.error('Enter a valid truck number first');
      return;
    }
    updateRow(idx, { creatingPendingDo: true });
    try {
      const res = await fuelRecordsAPI.createPendingGoingDo({ truckNo, date: date || undefined });
      toast.success(res?.message || `Pending going DO created for ${truckNo}`);
      await fetchTruck(idx, truckNo);
    } catch (err: any) {
      toast.error(err?.response?.data?.message || 'Failed to create pending DO');
      throw err;
    } finally {
      updateRow(idx, { creatingPendingDo: false });
    }
  };

  const handleLinkToggle = (idx: number, checked: boolean) => {
    const row = rows[idx];
    if (!checked) {
      setEntries(prev => prev.map((e, i) => (
        i !== idx ? e : { ...e, dispenseLiters: null }
      )));
      updateRow(idx, { linked: false });
      return;
    }
    if (!row?.fuelRecord) {
      toast.warn('Select an active or queued journey first');
      return;
    }
    updateRow(idx, { linked: true });
  };

  const addRow = () => {
    const lastRate = entries.length > 0 ? entries[entries.length - 1].rate : 0;
    setEntries(prev => [...prev, makeEmptyEntry(lastRate)]);
    setRows(prev => [...prev, makeEmptyRow()]);
  };
  _yardAddRowRef.current = addRow;

  const removeRow = (idx: number) => {
    if (entries.length === 1) return;
    setEntries(prev => prev.filter((_, i) => i !== idx));
    setRows(prev => prev.filter((_, i) => i !== idx));
  };

  const handleTruckPaste = useCallback((idx: number, e: React.ClipboardEvent<HTMLInputElement>) => {
    const text = e.clipboardData.getData('text');
    const lines = text.split(/[\r\n]+/).map(l => normalizeTruckInput(l.trim())).filter(Boolean);
    if (lines.length <= 1) return;
    e.preventDefault();
    setEntries(prev => {
      const lastRate = prev[prev.length - 1]?.rate || 0;
      const next = [...prev];
      lines.forEach((line, i) => {
        const rowIdx = idx + i;
        if (rowIdx < next.length) next[rowIdx] = { ...next[rowIdx], truckNo: line };
        else next.push({ ...makeEmptyEntry(lastRate), truckNo: line });
      });
      return next;
    });
    setRows(prev => {
      const next = [...prev];
      for (let i = 1; i < lines.length; i++) if (idx + i >= next.length) next.push(makeEmptyRow());
      return next;
    });
    lines.forEach((line, i) => {
      setTimeout(() => fetchTruck(idx + i, line), i * 80);
    });
  }, [fetchTruck]);

  /** Multi-line DO paste → one row per DO, then stagger DO→truck fetch (like LPODetailForm). */
  const handleDoPaste = useCallback((idx: number, e: React.ClipboardEvent<HTMLInputElement>) => {
    const text = e.clipboardData.getData('text');
    const lines = text.split(/[\r\n\t]+/).map(l => l.trim()).filter(Boolean);
    if (lines.length <= 1) return;
    e.preventDefault();
    setEntries(prev => {
      const lastRate = prev[prev.length - 1]?.rate || 0;
      const next = [...prev];
      lines.forEach((line, i) => {
        const rowIdx = idx + i;
        if (rowIdx < next.length) next[rowIdx] = { ...next[rowIdx], doNo: line.toUpperCase() };
        else next.push({ ...makeEmptyEntry(lastRate), doNo: line.toUpperCase() });
      });
      return next;
    });
    setRows(prev => {
      const next = [...prev];
      for (let i = 1; i < lines.length; i++) if (idx + i >= next.length) next.push(makeEmptyRow());
      return next;
    });
    lines.forEach((line, i) => {
      setTimeout(() => {
        if (doFetchTimers.current[idx + i]) clearTimeout(doFetchTimers.current[idx + i]);
        fetchByDo(idx + i, line);
      }, i * 80);
    });
  }, [fetchByDo]);

  useImperativeHandle(ref, () => ({
    getSubmission: () => {
      const validIdx = entries
        .map((e, i) => ({ e, i }))
        .filter(({ e }) => e.truckNo.trim() && e.liters > 0 && e.rate > 0);
      if (validIdx.length === 0) return null;

      // Context required when billed liters differ from dispense (same rule as yard amend).
      const missingContext = validIdx.find(({ e }) => {
        const diff = entryDiff(e);
        return Math.abs(diff) > 0.001 && !(e.context && e.context.trim());
      });
      if (missingContext) {
        toast.error(
          `Context is required when billed liters differ from dispense (row ${missingContext.i + 1})`
        );
        return null;
      }

      const payloadEntries: YardEntryPayload[] = validIdx.map(({ e }) => {
        const liters = Number(e.liters) || 0;
        // Clamp dispense so it never exceeds billed liters; null = full billed.
        let dispenseLiters: number | null = e.dispenseLiters;
        if (dispenseLiters != null) {
          dispenseLiters = Math.min(Math.max(0, Number(dispenseLiters) || 0), liters);
          if (Math.abs(dispenseLiters - liters) < 0.001) dispenseLiters = null;
        }
        const context =
          e.context != null && String(e.context).trim() !== ''
            ? String(e.context).trim()
            : null;

        return {
          doNo: e.doNo.trim() || 'NIL',
          truckNo: normalizeTruckInput(e.truckNo).trim(),
          liters,
          rate: Number(e.rate) || 0,
          amount: +(liters * (Number(e.rate) || 0)).toFixed(2),
          dest: e.dest.trim() || '-',
          dispenseLiters,
          context,
        };
      });

      const linkSelections: YardLinkSelection[] = [];
      validIdx.forEach(({ e, i }, order) => {
        const row = rows[i];
        if (row?.linked && row.fuelRecordId) {
          const liters = Number(e.liters) || 0;
          const disp =
            e.dispenseLiters != null
              ? Math.min(Math.max(0, Number(e.dispenseLiters) || 0), liters)
              : liters;
          linkSelections.push({
            index: order,
            fuelRecordId: row.fuelRecordId,
            topUp: (row.alreadyDispensed ?? 0) > 0,
            dispenseLiters: disp,
          });
        }
      });

      return { entries: payloadEntries, linkSelections };
    },
    // Journey chips replace the old multi-candidate modal — nothing blocks submit.
    hasPendingChoice: () => false,
  }), [entries, rows]);

  const total = entries.reduce((s, e) => s + (e.amount || 0), 0);

  useEffect(() => {
    const valid = entries.filter(e => e.truckNo.trim() && e.liters > 0 && e.rate > 0);
    onSummaryChange?.({
      count: valid.length,
      total: valid.reduce((s, e) => s + (e.amount || 0), 0),
      totalLiters: valid.reduce((s, e) => s + (Number(e.liters) || 0), 0),
    });
    onEntriesChange?.(entries);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entries]);

  /**
   * Status text shown next to the chips. When the selected chip already says
   * "Active", we avoid repeating that word — show the DO number (or "Linked"
   * once linked) instead so the row communicates something new.
   */
  const statusLabel = (row: RowState, doNo: string): { text: string; tone: 'ok' | 'warn' | 'muted' | 'link' | 'error' } => {
    if (row.autoFetching) return { text: 'Looking up…', tone: 'muted' };
    if (row.warningType === 'connection') {
      return { text: connectionStatusLabel(row.warningMessage || ''), tone: 'error' };
    }
    if (row.warningType === 'journey_completed') return { text: 'Completed', tone: 'warn' };
    if (row.warningType === 'no_active_record') return { text: 'No journey', tone: 'warn' };
    if (row.warningType === 'not_found') return { text: 'Not found', tone: 'warn' };
    if (row.fetched && row.fuelRecord) {
      if (row.selectedJourneyType === 'active') {
        const trimmedDo = doNo && doNo.length > 10 ? `${doNo.slice(0, 10)}…` : doNo;
        return { text: trimmedDo || 'Ready', tone: 'ok' };
      }
      return { text: 'Queued', tone: 'ok' };
    }
    return { text: '—', tone: 'muted' };
  };

  /** Status column: chips + label + pending-DO action all SIDE BY SIDE on one row. */
  const renderStatusCell = (idx: number, row: RowState, doNo: string, size: 'sm' | 'xs' = 'sm') => {
    const pad = size === 'xs' ? 'px-1.5 py-0.5 text-[10px]' : 'px-1.5 py-0.5 text-[10px]';
    const st = statusLabel(row, doNo);
    const toneClass =
      st.tone === 'ok'
        ? 'text-green-600 dark:text-green-400'
        : st.tone === 'warn'
        ? 'text-amber-600 dark:text-amber-400'
        : st.tone === 'error'
        ? 'text-red-600 dark:text-red-400'
        : st.tone === 'link'
        ? 'text-indigo-600 dark:text-indigo-400'
        : 'text-gray-400';

    return (
      <div className="flex items-center gap-1 flex-wrap min-w-0">
        {row.allJourneys.active && (
          <JourneyHoverCard
            record={row.allJourneys.active}
            truckNo={entries[idx]?.truckNo}
            statusLabel="Active"
            onOpenRecord={openRecordFor(row.allJourneys.active, entries[idx]?.truckNo)}
          >
            <button
              type="button"
              onClick={() => handleJourneySelect(idx, 'active')}
              disabled={disabled}
              className={`${pad} rounded font-semibold transition-colors shrink-0 ${
                row.selectedJourneyType === 'active'
                  ? 'bg-green-500 text-white'
                  : 'bg-gray-200 dark:bg-gray-600 text-gray-700 dark:text-gray-300'
              }`}
              aria-label={`Active journey ${row.allJourneys.active.goingDo || ''}`.trim()}
            >
              Active
            </button>
          </JourneyHoverCard>
        )}
        {row.allJourneys.queued.map((qJ, qIdx) => (
          <JourneyHoverCard
            key={fuelRecordIdOf(qJ) || qIdx}
            record={qJ}
            truckNo={entries[idx]?.truckNo}
            statusLabel={`Queued #${qJ.queueOrder || qIdx + 1}`}
            onOpenRecord={openRecordFor(qJ, entries[idx]?.truckNo)}
          >
            <button
              type="button"
              onClick={() => handleJourneySelect(idx, 'queued', qIdx)}
              disabled={disabled}
              className={`${pad} rounded font-semibold transition-colors shrink-0 ${
                row.selectedJourneyType === 'queued' && row.selectedJourneyIndex === qIdx
                  ? 'bg-blue-500 text-white'
                  : 'bg-gray-200 dark:bg-gray-600 text-gray-700 dark:text-gray-300'
              }`}
              aria-label={`Queued journey ${qJ.queueOrder || qIdx + 1} ${qJ.goingDo || ''}`.trim()}
            >
              Q{qJ.queueOrder || qIdx + 1}
            </button>
          </JourneyHoverCard>
        ))}
        <span className={`text-[10px] font-semibold truncate ${toneClass}`} title={row.warningType === 'connection' ? row.warningMessage : st.text}>{st.text}</span>
        {row.autoFetching && <LookupWaitHint active />}
        {row.warningType === 'connection' && (
          <button
            type="button"
            onClick={() => fetchTruck(idx, entries[idx]?.truckNo || '')}
            className="text-[10px] font-semibold text-red-600 dark:text-red-400 underline"
          >
            Retry
          </button>
        )}
        {priorLpos[idx] && (() => {
          const prior = priorLpos[idx]!;
          const same = prior.newLiters > 0 && !prior.isDifferentAmount;
          const topUp = prior.newLiters > 0 && prior.isDifferentAmount;
          const text = same
            ? `Same amount in LPO #${prior.lpoNo} (${prior.liters}L)`
            : topUp
            ? `Top-up +${prior.newLiters}L (LPO #${prior.lpoNo} ${prior.liters}L)`
            : `LPO #${prior.lpoNo} (${prior.liters}L)`;
          return (
            <span
              className={`text-[10px] font-semibold ${same ? 'text-red-600 dark:text-red-400' : topUp ? 'text-blue-600 dark:text-blue-400' : 'text-amber-600 dark:text-amber-400'}`}
              title={text}
            >
              {text}
            </span>
          );
        })()}
        {isPendingGoingCreateMonth(date) && shouldOfferPendingGoingCreate({
          warningType: row.warningType,
          active: row.allJourneys.active,
          queued: row.allJourneys.queued,
        }) && (entries[idx]?.truckNo || '').trim().length >= 4 && (
          <button
            type="button"
            onClick={() => requestCreatePendingGoingDo(idx)}
            disabled={disabled || row.creatingPendingDo}
            title="Create temporary PG#### going DO (queued if this truck already has an active journey)"
            className="inline-flex items-center gap-1 shrink-0 px-1.5 py-0.5 rounded text-[10px] font-semibold bg-amber-500 hover:bg-amber-600 text-white disabled:opacity-50"
          >
            {row.creatingPendingDo ? <Loader2 className="w-3 h-3 animate-spin" /> : <UserPlus className="w-3 h-3" />}
            Pending DO
          </button>
        )}
      </div>
    );
  };

  /** Handler that opens the inspect modal for a journey, or undefined if it has no id. */
  const openRecordFor = (record: FuelRecord | null, truckNo?: string) => {
    const id = record ? fuelRecordIdOf(record) : undefined;
    return id ? () => setInspectModal({ isOpen: true, fuelRecordId: id, truckNumber: truckNo }) : undefined;
  };

  /** Progress column: checkpoint fuel on the truck's ACTIVE journey (not the selected Q chip). */
  const renderProgressPill = (row: RowState, truckNo: string) => (
    <CheckpointProgressPill
      record={row.allJourneys.active}
      truckNo={truckNo}
      onOpenRecord={openRecordFor(row.allJourneys.active, truckNo)}
    />
  );

  /**
   * Fuel / Link column: a toggle that links the entry (writes Disp to the fuel record's yard column).
   */
  const renderFuelLinkCell = (idx: number, row: RowState) => {
    const showFuel = row.fetched && !!row.fuelRecord && !row.warningType;
    if (!showFuel) {
      return <span className="text-[12px] text-[#cbd5e1]">—</span>;
    }
    const yardLts = row.alreadyDispensed || 0;
    return (
      <div className="flex flex-col items-start gap-1 min-w-0">
        {yardLts > 0 && (
          <span
            className="whitespace-nowrap text-[10px] font-semibold text-amber-700 dark:text-amber-400"
            title={`Already on the ${yardLabel} column of this fuel record`}
          >
            Yard {fmt(yardLts)} L
          </span>
        )}
        <button
          type="button"
          onClick={() => handleLinkToggle(idx, !row.linked)}
          disabled={disabled}
          aria-pressed={row.linked}
          title={row.linked
            ? 'Linked — Disp liters will be written to this fuel record. Click to unlink.'
            : 'Link this entry so Disp liters are written to the fuel record'}
          className={`inline-flex items-center gap-1 whitespace-nowrap rounded-md border px-1.5 py-0.5 text-[10.5px] font-semibold transition-colors disabled:opacity-50 ${
            row.linked
              ? 'text-white border-transparent'
              : 'bg-white dark:bg-transparent border-[#d5dbe5] dark:border-gray-600 text-[#475569] dark:text-gray-300 hover:border-[#94a3b8]'
          }`}
          style={row.linked ? { background: accent } : undefined}
        >
          {row.linked ? <CheckCircle className="w-3 h-3" /> : <Plus className="w-3 h-3" />}
          {row.linked ? 'Linked' : 'Link'}
        </button>
      </div>
    );
  };

  return (
    <div className="panel overflow-hidden w-full max-w-full">
      {/* ── Mobile cards ── */}
      <div className="md:hidden space-y-1.5 p-2">
        {entries.map((entry, idx) => {
          const row = rows[idx] || makeEmptyRow();
          const hasWarning = !!row.warningType && row.fetched && !row.autoFetching;
          const ok = row.fetched && !hasWarning && !!row.fuelRecord;

          return (
            <div
              key={idx}
              className={`border rounded-lg p-2.5 transition-colors ${
                ok
                  ? 'border-green-300 dark:border-green-700 bg-green-50 dark:bg-green-900/10'
                  : hasWarning
                  ? 'border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-900/10'
                  : 'border-gray-200 dark:border-gray-600 bg-white dark:bg-gray-800'
              }`}
            >
              <div className="mb-2">
                <span className="text-[10px] font-bold text-gray-400 dark:text-gray-500">#{idx + 1}</span>
              </div>

              <div className="grid grid-cols-2 gap-1.5 mb-2">
                <div>
                  <label className="block text-[9px] text-gray-400 dark:text-gray-500 mb-0.5">Truck</label>
                  <div className="flex items-center gap-1">
                    <input
                      type="text"
                      value={entry.truckNo}
                      onChange={e => handleTruckNoChange(idx, e.target.value)}
                      onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); fetchTruck(idx, entry.truckNo); } }}
                      onPaste={e => handleTruckPaste(idx, e)}
                      placeholder="Truck"
                      disabled={disabled}
                      className={`w-full min-w-0 px-1.5 py-1 border rounded text-[11px] bg-white dark:bg-gray-700 text-gray-900 dark:text-gray-100 ${
                        hasWarning ? 'border-amber-500' : 'border-gray-300 dark:border-gray-600'
                      }`}
                    />
                    <button
                      type="button"
                      onClick={() => fetchTruck(idx, entry.truckNo)}
                      disabled={disabled || row.autoFetching || !entry.truckNo.trim()}
                      className="shrink-0 p-1 rounded text-primary-600 disabled:opacity-50"
                    >
                      {row.autoFetching ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Search className="w-3.5 h-3.5" />}
                    </button>
                  </div>
                </div>
                <div>
                  <label className="block text-[9px] text-gray-400 dark:text-gray-500 mb-0.5">DO#</label>
                  <input
                    type="text"
                    value={entry.doNo}
                    onChange={e => handleDoChange(idx, e.target.value)}
                    onPaste={e => handleDoPaste(idx, e)}
                    onKeyDown={e => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        if (doFetchTimers.current[idx]) clearTimeout(doFetchTimers.current[idx]);
                        fetchByDo(idx, entry.doNo, entry.truckNo);
                      }
                    }}
                    placeholder="DO#"
                    disabled={disabled}
                    title="Type or paste DO(s) to fetch truck details"
                    className="w-full min-w-0 px-1.5 py-1 border border-gray-300 dark:border-gray-600 rounded text-[11px] bg-white dark:bg-gray-700 text-gray-900 dark:text-gray-100"
                  />
                </div>
              </div>

              {/* Status row */}
              <div className="mb-2 p-1.5 rounded-md bg-white/70 dark:bg-gray-900/30 border border-gray-100 dark:border-gray-700">
                <div className="text-[9px] uppercase tracking-wide text-gray-400 mb-1">Status</div>
                {renderStatusCell(idx, row, entry.doNo, 'xs')}
                {row.allJourneys.active && (
                  <div className="mt-1.5 flex items-center gap-2 flex-wrap">
                    <span className="text-[9px] uppercase tracking-wide text-gray-400">Progress</span>
                    {renderProgressPill(row, entry.truckNo)}
                    {pinnedDefs.map(c => {
                      const v = checkpointLiters(row.allJourneys.active, c.key);
                      return (
                        <span key={c.key as string} className="text-[10px] text-gray-500 dark:text-gray-400">
                          {c.short} <b className={v > 0 ? 'text-gray-800 dark:text-gray-100' : 'font-normal'}>{v > 0 ? fmt(v) : '—'}</b>
                        </span>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Fuel / link */}
              {ok && (
                <div className="mb-2 flex items-center justify-between gap-2">
                  <span className="text-[11px] font-medium" style={{ color: accent }}>
                    Bal {fmt(row.fuelRecord!.balance)}L · Yard {fmt(row.alreadyDispensed)}L
                  </span>
                  <label className="flex items-center gap-1.5 cursor-pointer select-none text-[11px] font-medium text-gray-600 dark:text-gray-300">
                    <input
                      type="checkbox"
                      checked={row.linked}
                      onChange={e => handleLinkToggle(idx, e.target.checked)}
                      disabled={disabled}
                      className="w-3.5 h-3.5"
                      style={{ accentColor: accent }}
                    />
                    Link &amp; dispense
                  </label>
                </div>
              )}

              <div className="grid grid-cols-3 gap-1.5">
                <div>
                  <label className="block text-[9px] text-gray-400 dark:text-gray-500 mb-0.5">Ltrs</label>
                  <input
                    type="number"
                    value={entry.liters || ''}
                    onChange={e => updateEntry(idx, 'liters', parseFloat(e.target.value) || 0)}
                    disabled={disabled}
                    className="w-full min-w-0 px-1 py-1 border border-gray-300 dark:border-gray-600 rounded text-[11px] bg-white dark:bg-gray-700 text-gray-900 dark:text-gray-100"
                  />
                </div>
                <div>
                  <label className="block text-[9px] text-gray-400 dark:text-gray-500 mb-0.5">Rate</label>
                  <input
                    type="number"
                    value={entry.rate || ''}
                    onChange={e => updateEntry(idx, 'rate', parseFloat(e.target.value) || 0)}
                    disabled={disabled}
                    className="w-full min-w-0 px-1 py-1 border border-gray-300 dark:border-gray-600 rounded text-[11px] bg-white dark:bg-gray-700 text-gray-900 dark:text-gray-100"
                  />
                </div>
                <div>
                  <label className="block text-[9px] text-gray-400 dark:text-gray-500 mb-0.5">Dest</label>
                  <input
                    type="text"
                    value={entry.dest}
                    onChange={e => updateEntry(idx, 'dest', e.target.value)}
                    placeholder="Dest"
                    disabled={disabled}
                    className="w-full min-w-0 px-1.5 py-1 border border-gray-300 dark:border-gray-600 rounded text-[11px] bg-white dark:bg-gray-700 text-gray-900 dark:text-gray-100"
                  />
                </div>
              </div>

              {/* Dispense / Diff / Context — shown when linked (mirrors yard LPO forms) */}
              {ok && row.linked && (() => {
                const diff = entryDiff(entry);
                const contextRequired = Math.abs(diff) > 0.001;
                return (
                  <div className="mt-2 space-y-1.5 pt-2 border-t border-gray-200 dark:border-gray-600">
                    <div className="grid grid-cols-3 gap-1.5">
                      <div>
                        <label className="block text-[9px] font-semibold text-amber-700 dark:text-amber-400 mb-0.5">Disp</label>
                        <input
                          type="number"
                          value={(entry.dispenseLiters ?? entry.liters) || ''}
                          onChange={e => updateEntry(
                            idx,
                            'dispenseLiters',
                            e.target.value === '' ? null : (parseFloat(e.target.value) || 0)
                          )}
                          placeholder={String(entry.liters || 0)}
                          min={0}
                          step="0.01"
                          disabled={disabled}
                          title="Liters dispensed to the fuel record (defaults to full liters)"
                          className="w-full min-w-0 px-1 py-1 border border-amber-300 dark:border-amber-700 rounded text-[11px] bg-amber-50 dark:bg-amber-900/20 text-gray-900 dark:text-gray-100"
                        />
                      </div>
                      <div>
                        <label className="block text-[9px] text-gray-400 dark:text-gray-500 mb-0.5">Diff</label>
                        <div
                          className={`px-1 py-1 text-[11px] font-semibold tabular-nums ${
                            diff === 0
                              ? 'text-gray-400'
                              : diff > 0
                              ? 'text-amber-700 dark:text-amber-400'
                              : 'text-red-600 dark:text-red-400'
                          }`}
                          title="Billed liters minus dispensed liters"
                        >
                          {diff === 0 ? '—' : `${diff > 0 ? '+' : ''}${diff}`}
                        </div>
                      </div>
                      <div className="flex items-end justify-end">
                        <span className="text-[11px] font-bold text-gray-700 dark:text-gray-200 pb-1">
                          Amt {entry.amount > 0 ? fmt(entry.amount) : '—'}
                        </span>
                      </div>
                    </div>
                    <div>
                      <label className={`block text-[9px] mb-0.5 ${
                        contextRequired
                          ? 'font-semibold text-amber-700 dark:text-amber-400'
                          : 'text-gray-400 dark:text-gray-500'
                      }`}>
                        Context{contextRequired ? ' *' : ''}
                      </label>
                      <input
                        type="text"
                        value={entry.context || ''}
                        onChange={e => updateEntry(idx, 'context', e.target.value || null)}
                        placeholder={contextRequired ? 'Why billed ≠ dispense…' : 'Optional note'}
                        disabled={disabled}
                        className={`w-full min-w-0 px-1.5 py-1 border rounded text-[11px] bg-white dark:bg-gray-700 text-gray-900 dark:text-gray-100 ${
                          contextRequired
                            ? 'border-amber-400 dark:border-amber-600'
                            : 'border-gray-300 dark:border-gray-600'
                        }`}
                      />
                    </div>
                  </div>
                );
              })()}

              {!(ok && row.linked) && (
                <div className="flex items-center justify-end pt-1 mt-1">
                  <span className="text-[11px] font-bold text-gray-700 dark:text-gray-200">
                    Amt {entry.amount > 0 ? fmt(entry.amount) : '—'}
                  </span>
                </div>
              )}

              {/* Card actions — same bottom row pattern as other stations */}
              <div className="flex items-center gap-2 pt-1.5 mt-1.5 border-t border-gray-200 dark:border-gray-600">
                <button
                  type="button"
                  onClick={() => row.fuelRecordId && setInspectModal({
                    isOpen: true,
                    fuelRecordId: row.fuelRecordId,
                    truckNumber: entry.truckNo,
                  })}
                  disabled={!row.fuelRecordId}
                  title={row.fuelRecordId ? 'Inspect fuel record' : 'No fuel record linked'}
                  className={`flex-1 px-3 py-1.5 text-[11px] font-medium rounded-lg inline-flex items-center justify-center gap-1 transition-colors ${
                    row.fuelRecordId
                      ? 'text-blue-600 dark:text-blue-400 bg-blue-50 dark:bg-blue-900/20 hover:bg-blue-100 dark:hover:bg-blue-900/30'
                      : 'text-blue-400 dark:text-blue-700 bg-blue-50/50 dark:bg-blue-900/10 opacity-40 cursor-not-allowed'
                  }`}
                >
                  <Eye className="w-3.5 h-3.5" />
                  Inspect
                </button>
                <button
                  type="button"
                  onClick={() => removeRow(idx)}
                  disabled={disabled || entries.length === 1}
                  title="Remove entry"
                  className="flex-1 px-3 py-1.5 text-[11px] font-medium text-red-600 dark:text-red-400 bg-red-50 dark:bg-red-900/20 hover:bg-red-100 dark:hover:bg-red-900/30 rounded-lg inline-flex items-center justify-center gap-1 transition-colors disabled:opacity-40"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  Delete
                </button>
              </div>
            </div>
          );
        })}
      </div>

      {/* ── Desktop toolbar: progress legend + pinned checkpoint columns ── */}
      <div className="hidden md:flex items-center justify-between gap-3 px-3 py-2 border-b border-[#eef1f6] dark:border-[#1e293b]">
        <CheckpointLegend />
        <CheckpointColumnPicker selected={pinnedCols} onChange={setPinnedCols} yardLabel={yardLabel} />
      </div>

      {/* ── Desktop table: flexible columns, no forced wide mins ── */}
      <div className="hidden md:block w-full overflow-x-auto">
        <style>{YARD_TABLE_CSS}</style>
        <table className="lpo-table yard-tbl w-full">
          <thead>
            <tr>
              <th className="lpo-th" style={{ width: 1 }}>#</th>
              <th className="lpo-th">Truck</th>
              <th className="lpo-th">DO</th>
              <th className="lpo-th">Status</th>
              <th
                className="lpo-th"
               
                title="Active journey: G = going checkpoints with fuel, R = return checkpoints with fuel. Click a badge for litres."
              >
                Progress
              </th>
              {pinnedDefs.map(c => (
                <th
                  key={c.key as string}
                  className="lpo-th text-right whitespace-nowrap"
                  style={{ color: c.leg === 'return' ? '#15803d' : '#1d4ed8' }}
                  title={`${c.label} ${c.leg} — litres on the active journey`}
                >
                  {c.short}
                </th>
              ))}
              <th className="lpo-th">Fuel / Link</th>
              <th className="lpo-th text-right">Liters</th>
              <th className="lpo-th text-right" title="Liters written to fuel record">Disp</th>
              <th className="lpo-th text-right" title="Billed liters minus dispensed liters">Diff</th>
              <th className="lpo-th text-right">Rate</th>
              <th className="lpo-th text-right">Amt</th>
              <th className="lpo-th" style={{ width: '18%' }}>Context</th>
              <th className="lpo-th">Dest</th>
              <th className="lpo-th text-center" style={{ width: 1 }}> </th>
            </tr>
          </thead>
          <tbody>
            {entries.map((entry, idx) => {
              const row = rows[idx] || makeEmptyRow();
              const showFuel = row.fetched && !!row.fuelRecord && !row.warningType;
              const rowClass = row.warningType
                ? 'row-amber'
                : showFuel
                ? 'row-blue'
                : '';

              return (
                <tr key={idx} className={`lpo-row ${rowClass}`}>
                  <td className="text-[11px] text-[#94a3b8] font-mono">{String(idx + 1).padStart(2, '0')}</td>

                  <td className="min-w-0">
                    <div className="flex items-center gap-1">
                      <input
                        type="text"
                        value={entry.truckNo}
                        onChange={e => handleTruckNoChange(idx, e.target.value)}
                        onKeyDown={e => {
                          yardNav.handleKeyDown(idx, 0, entries.length)(e);
                          if (e.key === 'Enter') { e.preventDefault(); fetchTruck(idx, entry.truckNo); }
                        }}
                        onPaste={e => handleTruckPaste(idx, e)}
                        ref={yardNav.cellRef(idx, 0)}
                        placeholder="T 000 XXX"
                        disabled={disabled}
                        title={entry.truckNo || undefined}
                        className="cell-input mono fit" style={fitWidth(entry.truckNo || 'T 000 XXX', 9, 12)}
                      />
                      <button
                        type="button"
                        onClick={() => fetchTruck(idx, entry.truckNo)}
                        disabled={disabled || row.autoFetching || !entry.truckNo.trim()}
                        title="Fetch journeys (Enter)"
                        className="icon-btn disabled:opacity-50 shrink-0"
                        style={{ color: accent }}
                      >
                        {row.autoFetching ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Search className="w-3.5 h-3.5" />}
                      </button>
                    </div>
                  </td>

                  <td className="min-w-0">
                    <input
                      type="text"
                      value={entry.doNo}
                      onChange={e => handleDoChange(idx, e.target.value)}
                      onPaste={e => handleDoPaste(idx, e)}
                      onKeyDown={e => {
                        yardNav.handleKeyDown(idx, 1, entries.length)(e);
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          if (doFetchTimers.current[idx]) clearTimeout(doFetchTimers.current[idx]);
                          fetchByDo(idx, entry.doNo, entry.truckNo);
                        }
                      }}
                      ref={yardNav.cellRef(idx, 1)}
                      placeholder="DO #"
                      disabled={disabled}
                      className="cell-input mono fit" style={fitWidth(entry.doNo || 'DO #', 7, 14)}
                      title={entry.doNo || 'Type or paste DO(s) to fetch truck details'}
                    />
                  </td>

                  <td className="min-w-0 align-top py-1.5">
                    {renderStatusCell(idx, row, entry.doNo, 'sm')}
                  </td>

                  <td className="min-w-0 align-top py-1.5">
                    {renderProgressPill(row, entry.truckNo)}
                  </td>

                  {pinnedDefs.map(c => {
                    const v = checkpointLiters(row.allJourneys.active, c.key);
                    return (
                      <td key={c.key as string} className="text-right tabular-nums text-[12px] whitespace-nowrap">
                        {v > 0
                          ? <span className="font-semibold text-[#0f1729] dark:text-gray-100">{fmt(v)}</span>
                          : <span className="text-[#cbd5e1]">—</span>}
                      </td>
                    );
                  })}

                  <td className="min-w-0 align-top py-1.5">
                    {renderFuelLinkCell(idx, row)}
                  </td>

                  <td className="text-right">
                    <input
                      type="number"
                      value={entry.liters || ''}
                      onChange={e => updateEntry(idx, 'liters', parseFloat(e.target.value) || 0)}
                      onKeyDown={yardNav.handleKeyDown(idx, 2, entries.length)}
                      ref={yardNav.cellRef(idx, 2)}
                      placeholder="0" min={0.01} step="0.01"
                      disabled={disabled}
                      className="cell-input text-right fit" style={fitWidth(entry.liters || '', 5, 9)}
                    />
                  </td>

                  {/* Disp — editable when linked */}
                  <td className="text-right">
                    {showFuel && row.linked ? (
                      <input
                        type="number"
                        value={(entry.dispenseLiters ?? entry.liters) || ''}
                        onChange={e => updateEntry(
                          idx,
                          'dispenseLiters',
                          e.target.value === '' ? null : (parseFloat(e.target.value) || 0)
                        )}
                        onKeyDown={yardNav.handleKeyDown(idx, 3, entries.length)}
                        ref={yardNav.cellRef(idx, 3)}
                        placeholder={String(entry.liters || 0)}
                        min={0}
                        step="0.01"
                        disabled={disabled}
                        title="Liters dispensed to the fuel record (defaults to full liters)"
                        className="cell-input text-right fit"
                        style={{ ...fitWidth(entry.dispenseLiters ?? entry.liters ?? '', 5, 9), borderColor: '#ecc98f', background: '#fdf6e8' }}
                      />
                    ) : (
                      <span className="text-[#cbd5e1] text-[12px]">—</span>
                    )}
                  </td>

                  {/* Diff — billed − dispense */}
                  <td className="text-right min-w-0 tabular-nums text-[12px] font-semibold">
                    {showFuel && row.linked ? (() => {
                      const diff = entryDiff(entry);
                      if (diff === 0) return <span className="text-[#cbd5e1] font-normal">—</span>;
                      return (
                        <span
                          title="Billed liters minus dispensed liters"
                          style={{ color: diff > 0 ? '#b4690e' : '#dc2626' }}
                        >
                          {diff > 0 ? '+' : ''}{diff}
                        </span>
                      );
                    })() : (
                      <span className="text-[#cbd5e1] font-normal">—</span>
                    )}
                  </td>

                  <td className="text-right">
                    <input
                      type="number"
                      value={entry.rate || ''}
                      onChange={e => updateEntry(idx, 'rate', parseFloat(e.target.value) || 0)}
                      onKeyDown={yardNav.handleKeyDown(idx, 4, entries.length)}
                      ref={yardNav.cellRef(idx, 4)}
                      placeholder="0" min={0.01} step="0.01"
                      disabled={disabled}
                      className="cell-input text-right fit" style={fitWidth(entry.rate || '', 5, 9)}
                    />
                  </td>

                  <td className="amount-cell text-right min-w-0">
                    {entry.amount > 0 ? fmt(entry.amount) : <span className="text-[#cbd5e1] font-normal">—</span>}
                  </td>

                  {/* Context — required when Diff ≠ 0 */}
                  <td className="min-w-0">
                    {showFuel && row.linked ? (() => {
                      const contextRequired = Math.abs(entryDiff(entry)) > 0.001;
                      return (
                        <input
                          type="text"
                          value={entry.context || ''}
                          onChange={e => updateEntry(idx, 'context', e.target.value || null)}
                          onKeyDown={yardNav.handleKeyDown(idx, 5, entries.length)}
                          ref={yardNav.cellRef(idx, 5)}
                          placeholder={contextRequired ? 'Required…' : 'Optional'}
                          disabled={disabled}
                          title={contextRequired ? 'Context is required when billed ≠ dispense' : 'Optional note for this entry'}
                          className="cell-input ctx-input"
                          style={contextRequired ? { borderColor: '#ecc98f', background: '#fdf6e8' } : undefined}
                        />
                      );
                    })() : (
                      <span className="text-[#cbd5e1] text-[12px]">—</span>
                    )}
                  </td>

                  <td className="min-w-0">
                    <input
                      type="text"
                      value={entry.dest}
                      onChange={e => updateEntry(idx, 'dest', e.target.value)}
                      onKeyDown={yardNav.handleKeyDown(idx, 6, entries.length)}
                      ref={yardNav.cellRef(idx, 6)}
                      placeholder="Dest"
                      disabled={disabled}
                      title={entry.dest || undefined}
                      className="cell-input fit" style={fitWidth(entry.dest || 'Dest', 7, 16)}
                    />
                  </td>

                  <td>
                    <div className="flex items-center justify-center gap-0.5">
                      {row.fetched && row.fuelRecordId && (
                        <button
                          type="button"
                          title="Inspect fuel record"
                          onClick={() => setInspectModal({ isOpen: true, fuelRecordId: row.fuelRecordId!, truckNumber: entry.truckNo })}
                          className="icon-btn"
                        >
                          <Eye className="w-3.5 h-3.5 text-[#94a3b8]" />
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => removeRow(idx)}
                        disabled={disabled || entries.length === 1}
                        title="Remove row"
                        className="icon-btn icon-btn-danger disabled:opacity-30"
                      >
                        <Trash2 className="w-3.5 h-3.5 text-[#ef4444]" />
                      </button>
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <button type="button" onClick={addRow} disabled={disabled} className="addrow-btn disabled:opacity-50">
        <Plus className="w-4 h-4" /> Add Row
      </button>

      <div className="flex items-center justify-end px-4 py-2.5 border-t border-[#eef1f6] dark:border-[#1e293b] text-[13px] font-bold text-[#0f1729] dark:text-gray-100">
        Total: {fmt(total)}
      </div>

      {inspectModal.isOpen && inspectModal.fuelRecordId && (
        <FuelRecordInspectModal
          isOpen={inspectModal.isOpen}
          onClose={() => setInspectModal(prev => ({ ...prev, isOpen: false }))}
          fuelRecordId={inspectModal.fuelRecordId}
          truckNumber={inspectModal.truckNumber}
        />
      )}

      <div onClick={e => e.stopPropagation()}>
        <ConfirmModal
          open={pendingGoingConfirm.open}
          title="Create Pending Going DO?"
          message={`Create a temporary pending going DO (PG####) for truck ${pendingGoingConfirm.truckNo}? It will stay on the fuel record until a real going DO is linked.`}
          variant="warning"
          confirmLabel="Create pending going"
          cancelLabel="Cancel"
          loading={pendingGoingConfirm.loading}
          onConfirm={confirmCreatePendingGoingDo}
          onCancel={() => {
            if (pendingGoingConfirm.loading) return;
            setPendingGoingConfirm({ open: false, index: -1, truckNo: '', loading: false });
          }}
        />
      </div>
    </div>
  );
});

YardEntriesTable.displayName = 'YardEntriesTable';

export default YardEntriesTable;
