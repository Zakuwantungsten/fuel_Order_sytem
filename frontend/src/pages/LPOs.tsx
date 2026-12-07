import React, { useState, useEffect, useMemo, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import usePersistedState from '../hooks/usePersistedState';
import { useSearchParams } from 'react-router-dom';
import { Plus, Download, FileSpreadsheet, List, Grid, BarChart3, Copy, MessageSquare, Image, ChevronDown, FileDown, Wallet, Check, Loader2, Truck, Scale, Search } from 'lucide-react';
import { useRealtimeSync, isOwnDataChange } from '../hooks/useRealtimeSync';
import { useNewRecordsPill } from '../hooks/useNewRecordsPill';
import { NewRecordsPill } from '../components/NewRecordsPill';
import { countRelevantNewRecords } from '../utils/realtimeRelevance';
import type { LPOEntry, LPOSummary as LPOSummaryType } from '../types';
import { lpoDocumentsAPI, lpoWorkbookAPI, lposAPI, tangaLPOAPI, darLPOAPI } from '../services/api';
import { useJourneyConfig } from '../hooks/useJourneyConfig';
import { isYardStation, isDarYardStation, YARD_STATION } from '../utils/yardStations';
import LPODetailForm from '../components/LPODetailForm';
import LPOWorkbook from '../components/LPOWorkbook';
import TangaLPOWorkbook from '../components/TangaLPOWorkbook';
import DarLPOWorkbook from '../components/DarLPOWorkbook';
import LPOSummaryComponent from '../components/LPOSummary';
import DriverAccountWorkbook from '../components/DriverAccountWorkbook';
import ReferWorkbook from '../components/ReferWorkbook';
import ReconciliationTab from '../components/ReconciliationTab';
import { PermissionGuard } from '../components/ProtectedRoute';
import { RESOURCES, ACTIONS } from '../utils/permissions';
import { copyLPOImageToClipboard, downloadLPOImage, preloadLPOImageGenerator, isLPOMultiPage } from '../utils/lpoImageGenerator';
import { copyLPOForWhatsApp, copyLPOTextToClipboard } from '../utils/lpoTextGenerator';
import { toast } from 'react-toastify';
import { useAuth } from '../contexts/AuthContext';
import Pagination from '../components/Pagination';
import UnifiedTabLoader from '../components/SuperAdmin/common/UnifiedTabLoader';
import QueryErrorState from '../components/QueryErrorState';
import { replaceUrlPreservingState } from '../utils/historyState';
import {
  lpoKeys,
  useLPOList,
  useLPOWorkbooks,
  useLPOAvailableYears,
  useLPOAvailableFilters,
} from '../hooks/useLPOs';

// Month names for display
const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'
];


