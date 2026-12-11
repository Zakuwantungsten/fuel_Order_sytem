/**
 * Checkpoint progress helpers for the yard LPO table.
 *
 * At a yard the operator decides whether a truck's current ACTIVE journey is
 * finished (mark complete / fill the queued one) or still running (queue or
 * pending DO). These pieces surface the active journey's checkpoint fuel in
 * the row so that no longer requires opening the fuel record:
 *  - <CheckpointProgressPill>: "G4 · R3" summary + popover with every checkpoint
 *  - <CheckpointColumnPicker>: choose checkpoints to pin as read-only columns
 *  - useYardCheckpointColumns: remembers the pinned set per yard (localStorage)
 *
 * Yard columns (darYard / tangaYard / mmsaYard) are intentionally not counted.
 * Checkpoint values may be stored negative (deductions), so magnitudes are used.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Check, Columns, ExternalLink, X } from 'lucide-react';
import type { FuelRecord } from '../types';

export type CheckpointLeg = 'going' | 'return';

export interface CheckpointDef {
  key: keyof FuelRecord;
  label: string;
  /** Compact header used for pinned columns. */
  short: string;
  leg: CheckpointLeg;
}

export const CHECKPOINTS: CheckpointDef[] = [
  { key: 'tangaGoing', label: 'Tanga', short: 'TNG-G', leg: 'going' },
  { key: 'darGoing', label: 'Dar', short: 'DAR-G', leg: 'going' },
  { key: 'moroGoing', label: 'Morogoro', short: 'MRG-G', leg: 'going' },
  { key: 'mbeyaGoing', label: 'Mbeya', short: 'MBY-G', leg: 'going' },
  { key: 'tdmGoing', label: 'Tunduma', short: 'TDM-G', leg: 'going' },
  { key: 'zambiaGoing', label: 'Zambia', short: 'ZMB-G', leg: 'going' },
  { key: 'congoFuel', label: 'Congo', short: 'CONGO', leg: 'going' },
  { key: 'zambiaReturn', label: 'Zambia', short: 'ZMB-R', leg: 'return' },
  { key: 'tundumaReturn', label: 'Tunduma', short: 'TDM-R', leg: 'return' },
  { key: 'mbeyaReturn', label: 'Mbeya', short: 'MBY-R', leg: 'return' },
  { key: 'moroReturn', label: 'Morogoro', short: 'MRG-R', leg: 'return' },
  { key: 'darReturn', label: 'Dar', short: 'DAR-R', leg: 'return' },
  { key: 'tangaReturn', label: 'Tanga', short: 'TNG-R', leg: 'return' },
];

const CHECKPOINT_BY_KEY = new Map(CHECKPOINTS.map((c) => [c.key as string, c]));

export function getCheckpoint(key: string): CheckpointDef | undefined {
  return CHECKPOINT_BY_KEY.get(key);
}

/** Liters issued at a checkpoint (magnitude; 0 when empty). */
export function checkpointLiters(record: FuelRecord | null | undefined, key: keyof FuelRecord): number {
  if (!record) return 0;
  const n = Number(record[key]);
  return Number.isFinite(n) ? Math.abs(n) : 0;
}

export type ProgressTone = 'none' | 'going' | 'returning';

export interface CheckpointSummary {
  going: number;
  return: number;
  tone: ProgressTone;
}

export function summarizeCheckpoints(record: FuelRecord): CheckpointSummary {
  let going = 0;
  let ret = 0;
  for (const c of CHECKPOINTS) {
    if (checkpointLiters(record, c.key) > 0) {
      if (c.leg === 'going') going++;
      else ret++;
    }
  }
  return { going, return: ret, tone: ret > 0 ? 'returning' : going > 0 ? 'going' : 'none' };
}

const fmtL = (n: number) => new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 }).format(n);

const TONE_CLASS: Record<ProgressTone, string> = {
  none: 'bg-slate-50 border-slate-200 text-slate-500 dark:bg-slate-800/60 dark:border-slate-700 dark:text-slate-400',
  going: 'bg-blue-50 border-blue-200 text-blue-700 dark:bg-blue-900/30 dark:border-blue-800 dark:text-blue-300',
  returning: 'bg-green-50 border-green-300 text-green-800 dark:bg-green-900/30 dark:border-green-800 dark:text-green-300',
};

const DOT_CLASS: Record<ProgressTone, string> = {
  none: 'bg-slate-400',
  going: 'bg-blue-600',
  returning: 'bg-green-700',
};

