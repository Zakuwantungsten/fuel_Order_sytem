import { useEffect } from 'react';
import { X, ExternalLink, Truck } from 'lucide-react';
import type { QueuedChainDO, QueuedChainJourney, QueuedJourneyChain } from '../services/api';
import { formatChainDate, journeyRoute, positionLabel } from './queuedJourneyFormat';

interface QueuedJourneyChainModalProps {
  chain: QueuedJourneyChain;
  onClose: () => void;
  onOpenRecord?: (fuelRecordId: string) => void;
}

function Field({ label, value }: { label: string; value: React.ReactNode }) {
  const empty = value === undefined || value === null || value === '';
  return (
    <div className="min-w-0">
      <div className="text-[10px] uppercase tracking-wide text-gray-500 dark:text-gray-400">{label}</div>
      <div className="text-sm text-gray-900 dark:text-gray-100 truncate" title={empty ? undefined : String(value)}>
        {empty ? '—' : value}
      </div>
    </div>
  );
}

function DoDetails({ title, doNumber, d }: { title: string; doNumber?: string; d: QueuedChainDO | null }) {
  if (!doNumber) return null;
  return (
    <div className="rounded-md border border-gray-200 dark:border-gray-700 p-3">
      <div className="flex items-center justify-between mb-2">
        <div className="text-xs font-semibold text-gray-700 dark:text-gray-300">
          {title}: <span className="text-gray-900 dark:text-gray-100">{doNumber}</span>
        </div>
        {d && (
          <span
            className={`text-[10px] font-semibold px-2 py-0.5 rounded-full ${
              d.isCancelled
                ? 'bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-400'
                : 'bg-gray-100 text-gray-700 dark:bg-gray-700 dark:text-gray-300'
            }`}
          >
            {d.isCancelled ? 'CANCELLED' : (d.status || 'ACTIVE').toUpperCase()}
          </span>
        )}
      </div>
      {d ? (
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-x-4 gap-y-2">
          <Field label="DO Date" value={formatChainDate(d.date)} />
          <Field label="Type" value={[d.importOrExport, d.doType].filter(Boolean).join(' / ')} />
          <Field label="Client" value={d.clientName} />
          <Field label="Haulier" value={d.haulier} />
          <Field label="Loading Point" value={d.loadingPoint} />
          <Field label="Destination" value={d.destination} />
          <Field label="Driver" value={d.driverName} />
          <Field label="Trailer" value={d.trailerNo} />
          <Field label="Container" value={d.containerNo} />
          <Field label="Cargo" value={d.cargoType} />
          <Field label="Tonnage" value={d.tonnages} />
          <Field label="Border Entry (DRC)" value={d.borderEntryDRC} />
          {d.invoiceNos && <Field label="Invoice Nos" value={d.invoiceNos} />}
        </div>
      ) : (
        <div className="text-xs text-gray-500 dark:text-gray-400">
          No delivery order found for this number (pending or not yet created).
        </div>
      )}
    </div>
  );
}

function JourneyStep({
  journey,
  isLast,
  onOpenRecord,
}: {
  journey: QueuedChainJourney;
  isLast: boolean;
  onOpenRecord?: (id: string) => void;
}) {
  const isActive = journey.journeyStatus === 'active';
  return (
    <div className="relative pl-8">
      {!isLast && <div className="absolute left-[11px] top-6 bottom-0 w-px bg-gray-300 dark:bg-gray-600" />}
      <div
        className={`absolute left-0 top-1 w-6 h-6 rounded-full flex items-center justify-center text-[10px] font-bold text-white ${
          isActive ? 'bg-blue-600' : 'bg-amber-500'
        }`}
      >
        {isActive ? 'A' : journey.queueOrder ?? 'Q'}
      </div>
      <div className="pb-5">
        <div className="flex flex-wrap items-center gap-2 mb-2">
          <span
            className={`text-xs font-semibold px-2 py-0.5 rounded-full ${
              isActive
                ? 'bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-400'
                : 'bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-400'
            }`}
          >
            {positionLabel(journey)}
          </span>
          <span className="text-sm font-semibold text-gray-900 dark:text-gray-100">{journey.goingDo}</span>
          <span className="text-xs text-gray-500 dark:text-gray-400">{journeyRoute(journey)}</span>
          {onOpenRecord && (
            <button
              onClick={() => onOpenRecord(String(journey.id))}
              className="ml-auto inline-flex items-center gap-1 text-xs text-blue-600 dark:text-blue-400 hover:underline"
            >
              Open fuel record <ExternalLink className="w-3 h-3" />
            </button>
          )}
        </div>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-x-4 gap-y-2 mb-3">
          <Field label="Fuel Record Date" value={formatChainDate(journey.date)} />
          <Field label="Start" value={journey.start} />
          <Field label="Total Lts" value={journey.totalLts?.toLocaleString()} />
          <Field label="Extra" value={journey.extra?.toLocaleString()} />
          <Field label="Balance" value={journey.balance?.toLocaleString()} />
          <Field
            label={isActive ? 'Activated At' : 'Est. Start'}
            value={
              isActive
                ? journey.activatedAt ? new Date(journey.activatedAt).toLocaleString() : ''
                : formatChainDate(journey.estimatedStartDate)
            }
          />
          <Field label="Created" value={journey.createdAt ? new Date(journey.createdAt).toLocaleString() : ''} />
        </div>
        <div className="space-y-2">
          <DoDetails title="Going DO" doNumber={journey.goingDo} d={journey.goingDoDetails} />
          <DoDetails title="Return DO" doNumber={journey.returnDo} d={journey.returnDoDetails} />
        </div>
      </div>
    </div>
  );
}

export default function QueuedJourneyChainModal({ chain, onClose, onOpenRecord }: QueuedJourneyChainModalProps) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const steps = [...(chain.current ? [chain.current] : []), ...chain.queued];

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" onClick={onClose}>
      <div
        className="bg-white dark:bg-gray-800 rounded-lg shadow-xl w-full max-w-4xl max-h-[90vh] flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-5 py-3 border-b border-gray-200 dark:border-gray-700">
          <div className="flex items-center gap-2">
            <Truck className="w-5 h-5 text-blue-600 dark:text-blue-400" />
            <div>
              <h2 className="text-lg font-semibold text-gray-900 dark:text-gray-100">Journey chain — {chain.truckNo}</h2>
              <p className="text-xs text-gray-500 dark:text-gray-400">
                {chain.current ? '1 active' : 'No active journey'} · {chain.queued.length} queued
              </p>
            </div>
          </div>
          <button onClick={onClose} className="p-1 rounded hover:bg-gray-100 dark:hover:bg-gray-700 text-gray-500">
            <X className="w-5 h-5" />
          </button>
        </div>
        <div className="overflow-y-auto px-5 pt-4">
          {steps.map((j, i) => (
            <JourneyStep key={String(j.id)} journey={j} isLast={i === steps.length - 1} onOpenRecord={onOpenRecord} />
          ))}
        </div>
      </div>
    </div>
  );
}
