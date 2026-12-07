import React, { useState, useEffect, useRef } from 'react';
import { X, Zap, Lock, Unlock, AlertTriangle } from 'lucide-react';
import { FuelRecord } from '../types';
import { fuelRecordsAPI } from '../services/api';

interface FuelRecordFormProps {
  isOpen: boolean;
  onClose: () => void;
  onSubmit: (data: Partial<FuelRecord>) => void | Promise<void>;
  initialData?: FuelRecord;
  autoCalculated?: boolean; // Indicates if this was auto-created from a DO
}

const FuelRecordForm: React.FC<FuelRecordFormProps> = ({
  isOpen,
  onClose,
  onSubmit,
  initialData,
  autoCalculated = false,
}) => {
  const getCurrentDate = () => {
    const now = new Date();
    const day = String(now.getDate()).padStart(2, '0');
    const month = String(now.getMonth() + 1).padStart(2, '0');
    const year = now.getFullYear();
    return `${year}-${month}-${day}`;
  };

  const [formData, setFormData] = useState<Partial<FuelRecord>>({
    date: getCurrentDate(),
    truckNo: '',
    goingDo: '',
    returnDo: '',
    start: '',
    from: '',
    to: '',
    totalLts: 0,
    extra: 0,
    mmsaYard: 0,
    tangaYard: 0,
    darYard: 0,
    tangaGoing: 0,
    darGoing: 0,
    moroGoing: 0,
    mbeyaGoing: 0,
    tdmGoing: 0,
    zambiaGoing: 0,
    congoFuel: 0,
    zambiaReturn: 0,
    tundumaReturn: 0,
    mbeyaReturn: 0,
    moroReturn: 0,
    darReturn: 0,
    tangaReturn: 0,
    balance: 0,
  });

  const [lockedFields, setLockedFields] = useState<Set<string>>(new Set());
  const [reason, setReason] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const isEditing = Boolean(initialData);

  const [doAmbiguityModal, setDoAmbiguityModal] = useState<{
    open: boolean;
    doNo: string;
    matches: { fuelRecord: FuelRecord; direction: 'going' | 'returning' }[];
  }>({ open: false, doNo: '', matches: [] });

  const pendingSubmit = useRef<Partial<FuelRecord> | null>(null);

  useEffect(() => {
    if (initialData) {
      // Sanitize null checkpoint values to 0 so they don't fail backend validation
      const CHECKPOINT_FIELDS = [
        'mmsaYard', 'tangaYard', 'darYard', 'tangaGoing', 'darGoing', 'moroGoing', 'mbeyaGoing',
        'tdmGoing', 'zambiaGoing', 'congoFuel', 'zambiaReturn', 'tundumaReturn',
        'mbeyaReturn', 'moroReturn', 'darReturn', 'tangaReturn',
      ] as const;
      const sanitized = { ...initialData };
      for (const field of CHECKPOINT_FIELDS) {
        if (sanitized[field] == null) sanitized[field] = 0;
      }
      setFormData(sanitized);

      // If auto-calculated, lock all allocation fields by default
      if (autoCalculated) {
        setLockedFields(new Set([
          'extra', 'tangaYard', 'darYard', 'tangaGoing', 'darGoing', 'moroGoing',
          'mbeyaGoing', 'tdmGoing', 'zambiaGoing', 'congoFuel',
          'zambiaReturn', 'tundumaReturn', 'mbeyaReturn', 'moroReturn',
          'darReturn', 'tangaReturn'
        ]));
      }
    }
  }, [initialData, autoCalculated]);

  // Auto-calculate balance whenever allocation fields change
  // Formula: Balance = (Total Liters + Extra) - (Sum of ALL Checkpoints)
  // All checkpoint values are stored as POSITIVE numbers
  useEffect(() => {
    const totalFuel = (formData.totalLts || 0) + (formData.extra || 0);
    
    // Sum all checkpoints as positive values
    const totalCheckpoints = (
      Math.abs(formData.mmsaYard || 0) +
      Math.abs(formData.tangaYard || 0) +
      Math.abs(formData.darYard || 0) +
      Math.abs(formData.tangaGoing || 0) +
      Math.abs(formData.darGoing || 0) +
      Math.abs(formData.moroGoing || 0) +
      Math.abs(formData.mbeyaGoing || 0) +
      Math.abs(formData.tdmGoing || 0) +
      Math.abs(formData.zambiaGoing || 0) +
      Math.abs(formData.congoFuel || 0) +
      Math.abs(formData.zambiaReturn || 0) +
      Math.abs(formData.tundumaReturn || 0) +
      Math.abs(formData.mbeyaReturn || 0) +
      Math.abs(formData.moroReturn || 0) +
      Math.abs(formData.darReturn || 0) +
      Math.abs(formData.tangaReturn || 0)
    );
    
    // Subtract total checkpoints from total fuel
    const calculatedBalance = totalFuel - totalCheckpoints;
    
    setFormData(prev => ({
      ...prev,
      balance: calculatedBalance
    }));
  }, [
    formData.totalLts, formData.extra, formData.mmsaYard, formData.tangaYard,
    formData.darYard, formData.tangaGoing, formData.darGoing, formData.moroGoing, formData.mbeyaGoing,
    formData.tdmGoing, formData.zambiaGoing, formData.congoFuel, formData.zambiaReturn,
    formData.tundumaReturn, formData.mbeyaReturn, formData.moroReturn,
    formData.darReturn, formData.tangaReturn
  ]);

  const handleChange = (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => {
    const { name, value } = e.target;
    
    // Don't allow changes to locked fields
    if (lockedFields.has(name)) {
      return;
    }
    
    // Auto-uppercase text fields for consistency
    const uppercaseFields = ['truckNo', 'start', 'from', 'to', 'goingDo', 'returnDo'];
    let finalValue: string | number = value;
    
    if (['totalLts', 'extra', 'mmsaYard', 'tangaYard', 'darYard', 'tangaGoing', 'darGoing',
         'moroGoing', 'mbeyaGoing', 'tdmGoing', 'zambiaGoing', 'congoFuel',
         'zambiaReturn', 'tundumaReturn', 'mbeyaReturn', 'moroReturn', 'darReturn', 'tangaReturn'].includes(name)) {
      finalValue = parseFloat(value) || 0;
    } else if (uppercaseFields.includes(name)) {
      finalValue = value.toUpperCase();
    }
    
    setFormData((prev) => ({
      ...prev,
      [name]: finalValue,
    }));
  };

  const toggleFieldLock = (fieldName: string) => {
    setLockedFields(prev => {
      const newSet = new Set(prev);
      if (newSet.has(fieldName)) {
        newSet.delete(fieldName);
      } else {
        newSet.add(fieldName);
      }
      return newSet;
    });
  };

  const renderFuelInput = (
    label: string,
    fieldName: keyof FuelRecord,
    isAutoCalculated: boolean = false
  ) => {
    const isLocked = lockedFields.has(fieldName as string);
    const value = formData[fieldName] as number || 0;
    
    return (
      <div>
        <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1 flex items-center justify-between">
          <span className="flex items-center">
            {label}
            {isAutoCalculated && (
              <span title="Auto-calculated">
                <Zap className="w-3 h-3 ml-1 text-blue-500" />
              </span>
            )}
          </span>
          {isAutoCalculated && (
            <button
              type="button"
              onClick={() => toggleFieldLock(fieldName as string)}
              className="p-1 hover:bg-gray-100 dark:hover:bg-gray-700 rounded"
              title={isLocked ? "Unlock to edit" : "Lock to prevent changes"}
            >
              {isLocked ? (
                <Lock className="w-3 h-3 text-gray-500 dark:text-gray-400" />
              ) : (
                <Unlock className="w-3 h-3 text-green-500" />
              )}
            </button>
          )}
        </label>
        <input
          type="number"
          name={fieldName as string}
          value={value}
          onChange={handleChange}
          onWheel={(e) => (e.target as HTMLInputElement).blur()}
          disabled={isLocked}
          step="any"
          className={`w-full px-3 py-2 border rounded-md focus:ring-2 focus:ring-primary-500 focus:border-transparent [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none ${
            isLocked ? 'bg-gray-100 dark:bg-gray-600 cursor-not-allowed' : 'border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-700 text-gray-900 dark:text-gray-100'
          } ${isAutoCalculated && !isLocked ? 'border-blue-300 dark:border-blue-600 bg-blue-50 dark:bg-blue-900/20' : ''}`}
        />
      </div>
    );
  };

  const doSubmit = async (submitData: Partial<FuelRecord>) => {
    setIsSubmitting(true);
    try {
      await onSubmit(submitData);
    } finally {
      setIsSubmitting(false);
    }
    // Do NOT call onClose() here — the parent closes the form after the async
    // save completes. Calling onClose() here races the PUT with a DELETE /lock,
    // which causes the backend to reject the save with 409 (no lock found).
  };

  const checkDoConflict = async (
    doNo: string
  ): Promise<{ fuelRecord: FuelRecord; direction: 'going' | 'returning' }[] | null> => {
    if (!doNo || doNo === 'NIL' || doNo.length < 3) return null;
    try {
      const result = await fuelRecordsAPI.getByDoNumber(doNo);
      if (!result) return null;
      // Filter out the record currently being edited — only flag OTHER records
      const currentId = initialData?.id ?? initialData?._id;
      const conflicts = result.matches.filter(m => {
        const matchId = m.fuelRecord?.id ?? m.fuelRecord?._id;
        return String(matchId) !== String(currentId);
      });
      return conflicts.length > 0 ? conflicts : null;
    } catch {
      return null; // never block save on a lookup error
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmitting) return;
    const trimmedReason = reason.trim();
    const submitData = trimmedReason ? { ...formData, reason: trimmedReason } : formData;

    // Check both DOs — warn if either already belongs to a different truck's record
    const goingDoNo = (formData.goingDo || '').trim().toUpperCase();
    const returnDoNo = (formData.returnDo || '').trim().toUpperCase();

    const goingConflicts = await checkDoConflict(goingDoNo);
    if (goingConflicts) {
      pendingSubmit.current = submitData;
      setDoAmbiguityModal({ open: true, doNo: goingDoNo, matches: goingConflicts });
      return;
    }

    const returnConflicts = await checkDoConflict(returnDoNo);
    if (returnConflicts) {
      pendingSubmit.current = submitData;
      setDoAmbiguityModal({ open: true, doNo: returnDoNo, matches: returnConflicts });
      return;
    }

    await doSubmit(submitData);
  };

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4">
      <div className="bg-white dark:bg-gray-800 rounded-lg shadow-xl max-w-6xl w-full max-h-[90vh] overflow-y-auto transition-colors">
        <div className="sticky top-0 bg-white dark:bg-gray-800 border-b dark:border-gray-700 px-6 py-4 flex items-center justify-between">
          <h2 className="text-xl font-semibold text-gray-900 dark:text-gray-100">
            {initialData ? 'Edit Fuel Record' : 'New Fuel Record'}
          </h2>
          <button
            onClick={onClose}
            className="text-gray-400 hover:text-gray-500"
          >
            <X className="w-6 h-6" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-6">
          {/* Auto-calculation notice */}
          {autoCalculated && (
            <div className="mb-6 bg-blue-50 dark:bg-blue-900/20 border border-blue-200 dark:border-blue-700 rounded-lg p-4">
              <div className="flex items-start">
                <Zap className="w-5 h-5 text-blue-600 dark:text-blue-400 mr-3 mt-0.5" />
                <div className="flex-1">
                  <h4 className="text-sm font-semibold text-blue-900 dark:text-blue-100 mb-1">
                    Auto-Calculated Values
                  </h4>
                  <p className="text-xs text-blue-700 dark:text-blue-300">
                    This fuel record was automatically calculated based on the delivery order. 
                    Fields marked with <Zap className="inline w-3 h-3" /> are auto-calculated and locked by default. 
                    Click <Unlock className="inline w-3 h-3" /> to unlock and manually override any value.
                  </p>
                </div>
              </div>
            </div>
          )}

          {/* Basic Information */}
          <div className="mb-6">
            <h3 className="text-lg font-medium text-gray-900 dark:text-gray-100 mb-4">Basic Information</h3>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                  Date *
                </label>
                <input
                  type="date"
                  name="date"
                  value={formData.date}
                  onChange={handleChange}
                  required
                  className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-md focus:ring-2 focus:ring-primary-500 focus:border-transparent bg-white dark:bg-gray-700 text-gray-900 dark:text-gray-100"
                />
              </div>

              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                  Truck No. *
                </label>
                <input
                  type="text"
                  name="truckNo"
                  value={formData.truckNo}
                  onChange={handleChange}
                  required
                  style={{ textTransform: 'uppercase' }}
                  placeholder="e.g., T705 DXY"
                  className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-md focus:ring-2 focus:ring-primary-500 focus:border-transparent bg-white dark:bg-gray-700 text-gray-900 dark:text-gray-100 placeholder-gray-400 dark:placeholder-gray-500"
                />
              </div>

              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                  Going DO *
                </label>
                <input
                  type="text"
                  name="goingDo"
                  value={formData.goingDo}
                  onChange={handleChange}
                  required
                  placeholder="e.g., 6395"
                  className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-md focus:ring-2 focus:ring-primary-500 focus:border-transparent bg-white dark:bg-gray-700 text-gray-900 dark:text-gray-100 placeholder-gray-400 dark:placeholder-gray-500"
                />
              </div>

              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                  Return DO
                </label>
                <input
                  type="text"
                  name="returnDo"
                  value={formData.returnDo || ''}
                  onChange={handleChange}
                  placeholder="Optional"
                  className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-md focus:ring-2 focus:ring-primary-500 focus:border-transparent bg-white dark:bg-gray-700 text-gray-900 dark:text-gray-100 placeholder-gray-400 dark:placeholder-gray-500"
                />
              </div>

              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                  Start *
                </label>
                <input
                  type="text"
                  name="start"
                  value={formData.start}
                  onChange={handleChange}
                  required
                  placeholder="e.g., DAR"
                  className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-md focus:ring-2 focus:ring-primary-500 focus:border-transparent bg-white dark:bg-gray-700 text-gray-900 dark:text-gray-100 placeholder-gray-400 dark:placeholder-gray-500"
                />
              </div>

              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                  From *
                </label>
                <input
                  type="text"
                  name="from"
                  value={formData.from}
                  onChange={handleChange}
                  required
                  placeholder="e.g., DAR"
                  className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-md focus:ring-2 focus:ring-primary-500 focus:border-transparent bg-white dark:bg-gray-700 text-gray-900 dark:text-gray-100 placeholder-gray-400 dark:placeholder-gray-500"
                />
              </div>

              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                  To *
                </label>
                <input
                  type="text"
                  name="to"
                  value={formData.to}
                  onChange={handleChange}
                  required
                  placeholder="e.g., Kpm, Likasi, Kolwezi"
                  className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-md focus:ring-2 focus:ring-primary-500 focus:border-transparent bg-white dark:bg-gray-700 text-gray-900 dark:text-gray-100 placeholder-gray-400 dark:placeholder-gray-500"
                />
              </div>

              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                  Total Ltrs *
                </label>
                <input
                  type="number"
                  name="totalLts"
                  value={formData.totalLts ?? ''}
                  onChange={handleChange}
                  onWheel={(e) => (e.target as HTMLInputElement).blur()}
                  required
                  step="any"
                  className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-md focus:ring-2 focus:ring-primary-500 focus:border-transparent bg-white dark:bg-gray-700 text-gray-900 dark:text-gray-100 [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
                />
              </div>

              {renderFuelInput('Extra', 'extra', autoCalculated)}
            </div>
          </div>

          {/* Yard Allocations */}
          <div className="mb-6">
            <h3 className="text-lg font-medium text-gray-900 dark:text-gray-100 mb-4">Yard Allocations</h3>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              {renderFuelInput('MMSA Yard', 'mmsaYard', autoCalculated)}
              {renderFuelInput('Tanga Yard', 'tangaYard', autoCalculated)}
              {renderFuelInput('Dar Yard', 'darYard', autoCalculated)}
            </div>
          </div>

          {/* Going Fuel Allocations */}
          <div className="mb-6">
            <h3 className="text-lg font-medium text-gray-900 dark:text-gray-100 mb-4">Going Fuel Allocations</h3>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              {renderFuelInput('Tanga Going', 'tangaGoing', autoCalculated)}
              {renderFuelInput('Dar Going', 'darGoing', autoCalculated)}
              {renderFuelInput('Moro Going', 'moroGoing', autoCalculated)}
              {renderFuelInput('Mbeya Going', 'mbeyaGoing', autoCalculated)}
              {renderFuelInput('Tdm Going', 'tdmGoing', autoCalculated)}
              {renderFuelInput('Zambia Going', 'zambiaGoing', autoCalculated)}
              {renderFuelInput('Congo Fuel', 'congoFuel', autoCalculated)}
            </div>
          </div>

          {/* Return Fuel Allocations */}
          <div className="mb-6">
            <h3 className="text-lg font-medium text-gray-900 dark:text-gray-100 mb-4">Return Fuel Allocations</h3>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              {renderFuelInput('Zambia Return', 'zambiaReturn', autoCalculated)}
              {renderFuelInput('Tunduma Return', 'tundumaReturn', autoCalculated)}
              {renderFuelInput('Mbeya Return', 'mbeyaReturn', autoCalculated)}
              {renderFuelInput('Moro Return', 'moroReturn', autoCalculated)}
              {renderFuelInput('Dar Return', 'darReturn', autoCalculated)}
              {renderFuelInput('Tanga Return', 'tangaReturn', autoCalculated)}
            </div>
          </div>

          {/* Balance */}
          <div className="mb-6">
            <h3 className="text-lg font-medium text-gray-900 dark:text-gray-100 mb-4">Balance (Auto-calculated)</h3>
            <div className="bg-primary-50 dark:bg-primary-900/20 border border-primary-200 dark:border-primary-700 rounded-lg p-4">
              <div className="flex justify-between items-center">
                <div>
                  <p className="text-sm text-gray-600 dark:text-gray-400 mb-1">
                    Total Fuel: {((formData.totalLts || 0) + (formData.extra || 0)).toLocaleString()} Ltrs
                  </p>
                  <p className="text-xs text-gray-500 dark:text-gray-400">
                    (Total Ltrs + Extra) - All Allocations
                  </p>
                </div>
                <div className="text-right">
                  <p className="text-sm text-gray-600 dark:text-gray-400">Remaining Balance:</p>
                  <p className={`text-3xl font-bold ${(formData.balance || 0) < 0 ? 'text-red-600 dark:text-red-400' : 'text-green-600 dark:text-green-400'}`}>
                    {(formData.balance || 0).toLocaleString()} Ltrs
                  </p>
                </div>
              </div>
            </div>
            <input
              type="hidden"
              name="balance"
              value={formData.balance || 0}
            />
          </div>

          {/* Reason for sensitive field change */}
          {isEditing && (
            <div className="col-span-full">
              <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                Reason for change (optional)
              </label>
              <textarea
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                placeholder="Optional: add a short reason for this update"
                rows={2}
                className="w-full px-3 py-2 border rounded-md text-sm dark:bg-gray-700 dark:border-gray-600 dark:text-gray-200"
              />
            </div>
          )}

          {/* Form Actions */}
          <div className="flex justify-end space-x-3 pt-4 border-t dark:border-gray-700">
            <button
              type="button"
              onClick={onClose}
              disabled={isSubmitting}
              className="px-4 py-2 border border-gray-300 dark:border-gray-600 rounded-md text-sm font-medium text-gray-700 dark:text-gray-200 bg-white dark:bg-gray-800 hover:bg-gray-50 dark:hover:bg-gray-700 transition-colors disabled:opacity-60 disabled:cursor-not-allowed"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={isSubmitting}
              className="px-4 py-2 border border-transparent rounded-md shadow-sm text-sm font-medium text-white bg-primary-600 hover:bg-primary-700 disabled:opacity-60 disabled:cursor-not-allowed inline-flex items-center justify-center gap-2"
            >
              {isSubmitting && (
                <div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />
              )}
              {isSubmitting
                ? (initialData ? 'Updating…' : 'Creating…')
                : `${initialData ? 'Update' : 'Create'} Record`}
            </button>
          </div>
        </form>
      </div>

      {doAmbiguityModal.open && (
        <div
          className="fixed inset-0 z-[70] flex items-center justify-center bg-black/50 p-4"
          onClick={() => setDoAmbiguityModal(prev => ({ ...prev, open: false }))}
        >
          <div
            className="w-full max-w-lg rounded-2xl bg-white dark:bg-gray-900 shadow-2xl border border-gray-200 dark:border-gray-700 overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start gap-3 p-5 border-b border-gray-100 dark:border-gray-800">
              <AlertTriangle className="w-6 h-6 text-amber-500 flex-shrink-0 mt-0.5" />
              <div>
                <h3 className="text-base font-bold text-gray-900 dark:text-gray-100">
                  DO {doAmbiguityModal.doNo} is already on{' '}
                  {doAmbiguityModal.matches.length === 1
                    ? 'another truck'
                    : `${doAmbiguityModal.matches.length} other trucks`}
                </h3>
                <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">
                  This DO number is already assigned to a different fuel record.
                  Are you sure you want to use it here?
                </p>
              </div>
            </div>

            <div className="p-3 max-h-[55vh] overflow-y-auto space-y-2">
              {doAmbiguityModal.matches.map((m, i) => (
                <div
                  key={`${m.fuelRecord?.id || m.fuelRecord?._id || i}`}
                  className="rounded-xl border border-gray-200 dark:border-gray-700 p-3"
                >
                  <div className="flex items-center justify-between gap-3">
                    <span className="font-bold text-gray-900 dark:text-gray-100 font-mono">
                      {m.fuelRecord?.truckNo || '—'}
                    </span>
                    <span className={`text-[11px] font-bold uppercase px-2 py-0.5 rounded-md ${
                      m.direction === 'returning'
                        ? 'bg-orange-100 text-orange-700 dark:bg-orange-900/40 dark:text-orange-300'
                        : 'bg-green-100 text-green-700 dark:bg-green-900/40 dark:text-green-300'
                    }`}>
                      {m.direction === 'returning' ? 'Returning' : 'Going'}
                    </span>
                  </div>
                  <div className="mt-1.5 flex flex-wrap gap-x-4 gap-y-0.5 text-xs text-gray-500 dark:text-gray-400">
                    <span>Date: <span className="text-gray-700 dark:text-gray-300">{m.fuelRecord?.date || '—'}</span></span>
                    <span>Dest: <span className="text-gray-700 dark:text-gray-300">{m.fuelRecord?.to || '—'}</span></span>
                    <span>Balance: <span className="text-gray-700 dark:text-gray-300 font-mono">{m.fuelRecord?.balance ?? 0}L</span></span>
                  </div>
                  <div className="mt-1 text-[11px] text-gray-400 dark:text-gray-500">
                    Going DO {m.fuelRecord?.goingDo} · Return DO {m.fuelRecord?.returnDo || 'NIL'}
                  </div>
                </div>
              ))}
            </div>

            <div className="flex justify-end gap-2 p-4 border-t border-gray-100 dark:border-gray-800">
              <button
                type="button"
                onClick={() => {
                  pendingSubmit.current = null;
                  setDoAmbiguityModal(prev => ({ ...prev, open: false }));
                }}
                className="px-4 py-2 text-sm font-semibold rounded-lg border border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-gray-800"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={async () => {
                  const data = pendingSubmit.current;
                  pendingSubmit.current = null;
                  setDoAmbiguityModal(prev => ({ ...prev, open: false }));
                  if (data) await doSubmit(data);
                }}
                className="px-4 py-2 text-sm font-semibold rounded-lg bg-amber-500 hover:bg-amber-600 text-white"
              >
                Submit Anyway
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default FuelRecordForm;