/** Legend shown above the desktop table. */
export function CheckpointLegend() {
  const item = (tone: ProgressTone, text: string) => (
    <span className="inline-flex items-center gap-1.5">
      <span className={`w-2 h-2 rounded-full ${DOT_CLASS[tone]}`} aria-hidden="true" />
      {text}
    </span>
  );
  return (
    <span className="inline-flex items-center gap-3 text-[11px] text-slate-500 dark:text-slate-400 flex-wrap">
      <span className="font-semibold text-slate-600 dark:text-slate-300" title="G = going checkpoints with fuel · R = return checkpoints with fuel (active journey)">
        Progress
      </span>
      {item('none', 'No fuel yet')}
      {item('going', 'Going (G)')}
      {item('returning', 'Return fuel (R) → likely complete')}
    </span>
  );
}

// ── Popover positioning ─────────────────────────────────────────────────────

function useAnchoredPopover<T extends HTMLElement>(open: boolean, onClose: () => void, width: number) {
  const anchorRef = useRef<T>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);

  const place = useCallback(() => {
    const a = anchorRef.current;
    if (!a) return;
    const r = a.getBoundingClientRect();
    const h = popRef.current?.offsetHeight ?? 0;
    const margin = 8;
    let left = Math.min(r.left, window.innerWidth - width - margin);
    left = Math.max(margin, left);
    let top = r.bottom + 6;
    if (h && top + h > window.innerHeight - margin && r.top - 6 - h > margin) {
      top = r.top - 6 - h;
    }
    setPos({ top, left });
  }, [width]);

  useLayoutEffect(() => {
    if (!open) { setPos(null); return; }
    place();
    // Second pass once the popover has measured height (flip above if needed).
    const id = requestAnimationFrame(place);
    return () => cancelAnimationFrame(id);
  }, [open, place]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (popRef.current?.contains(t) || anchorRef.current?.contains(t)) return;
      onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.stopPropagation(); onClose(); }
    };
    const onScroll = (e: Event) => {
      if (popRef.current?.contains(e.target as Node)) return;
      onClose();
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onClose);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey, true);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onClose);
    };
  }, [open, onClose]);

  return { anchorRef, popRef, pos };
}

// ── Checkpoint fuel card (shared by the Progress popover and chip hover) ──

interface CardBodyProps {
  record: FuelRecord;
  truckNo?: string;
  /** e.g. "Active" or "Queued #1". */
  statusLabel: string;
  onClose?: () => void;
  onOpenRecord?: () => void;
}

