import { useMemo, useState } from 'react';
import { Search, Download, RefreshCw, ArrowRight, Layers } from 'lucide-react';
import { toast } from 'react-toastify';
import { useQueuedJourneyChains } from '../hooks/useFuelRecords';
import type { QueuedChainJourney, QueuedJourneyChain } from '../services/api';
import { exportToXLSXMultiSheet } from '../utils/csvParser';
import UnifiedTabLoader from './SuperAdmin/common/UnifiedTabLoader';
import QueryErrorState from './QueryErrorState';
import QueuedJourneyChainModal from './QueuedJourneyChainModal';
import { formatChainDate, journeyRoute, positionLabel } from './queuedJourneyFormat';

interface QueuedJourneysViewProps {
  onOpenRecord?: (fuelRecordId: string) => void;
}

const MAX_VISIBLE_QUEUED = 3;

// Sticky left columns (SN, Truck, Current DO) need fixed widths/offsets and an
// opaque background so scrolled cells don't show through.
const STICKY_SN = 'sticky left-0 z-[1] w-12 min-w-[3rem]';
const STICKY_TRUCK = 'sticky left-12 z-[1] w-32 min-w-[8rem]';
const STICKY_CURRENT = 'sticky left-44 z-[1] min-w-[13rem] shadow-[6px_0_6px_-6px_rgba(0,0,0,0.25)]';
const ROW_BG = 'bg-white dark:bg-gray-800 group-hover:bg-blue-50 dark:group-hover:bg-gray-700';
const HEAD_BG = 'bg-gray-50 dark:bg-gray-900';

const QUEUE_FILTERS: Array<{ value: 1 | 2 | 3; label: string }> = [
  { value: 1, label: 'All' },
  { value: 2, label: '2+' },
  { value: 3, label: '3+' },
];

function DoCell({ journey }: { journey: QueuedChainJourney | null | undefined }) {
  if (!journey) return <span className="text-gray-400 dark:text-gray-500">—</span>;
  return (
    <div className="leading-tight">
      <div className="font-semibold text-gray-900 dark:text-gray-100 whitespace-nowrap">
        {journey.goingDo}
        {journey.isPendingGoing && (
          <span className="ml-1 text-[10px] font-medium text-amber-600 dark:text-amber-400">(pending)</span>
        )}
      </div>
      <div className="text-[11px] text-gray-500 dark:text-gray-400 whitespace-nowrap">
        {formatChainDate(journey.goingDoDetails?.date || journey.date)} · {journeyRoute(journey)}
      </div>
    </div>
  );
}