const LPOs = () => {
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const [searchTerm, setSearchTerm] = usePersistedState('lpo:searchTerm', '');
  // selectedYear — priority: URL params (deep-links) > localStorage > current year
  const [selectedYear, setSelectedYear] = useState<number>(() => {
    const url = new URL(window.location.href);
    const yearParam = url.searchParams.get('year');

    if (yearParam) {
      const year = parseInt(yearParam);
      if (!isNaN(year)) return year;
    }

    try {
      const stored = localStorage.getItem('fuel-order:lpo:selectedYear');
      if (stored) return JSON.parse(stored) as number;
    } catch { /* ignore */ }

    return new Date().getFullYear();
  });

  // Keep selectedYear persisted whenever it changes
  useEffect(() => {
    try {
      localStorage.setItem('fuel-order:lpo:selectedYear', JSON.stringify(selectedYear));
    } catch { /* ignore */ }
  }, [selectedYear]);

  // Warm html2canvas chunk so Copy as Image is faster on first use
  useEffect(() => {
    preloadLPOImageGenerator();
  }, []);
  const [isDetailFormOpen, setIsDetailFormOpen] = useState(() => {
    const url = new URL(window.location.href);
    if (url.searchParams.get('action') === 'create-lpo') {
      url.searchParams.delete('action');
      replaceUrlPreservingState(url.toString());
      return true;
    }
    return false;
  });
  const { data: journeyConfig } = useJourneyConfig();
  const autoDownloadLPOPdf = journeyConfig?.autoDownloadLPOPdf ?? true;
  const [selectedStations, setSelectedStations] = usePersistedState<string[]>(
    'lpo:selectedStations',
    () => {
      try {
        const stored = localStorage.getItem('fuel-order:lpo:stationFilter');
        const legacyStation = stored ? JSON.parse(stored) : '';
        return typeof legacyStation === 'string' && legacyStation.trim()
          ? [legacyStation.trim().toUpperCase()]
          : [];
      } catch {
        return [];
      }
    }
  );
  const [statusFilter, setStatusFilter] = usePersistedState('lpo:statusFilter', 'all');
  const [dateFilter, setDateFilter] = usePersistedState('lpo:dateFilter', '');
  // Period filter — {year, month} pairs, same as DO management
  const [selectedPeriods, setSelectedPeriods] = usePersistedState<Array<{year: number; month: number}>>(
    'lpo:selectedPeriods',
    [{ year: new Date().getFullYear(), month: new Date().getMonth() + 1 }]
  );

  const [showMonthDropdown, setShowMonthDropdown] = useState(false);
  const [_searchParams] = useSearchParams();
  const VIEW_MODES = ['list', 'workbook', 'summary', 'reconciliation', 'driver_account', 'refer', 'yard'] as const;
  type ViewMode = typeof VIEW_MODES[number];
  const [viewMode, setViewMode] = usePersistedState<ViewMode>('lpo:viewMode', 'list');
  const [selectedWorkbookId, setSelectedWorkbookId] = usePersistedState<string | number | null>('lpo:selectedWorkbookId', null);
  // Yard (Tanga/Dar) row-click navigation target — opens the same
  // Tanga/DarLPOWorkbook + sheet view used on the dedicated yard pages.
  const [yardViewInfo, setYardViewInfo] = usePersistedState<{
    yard: 'tanga' | 'dar'; lpoId: string; year: number; month: number; initialTruckNo?: string;
  } | null>('lpo:yardViewInfo', null);
  const [summaryFilters, setSummaryFilters] = usePersistedState('lpo:summaryFilters', {
    stations: [] as string[],
    dateFrom: '',
    dateTo: ''
  });
  const [openDropdowns, setOpenDropdowns] = useState<{[key: string | number]: boolean}>({});
  const [dropdownPosition, setDropdownPosition] = useState<{top?: number, bottom?: number, left: number}>({top: 0, left: 0});
  const [exportingYear, setExportingYear] = useState<number | null>(null);
  const [selectedLpoNo, setSelectedLpoNo] = usePersistedState<string | null>('lpo:selectedLpoNo', null);
  const [selectedTruckNo, setSelectedTruckNo] = useState<string | null>(null);
  const [downloadingPdf, setDownloadingPdf] = useState<string | number | null>(null);
  const [downloadingImage, setDownloadingImage] = useState<string | number | null>(null);
  const [copyingImage, setCopyingImage] = useState<string | number | null>(null);
  
  // Pagination state
  const [currentPage, setCurrentPage] = useState(1);
  const [itemsPerPage, setItemsPerPage] = usePersistedState('lpo:itemsPerPage', 25);

  // Filter dropdown states
  const [showWorkbookYearDropdown, setShowWorkbookYearDropdown] = useState(false);
  const [showStationDropdown, setShowStationDropdown] = useState(false);
  const [showStatusDropdown, setShowStatusDropdown] = useState(false);

  // Refs for click-outside detection
  const workbookYearDropdownRef = useRef<HTMLDivElement>(null);
  const stationDropdownRef = useRef<HTMLDivElement>(null);
  const monthDropdownRef = useRef<HTMLDivElement>(null);
  const statusDropdownRef = useRef<HTMLDivElement>(null);
  const dateInputRef = useRef<HTMLInputElement>(null);
  
  // Ref to track if we've processed a highlight
  const highlightProcessedRef = useRef<string | null>(null);
  const [pendingHighlight, setPendingHighlight] = useState<string | null>(null);
  const [pendingHighlightTruck, setPendingHighlightTruck] = useState<string | null>(null);

  // --- React Query hooks (server-side pagination + caching) ---
  // When an exact day is selected, send only dateFrom/dateTo — do not also AND
  // month periods (a stale period outside that day used to return zero rows).
  const lpoQuery = useLPOList({
    page: currentPage,
    limit: itemsPerPage,
    search: searchTerm || undefined,
    stations: selectedStations,
    periods: dateFilter ? undefined : selectedPeriods,
    dateFrom: dateFilter || undefined,
    dateTo: dateFilter || undefined,
    sort: 'lpo_desc',
    order: 'desc',
    status: statusFilter !== 'all' ? statusFilter : undefined,
  });
  const lpoEntries: LPOEntry[] = lpoQuery.data?.lpos ?? [];

  // Unified server-paginated list (regular, REF, NIL, DA — all entry types).
  // Client-side station guard only covers stale placeholder data during refetch.
  const orders = useMemo(() => {
    if (!selectedStations.length) return lpoEntries;
    const selected = new Set(selectedStations.map((station) => station.trim().toUpperCase()));
    return lpoEntries.filter(
      (e) => selected.has((e.dieselAt || '').trim().toUpperCase())
    );
  }, [lpoEntries, selectedStations]);

  const totalItems = lpoQuery.data?.pagination?.total ?? 0;
  const totalPages = lpoQuery.data?.pagination?.totalPages ?? 1;
  const loading = lpoQuery.isLoading;
  const isFetching = lpoQuery.isFetching;
  const isError = lpoQuery.isError;

  const { data: workbooks = [] } = useLPOWorkbooks();
  const { data: hookYears = [] } = useLPOAvailableYears();
  const { data: filtersData } = useLPOAvailableFilters({ periods: selectedPeriods });

  const availablePeriods = useMemo(() => {
    return (filtersData?.periods ?? []).sort((a: {year: number; month: number}, b: {year: number; month: number}) =>
      b.year !== a.year ? b.year - a.year : b.month - a.month
    );
  }, [filtersData]);

  // Yard stations are virtual (LPOSummary.station), so always offer them as
  // filter chips even before the server has returned any distinct values.
  const availableStations: string[] = useMemo(() => {
    const base = filtersData?.stations ?? [];
    const withYards = new Set([...base, YARD_STATION.TANGA, YARD_STATION.DAR]);
    return Array.from(withYards);
  }, [filtersData]);

  const availableYears = useMemo(() => {
    const yearsFromPeriods = availablePeriods.map((p: {year: number}) => p.year);
    return [...new Set([...hookYears, ...yearsFromPeriods])].sort((a, b) => b - a);
  }, [hookYears, availablePeriods]);

  // Click-outside detection for filter dropdowns
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (workbookYearDropdownRef.current && !workbookYearDropdownRef.current.contains(event.target as Node)) {
        setShowWorkbookYearDropdown(false);
      }
      if (stationDropdownRef.current && !stationDropdownRef.current.contains(event.target as Node)) {
        setShowStationDropdown(false);
      }
      if (monthDropdownRef.current && !monthDropdownRef.current.contains(event.target as Node)) {
        setShowMonthDropdown(false);
      }
      if (statusDropdownRef.current && !statusDropdownRef.current.contains(event.target as Node)) {
        setShowStatusDropdown(false);
      }
    };

    const handleScroll = (event: Event) => {
      const target = event.target as Node;
      if (
        monthDropdownRef.current?.contains(target) ||
        workbookYearDropdownRef.current?.contains(target) ||
        stationDropdownRef.current?.contains(target) ||
        statusDropdownRef.current?.contains(target)
      ) return;
      setShowMonthDropdown(false);
      setShowWorkbookYearDropdown(false);
      setShowStationDropdown(false);
      setShowStatusDropdown(false);
    };

    const scrollEl = document.getElementById('main-scroll-container');
    document.addEventListener('mousedown', handleClickOutside);
    window.addEventListener('scroll', handleScroll, true);
    scrollEl?.addEventListener('scroll', handleScroll);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      window.removeEventListener('scroll', handleScroll, true);
      scrollEl?.removeEventListener('scroll', handleScroll);
    };
  }, []);

  // Handle highlight from URL parameter
  useEffect(() => {
    const handleUrlChange = () => {
      const url = new URL(window.location.href);
      const actionParam = url.searchParams.get('action');
      const highlightId = url.searchParams.get('highlight');
      const truckParam = url.searchParams.get('truck');
      const yearParam = url.searchParams.get('year');
      const monthParam = url.searchParams.get('month');
      
      if (actionParam === 'create-lpo') {
        console.log('Quick Action: Opening LPO creation form');
        setIsDetailFormOpen(true);
        // Clear the action param
        url.searchParams.delete('action');
        replaceUrlPreservingState(url.toString());
      } else if (highlightId && highlightId !== highlightProcessedRef.current) {
        highlightProcessedRef.current = highlightId;
        console.log('%c=== LPO URL HANDLER ===', 'background: #f59e0b; color: white; padding: 4px;');
        console.log('Highlight ID:', highlightId);
        console.log('Year Param:', yearParam);
        console.log('Month Param:', monthParam);
        console.log('Current selectedYear:', selectedYear);
        console.log('Current selectedPeriods:', selectedPeriods);

        // Reset to list view so the highlighted record is visible
        setViewMode('list');

        // Clear any persisted content filters that could hide the target LPO.
        // The deep-link only carries year/month, so a leftover search term,
        // station, status, or date filter would otherwise exclude the LPO from
        // the query and the highlight would silently fail.
        setSearchTerm('');
        setSelectedStations([]);
        setStatusFilter('all');
        setDateFilter('');
        setCurrentPage(1);

        // Set year if provided (used for workbook display)
        let urlFilterYear = new Date().getFullYear();
        if (yearParam) {
          const year = parseInt(yearParam);
          if (!isNaN(year)) {
            setSelectedYear(year);
            urlFilterYear = year;
          }
        }
        
        // Set period filter if month provided
        if (monthParam) {
          const month = parseInt(monthParam);
          if (!isNaN(month) && month >= 1 && month <= 12) {
            setSelectedPeriods([{ year: urlFilterYear, month }]);
          }
        }
        
        // Trigger highlight after a brief delay to let filters apply
        console.log('Will trigger highlight in 200ms');
        setTimeout(() => {
          console.log('Triggering highlight now');
          setPendingHighlightTruck(truckParam);
          setPendingHighlight(highlightId);
        }, 200);
      }
    };
    
    window.addEventListener('urlchange', handleUrlChange);
    handleUrlChange(); // Check on mount
    
    return () => window.removeEventListener('urlchange', handleUrlChange);
  }, []); // Remove selectedYear dependency to avoid re-triggering

  // Separate effect to handle highlight after a highlight is requested.
  // The list is server-side paginated, so the LPO may live on a page other than
  // the current one. Fetch ALL LPOs for the selected period, find the record's
  // position, jump to its page, then scroll/highlight it.
  useEffect(() => {
    if (!pendingHighlight) return;
    let cancelled = false;

    const locateAndHighlight = async () => {
      try {
        const response = await lposAPI.getAll({
          limit: 10000,
          sort: 'lpo_desc',
          order: 'desc',
          periods: selectedPeriods
            .map(({ year, month }) => `${year}-${String(month).padStart(2, '0')}`)
            .join(','),
        });
        if (cancelled) return;

        const allLpos = response.data || [];
        const recordIndex = allLpos.findIndex((l: any) =>
          l.lpoNo === pendingHighlight &&
          (!pendingHighlightTruck || l.truckNo === pendingHighlightTruck)
        );
        if (recordIndex < 0) {
          console.log('LPO not found for highlight:', pendingHighlight, pendingHighlightTruck);
          clearLPOHighlight();
          return;
        }

        const targetPage = Math.floor(recordIndex / itemsPerPage) + 1;
        if (targetPage !== currentPage) {
          setCurrentPage(targetPage);
        }
        // scrollToAndHighlightLPO polls for the row, so it tolerates the
        // page-change refetch finishing whenever it does — no fixed guess needed.
        scrollToAndHighlightLPO(pendingHighlight, 0, pendingHighlightTruck ?? undefined);
      } catch (error) {
        console.error('❌ Error finding LPO position:', error);
        if (!cancelled) clearLPOHighlight();
      }
    };

    locateAndHighlight();
    return () => { cancelled = true; };
    // Only re-run when a new highlight is requested; currentPage/itemsPerPage are
    // read as the latest values inside the async closure.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingHighlight]);
  
  // Helper function to scroll and highlight.
  // The target row may not be in the DOM yet when a page/period change triggers
  // a fresh server fetch (common for older records that need an extra refetch).
  // Instead of guessing a single delay, poll for the element to appear and only
  // give up after a max number of attempts.
  const scrollToAndHighlightLPO = (lpoNo: string, attempt = 0, truckNo?: string) => {
    const MAX_ATTEMPTS = 20; // ~3s total at 150ms intervals
    const RETRY_DELAY = 150;

    // Find all elements with this LPO number
    const allByLpo = Array.from(document.querySelectorAll(`[data-lpo-number="${lpoNo}"]`));

    // Narrow to the specific truck row when truckNo is known (multiple trucks share one lpoNo)
    const allElements = truckNo
      ? allByLpo.filter(el => el.getAttribute('data-truck-no') === truckNo)
      : allByLpo;

    // Find visible element (mobile or desktop depending on screen size)
    const visibleElements = Array.from(allElements).filter(el => {
      return (el as HTMLElement).offsetParent !== null; // offsetParent is null for hidden elements
    });

    // Prefer visible element, fall back to first element
    let element = visibleElements[0] as HTMLElement;
    if (!element && allElements.length > 0) {
      element = allElements[0] as HTMLElement;
    }

    // Row not rendered yet (still fetching/paginating) — retry until it appears
    if (!element) {
      if (attempt < MAX_ATTEMPTS) {
        setTimeout(() => scrollToAndHighlightLPO(lpoNo, attempt + 1, truckNo), RETRY_DELAY);
        return;
      }
      console.error('❌ LPO Element not found after retries:', lpoNo);
      clearLPOHighlight();
      return;
    }

    {
      element.scrollIntoView({ behavior: 'smooth', block: 'center' });
      
      // Store original styles
      const originalStyles = {
        boxShadow: element.style.boxShadow,
        border: element.style.border,
        backgroundColor: element.style.backgroundColor,
        transform: element.style.transform,
        transition: element.style.transition
      };
      
      // Apply subtle highlight with faint purple
      element.style.transition = 'all 0.3s ease-in-out';
      element.style.boxShadow = '0 0 0 3px rgba(168, 85, 247, 0.3), 0 0 15px rgba(168, 85, 247, 0.2)';
      element.style.border = '2px solid rgba(168, 85, 247, 0.4)';
      element.style.backgroundColor = 'rgba(168, 85, 247, 0.08)';
      element.style.transform = 'scale(1.01)';
      element.style.zIndex = '1000';
      
      console.log('✅ Applied LPO highlight');
      
      setTimeout(() => {
        element.style.boxShadow = originalStyles.boxShadow;
        element.style.border = originalStyles.border;
        element.style.backgroundColor = originalStyles.backgroundColor;
        element.style.transform = originalStyles.transform;
        element.style.transition = originalStyles.transition;
        element.style.zIndex = '';
        console.log('❌ Removed LPO highlight');
        clearLPOHighlight();
      }, 3000);
    }
  };
  
  // Helper to clear highlight
  const clearLPOHighlight = () => {
    highlightProcessedRef.current = null;
    setPendingHighlight(null);
    setPendingHighlightTruck(null);
    const url = new URL(window.location.href);
    url.searchParams.delete('highlight');
    url.searchParams.delete('truck');
    url.searchParams.delete('year');
    url.searchParams.delete('month');
    replaceUrlPreservingState(url.toString());
  };

  // React Query handles filtering server-side; reset page on filter changes
  useEffect(() => {
    setCurrentPage(1);
  }, [searchTerm, selectedStations, dateFilter, selectedPeriods]);

  // Close dropdowns when clicking outside
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (!(event.target as Element).closest('.relative')) {
        closeAllDropdowns();
      }
      // Close month dropdown if clicking outside
      if (!(event.target as Element).closest('.month-dropdown-container')) {
        setShowMonthDropdown(false);
      }
    };

    document.addEventListener('mousedown', handleClickOutside);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
    };
  }, []);

  // New-records pill for created LPOs relevant to the current list view.
  const lpoPillResetKey = `${searchTerm}|${selectedStations.join(',')}|${statusFilter}|${JSON.stringify(selectedPeriods)}|${currentPage}|${itemsPerPage}`;
  const { pendingCount: pendingNewLPOs, addPending: addPendingLPOs, clearPending: clearPendingLPOs } = useNewRecordsPill(lpoPillResetKey);

  const loadNewLPOs = () => {
    clearPendingLPOs();
    lpoQuery.refetch();
  };

  // Realtime sync. Remote LPO updates carry the full payload, so the hook patches
  // the affected row in place. Creates are deferred (no auto-refetch): filter
  // options + workbook rollups still refresh, and if a new LPO would land in the
  // current filtered + paginated view we bump the pill instead of reloading.
  useRealtimeSync(['lpo_summaries'], (event) => {
    if (event?.action !== 'create' && event?.action !== 'delete') return;
    queryClient.invalidateQueries({ queryKey: lpoKeys.availableFilters() });
    queryClient.invalidateQueries({ queryKey: lpoKeys.workbooks() });
    if (event?.action !== 'create') return;
    // Creator already refreshed on mutation success — don't offer "click to load".
    if (isOwnDataChange(event, user?.id, user?.username)) return;
    const selectedPeriodKeys = new Set(
      selectedPeriods.map(({ year, month }) => `${year}-${String(month).padStart(2, '0')}`)
    );
    const selectedStationSet = new Set(
      selectedStations.map((station) => station.trim().toUpperCase())
    );
    const relevant = countRelevantNewRecords(
      event,
      { visibleRows: lpoEntries, sortField: 'lpoSortNum', sortOrder: 'desc', page: currentPage, totalPages },
      {
        dateField: 'lpoSortNum',
        matchesFilters: (rec) => {
          if (statusFilter === 'cancelled') return false; // new LPOs are active
          if (selectedStationSet.size > 0 && !selectedStationSet.has(String(rec?.station ?? '').trim().toUpperCase())) return false;
          // Exact day filter wins (same as the list query — periods are ignored).
          if (dateFilter) {
            return String(rec?.date ?? '').slice(0, 10) === dateFilter;
          }
          if (rec?.date && !selectedPeriodKeys.has(String(rec.date).slice(0, 7))) return false;
          return true;
        },
        matchesBulk: () => statusFilter !== 'cancelled',
      },
    );
    addPendingLPOs(relevant);
  }, { id: 'rt-lpo-summaries', deferCreates: true });

  const handleExportWorkbook = async (year: number) => {
    try {
      setExportingYear(year);
      await lpoWorkbookAPI.exportWorkbook(year);
      toast.success(`Workbook LPOS_${year}.xlsx downloaded successfully!`);
    } catch (error: any) {
      console.error('Error exporting workbook:', error);
      if (error.response?.status === 404) {
        toast.warn(`No LPO documents found for year ${year}`);
      } else {
        toast.error('Failed to export workbook. Please try again.');
      }
    } finally {
      setExportingYear(null);
    }
  };

  // Convert LPO entry to LPOSummary format for image generation.
  // Prefer the full sheet document so all trucks are included, not just the current page.
  const resolveLpoSummaryForExport = async (lpo: LPOEntry): Promise<LPOSummaryType> => {
    try {
      const doc = await lpoDocumentsAPI.getByLpoNo(lpo.lpoNo);
      if (doc?.entries?.length) {
        return doc as LPOSummaryType;
      }
    } catch {
      // Legacy driver-account rows may not have a workbook sheet.
    }

    const sameLpoEntries = orders.filter((entry) => entry.lpoNo === lpo.lpoNo);
    const sourceEntries = sameLpoEntries.length > 0 ? sameLpoEntries : [lpo];

    const entries = sourceEntries.map((entry) => ({
      doNo: entry.doSdo || 'NIL',
      truckNo: entry.truckNo,
      liters: entry.ltrs,
      rate: entry.pricePerLtr,
      amount: entry.ltrs * entry.pricePerLtr,
      dest: entry.destinations || 'NIL',
    }));

    const total = entries.reduce((sum, entry) => sum + entry.amount, 0);

    return {
      lpoNo: lpo.lpoNo,
      date: lpo.date,
      station: lpo.dieselAt,
      orderOf: 'TAHMEED',
      entries,
      total,
    };
  };

  // Handle copy LPO image to clipboard
  const handleCopyImageToClipboard = async (lpo: LPOEntry) => {
    closeAllDropdowns();
    const lpoKey = lpo.id || lpo.lpoNo;
    setCopyingImage(lpoKey);
    const toastId = toast.loading(`Copying image — LPO ${lpo.lpoNo}...`, {
      style: { background: '#0284c7', color: '#fff' },
    });
    try {
      const lpoSummary = await resolveLpoSummaryForExport(lpo);
      if (isLPOMultiPage(lpoSummary.entries?.length ?? 0)) {
        toast.update(toastId, {
          render: `LPO ${lpo.lpoNo} has multiple pages. Please download as PDF instead.`,
          type: 'warning',
          isLoading: false,
          autoClose: 5000,
          style: undefined,
        });
        return;
      }
      await copyLPOImageToClipboard(lpoSummary, user?.username);
      toast.update(toastId, {
        render: 'LPO image copied to clipboard. You can now paste it anywhere.',
        type: 'success',
        isLoading: false,
        autoClose: 4000,
        style: undefined,
      });
    } catch (error: any) {
      console.error('Error copying image to clipboard:', error);
      toast.update(toastId, {
        render: error?.message || 'Failed to copy LPO image. Your browser may not support this feature.',
        type: 'error',
        isLoading: false,
        autoClose: 6000,
        style: undefined,
      });
    } finally {
      setCopyingImage(null);
    }
  };

  // Handle download LPO as PDF
  const handleDownloadPDF = async (lpo: LPOEntry) => {
    closeAllDropdowns();
    const lpoKey = lpo.id || lpo.lpoNo;
    setDownloadingPdf(lpoKey);
    const toastId = toast.loading(`Preparing PDF — LPO ${lpo.lpoNo}...`, {
      style: { background: '#0284c7', color: '#fff' },
    });
    try {
      await lpoDocumentsAPI.downloadPDF((lpo.lpoId || lpo.id)!);
      toast.update(toastId, {
        render: `PDF downloaded: LPO ${lpo.lpoNo}`,
        type: 'success',
        isLoading: false,
        autoClose: 4000,
        style: undefined,
      });
    } catch (error: any) {
      console.error('Error downloading PDF:', error);
      toast.update(toastId, {
        render: `PDF download failed: ${error?.message || 'Unknown error'}`,
        type: 'error',
        isLoading: false,
        autoClose: 6000,
        style: undefined,
      });
    } finally {
      setDownloadingPdf(null);
    }
  };

  // Handle download LPO as Image
  const handleDownloadImage = async (lpo: LPOEntry) => {
    closeAllDropdowns();
    const lpoKey = lpo.id || lpo.lpoNo;
    setDownloadingImage(lpoKey);
    const toastId = toast.loading(`Preparing image — LPO ${lpo.lpoNo}...`, {
      style: { background: '#0284c7', color: '#fff' },
    });
    try {
      const lpoSummary = await resolveLpoSummaryForExport(lpo);
      if (isLPOMultiPage(lpoSummary.entries?.length ?? 0)) {
        toast.update(toastId, {
          render: `LPO ${lpo.lpoNo} has multiple pages. Please download as PDF instead.`,
          type: 'warning',
          isLoading: false,
          autoClose: 5000,
          style: undefined,
        });
        return;
      }
      await downloadLPOImage(lpoSummary, undefined, user?.username);
      toast.update(toastId, {
        render: `Image downloaded: LPO ${lpo.lpoNo}`,
        type: 'success',
        isLoading: false,
        autoClose: 4000,
        style: undefined,
      });
    } catch (error: any) {
      console.error('Error downloading image:', error);
      toast.update(toastId, {
        render: error?.message || `Image download failed: ${error?.message || 'Unknown error'}`,
        type: 'error',
        isLoading: false,
        autoClose: 6000,
        style: undefined,
      });
    } finally {
      setDownloadingImage(null);
    }
  };

  // Handle copy LPO text for WhatsApp
  const handleCopyWhatsAppText = async (lpo: LPOEntry) => {
    closeAllDropdowns();
    try {
      const lpoSummary = await resolveLpoSummaryForExport(lpo);
      const success = await copyLPOForWhatsApp(lpoSummary);
      
      if (success) {
        toast.success('LPO text for WhatsApp copied to clipboard. You can now paste it in WhatsApp.');
      } else {
        toast.error('Failed to copy LPO text to clipboard. Please try again.');
      }
    } catch (error) {
      console.error('Error copying WhatsApp text to clipboard:', error);
      toast.error('Failed to copy LPO text to clipboard.');
    }
  };

  // Handle copy LPO as CSV text
  const handleCopyCsvText = async (lpo: LPOEntry) => {
    closeAllDropdowns();
    try {
      const lpoSummary = await resolveLpoSummaryForExport(lpo);
      const success = await copyLPOTextToClipboard(lpoSummary);
      
      if (success) {
        toast.success('LPO CSV text copied to clipboard successfully!');
      } else {
        toast.error('Failed to copy LPO CSV text to clipboard. Please try again.');
      }
    } catch (error) {
      console.error('Error copying CSV text to clipboard:', error);
      toast.error('Failed to copy LPO CSV text to clipboard.');
    }
  };

  // Toggle dropdown menu with position calculation
  const toggleDropdown = (lpoId: string | number, event?: React.MouseEvent<HTMLButtonElement>) => {
    if (event) {
      const button = event.currentTarget;
      const rect = button.getBoundingClientRect();
      const DROPDOWN_HEIGHT = 300;
      const DROPDOWN_WIDTH = 224;
      const spaceBelow = window.innerHeight - rect.bottom;
      const left = Math.max(10, Math.min(rect.right - DROPDOWN_WIDTH, window.innerWidth - DROPDOWN_WIDTH - 10));
      if (spaceBelow >= DROPDOWN_HEIGHT) {
        // enough room below — open downward
        setDropdownPosition({ top: rect.bottom + 4, bottom: undefined, left });
      } else {
        // not enough room — open upward by anchoring bottom to button top
        setDropdownPosition({ top: undefined, bottom: window.innerHeight - rect.top + 4, left });
      }
    }
    setOpenDropdowns(prev => ({
      ...prev,
      [lpoId]: !prev[lpoId]
    }));
  };

  // Close all dropdowns when clicking outside or scrolling
  const closeAllDropdowns = () => {
    setOpenDropdowns({});
  };

  // Close dropdowns on scroll so they don't float away from their buttons
  useEffect(() => {
    const handleScroll = () => setOpenDropdowns({});
    window.addEventListener('scroll', handleScroll, true);
    return () => window.removeEventListener('scroll', handleScroll, true);
  }, []);

  // Toggle a year+month period on/off (at least one must remain selected)
  const togglePeriod = (year: number, month: number) => {
    setSelectedPeriods(prev => {
      const exists = prev.some(p => p.year === year && p.month === month);
      if (exists) {
        if (prev.length === 1) return prev; // keep at least one selected
        return prev.filter(p => !(p.year === year && p.month === month));
      }
      return [...prev, { year, month }].sort((a, b) =>
        b.year !== a.year ? b.year - a.year : b.month - a.month
      );
    });
  };

  // Display text for the period picker button
  const getPeriodsDisplayText = (): string => {
    if (selectedPeriods.length === 0) return 'Select Period';
    if (selectedPeriods.length === 1) {
      const p = selectedPeriods[0];
      return `${MONTH_NAMES[p.month - 1]} ${p.year}`;
    }
    if (selectedPeriods.length === availablePeriods.length && availablePeriods.length > 0) return 'All Periods';
    return `${selectedPeriods.length} periods`;
  };

  // Serial numbers come from the server (sorted by LPO number, highest first).
  const lposWithMonthlySerialNumbers = useMemo(() => {
    const pageOffset = (currentPage - 1) * itemsPerPage;
    return orders.map((lpo, index) => ({
      ...lpo,
      sn: lpo.sn ?? pageOffset + index + 1,
    }));
  }, [orders, currentPage, itemsPerPage]);

  const paginatedLpos = lposWithMonthlySerialNumbers;

  const handlePageChange = (page: number) => {
    setCurrentPage(page);
  };

  const handleItemsPerPageChange = (newItemsPerPage: number) => {
    setItemsPerPage(newItemsPerPage);
    setCurrentPage(1);
  };

  const handleCreateDetailed = () => {
    setIsDetailFormOpen(true);
  };



  const handleDetailSubmit = async (data: Partial<LPOSummaryType>) => {
    try {
      // Create the LPO document - workbook is auto-created based on year
      // The backend's syncLPOEntriesToList will automatically create the LPOEntry records
      // for the list view, so we don't need to create them separately here
      const createdLpo = await lpoDocumentsAPI.create(data);
      
      // Close form only after create (+ atomic yard link when applicable) succeeds.
      setIsDetailFormOpen(false);

      // Reset month filter to current month so the newly created LPO is visible,
      // but only if the current month isn't already selected (avoids a new query key
      // and an unnecessary full loading state).
      const now = new Date();
      const currentPeriod = { year: now.getFullYear(), month: now.getMonth() + 1 };
      const alreadyOnCurrentMonth = selectedPeriods.some(
        p => p.year === currentPeriod.year && p.month === currentPeriod.month
      );
      if (!alreadyOnCurrentMonth) {
        setSelectedPeriods([currentPeriod]);
      }

      queryClient.invalidateQueries({ queryKey: lpoKeys.lists() });
      queryClient.invalidateQueries({ queryKey: lpoKeys.workbooks() });
      queryClient.invalidateQueries({ queryKey: lpoKeys.availableFilters() });
      queryClient.invalidateQueries({ queryKey: lpoKeys.availableYears() });
      queryClient.invalidateQueries({ queryKey: lpoKeys.referEntries() });
      clearPendingLPOs(); // creator already sees the fresh list — no pill needed

      // Auto-download PDF for the created LPO (only if enabled in config)
      if (autoDownloadLPOPdf) {
        const pdfToastId = toast.loading(`Preparing PDF — LPO ${createdLpo.lpoNo}...`, {
          style: { background: '#0284c7', color: '#fff' },
        });
        try {
          await lpoDocumentsAPI.downloadPDF(createdLpo.id!);
          toast.update(pdfToastId, {
            render: `LPO ${createdLpo.lpoNo} created — PDF downloaded`,
            type: 'success',
            isLoading: false,
            autoClose: 4000,
            style: undefined,
          });
        } catch (pdfErr: any) {
          console.error('Error downloading PDF:', pdfErr);
          toast.update(pdfToastId, {
            render: `LPO ${createdLpo.lpoNo} created, but PDF download failed`,
            type: 'warning',
            isLoading: false,
            autoClose: 6000,
            style: undefined,
          });
        }
      } else {
        toast.success(`LPO ${createdLpo.lpoNo} created`);
      }
      return createdLpo;
    } catch (error: any) {
      console.error('Error saving LPO document:', error);
      console.error('Error response:', error.response?.data);
      
      let errorMessage = 'Unknown error';
      if (error.response?.data) {
        const data = error.response.data;
        if (data.errors && Array.isArray(data.errors)) {
          // Express-validator format
          errorMessage = data.errors
            .map((e: any) => `${e.field || e.param || ''}: ${e.message || e.msg}`)
            .filter((m: string) => m.trim())
            .join('\n');
        } else if (data.message) {
          errorMessage = data.message;
        }
      } else if (error.message) {
        errorMessage = error.message;
      }
      
      toast.error(`Error creating LPO document: ${errorMessage}`);
      throw error;
    }
  };

  const handleOpenWorkbook = (year: number) => {
    setSelectedYear(year);
    setSelectedWorkbookId(year);
    setViewMode('workbook');
  };

  // Handle row click to open LPO sheet
  const handleRowClick = async (lpo: LPOEntry) => {
    // Tanga/Dar Yard LPOs are stored on LPOSummary but presented via the
    // dedicated Tanga/Dar workbook + sheet view (same one used from the
    // Tanga/Dar Yard LPO pages) — never the generic LPOSheetView.
    if (isYardStation(lpo.dieselAt)) {
      try {
        const isDar = isDarYardStation(lpo.dieselAt);
        const api = isDar ? darLPOAPI : tangaLPOAPI;
        const doc = await api.getByLPONo(lpo.lpoNo);
        const lpoId = String(doc?._id ?? doc?.id ?? '');
        const year = doc?.year || new Date().getFullYear();
        const month = doc?.date ? (new Date(doc.date).getMonth() + 1) : (new Date().getMonth() + 1);
        setYardViewInfo({ yard: isDar ? 'dar' : 'tanga', lpoId, year, month, initialTruckNo: lpo.truckNo || undefined });
        setViewMode('yard');
      } catch (error) {
        console.error('Error fetching yard LPO details:', error);
        toast.error('Failed to open yard LPO');
      }
      return;
    }
    try {
      // Fetch the LPO document to get its year (works for both regular and driver account LPOs
      // since driver account creation also creates an LPOSummary document)
      const lpoDoc = await lpoDocumentsAPI.getByLpoNo(lpo.lpoNo);
      const year = lpoDoc.year || new Date().getFullYear();

      setSelectedLpoNo(lpo.lpoNo);
      setSelectedTruckNo(lpo.truckNo || null);
      setSelectedYear(year);
      setSelectedWorkbookId(year);
      setViewMode('workbook');
    } catch (error) {
      console.error('Error fetching LPO details:', error);
      // Fallback to current year if fetch fails
      const year = new Date().getFullYear();
      setSelectedLpoNo(lpo.lpoNo);
      setSelectedTruckNo(lpo.truckNo || null);
      setSelectedYear(year);
      setSelectedWorkbookId(year);
      setViewMode('workbook');
    }
  };

  const handleCloseWorkbook = () => {
    setSelectedWorkbookId(null);
    setSelectedLpoNo(null);
    setSelectedTruckNo(null);
    setViewMode('list');
    queryClient.invalidateQueries({ queryKey: lpoKeys.lists() });
    queryClient.invalidateQueries({ queryKey: lpoKeys.workbooks() });
  };

  // Navigate to workbook sheet view from driver account tab
  const handleNavigateToSheet = (lpoNo: string, year: number) => {
    setSelectedLpoNo(lpoNo);
    setSelectedYear(year);
    setSelectedWorkbookId(year);
    setViewMode('workbook');
  };

  const handleExport = async () => {
    // xlsx-js-style is loaded on demand — it's ~870 KB and only needed here
    const XLSX = (await import('xlsx-js-style')).default;
    // Create worksheet data with headers
    const headers = ['S/No', 'Date', 'LPO No.', 'Station', 'DO/SDO', 'Truck No.', 'Ltrs', 'Price/Ltr', 'Dest.', 'Amount'];
    
    // Use lposWithMonthlySerialNumbers instead of filteredLpos to get correct serial numbers
    const data = lposWithMonthlySerialNumbers.map((lpo) => [
      lpo.sn,
      lpo.date,
      lpo.lpoNo,
      lpo.dieselAt,
      lpo.doSdo,
      lpo.truckNo,
      lpo.ltrs,
      lpo.pricePerLtr,
      lpo.destinations,
      lpo.ltrs * lpo.pricePerLtr
    ]);

    // Create worksheet with headers
    const ws = XLSX.utils.aoa_to_sheet([headers, ...data]);

    // Set column widths
    ws['!cols'] = [
      { wch: 6 },   // S/No
      { wch: 12 },  // Date
      { wch: 10 },  // LPO No.
      { wch: 15 },  // Station
      { wch: 10 },  // DO/SDO
      { wch: 12 },  // Truck No.
      { wch: 8 },   // Ltrs
      { wch: 10 },  // Price/Ltr
      { wch: 12 },  // Dest.
      { wch: 15 },  // Amount
    ];

    // Define border and center alignment styles
    const borderStyle = {
      top: { style: 'thin', color: { rgb: '000000' } },
      bottom: { style: 'thin', color: { rgb: '000000' } },
      left: { style: 'thin', color: { rgb: '000000' } },
      right: { style: 'thin', color: { rgb: '000000' } }
    };

    const cellStyle = {
      border: borderStyle,
      alignment: { horizontal: 'center', vertical: 'center' }
    };

    const headerStyle = {
      border: borderStyle,
      alignment: { horizontal: 'center', vertical: 'center' },
      font: { bold: true },
      fill: { fgColor: { rgb: 'E0E0E0' } }
    };

    // Get the range of the worksheet
    const range = XLSX.utils.decode_range(ws['!ref'] || 'A1');

    // Apply styles to all cells
    for (let row = range.s.r; row <= range.e.r; row++) {
      for (let col = range.s.c; col <= range.e.c; col++) {
        const cellRef = XLSX.utils.encode_cell({ r: row, c: col });
        if (!ws[cellRef]) {
          ws[cellRef] = { v: '' };
        }
        // Apply header style to first row, cell style to others
        ws[cellRef].s = row === 0 ? headerStyle : cellStyle;
      }
    }

    // Create workbook and add worksheet
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'LPOs');

    // Generate filename with current date
    const filename = `LPOs_${new Date().toISOString().split('T')[0]}.xlsx`;
    
    // Write file
    XLSX.writeFile(wb, filename);
  };

  // Calculate totals for display
  const totalLiters = orders.reduce((sum, lpo) => sum + lpo.ltrs, 0);
  const totalAmountTZS = orders
    .filter(lpo => { const u = (lpo.dieselAt || '').toUpperCase(); return !(u.startsWith('LAKE') && !u.includes('TUNDUMA')); })
    .reduce((sum, lpo) => sum + (lpo.ltrs * lpo.pricePerLtr), 0);
  const totalAmountUSD = orders
    .filter(lpo => { const u = (lpo.dieselAt || '').toUpperCase(); return u.startsWith('LAKE') && !u.includes('TUNDUMA'); })
    .reduce((sum, lpo) => sum + (lpo.ltrs * lpo.pricePerLtr), 0);

  // Show the Tanga/Dar Yard workbook + sheet view for yard LPOs
  if (viewMode === 'yard' && yardViewInfo) {
    const YardWorkbook = yardViewInfo.yard === 'dar' ? DarLPOWorkbook : TangaLPOWorkbook;
    return (
      <div className="fixed inset-0 z-50 bg-white dark:bg-gray-900 lg:static lg:z-auto lg:bg-transparent lg:h-[calc(100vh-8rem)]">
        <YardWorkbook
          onBack={() => { setYardViewInfo(null); setViewMode('list'); }}
          initialLpoId={yardViewInfo.lpoId}
          initialYear={yardViewInfo.year}
          initialMonth={yardViewInfo.month}
          initialTruckNo={yardViewInfo.initialTruckNo}
        />
      </div>
    );
  }

  // Show workbook view if selected
  if (viewMode === 'workbook' && selectedWorkbookId) {
    return (
      <div className="fixed inset-0 z-50 bg-white dark:bg-gray-900 lg:static lg:z-auto lg:bg-transparent lg:h-[calc(100vh-8rem)]">
        <LPOWorkbook
          workbookId={selectedWorkbookId}
          onClose={handleCloseWorkbook}
          initialLpoNo={selectedLpoNo || undefined}
          initialTruckNo={selectedTruckNo || undefined}
        />
      </div>
    );
  }

  // Show reconciliation view if selected
  if (viewMode === 'reconciliation') {
    return (
      <div>
        <div className="mb-6 flex flex-col sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h1 className="text-2xl font-bold text-gray-900 dark:text-gray-100">Local Purchase Orders (LPOs)</h1>
          </div>
          <div className="mt-4 sm:mt-0">
            <div className="inline-flex rounded-md shadow-sm overflow-hidden">
              <button
                onClick={() => setViewMode('list')}
                className="px-2.5 py-1.5 text-sm font-medium rounded-l-md border bg-white dark:bg-gray-800 text-gray-700 dark:text-gray-300 border-gray-300 dark:border-gray-600 hover:bg-gray-50 dark:hover:bg-gray-700"
              >
                <List className="w-4 h-4 mr-1 inline" />
                List
              </button>
              <button
                onClick={() => setViewMode('summary' as ViewMode)}
                className="px-2.5 py-1.5 text-sm font-medium border-t border-b bg-white dark:bg-gray-800 text-gray-700 dark:text-gray-300 border-gray-300 dark:border-gray-600 hover:bg-gray-50 dark:hover:bg-gray-700"
              >
                <BarChart3 className="w-4 h-4 mr-1 inline" />
                Summary
              </button>
              <button
                onClick={() => setViewMode('reconciliation')}
                className="px-2.5 py-1.5 text-sm font-medium border-t border-b bg-blue-600 text-white border-blue-600"
              >
                <Scale className="w-4 h-4 mr-1 inline" />
                Reconcile
              </button>
              <button
                onClick={() => setViewMode('workbook')}
                className="px-2.5 py-1.5 text-sm font-medium border bg-white dark:bg-gray-800 text-gray-700 dark:text-gray-300 border-gray-300 dark:border-gray-600 hover:bg-gray-50 dark:hover:bg-gray-700"
              >
                <Grid className="w-4 h-4 mr-1 inline" />
                Workbook
              </button>
              <button
                onClick={() => setViewMode('driver_account')}
                className="px-2.5 py-1.5 text-sm font-medium border-t border-b bg-white dark:bg-gray-800 text-gray-700 dark:text-gray-300 border-gray-300 dark:border-gray-600 hover:bg-gray-50 dark:hover:bg-gray-700"
              >
                <Wallet className="w-4 h-4 mr-1 inline" />
                Driver Acc
              </button>
              <button
                onClick={() => setViewMode('refer')}
                className="px-2.5 py-1.5 text-sm font-medium rounded-r-md border bg-white dark:bg-gray-800 text-gray-700 dark:text-gray-300 border-gray-300 dark:border-gray-600 hover:bg-gray-50 dark:hover:bg-gray-700"
              >
                <Truck className="w-4 h-4 mr-1 inline" />
                Reefer
              </button>
            </div>
          </div>
        </div>
        <ReconciliationTab />
      </div>
    );
  }

  // Show refer workbook view if selected
  if (viewMode === 'refer') {
    return (
      <div>
        <div className="mb-6 flex flex-col sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h1 className="text-2xl font-bold text-gray-900 dark:text-gray-100">Reefer Trucks</h1>
            <p className="mt-1 text-sm text-gray-600 dark:text-gray-400">
              Track fuel entries for partner/third-party trucks
            </p>
          </div>
          <div className="mt-4 sm:mt-0 flex flex-wrap gap-3">
            {/* View Mode Toggle */}
            <div className="inline-flex rounded-md shadow-sm">
              <button
                onClick={() => setViewMode('list')}
                className="px-2.5 py-1.5 text-sm font-medium rounded-l-md border bg-white dark:bg-gray-800 text-gray-700 dark:text-gray-300 border-gray-300 dark:border-gray-600 hover:bg-gray-50 dark:hover:bg-gray-700"
              >
                <List className="w-4 h-4 mr-1 inline" />
                List
              </button>
              <button
                onClick={() => setViewMode('summary' as ViewMode)}
                className="px-2.5 py-1.5 text-sm font-medium border-t border-b bg-white dark:bg-gray-800 text-gray-700 dark:text-gray-300 border-gray-300 dark:border-gray-600 hover:bg-gray-50 dark:hover:bg-gray-700"
              >
                <BarChart3 className="w-4 h-4 mr-1 inline" />
                Summary
              </button>
              <button
                onClick={() => setViewMode('workbook')}
                className="px-2.5 py-1.5 text-sm font-medium border bg-white dark:bg-gray-800 text-gray-700 dark:text-gray-300 border-gray-300 dark:border-gray-600 hover:bg-gray-50 dark:hover:bg-gray-700"
              >
                <Grid className="w-4 h-4 mr-1 inline" />
                Workbook
              </button>
              <button
                onClick={() => setViewMode('driver_account')}
                className="px-2.5 py-1.5 text-sm font-medium border-t border-b bg-white dark:bg-gray-800 text-gray-700 dark:text-gray-300 border-gray-300 dark:border-gray-600 hover:bg-gray-50 dark:hover:bg-gray-700"
              >
                <Wallet className="w-4 h-4 mr-1 inline" />
                Driver Acc
              </button>
              <button
                onClick={() => setViewMode('refer')}
                className="px-2.5 py-1.5 text-sm font-medium rounded-r-md border bg-orange-600 text-white border-orange-600"
              >
                <Truck className="w-4 h-4 mr-1 inline" />
                Reefer
              </button>
            </div>
          </div>
        </div>
        <ReferWorkbook onNavigateToSheet={handleNavigateToSheet} />
      </div>
    );
  }

  // Show driver account workbook view if selected
  if (viewMode === 'driver_account') {
    return (
      <div>
        <div className="mb-6 flex flex-col sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h1 className="text-2xl font-bold text-gray-900 dark:text-gray-100">Driver's Account Workbook</h1>
            <p className="mt-1 text-sm text-gray-600 dark:text-gray-400">
              View driver-account LPO entries (create them by typing DA in the main LPO form)
            </p>
          </div>
          <div className="mt-4 sm:mt-0 flex flex-wrap gap-3">
            {/* View Mode Toggle */}
            <div className="inline-flex rounded-md shadow-sm">
              <button
                onClick={() => setViewMode('list')}
                className="px-2.5 py-1.5 text-sm font-medium rounded-l-md border bg-white dark:bg-gray-800 text-gray-700 dark:text-gray-300 border-gray-300 dark:border-gray-600 hover:bg-gray-50 dark:hover:bg-gray-700"
              >
                <List className="w-4 h-4 mr-1 inline" />
                List
              </button>
              <button
                onClick={() => setViewMode('summary' as ViewMode)}
                className="px-2.5 py-1.5 text-sm font-medium border-t border-b bg-white dark:bg-gray-800 text-gray-700 dark:text-gray-300 border-gray-300 dark:border-gray-600 hover:bg-gray-50 dark:hover:bg-gray-700"
              >
                <BarChart3 className="w-4 h-4 mr-1 inline" />
                Summary
              </button>
              <button
                onClick={() => setViewMode('workbook')}
                className="px-2.5 py-1.5 text-sm font-medium border bg-white dark:bg-gray-800 text-gray-700 dark:text-gray-300 border-gray-300 dark:border-gray-600 hover:bg-gray-50 dark:hover:bg-gray-700"
              >
                <Grid className="w-4 h-4 mr-1 inline" />
                Workbook
              </button>
              <button
                onClick={() => setViewMode('driver_account')}
                className="px-2.5 py-1.5 text-sm font-medium border-t border-b bg-blue-600 text-white border-blue-600"
              >
                <Wallet className="w-4 h-4 mr-1 inline" />
                Driver Acc
              </button>
              <button
                onClick={() => setViewMode('refer')}
                className="px-2.5 py-1.5 text-sm font-medium rounded-r-md border bg-white dark:bg-gray-800 text-gray-700 dark:text-gray-300 border-gray-300 dark:border-gray-600 hover:bg-gray-50 dark:hover:bg-gray-700"
              >
                <Truck className="w-4 h-4 mr-1 inline" />
                Reefer
              </button>
            </div>
          </div>
        </div>
        <DriverAccountWorkbook onNavigateToSheet={handleNavigateToSheet} />
      </div>
    );
  }

  // Show summary view if selected
  if (viewMode === 'summary') {
    return (
      <div>
        <div className="mb-6 flex flex-col sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h1 className="text-2xl font-bold text-gray-900 dark:text-gray-100">LPO Monthly Summary</h1>
            <p className="mt-1 text-sm text-gray-600 dark:text-gray-400">
              View fuel purchase summaries grouped by month
            </p>
          </div>
          <div className="mt-4 sm:mt-0 flex flex-wrap gap-3">
            {/* View Mode Toggle */}
            <div className="inline-flex rounded-md shadow-sm">
              <button
                onClick={() => setViewMode('list')}
                className="px-2.5 py-1.5 text-sm font-medium rounded-l-md border bg-white dark:bg-gray-800 text-gray-700 dark:text-gray-300 border-gray-300 dark:border-gray-600 hover:bg-gray-50 dark:hover:bg-gray-700"
              >
                <List className="w-4 h-4 mr-1 inline" />
                List
              </button>
            <button
              onClick={() => setViewMode('summary' as ViewMode)}
              className="px-2.5 py-1.5 text-sm font-medium border-t border-b bg-blue-600 text-white border-blue-600"
              >
                <BarChart3 className="w-4 h-4 mr-1 inline" />
                Summary
              </button>
              <button
                onClick={() => setViewMode('workbook')}
                className="px-2.5 py-1.5 text-sm font-medium border bg-white dark:bg-gray-800 text-gray-700 dark:text-gray-200 border-gray-300 dark:border-gray-600 hover:bg-gray-50 dark:hover:bg-gray-700 transition-colors"
              >
                <Grid className="w-4 h-4 mr-1 inline" />
                Workbook
              </button>
              <button
                onClick={() => setViewMode('driver_account')}
                className="px-2.5 py-1.5 text-sm font-medium border-t border-b bg-white dark:bg-gray-800 text-gray-700 dark:text-gray-200 border-gray-300 dark:border-gray-600 hover:bg-gray-50 dark:hover:bg-gray-700 transition-colors"
              >
                <Wallet className="w-4 h-4 mr-1 inline" />
                Driver Acc
              </button>
              <button
                onClick={() => setViewMode('refer')}
                className="px-2.5 py-1.5 text-sm font-medium rounded-r-md border bg-white dark:bg-gray-800 text-gray-700 dark:text-gray-200 border-gray-300 dark:border-gray-600 hover:bg-gray-50 dark:hover:bg-gray-700 transition-colors"
              >
                <Truck className="w-4 h-4 mr-1 inline" />
                Reefer
              </button>
            </div>
          </div>
        </div>
        <LPOSummaryComponent 
          selectedStations={summaryFilters.stations}
          dateFrom={summaryFilters.dateFrom}
          dateTo={summaryFilters.dateTo}
          onFiltersChange={setSummaryFilters}
        />
      </div>
    );
  }

  return (
    <div>
      <div className="mb-6 flex flex-col sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-bold text-gray-900 dark:text-gray-100">Local Purchase Orders (LPOs)</h1>
          <p className="mt-1 text-sm text-gray-600 dark:text-gray-400">
            Manage fuel purchase orders and diesel supplies
          </p>
        </div>
        <div className="mt-4 sm:mt-0 flex flex-wrap gap-2 sm:gap-3">
          {/* View Mode Toggle */}
          <div className="inline-flex rounded-md shadow-sm overflow-hidden">
            <button
              onClick={() => setViewMode('list')}
              className={`px-2.5 py-1.5 text-sm font-medium rounded-l-md border ${
                viewMode === 'list'
                  ? 'bg-blue-600 text-white border-blue-600'
                  : 'bg-white dark:bg-gray-800 text-gray-700 dark:text-gray-300 border-gray-300 dark:border-gray-600 hover:bg-gray-50 dark:hover:bg-gray-700'
              }`}
            >
              <List className="w-4 h-4 mr-1 inline" />
              List
            </button>
            <button
              onClick={() => setViewMode('summary' as ViewMode)}
              className={`px-2.5 py-1.5 text-sm font-medium border-t border-b ${
                (viewMode as ViewMode) === 'summary'
                  ? 'bg-blue-600 text-white border-blue-600'
                  : 'bg-white dark:bg-gray-800 text-gray-700 dark:text-gray-300 border-gray-300 dark:border-gray-600 hover:bg-gray-50 dark:hover:bg-gray-700'
              }`}
            >
              <BarChart3 className="w-4 h-4 mr-1 inline" />
              Summary
            </button>
            <button
              onClick={() => setViewMode('reconciliation')}
              className={`px-2.5 py-1.5 text-sm font-medium border-t border-b ${
                (viewMode as ViewMode) === 'reconciliation'
                  ? 'bg-blue-600 text-white border-blue-600'
                  : 'bg-white dark:bg-gray-800 text-gray-700 dark:text-gray-300 border-gray-300 dark:border-gray-600 hover:bg-gray-50 dark:hover:bg-gray-700'
              }`}
            >
              <Scale className="w-4 h-4 mr-1 inline" />
              Reconcile
            </button>
            <button
              onClick={() => setViewMode('workbook')}
              className={`px-3 py-2 text-sm font-medium border ${
                viewMode === 'workbook'
                  ? 'bg-blue-600 text-white border-blue-600'
                  : 'bg-white dark:bg-gray-800 text-gray-700 dark:text-gray-300 border-gray-300 dark:border-gray-600 hover:bg-gray-50 dark:hover:bg-gray-700'
              }`}
            >
              <Grid className="w-4 h-4 mr-1 inline" />
              Workbook
            </button>
            <button
              onClick={() => setViewMode('driver_account')}
              className={`px-3 py-2 text-sm font-medium border-t border-b ${
                (viewMode as ViewMode) === 'driver_account'
                  ? 'bg-blue-600 text-white border-blue-600'
                  : 'bg-white dark:bg-gray-800 text-gray-700 dark:text-gray-300 border-gray-300 dark:border-gray-600 hover:bg-gray-50 dark:hover:bg-gray-700'
              }`}
            >
              <Wallet className="w-4 h-4 mr-1 inline" />
              Driver Acc
            </button>
            <button
              onClick={() => setViewMode('refer')}
              className={`px-3 py-2 text-sm font-medium rounded-r-md border ${
                (viewMode as ViewMode) === 'refer'
                  ? 'bg-orange-600 text-white border-orange-600'
                  : 'bg-white dark:bg-gray-800 text-gray-700 dark:text-gray-300 border-gray-300 dark:border-gray-600 hover:bg-gray-50 dark:hover:bg-gray-700'
              }`}
            >
              <Truck className="w-4 h-4 mr-1 inline" />
              Reefer
            </button>
          </div>
          
          <PermissionGuard resource={RESOURCES.LPOS} action={ACTIONS.EXPORT}>
            <button
              onClick={handleExport}
              className="inline-flex items-center px-3 py-1.5 border border-gray-300 dark:border-gray-600 rounded-md shadow-sm text-sm font-medium text-gray-700 dark:text-gray-300 bg-white dark:bg-gray-800 hover:bg-gray-50 dark:hover:bg-gray-700"
            >
              <Download className="w-4 h-4 mr-2" />
              Export
            </button>
          </PermissionGuard>
          <PermissionGuard resource={RESOURCES.LPOS} action={ACTIONS.CREATE}>
            <button
              onClick={handleCreateDetailed}
              className="inline-flex items-center px-3 py-1.5 border border-transparent rounded-md shadow-sm text-sm font-medium text-white"
              style={{ background: '#2563EB' }}
              onMouseEnter={e => (e.currentTarget.style.background = '#1D4ED8')}
              onMouseLeave={e => (e.currentTarget.style.background = '#2563EB')}
            >
              <Plus className="w-4 h-4 mr-2" />
              Create LPO Document
            </button>
          </PermissionGuard>
        </div>
      </div>

      {/* Workbook Management Section */}
      {viewMode === 'workbook' && (
        <div className="bg-white dark:bg-gray-800 shadow dark:shadow-gray-700/30 rounded-lg p-6 mb-6 transition-colors">
          <div className="flex items-center justify-between mb-4">
            <h2 className="text-lg font-medium text-gray-900 dark:text-gray-100">LPO Workbooks by Year</h2>
            <p className="text-sm text-gray-500 dark:text-gray-400">Each workbook contains LPO sheets for a specific year</p>
          </div>
          
          {/* Year Selection for Export */}
          <div className="mb-6 p-4 bg-gray-50 dark:bg-gray-700/50 rounded-lg">
            <h3 className="text-sm font-medium text-gray-700 dark:text-gray-300 mb-3">Export Workbook</h3>
            <div className="flex items-center gap-4">
              <div className="relative" ref={workbookYearDropdownRef}>
                <button
                  type="button"
                  onClick={() => setShowWorkbookYearDropdown(!showWorkbookYearDropdown)}
                  className="px-4 py-2 border border-gray-300 dark:border-gray-600 rounded-md focus:ring-2 focus:ring-blue-600 focus:border-transparent bg-white dark:bg-gray-700 text-gray-900 dark:text-gray-100 flex items-center justify-between gap-2 min-w-[150px]"
                >
                  <span>LPOS {selectedYear}</span>
                  <ChevronDown className="w-4 h-4 text-gray-400" />
                </button>
                {showWorkbookYearDropdown && (
                  <div className="absolute z-50 mt-1 w-full bg-white dark:bg-gray-700 border border-gray-300 dark:border-gray-600 rounded-md shadow-lg max-h-60 overflow-auto">
                    {availableYears.map((year) => (
                      <button
                        key={year}
                        type="button"
                        onClick={() => {
                          setSelectedYear(year);
                          setShowWorkbookYearDropdown(false);
                        }}
                        className="w-full px-4 py-2 text-left hover:bg-gray-100 dark:hover:bg-gray-600 text-gray-900 dark:text-gray-100 flex items-center justify-between"
                      >
                        <span>LPOS {year}</span>
                        {selectedYear === year && <Check className="w-4 h-4 text-blue-600" />}
                      </button>
                    ))}
                  </div>
                )}
              </div>
              <button
                onClick={() => handleExportWorkbook(selectedYear)}
                disabled={exportingYear !== null}
                className="inline-flex items-center px-4 py-2 border border-transparent rounded-md shadow-sm text-sm font-medium text-white bg-green-600 hover:bg-green-700 disabled:bg-gray-400"
              >
                {exportingYear === selectedYear ? (
                  <>
                    <svg className="animate-spin -ml-1 mr-2 h-4 w-4 text-white" fill="none" viewBox="0 0 24 24">
                      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle>
                      <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
                    </svg>
                    Exporting...
                  </>
                ) : (
                  <>
                    <FileDown className="w-4 h-4 mr-2" />
                    Download Excel
                  </>
                )}
              </button>
            </div>
          </div>
          
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
            {workbooks.map((workbook) => (
              <div
                key={workbook.id || workbook.year}
                className="border border-gray-200 dark:border-gray-600 rounded-lg p-4 hover:shadow-md transition-shadow bg-white dark:bg-gray-800"
              >
                <div className="flex items-start justify-between">
                  <div className="flex-1">
                    <div className="flex items-center">
                      <FileSpreadsheet className="w-5 h-5 text-green-600 dark:text-green-400 mr-2" />
                      <h3 className="text-sm font-medium text-gray-900 dark:text-gray-100 truncate">
                        {workbook.name}
                      </h3>
                    </div>
                    <div className="mt-2 text-sm text-gray-600 dark:text-gray-400">
                      <p>{workbook.sheetCount || 0} LPO sheets</p>
                      <p>Year: {workbook.year}</p>
                    </div>
                  </div>
                  <div className="flex gap-2">
                    <button
                      onClick={() => handleOpenWorkbook(workbook.year)}
                      className="px-3 py-1 text-xs bg-blue-50 dark:bg-blue-900/30 text-blue-600 dark:text-blue-300 rounded hover:bg-blue-100 dark:hover:bg-blue-900/50"
                    >
                      Open
                    </button>
                    <button
                      onClick={() => handleExportWorkbook(workbook.year)}
                      disabled={exportingYear === workbook.year}
                      className="px-3 py-1 text-xs bg-green-50 dark:bg-green-900/30 text-green-600 dark:text-green-300 rounded hover:bg-green-100 dark:hover:bg-green-900/50 disabled:bg-gray-100 dark:disabled:bg-gray-600"
                    >
                      {exportingYear === workbook.year ? '...' : 'Export'}
                    </button>
                  </div>
                </div>
              </div>
            ))}
            
            {workbooks.length === 0 && (
              <div className="col-span-full text-center py-8">
                <FileSpreadsheet className="w-12 h-12 text-gray-300 dark:text-gray-600 mx-auto mb-4" />
                <p className="text-gray-500 dark:text-gray-400 mb-2">No workbooks found</p>
                <p className="text-sm text-gray-400 dark:text-gray-500">Workbooks are created automatically when you create LPO documents</p>
              </div>
            )}
          </div>
        </div>
      )}

      {viewMode === 'list' && (
        <>
      {/* Summary Stats */}
      <div className="hidden md:grid md:grid-cols-3 gap-3 mb-4">
        <div className="shadow rounded-lg p-3" style={{ background: 'linear-gradient(135deg, #2563EB 0%, #1D4ED8 100%)' }}>
          <div className="flex items-center justify-between">
            <div className="text-xs font-medium text-blue-100">Total Entries</div>
            <FileSpreadsheet className="w-4 h-4 text-blue-200" />
          </div>
          <div className="text-2xl font-bold text-white mt-1">{totalItems}</div>
        </div>
        <div className="shadow rounded-lg p-3" style={{ background: 'linear-gradient(135deg, #0891B2 0%, #0E7490 100%)' }}>
          <div className="flex items-center justify-between">
            <div className="text-xs font-medium text-cyan-100">Total Liters</div>
            <BarChart3 className="w-4 h-4 text-cyan-200" />
          </div>
          <div className="text-2xl font-bold text-white mt-1">{totalLiters.toLocaleString()}</div>
        </div>
        <div className="shadow rounded-lg p-3" style={{ background: 'linear-gradient(135deg, #16A34A 0%, #15803D 100%)' }}>
          <div className="flex items-center justify-between">
            <div className="text-xs font-medium text-green-100">Total Amount</div>
            <Wallet className="w-4 h-4 text-green-200" />
          </div>
          {totalAmountTZS > 0 && (
            <div className="text-lg font-bold text-white mt-1">
              TZS {totalAmountTZS.toLocaleString()}
            </div>
          )}
          {totalAmountUSD > 0 && (
            <div className="text-base font-bold text-green-100">
              $ {totalAmountUSD.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
            </div>
          )}
          {totalAmountTZS === 0 && totalAmountUSD === 0 && (
            <div className="text-2xl font-bold text-white mt-1">—</div>
          )}
        </div>
      </div>

      {/* Filters */}
      <div className="bg-white dark:bg-gray-800 shadow dark:shadow-gray-700/30 rounded-lg p-3 mb-6 transition-colors">
        <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-3">
          <div className="relative col-span-2 md:col-span-1">
            <Search className="absolute left-3 top-1/2 transform -translate-y-1/2 text-gray-400 dark:text-gray-500 w-4 h-4" />
            <input
              type="text"
              placeholder="Search by LPO#, Truck, DO..."
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              className="pl-10 w-full px-3 h-[34px] text-sm border border-gray-300 dark:border-gray-600 rounded-md focus:ring-2 focus:ring-blue-600 focus:border-transparent bg-white dark:bg-gray-700 text-gray-900 dark:text-gray-100 placeholder-gray-400 dark:placeholder-gray-500 dashboard-search-input"
              style={{ paddingLeft: '2.5rem' }}
            />
          </div>
          
          {/* Month Multi-Select Dropdown — same button layout as Fuel Records */}
          <div ref={monthDropdownRef} className="month-dropdown-container relative">
            <button
              type="button"
              onClick={() => setShowMonthDropdown(!showMonthDropdown)}
              className="w-full flex items-center justify-between gap-2 px-3 h-[34px] text-sm border border-gray-300 dark:border-gray-600 rounded-md bg-white dark:bg-gray-700 text-gray-900 dark:text-gray-100 overflow-hidden"
            >
              <span className="truncate min-w-0">{getPeriodsDisplayText()}</span>
              <ChevronDown className={`w-4 h-4 flex-shrink-0 text-gray-400 transition-transform ${showMonthDropdown ? 'rotate-180' : ''}`} />
            </button>
            
            {showMonthDropdown && (
              <div className="absolute z-50 mt-1 w-full bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-600 rounded-md shadow-lg max-h-64 overflow-y-auto left-0 right-0">
                {/* Quick Select Options */}
                <div className="p-2 border-b border-gray-200 dark:border-gray-600">
                  {availablePeriods.some(p => p.year === new Date().getFullYear() && p.month === new Date().getMonth() + 1) && (
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedPeriods([{ year: new Date().getFullYear(), month: new Date().getMonth() + 1 }]);
                        setShowMonthDropdown(false);
                      }}
                      className="w-full text-left px-2 py-1 text-sm text-blue-600 dark:text-blue-400 hover:bg-blue-50 dark:hover:bg-blue-900/30 rounded"
                    >
                      Current Month ({MONTH_NAMES[new Date().getMonth()]} {new Date().getFullYear()})
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedPeriods(availablePeriods.length > 0 ? [...availablePeriods] : [{ year: new Date().getFullYear(), month: new Date().getMonth() + 1 }]);
                      setShowMonthDropdown(false);
                    }}
                    className="w-full text-left px-2 py-1 text-sm text-blue-600 dark:text-blue-400 hover:bg-blue-50 dark:hover:bg-blue-900/30 rounded"
                  >
                    All Periods ({availablePeriods.length})
                  </button>
                </div>

                {/* Period checkboxes — grouped by year */}
                <div className="p-2">
                  {availablePeriods.length > 0 ? (() => {
                    const byYear = availablePeriods.reduce<Record<number, number[]>>((acc, p) => {
                      if (!acc[p.year]) acc[p.year] = [];
                      acc[p.year].push(p.month);
                      return acc;
                    }, {});
                    return Object.entries(byYear)
                      .sort(([a], [b]) => Number(b) - Number(a))
                      .map(([yearStr, months]) => (
                        <div key={yearStr}>
                          <div className="px-2 pt-2 pb-0.5 text-xs font-semibold text-gray-400 dark:text-gray-500 uppercase tracking-wider">{yearStr}</div>
                          {months.map(monthNum => (
                            <label
                              key={`${yearStr}-${monthNum}`}
                              className="flex items-center px-2 py-1.5 hover:bg-gray-100 dark:hover:bg-gray-700 rounded cursor-pointer"
                            >
                              <input
                                type="checkbox"
                                checked={selectedPeriods.some(p => p.year === Number(yearStr) && p.month === monthNum)}
                                onChange={() => { togglePeriod(Number(yearStr), monthNum); setCurrentPage(1); }}
                                className="w-4 h-4 text-blue-600 border-gray-300 rounded focus:ring-blue-500"
                              />
                              <span className="ml-2 text-sm text-gray-700 dark:text-gray-300">{MONTH_NAMES[monthNum - 1]}</span>
                            </label>
                          ))}
                        </div>
                      ));
                  })() : (
                    <div className="px-2 py-1.5 text-sm text-gray-500 dark:text-gray-400">
                      No data available
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
          
          <div className="relative" ref={stationDropdownRef}>
            <button
              type="button"
              onClick={() => setShowStationDropdown(!showStationDropdown)}
              className="w-full flex items-center justify-between gap-2 px-3 h-[34px] text-sm border border-gray-300 dark:border-gray-600 rounded-md focus:ring-2 focus:ring-blue-600 focus:border-transparent bg-white dark:bg-gray-700 text-gray-900 dark:text-gray-100 overflow-hidden"
            >
              <span className="truncate min-w-0">
                {selectedStations.length === 0
                  ? 'All Stations'
                  : `${selectedStations.length} Station${selectedStations.length === 1 ? '' : 's'}`}
              </span>
              <ChevronDown className={`w-4 h-4 flex-shrink-0 text-gray-400 transition-transform ${showStationDropdown ? 'rotate-180' : ''}`} />
            </button>
            {showStationDropdown && (
              <div className="absolute z-50 mt-1 w-full bg-white dark:bg-gray-700 border border-gray-300 dark:border-gray-600 rounded-md shadow-lg max-h-60 overflow-auto">
                <button
                  type="button"
                  onClick={() => {
                    setSelectedStations([]);
                  }}
                  className="w-full px-4 py-2 text-left hover:bg-gray-100 dark:hover:bg-gray-600 text-gray-900 dark:text-gray-100 flex items-center justify-between"
                >
                  <span>All Stations</span>
                  {selectedStations.length === 0 && <Check className="w-4 h-4 text-blue-600" />}
                </button>
                {availableStations.map((station) => (
                  <button
                    key={station}
                    type="button"
                    onClick={() => {
                      setSelectedStations((current) => {
                        const normalized = station.trim().toUpperCase();
                        return current.includes(normalized)
                          ? current.filter((value) => value !== normalized)
                          : [...current, normalized].sort();
                      });
                    }}
                    className="w-full px-4 py-2 text-left hover:bg-gray-100 dark:hover:bg-gray-600 text-gray-900 dark:text-gray-100 flex items-center justify-between"
                  >
                    <span>{station}</span>
                    {selectedStations.includes(station.trim().toUpperCase()) && <Check className="w-4 h-4 text-blue-600" />}
                  </button>
                ))}
              </div>
            )}
          </div>

          <input
            ref={dateInputRef}
            type="date"
            value={dateFilter}
            onChange={(e) => {
              const next = e.target.value;
              setDateFilter(next);
              setCurrentPage(1);
              // Keep the month picker aligned with the chosen day so clearing
              // the date still shows a sensible period.
              if (/^\d{4}-\d{2}-\d{2}$/.test(next)) {
                const year = Number(next.slice(0, 4));
                const month = Number(next.slice(5, 7));
                if (year && month >= 1 && month <= 12) {
                  setSelectedPeriods([{ year, month }]);
                }
              }
            }}
            className="w-full h-[34px] px-3 text-sm border border-gray-300 dark:border-gray-600 rounded-md bg-white dark:bg-gray-700 text-gray-900 dark:text-gray-100 focus:ring-2 focus:ring-blue-600 focus:border-transparent [color-scheme:light] dark:[color-scheme:dark]"
            title={dateFilter || 'Filter by date'}
          />

          {/* Status Filter */}
          <div className="relative" ref={statusDropdownRef}>
            <button
              type="button"
              onClick={() => setShowStatusDropdown(!showStatusDropdown)}
              className="w-full flex items-center justify-between gap-2 px-3 h-[34px] text-sm border border-gray-300 dark:border-gray-600 rounded-md focus:ring-2 focus:ring-blue-600 focus:border-transparent bg-white dark:bg-gray-700 text-gray-900 dark:text-gray-100 overflow-hidden"
            >
              <span className="truncate min-w-0">
                {statusFilter === 'all' ? 'All Status' : statusFilter === 'active' ? 'Active' : 'Cancelled'}
              </span>
              <ChevronDown className={`w-4 h-4 flex-shrink-0 text-gray-400 transition-transform ${showStatusDropdown ? 'rotate-180' : ''}`} />
            </button>
            {showStatusDropdown && (
              <div className="absolute z-50 mt-1 w-full bg-white dark:bg-gray-700 border border-gray-300 dark:border-gray-600 rounded-md shadow-lg">
                {([{ value: 'all', label: 'All Status' }, { value: 'active', label: 'Active' }, { value: 'cancelled', label: 'Cancelled' }] as const).map((option) => (
                  <button
                    key={option.value}
                    type="button"
                    onClick={() => {
                      setStatusFilter(option.value);
                      setCurrentPage(1);
                      setShowStatusDropdown(false);
                    }}
                    className="w-full px-4 py-2 text-left hover:bg-gray-100 dark:hover:bg-gray-600 text-gray-900 dark:text-gray-100 flex items-center justify-between"
                  >
                    <span>{option.label}</span>
                    {statusFilter === option.value && <Check className="w-4 h-4 text-blue-600" />}
                  </button>
                ))}
              </div>
            )}
          </div>

          <button
            type="button"
            onClick={() => {
              setSearchTerm('');
              setSelectedStations([]);
              setDateFilter('');
              setStatusFilter('all');
              setCurrentPage(1);
              const now = new Date();
              const currentPeriod = { year: now.getFullYear(), month: now.getMonth() + 1 };
              const hasCurrentMonth = availablePeriods.some(
                p => p.year === currentPeriod.year && p.month === currentPeriod.month
              );
              const mostRecentPeriod = availablePeriods.length > 0
                ? availablePeriods.reduce((best, p) =>
                    p.year > best.year || (p.year === best.year && p.month > best.month) ? p : best
                  )
                : currentPeriod;
              setSelectedPeriods(
                hasCurrentMonth || availablePeriods.length === 0 ? [currentPeriod] : [mostRecentPeriod]
              );
            }}
            className="col-span-2 md:col-span-1 w-full inline-flex items-center justify-center px-3 h-[34px] border border-gray-300 dark:border-gray-600 rounded-md shadow-sm text-sm font-medium text-gray-700 dark:text-gray-200 bg-white dark:bg-gray-800 hover:bg-gray-50 dark:hover:bg-gray-700 transition-colors"
          >
            Clear Filters
          </button>
        </div>
      </div>

      {/* New-records affordance — only when created LPOs relevant to the
          current view are available, so the table isn't reloaded under the user. */}
      {pendingNewLPOs > 0 && (
        <div className="flex justify-center mb-2">
          <NewRecordsPill count={pendingNewLPOs} onLoad={loadNewLPOs} label="LPO" />
        </div>
      )}

      {/* Table */}
      <div className="bg-white dark:bg-gray-800 shadow rounded-lg transition-colors">
        {/* Thin progress bar shown during background refetch so the table stays visible */}
        {isFetching && !loading && (
          <div className="h-0.5 w-full bg-blue-500/60 dark:bg-blue-400/60 animate-pulse rounded-t-lg" />
        )}
        {loading ? (
          <UnifiedTabLoader label="Loading LPO entries..." />
        ) : isError && orders.length === 0 ? (
          <QueryErrorState
            title="Unable to load LPO entries"
            onRetry={() => { void lpoQuery.refetch(); }}
            isRetrying={isFetching}
          />
        ) : orders.length === 0 ? (
          <div className="text-center py-8 sm:py-12 text-gray-500 dark:text-gray-400">
            <p className="text-sm sm:text-base">No LPO entries found</p>
          </div>
        ) : (
          <>
            {/* Card View - Mobile/Tablet (below lg) */}
            <div className="lg:hidden space-y-3 p-4">
              {paginatedLpos.map((lpo, index) => {
                const rowKey = lpo.id ?? `lpo-${index}`;
                return (
                  <div
                    key={rowKey}
                    data-lpo-number={lpo.lpoNo}
                    data-truck-no={lpo.truckNo}
                    onClick={() => handleRowClick(lpo)}
                    className={`border rounded-xl p-4 transition-all cursor-pointer ${
                      lpo.isCancelled
                        ? 'border-red-300 dark:border-red-700 bg-red-50 dark:bg-red-900/20 hover:bg-red-100 dark:hover:bg-red-900/30'
                        : 'border-gray-200 dark:border-gray-600 bg-gray-50 dark:bg-gray-700/50 hover:bg-gray-100 dark:hover:bg-gray-600/50'
                    }`}
                  >
                    {/* Header */}
                    <div className="flex items-start justify-between mb-3">
                      <div>
                        <div className="flex items-center gap-2 mb-1">
                          <span className="text-xs text-gray-500 dark:text-gray-400">#{lpo.sn}</span>
                          <span className={`text-sm font-bold ${lpo.isCancelled ? 'text-red-500 dark:text-red-400 line-through' : 'text-blue-600 dark:text-blue-400'}`}>{lpo.lpoNo}</span>
                          {lpo.isCancelled && <span className="px-1.5 py-0.5 text-[10px] font-bold bg-red-100 dark:bg-red-900/50 text-red-700 dark:text-red-300 rounded">CANCELLED</span>}
                          {!lpo.isCancelled && lpo.originalLtrs != null && lpo.originalLtrs !== lpo.ltrs && <span className="px-1.5 py-0.5 text-[10px] font-bold bg-amber-100 dark:bg-amber-900/50 text-amber-700 dark:text-amber-300 rounded">AMENDED</span>}
                          {!lpo.isCancelled && !!lpo.pickedAtStation && <span className="px-1.5 py-0.5 text-[10px] font-bold bg-teal-100 dark:bg-teal-900/50 text-teal-700 dark:text-teal-300 rounded">PICKED AT</span>}
                        </div>
                        <p className="text-xs text-gray-500 dark:text-gray-400">{lpo.date}</p>
                      </div>
                      <div className="text-right">
                        <p className="text-lg font-bold text-gray-900 dark:text-gray-100">
                          {lpo.currency === 'USD'
                            ? `$ ${(lpo.ltrs * lpo.pricePerLtr).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
                            : `TZS ${(lpo.ltrs * lpo.pricePerLtr).toLocaleString()}`}
                        </p>
                        <p className="text-xs text-gray-500 dark:text-gray-400">
                          {lpo.currency === 'USD'
                            ? `${lpo.ltrs.toLocaleString()}L @ $${(lpo.pricePerLtr ?? 0).toFixed(2)}`
                            : `${lpo.ltrs.toLocaleString()}L @ TZS ${(lpo.pricePerLtr ?? 0).toLocaleString()}`}
                        </p>
                      </div>
                    </div>

                    {/* Details Grid */}
                    <div className="grid grid-cols-2 gap-2 mb-3 text-sm">
                      <div>
                        <span className="text-xs text-gray-500 dark:text-gray-400">Station:</span>
                        <p className="font-medium text-gray-900 dark:text-gray-100">{lpo.dieselAt}</p>
                      </div>
                      <div>
                        <span className="text-xs text-gray-500 dark:text-gray-400">DO/SDO:</span>
                        <p className="font-medium text-gray-900 dark:text-gray-100">{lpo.doSdo}</p>
                      </div>
                      <div>
                        <span className="text-xs text-gray-500 dark:text-gray-400">Truck:</span>
                        <p className="font-medium text-gray-900 dark:text-gray-100">{lpo.truckNo}</p>
                      </div>
                      <div>
                        <span className="text-xs text-gray-500 dark:text-gray-400">Destination:</span>
                        <p className="font-medium text-gray-900 dark:text-gray-100">{lpo.destinations}</p>
                      </div>
                    </div>

                    {/* Actions */}
                    <div className="flex items-center gap-2 pt-3 border-t border-gray-200 dark:border-gray-600" onClick={(e) => e.stopPropagation()}>
                      <div className="relative flex-1">
                        <button
                          onClick={(e) => { e.stopPropagation(); toggleDropdown(rowKey, e); }}
                          className="w-full px-3 py-2 text-xs font-medium text-blue-600 dark:text-blue-400 bg-blue-50 dark:bg-blue-900/20 rounded-lg hover:bg-blue-100 dark:hover:bg-blue-900/30 inline-flex items-center justify-center"
                        >
                          <Copy className="w-4 h-4 mr-1" />
                          Copy/Download
                          <ChevronDown className="w-3 h-3 ml-1" />
                        </button>
                        
                        {openDropdowns[rowKey] && (
                          <div 
                            className="fixed w-56 bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-600 rounded-md shadow-xl z-[9999]"
                            style={{
                              top: dropdownPosition.top !== undefined ? `${dropdownPosition.top}px` : 'auto',
                              bottom: dropdownPosition.bottom !== undefined ? `${dropdownPosition.bottom}px` : 'auto',
                              left: `${dropdownPosition.left}px`
                            }}
                          >
                            <div className="py-1">
                              <div className="px-3 py-2 text-xs font-semibold text-gray-500 dark:text-gray-400 uppercase">
                                Copy Options
                              </div>
                              <button
                                onClick={() => handleCopyImageToClipboard(lpo)}
                                disabled={copyingImage === (lpo.id || lpo.lpoNo)}
                                className="flex items-center w-full px-4 py-2 text-left text-sm text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-gray-700 disabled:opacity-50 disabled:cursor-not-allowed"
                              >
                                {copyingImage === (lpo.id || lpo.lpoNo) ? (
                                  <Loader2 className="w-4 h-4 mr-2 text-blue-600 animate-spin" />
                                ) : (
                                  <Image className="w-4 h-4 mr-2" />
                                )}
                                {copyingImage === (lpo.id || lpo.lpoNo) ? 'Copying...' : 'Copy as Image'}
                              </button>
                              <button
                                onClick={() => handleCopyWhatsAppText(lpo)}
                                className="flex items-center w-full px-4 py-2 text-left text-sm text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-gray-700"
                              >
                                <MessageSquare className="w-4 h-4 mr-2" />
                                Copy for WhatsApp
                              </button>
                              <button
                                onClick={() => handleCopyCsvText(lpo)}
                                className="flex items-center w-full px-4 py-2 text-left text-sm text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-gray-700"
                              >
                                <FileSpreadsheet className="w-4 h-4 mr-2" />
                                Copy as CSV Text
                              </button>
                              
                              <div className="border-t border-gray-200 dark:border-gray-600 my-1"></div>
                              
                              <div className="px-3 py-2 text-xs font-semibold text-gray-500 dark:text-gray-400 uppercase">
                                Download Options
                              </div>
                              <button
                                onClick={() => handleDownloadPDF(lpo)}
                                disabled={downloadingPdf === (lpo.id || lpo.lpoNo)}
                                className="flex items-center w-full px-4 py-2 text-left text-sm text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-gray-700 disabled:opacity-50 disabled:cursor-not-allowed"
                              >
                                {downloadingPdf === (lpo.id || lpo.lpoNo) ? (
                                  <Loader2 className="w-4 h-4 mr-2 text-red-600 animate-spin" />
                                ) : (
                                  <FileDown className="w-4 h-4 mr-2 text-red-600" />
                                )}
                                {downloadingPdf === (lpo.id || lpo.lpoNo) ? 'Downloading...' : 'Download as PDF'}
                              </button>
                              <button
                                onClick={() => handleDownloadImage(lpo)}
                                disabled={downloadingImage === (lpo.id || lpo.lpoNo)}
                                className="flex items-center w-full px-4 py-2 text-left text-sm text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-gray-700 disabled:opacity-50 disabled:cursor-not-allowed"
                              >
                                {downloadingImage === (lpo.id || lpo.lpoNo) ? (
                                  <Loader2 className="w-4 h-4 mr-2 text-green-600 animate-spin" />
                                ) : (
                                  <Download className="w-4 h-4 mr-2 text-green-600" />
                                )}
                                {downloadingImage === (lpo.id || lpo.lpoNo) ? 'Downloading...' : 'Download as Image'}
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                      

                    </div>
                  </div>
                );
              })}
            </div>

            {/* Table View - Desktop (lg and up) */}
            <div className="hidden lg:block overflow-x-auto">
              <table className="w-full divide-y divide-gray-200 dark:divide-gray-700">
                <thead className="bg-gray-50 dark:bg-gray-800">
                  <tr>
                    <th className="px-3 py-2 text-left text-xs font-medium text-gray-500 dark:text-gray-100 uppercase tracking-wider">
                      S/N
                    </th>
                    <th className="px-3 py-2 text-left text-xs font-medium text-gray-500 dark:text-gray-100 uppercase tracking-wider">
                      Date
                    </th>
                    <th className="px-3 py-2 text-left text-xs font-medium text-gray-500 dark:text-gray-100 uppercase tracking-wider">
                      LPO#
                    </th>
                    <th className="px-3 py-2 text-left text-xs font-medium text-gray-500 dark:text-gray-100 uppercase tracking-wider">
                      Station
                    </th>
                    <th className="px-3 py-2 text-left text-xs font-medium text-gray-500 dark:text-gray-100 uppercase tracking-wider">
                      DO/SDO
                    </th>
                    <th className="px-3 py-2 text-left text-xs font-medium text-gray-500 dark:text-gray-100 uppercase tracking-wider">
                      Truck
                    </th>
                    <th className="px-3 py-2 text-left text-xs font-medium text-gray-500 dark:text-gray-100 uppercase tracking-wider">
                      Liters
                    </th>
                    <th className="px-3 py-2 text-left text-xs font-medium text-gray-500 dark:text-gray-100 uppercase tracking-wider">
                      $/L
                    </th>
                    <th className="px-3 py-2 text-left text-xs font-medium text-gray-500 dark:text-gray-100 uppercase tracking-wider">
                      Destination
                    </th>
                    <th className="px-3 py-2 text-left text-xs font-medium text-gray-500 dark:text-gray-100 uppercase tracking-wider">
                      Amount
                    </th>
                    <th className="px-3 py-2 text-left text-xs font-medium text-gray-500 dark:text-gray-100 uppercase tracking-wider">
                      Actions
                    </th>
                  </tr>
                </thead>
                <tbody className="bg-white dark:bg-gray-800 divide-y divide-gray-200 dark:divide-gray-700">
                  {paginatedLpos.map((lpo, index) => {
                    const rowKey = lpo.id ?? `lpo-${index}`;
                    return (
                      <tr
                        key={rowKey}
                        data-lpo-number={lpo.lpoNo}
                        data-truck-no={lpo.truckNo}
                        className={`cursor-pointer transition-colors ${
                          lpo.isCancelled
                            ? 'bg-red-50 dark:bg-red-900/20 hover:bg-red-100 dark:hover:bg-red-900/30'
                            : 'hover:bg-gray-50 dark:hover:bg-gray-700/50'
                        }`}
                        onClick={() => handleRowClick(lpo)}
                      >
                        <td className="px-3 py-2 whitespace-nowrap text-xs text-gray-900 dark:text-gray-100">
                          {lpo.sn}
                        </td>
                        <td className="px-3 py-2 text-xs text-gray-900 dark:text-gray-100">
                          {lpo.date}
                        </td>
                        <td className="px-3 py-2 text-xs font-medium text-blue-600 dark:text-blue-400 underline">
                          <span className={lpo.isCancelled ? 'line-through text-red-500 dark:text-red-400' : ''}>{lpo.lpoNo}</span>
                          {lpo.isCancelled && <span className="ml-1 px-1 py-0.5 text-[10px] font-bold bg-red-100 dark:bg-red-900/50 text-red-700 dark:text-red-300 rounded">CANCELLED</span>}
                          {!lpo.isCancelled && lpo.originalLtrs != null && lpo.originalLtrs !== lpo.ltrs && <span className="ml-1 px-1 py-0.5 text-[10px] font-bold bg-amber-100 dark:bg-amber-900/50 text-amber-700 dark:text-amber-300 rounded">AMENDED</span>}
                          {!lpo.isCancelled && !!lpo.pickedAtStation && <span className="ml-1 px-1 py-0.5 text-[10px] font-bold bg-teal-100 dark:bg-teal-900/50 text-teal-700 dark:text-teal-300 rounded">PICKED AT</span>}
                        </td>
                        <td className="px-3 py-2 text-xs text-gray-900 dark:text-gray-100">
                          {lpo.dieselAt}
                        </td>
                        <td className="px-3 py-2 text-xs text-gray-900 dark:text-gray-100">
                          {lpo.doSdo}
                        </td>
                        <td className="px-3 py-2 text-xs text-gray-900 dark:text-gray-100">
                          {lpo.truckNo}
                        </td>
                        <td className="px-3 py-2 text-xs text-gray-900 dark:text-gray-100">
                          {lpo.ltrs.toLocaleString()}
                        </td>
                        <td className="px-3 py-2 text-xs text-gray-900 dark:text-gray-100">
                          {lpo.currency === 'USD'
                            ? `$ ${(lpo.pricePerLtr ?? 0).toFixed(2)}`
                            : `TZS ${(lpo.pricePerLtr ?? 0).toLocaleString()}`}
                        </td>
                        <td className="px-3 py-2 text-xs text-gray-900 dark:text-gray-100">
                          {lpo.destinations}
                        </td>
                        <td className="px-3 py-2 text-xs font-semibold text-gray-900 dark:text-gray-100">
                          {lpo.currency === 'USD'
                            ? `$ ${(lpo.ltrs * lpo.pricePerLtr).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
                            : `TZS ${(lpo.ltrs * lpo.pricePerLtr).toLocaleString()}`}
                        </td>
                        <td className="px-3 py-2 whitespace-nowrap text-xs text-gray-500 dark:text-gray-400" onClick={(e) => e.stopPropagation()}>
                          <div className="flex space-x-2 relative">
                            {/* Copy/Download Dropdown */}
                            <div className="relative">
                              <button
                                onClick={(e) => { e.stopPropagation(); toggleDropdown(rowKey, e); }}
                                className="flex items-center px-2 py-1 text-blue-600 dark:text-blue-400 hover:text-blue-900 dark:hover:text-blue-300 hover:bg-blue-50 dark:hover:bg-blue-900/20 rounded"
                                title="Copy/Download LPO"
                              >
                                <Copy className="w-4 h-4 mr-1" />
                                <ChevronDown className="w-3 h-3" />
                              </button>
                              
                              {openDropdowns[rowKey] && (
                                <div 
                                  className="fixed w-56 bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-600 rounded-md shadow-xl z-[9999]"
                                  style={{
                                    top: dropdownPosition.top !== undefined ? `${dropdownPosition.top}px` : 'auto',
                                    bottom: dropdownPosition.bottom !== undefined ? `${dropdownPosition.bottom}px` : 'auto',
                                    left: `${dropdownPosition.left}px`,
                                    maxWidth: 'calc(100vw - 20px)'
                                  }}
                                >
                                  <div className="py-1">
                                    <div className="px-3 py-2 text-xs font-semibold text-gray-500 dark:text-gray-400 uppercase">
                                      Copy Options
                                    </div>
                                    <button
                                      onClick={() => handleCopyImageToClipboard(lpo)}
                                      disabled={copyingImage === (lpo.id || lpo.lpoNo)}
                                      className="flex items-center w-full px-4 py-2 text-left text-sm text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-gray-700 disabled:opacity-50 disabled:cursor-not-allowed"
                                    >
                                      {copyingImage === (lpo.id || lpo.lpoNo) ? (
                                        <Loader2 className="w-4 h-4 mr-2 text-blue-600 animate-spin" />
                                      ) : (
                                        <Image className="w-4 h-4 mr-2" />
                                      )}
                                      {copyingImage === (lpo.id || lpo.lpoNo) ? 'Copying...' : 'Copy as Image'}
                                    </button>
                                    <button
                                      onClick={() => handleCopyWhatsAppText(lpo)}
                                      className="flex items-center w-full px-4 py-2 text-left text-sm text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-gray-700"
                                    >
                                      <MessageSquare className="w-4 h-4 mr-2" />
                                      Copy for WhatsApp
                                    </button>
                                    <button
                                      onClick={() => handleCopyCsvText(lpo)}
                                      className="flex items-center w-full px-4 py-2 text-left text-sm text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-gray-700"
                                    >
                                      <FileSpreadsheet className="w-4 h-4 mr-2" />
                                      Copy as CSV Text
                                    </button>
                                    
                                    <div className="border-t border-gray-200 dark:border-gray-600 my-1"></div>
                                    
                                    <div className="px-3 py-2 text-xs font-semibold text-gray-500 dark:text-gray-400 uppercase">
                                      Download Options
                                    </div>
                                    <button
                                      onClick={() => handleDownloadPDF(lpo)}
                                      className="flex items-center w-full px-4 py-2 text-left text-sm text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-gray-700"
                                    >
                                      <FileDown className="w-4 h-4 mr-2 text-red-600" />
                                      Download as PDF
                                    </button>
                                    <button
                                      onClick={() => handleDownloadImage(lpo)}
                                      className="flex items-center w-full px-4 py-2 text-left text-sm text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-gray-700"
                                    >
                                      <Download className="w-4 h-4 mr-2 text-green-600" />
                                      Download as Image
                                    </button>
                                  </div>
                                </div>
                              )}
                            </div>
                            

                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </>
        )}
        
        {/* Pagination */}
        {!loading && orders.length > 0 && (
          <Pagination
            currentPage={currentPage}
            totalPages={totalPages}
            totalItems={totalItems}
            itemsPerPage={itemsPerPage}
            onPageChange={handlePageChange}
            onItemsPerPageChange={handleItemsPerPageChange}
          />
        )}
      </div>

      <LPODetailForm
        isOpen={isDetailFormOpen}
        onClose={() => setIsDetailFormOpen(false)}
        onSubmit={handleDetailSubmit}
      />
        </>
      )}
    </div>
  );
};

export default LPOs;