const STATUS_BADGE: Record<ProgressTone, { text: string; cls: string }> = {
  none: { text: 'No fuel yet', cls: 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300' },
  going: { text: 'On going leg', cls: 'bg-blue-100 text-blue-800 dark:bg-blue-900/40 dark:text-blue-300' },
  returning: { text: 'Likely complete', cls: 'bg-green-100 text-green-800 dark:bg-green-900/40 dark:text-green-300' },
};

function CheckpointFuelCardBody({ record, truckNo, statusLabel, onClose, onOpenRecord }: CardBodyProps) {
  const s = summarizeCheckpoints(record);
  const badge = STATUS_BADGE[s.tone];

  const list = (leg: CheckpointLeg) => (
    <ul className="flex flex-col gap-1 text-[12px]">
      {CHECKPOINTS.filter((c) => c.leg === leg).map((c) => {
        const v = checkpointLiters(record, c.key);
        return (
          <li key={c.key as string} className={`flex justify-between gap-2 ${v > 0 ? 'text-slate-800 dark:text-slate-100' : 'text-slate-400 dark:text-slate-500'}`}>
            <span>{c.label}</span>
            <span className={v > 0 ? 'font-semibold tabular-nums' : ''}>{v > 0 ? fmtL(v) : '—'}</span>
          </li>
        );
      })}
    </ul>
  );

  return (
    <>
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="text-[13px] font-bold text-slate-900 dark:text-slate-100">Checkpoint fuel</div>
          <div className="text-[11px] text-slate-500 dark:text-slate-400 font-mono truncate">
            {truckNo || record.truckNo} · DO {record.goingDo || '—'} · {statusLabel}
          </div>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          <span className={`rounded-md px-2 py-0.5 text-[10px] font-bold ${badge.cls}`}>{badge.text}</span>
          {onClose && (
            <button type="button" onClick={onClose} aria-label="Close" className="p-1 rounded text-slate-400 hover:text-slate-600 dark:hover:text-slate-200">
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      </div>

      <div className="grid grid-cols-2 gap-4 mt-3">
        <div>
          <div className="text-[10px] font-bold tracking-wider text-blue-700 dark:text-blue-400 mb-1.5">GOING · {s.going}</div>
          {list('going')}
        </div>
        <div>
          <div className="text-[10px] font-bold tracking-wider text-green-700 dark:text-green-400 mb-1.5">RETURN · {s.return}</div>
          {list('return')}
        </div>
      </div>

      <div className="flex items-center justify-between border-t border-slate-100 dark:border-slate-800 mt-3 pt-2.5 text-[12px]">
        <span className="text-slate-500 dark:text-slate-400">
          Balance <b className="font-mono text-slate-900 dark:text-slate-100">{fmtL(Number(record.balance) || 0)} L</b>
        </span>
        {onOpenRecord && (
          <button
            type="button"
            onClick={() => { onClose?.(); onOpenRecord(); }}
            className="inline-flex items-center gap-1 font-semibold text-indigo-600 dark:text-indigo-400 hover:text-indigo-800"
          >
            Open fuel record <ExternalLink className="w-3 h-3" />
          </button>
        )}
      </div>
    </>
  );
}

const CARD_CLASS = 'fixed z-[1000] w-[320px] rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-xl p-3.5';

// ── Progress pill + checkpoint popover ─────────────────────────────────────

interface PillProps {
  /** The truck's ACTIVE journey (the one that may need completing). */
  record: FuelRecord | null;
  truckNo?: string;
  onOpenRecord?: () => void;
}

export function CheckpointProgressPill({ record, truckNo, onOpenRecord }: PillProps) {
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  const { anchorRef, popRef, pos } = useAnchoredPopover<HTMLButtonElement>(open, close, 320);

  if (!record) {
    return <span className="text-[12px] text-[#cbd5e1]" title="No active journey">—</span>;
  }

  const s = summarizeCheckpoints(record);
  const label = s.tone === 'none' ? 'No fuel yet' : `G${s.going} · R${s.return}`;

  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-haspopup="dialog"
        aria-expanded={open}
        title={`${s.going} going and ${s.return} return checkpoints have fuel on the active journey`}
        className={`inline-flex items-center gap-1.5 shrink-0 rounded-full border px-2 py-0.5 text-[11px] font-semibold whitespace-nowrap transition-shadow hover:shadow-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 ${TONE_CLASS[s.tone]}`}
      >
        {s.tone === 'returning'
          ? <Check className="w-3 h-3" strokeWidth={3} aria-hidden="true" />
          : <span className={`w-1.5 h-1.5 rounded-full ${DOT_CLASS[s.tone]}`} aria-hidden="true" />}
        {label}
      </button>

      {open && createPortal(
        <div
          ref={popRef}
          role="dialog"
          aria-label={`Checkpoint fuel for ${truckNo || record.truckNo}`}
          className={CARD_CLASS}
          style={{ top: pos?.top ?? -9999, left: pos?.left ?? -9999 }}
        >
          <CheckpointFuelCardBody record={record} truckNo={truckNo} statusLabel="Active" onClose={close} onOpenRecord={onOpenRecord} />
        </div>,
        document.body,
      )}
    </>
  );
}

// ── Hover card for Status chips (Active / Q1 / Q2 …) ───────────────────────

interface HoverCardProps {
  record: FuelRecord;
  truckNo?: string;
  statusLabel: string;
  onOpenRecord?: () => void;
  children: ReactNode;
}

const HOVER_OPEN_MS = 250;
const HOVER_CLOSE_MS = 180;

/**
 * Wraps a status chip; hovering (or keyboard-focusing) it shows that journey's
 * checkpoint fuel. The card stays open while the pointer moves into it, so the
 * "Open fuel record" link is reachable. Clicks still go to the chip itself.
 */
export function JourneyHoverCard({ record, truckNo, statusLabel, onOpenRecord, children }: HoverCardProps) {
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  const { anchorRef, popRef, pos } = useAnchoredPopover<HTMLSpanElement>(open, close, 320);
  const timer = useRef<ReturnType<typeof setTimeout>>();

  const schedule = (next: boolean) => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setOpen(next), next ? HOVER_OPEN_MS : HOVER_CLOSE_MS);
  };
  useEffect(() => () => clearTimeout(timer.current), []);

  return (
    <>
      <span
        ref={anchorRef}
        className="inline-flex shrink-0"
        onMouseEnter={() => schedule(true)}
        onMouseLeave={() => schedule(false)}
        onFocus={() => schedule(true)}
        onBlur={() => schedule(false)}
      >
        {children}
      </span>
      {open && createPortal(
        <div
          ref={popRef}
          role="tooltip"
          className={CARD_CLASS}
          style={{ top: pos?.top ?? -9999, left: pos?.left ?? -9999 }}
          onMouseEnter={() => clearTimeout(timer.current)}
          onMouseLeave={() => schedule(false)}
        >
          <CheckpointFuelCardBody record={record} truckNo={truckNo} statusLabel={statusLabel} onClose={close} onOpenRecord={onOpenRecord} />
        </div>,
        document.body,
      )}
    </>
  );
}