export default function QueuedJourneysView({ onOpenRecord }: QueuedJourneysViewProps) {
  const { data: chains = [], isLoading, isError, refetch, isFetching } = useQueuedJourneyChains();
  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState<QueuedJourneyChain | null>(null);
  const [minQueue, setMinQueue] = useState<1 | 2 | 3>(1);

  const filtered = useMemo(() => {
    const q = search.trim().toUpperCase().replace(/\s+/g, '');
    return chains.filter((c) => {
      if (c.queued.length < minQueue) return false;
      if (!q) return true;
      const hay = [c.truckNo, c.current?.goingDo, c.current?.returnDo, ...c.queued.flatMap((j) => [j.goingDo, j.returnDo])]
        .filter(Boolean)
        .map((s) => String(s).toUpperCase().replace(/\s+/g, ''));
      return hay.some((s) => s.includes(q));
    });
  }, [chains, search, minQueue]);

  // Export keeps every queued DO; the table shows at most MAX_VISIBLE_QUEUED
  // columns and a "+N more" badge so it never grows wider with long queues.
  const maxQueued = useMemo(() => Math.max(1, ...filtered.map((c) => c.queued.length)), [filtered]);
  const visibleQueued = Math.min(maxQueued, MAX_VISIBLE_QUEUED);
  const totalQueued = useMemo(() => chains.reduce((n, c) => n + c.queued.length, 0), [chains]);

  const handleExport = async () => {
    if (filtered.length === 0) {
      toast.info('No queued journeys to export');
      return;
    }
    const summary = filtered.map((c, i) => {
      const row: Record<string, any> = {
        SN: i + 1,
        Truck: c.truckNo,
        'Current DO': c.current?.goingDo || '',
        'Current DO Date': formatChainDate(c.current?.goingDoDetails?.date || c.current?.date),
        'Current Route': c.current ? journeyRoute(c.current) : '',
      };
      for (let q = 0; q < maxQueued; q++) {
        const j = c.queued[q];
        row[`Queued ${q + 1} DO`] = j?.goingDo || '';
        row[`Queued ${q + 1} Date`] = j ? formatChainDate(j.goingDoDetails?.date || j.date) : '';
        row[`Queued ${q + 1} Route`] = j ? journeyRoute(j) : '';
      }
      row['Total Queued'] = c.queued.length;
      return row;
    });

    const details: Record<string, any>[] = [];
    for (const c of filtered) {
      const steps = [...(c.current ? [c.current] : []), ...c.queued];
      for (const j of steps) {
        const g = j.goingDoDetails;
        const r = j.returnDoDetails;
        details.push({
          Truck: c.truckNo,
          Position: positionLabel(j),
          'Fuel Record Date': formatChainDate(j.date),
          'Going DO': j.goingDo,
          'DO Date': formatChainDate(g?.date),
          Client: g?.clientName || '',
          'Loading Point': g?.loadingPoint || '',
          Destination: g?.destination || '',
          Driver: g?.driverName || '',
          Trailer: g?.trailerNo || '',
          Container: g?.containerNo || '',
          Cargo: g?.cargoType || '',
          Tonnage: g?.tonnages ?? '',
          Haulier: g?.haulier || '',
          'DO Status': g ? (g.isCancelled ? 'Cancelled' : g.status || '') : 'No DO found',
          Route: journeyRoute(j),
          'Total Lts': j.totalLts ?? '',
          Extra: j.extra ?? '',
          Balance: j.balance ?? '',
          'Return DO': j.returnDo || '',
          'Return DO Date': formatChainDate(r?.date),
          'Activated At': j.activatedAt ? new Date(j.activatedAt).toLocaleString() : '',
        });
      }
    }

    try {
      const stamp = new Date().toISOString().slice(0, 10);
      await exportToXLSXMultiSheet(
        [
          { sheetName: 'Queued Chains', data: summary },
          { sheetName: 'Journey Details', data: details },
        ],
        `Queued_Journeys_${stamp}.xlsx`
      );
      toast.success(`Exported ${filtered.length} truck chain(s)`);
    } catch (err) {
      console.error(err);
      toast.error('Failed to export queued journeys');
    }
  };

  if (isLoading) return <UnifiedTabLoader label="Loading queued journeys..." />;
  if (isError) {
    return (
      <QueryErrorState
        title="Unable to load queued journeys"
        onRetry={() => { void refetch(); }}
        isRetrying={isFetching}
      />
    );
  }

  return (
    <div className="bg-white dark:bg-gray-800 shadow dark:shadow-gray-700/30 rounded-lg transition-colors">
      <div className="p-3 flex flex-col md:flex-row md:items-center gap-3 border-b border-gray-200 dark:border-gray-700">
        <div className="relative md:w-72">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 dark:text-gray-500 w-4 h-4" />
          <input
            type="text"
            placeholder="Search by Truck, DO..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="pl-10 w-full px-3 h-[34px] text-sm border border-gray-300 dark:border-gray-600 rounded-md focus:ring-2 focus:ring-blue-600 focus:border-transparent bg-white dark:bg-gray-700 text-gray-900 dark:text-gray-100 placeholder-gray-400 dark:placeholder-gray-500"
          />
        </div>
        <div className="flex items-center gap-4 text-sm text-gray-600 dark:text-gray-300">
          <span><span className="font-semibold text-gray-900 dark:text-gray-100">{chains.length}</span> trucks</span>
          <span><span className="font-semibold text-amber-600 dark:text-amber-400">{totalQueued}</span> queued journeys</span>
        </div>
        <div className="flex items-center gap-2 text-sm">
          <span className="text-gray-500 dark:text-gray-400 whitespace-nowrap">Queue length</span>
          <div className="inline-flex rounded-md border border-gray-300 dark:border-gray-600 overflow-hidden" role="group" aria-label="Filter by queue length">
            {QUEUE_FILTERS.map((f, i) => (
              <button
                key={f.value}
                type="button"
                onClick={() => setMinQueue(f.value)}
                aria-pressed={minQueue === f.value}
                className={`px-3 h-[30px] text-xs font-medium ${i > 0 ? 'border-l border-gray-300 dark:border-gray-600' : ''} ${
                  minQueue === f.value
                    ? 'bg-blue-600 text-white'
                    : 'bg-white dark:bg-gray-800 text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700'
                }`}
              >
                {f.label}
              </button>
            ))}
          </div>
        </div>
        <div className="md:ml-auto flex items-center gap-2">
          <button
            onClick={() => refetch()}
            className="inline-flex items-center px-3 h-[34px] border border-gray-300 dark:border-gray-600 rounded-md text-sm text-gray-700 dark:text-gray-300 bg-white dark:bg-gray-800 hover:bg-gray-50 dark:hover:bg-gray-700"
            title="Refresh"
          >
            <RefreshCw className={`w-4 h-4 ${isFetching ? 'animate-spin' : ''}`} />
          </button>
          <button
            onClick={handleExport}
            className="inline-flex items-center px-3 h-[34px] border border-gray-300 dark:border-gray-600 rounded-md text-sm font-medium text-gray-700 dark:text-gray-300 bg-white dark:bg-gray-800 hover:bg-gray-50 dark:hover:bg-gray-700"
          >
            <Download className="w-4 h-4 mr-2" />
            Export Excel
          </button>
        </div>
      </div>

      {filtered.length === 0 ? (
        <div className="py-16 text-center text-gray-500 dark:text-gray-400">
          <Layers className="w-10 h-10 mx-auto mb-3 opacity-50" />
          {chains.length === 0 ? 'No trucks currently have queued journeys.' : 'No chains match your search or queue-length filter.'}
        </div>
      ) : (
        <>
          <div className="overflow-x-auto">
            <table className="min-w-full text-sm">
              <thead className={`${HEAD_BG} text-xs uppercase text-gray-600 dark:text-gray-300`}>
                <tr>
                  <th className={`${STICKY_SN} ${HEAD_BG} px-3 py-2 text-left`}>SN</th>
                  <th className={`${STICKY_TRUCK} ${HEAD_BG} px-3 py-2 text-left`}>Truck</th>
                  <th className={`${STICKY_CURRENT} ${HEAD_BG} px-3 py-2 text-left`}>Current DO</th>
                  {Array.from({ length: visibleQueued }, (_, i) => (
                    <th key={i} className="px-3 py-2 text-left whitespace-nowrap">Queued #{i + 1}</th>
                  ))}
                  <th className="px-3 py-2 text-center">Queued</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-200 dark:divide-gray-700">
                {filtered.map((c, idx) => {
                  const hiddenCount = c.queued.length - visibleQueued;
                  return (
                  <tr
                    key={c.truckNo}
                    onDoubleClick={() => setSelected(c)}
                    className="group cursor-pointer select-none hover:bg-blue-50 dark:hover:bg-gray-700"
                    title="Double-click to view full journey chain"
                  >
                    <td className={`${STICKY_SN} ${ROW_BG} px-3 py-2 text-gray-500 dark:text-gray-400`}>{idx + 1}</td>
                    <td className={`${STICKY_TRUCK} ${ROW_BG} px-3 py-2 font-semibold text-gray-900 dark:text-gray-100 whitespace-nowrap`}>{c.truckNo}</td>
                    <td className={`${STICKY_CURRENT} px-3 py-2 bg-blue-50 dark:bg-[#1f2b3d] group-hover:bg-blue-100 dark:group-hover:bg-gray-700`}>
                      <DoCell journey={c.current} />
                    </td>
                    {Array.from({ length: visibleQueued }, (_, i) => (
                      <td key={i} className="px-3 py-2">
                        <div className="flex items-center gap-2">
                          {c.queued[i] && <ArrowRight className="w-3.5 h-3.5 text-gray-400 shrink-0" />}
                          <DoCell journey={c.queued[i]} />
                          {i === visibleQueued - 1 && hiddenCount > 0 && (
                            <button
                              type="button"
                              onClick={(e) => { e.stopPropagation(); setSelected(c); }}
                              onDoubleClick={(e) => e.stopPropagation()}
                              className="ml-1 shrink-0 whitespace-nowrap px-2 py-0.5 rounded-full text-xs font-semibold bg-blue-100 text-blue-700 hover:bg-blue-200 dark:bg-blue-900/40 dark:text-blue-300 dark:hover:bg-blue-900/60"
                              title={`Show all ${c.queued.length} queued journeys`}
                            >
                              +{hiddenCount} more
                            </button>
                          )}
                        </div>
                      </td>
                    ))}
                    <td className="px-3 py-2 text-center">
                      <span className="inline-flex items-center justify-center min-w-[1.5rem] px-1.5 py-0.5 rounded-full text-xs font-semibold bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-400">
                        {c.queued.length}
                      </span>
                    </td>
                  </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </>
      )}

      {selected && (
        <QueuedJourneyChainModal
          chain={selected}
          onClose={() => setSelected(null)}
          onOpenRecord={onOpenRecord ? (id) => { setSelected(null); onOpenRecord(id); } : undefined}
        />
      )}
    </div>
  );
}