// ── Pinned checkpoint columns ───────────────────────────────────────────────

const storageKey = (yard: string) => `yardLpo.checkpointColumns.${yard}`;

export function useYardCheckpointColumns(yard: string) {
  const read = (): string[] => {
    try {
      const raw = localStorage.getItem(storageKey(yard));
      const arr = raw ? JSON.parse(raw) : [];
      return Array.isArray(arr) ? arr.filter((k) => typeof k === 'string' && CHECKPOINT_BY_KEY.has(k)) : [];
    } catch {
      return [];
    }
  };
  const [cols, setCols] = useState<string[]>(read);

  useEffect(() => { setCols(read()); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [yard]);

  const update = useCallback((next: string[]) => {
    // Keep canonical route order regardless of click order.
    const ordered = CHECKPOINTS.map((c) => c.key as string).filter((k) => next.includes(k));
    setCols(ordered);
    try { localStorage.setItem(storageKey(yard), JSON.stringify(ordered)); } catch { /* storage full/blocked */ }
  }, [yard]);

  return [cols, update] as const;
}

interface PickerProps {
  selected: string[];
  onChange: (next: string[]) => void;
  yardLabel: string;
}

export function CheckpointColumnPicker({ selected, onChange, yardLabel }: PickerProps) {
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  const { anchorRef, popRef, pos } = useAnchoredPopover<HTMLButtonElement>(open, close, 300);
  const active = selected.length > 0;

  const toggle = (k: string) =>
    onChange(selected.includes(k) ? selected.filter((x) => x !== k) : [...selected, k]);

  const group = (leg: CheckpointLeg) => (
    <fieldset className="flex flex-col gap-1.5 min-w-0">
      <legend className={`text-[10px] font-bold tracking-wider mb-1 ${leg === 'going' ? 'text-blue-700 dark:text-blue-400' : 'text-green-700 dark:text-green-400'}`}>
        {leg === 'going' ? 'GOING' : 'RETURN'}
      </legend>
      {CHECKPOINTS.filter((c) => c.leg === leg).map((c) => {
        const k = c.key as string;
        const on = selected.includes(k);
        return (
          <label key={k} className={`flex items-center gap-2 cursor-pointer text-[12px] ${on ? 'font-semibold text-slate-900 dark:text-slate-100' : 'text-slate-600 dark:text-slate-300'}`}>
            <input type="checkbox" checked={on} onChange={() => toggle(k)} className="w-3.5 h-3.5 accent-indigo-600" />
            {c.label}
          </label>
        );
      })}
    </fieldset>
  );

  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-haspopup="dialog"
        aria-expanded={open}
        className={`inline-flex items-center gap-1.5 h-8 px-3 rounded-lg border text-[12px] font-semibold transition-colors ${
          active
            ? 'border-indigo-300 bg-indigo-50 text-indigo-700 dark:border-indigo-700 dark:bg-indigo-900/30 dark:text-indigo-300'
            : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-200'
        }`}
      >
        <Columns className="w-3.5 h-3.5" aria-hidden="true" />
        Columns{active ? ` · ${selected.length}` : ''}
      </button>

      {open && createPortal(
        <div
          ref={popRef}
          role="dialog"
          aria-label="Show checkpoint litres"
          className="fixed z-[1000] w-[300px] rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-xl p-3.5"
          style={{ top: pos?.top ?? -9999, left: pos?.left ?? -9999 }}
        >
          <div className="text-[13px] font-bold text-slate-900 dark:text-slate-100">Show checkpoint litres</div>
          <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
            Pinned as read-only columns · saved for {yardLabel}
          </div>
          <div className="grid grid-cols-2 gap-4 mt-3">
            {group('going')}
            {group('return')}
          </div>
          <div className="flex items-center justify-between border-t border-slate-100 dark:border-slate-800 mt-3 pt-2.5 text-[12px]">
            <button
              type="button"
              onClick={() => onChange([])}
              disabled={!active}
              className="font-semibold text-slate-500 hover:text-slate-800 dark:hover:text-slate-200 disabled:opacity-40"
            >
              Reset
            </button>
            <span className="font-semibold text-indigo-700 dark:text-indigo-300">{selected.length} pinned</span>
          </div>
        </div>,
        document.body,
      )}
    </>
  );
}
