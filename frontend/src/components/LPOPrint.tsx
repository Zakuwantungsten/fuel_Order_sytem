import { forwardRef, useMemo } from 'react';
import { LPOSummary } from '../types';
import { LPOVerificationBlock, LPOVerifiedPageFooter } from './LPOVerificationBlock';
import { LPO_TABLE_CSS } from './lpoTableStyles';
import type { LPOVerificationStamp } from '../services/lpoVerification';

interface LPOPrintProps {
  data: LPOSummary;
  preparedBy?: string; // Username for prepared by field
  approvedBy?: string; // Name of approver (for Driver's Account LPOs)
  verification?: LPOVerificationStamp; // QR block; omitted for LPOs with no stored document
}

interface LPOEntry {
  doNo: string;
  truckNo: string;
  liters: number;
  rate: number;
  amount: number;
  dest: string;
  isCancelled?: boolean;
  isDriverAccount?: boolean;
  isRefer?: boolean;
  referenceDoNo?: string;
  originalLiters?: number | null;
}

/** Rows per page for LPO image/print templates — keep in sync with PDF continuation pages. */
export const LPO_ROWS_PER_PAGE = 25;

/** More trucks than this and the rows tighten. */
const COMPACT_ABOVE_ROWS = 11;

const LPOPrint = forwardRef<HTMLDivElement, LPOPrintProps>(({ data, preparedBy, approvedBy, verification }, ref) => {
  // Original readable sizing — more rows via pagination count, not by shrinking cells
  const fontSize = '13px';
  const headerFontSize = '14px';
  
  const ROWS_PER_PAGE = LPO_ROWS_PER_PAGE;
  
  const pages = useMemo(() => {
    const allPages: LPOEntry[][] = [];
    const entries = data.entries;
    
    if (entries.length <= ROWS_PER_PAGE) {
      // Single page
      allPages.push(entries);
    } else {
      // Multi-page - split entries
      for (let i = 0; i < entries.length; i += ROWS_PER_PAGE) {
        allPages.push(entries.slice(i, i + ROWS_PER_PAGE));
      }
    }
    
    return allPages;
  }, [data.entries]);
  
  const totalPages = pages.length;

  // Long single-page LPOs keep the text size but lose spacing, so up to
  // LPO_ROWS_PER_PAGE trucks and the QR block still fit one A4 page.
  const compact = totalPages === 1 && data.entries.length > COMPACT_ABOVE_ROWS;
  const compactCellPadding = data.entries.length > 22 ? '2px 6px' : '3px 6px';
  
  // Calculate totals
  const totalLiters = data.entries
    .filter(entry => !entry.isCancelled)
    .reduce((sum, entry) => sum + entry.liters, 0);
  
  const totalAmount = data.entries
    .filter(entry => !entry.isCancelled)
    .reduce((sum, entry) => sum + entry.amount, 0);

  // Derive currency from stored value or fallback heuristic
  const printCurrency: 'USD' | 'TZS' = data.currency || (() => {
    const upper = (data.station || '').toUpperCase();
    return (upper.startsWith('LAKE') && !upper.includes('TUNDUMA')) ? 'USD' : 'TZS';
  })();

  const formatAmount = (amount: number) =>
    printCurrency === 'USD'
      ? `$ ${amount.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
      : `TZS ${amount.toLocaleString()}`;
  const renderTableHeader = () => (
    <thead>
      <tr style={{ backgroundColor: '#f5f5f5' }}>
        <th style={{ 
          border: '1px solid #000',
          padding: '8px 6px',
          textAlign: 'center',
          fontWeight: 'bold',
          fontSize: headerFontSize,
          color: '#000',
          verticalAlign: 'middle',
          lineHeight: '1.2'
        }}>
          DO No.
        </th>
        <th style={{ 
          border: '1px solid #000',
          padding: '8px 6px',
          textAlign: 'center',
          fontWeight: 'bold',
          fontSize: headerFontSize,
          color: '#000',
          verticalAlign: 'middle',
          lineHeight: '1.2'
        }}>
          Truck No.
        </th>
        <th style={{ 
          border: '1px solid #000',
          padding: '8px 6px',
          textAlign: 'center',
          fontWeight: 'bold',
          fontSize: headerFontSize,
          color: '#000',
          verticalAlign: 'middle',
          lineHeight: '1.2'
        }}>
          Liters
        </th>
        <th style={{ 
          border: '1px solid #000',
          padding: '8px 6px',
          textAlign: 'center',
          fontWeight: 'bold',
          fontSize: headerFontSize,
          color: '#000',
          verticalAlign: 'middle',
          lineHeight: '1.2'
        }}>
          Rate ({printCurrency})
        </th>
        <th style={{ 
          border: '1px solid #000',
          padding: '8px 6px',
          textAlign: 'center',
          fontWeight: 'bold',
          fontSize: headerFontSize,
          color: '#000',
          verticalAlign: 'middle',
          lineHeight: '1.2'
        }}>
          Amount ({printCurrency})
        </th>
        <th style={{ 
          border: '1px solid #000',
          padding: '8px 6px',
          textAlign: 'center',
          fontWeight: 'bold',
          fontSize: headerFontSize,
          color: '#000',
          verticalAlign: 'middle',
          lineHeight: '1.2'
        }}>
          Dest.
        </th>
      </tr>
    </thead>
  );

  // Render table row
  const renderTableRow = (entry: LPOEntry, index: number) => {
    const isCancelled = entry.isCancelled || false;
    const isDriverAccount = entry.isDriverAccount || false;
    const isRefer = entry.isRefer || false;
    const isAmended =
      !isCancelled &&
      entry.originalLiters != null &&
      entry.originalLiters !== entry.liters;
    const displayDoNo = isCancelled ? 'CANCELLED'
      : isRefer ? 'REF'
      : isDriverAccount ? (entry.referenceDoNo ? `DA(NIL)-${entry.referenceDoNo}` : 'DA(NIL)')
      : entry.doNo;
    const displayDest = isDriverAccount ? 'NIL' : isRefer ? (entry.dest || 'REFER') : entry.dest;
    
    // Cancelled > Amended (orange) > Refer > Driver Account > zebra
    const rowBgColor = isCancelled 
      ? '#ffe6e6'
      : isAmended
        ? '#ffd4a3'
      : isRefer
        ? '#fff7ed'
      : isDriverAccount 
        ? '#fff3e6'
        : (index % 2 === 0 ? '#fff' : '#fafafa');
    
    const textColor = isCancelled ? '#cc0000' : '#000';
    const textDecoration = isCancelled ? 'line-through' : 'none';
    
    return (
      <tr key={index} style={{ backgroundColor: rowBgColor }}>
        <td style={{ 
          border: '1px solid #000',
          padding: '8px 6px',
          fontSize,
          textAlign: 'center',
          verticalAlign: 'middle',
          color: isCancelled ? '#cc0000' : isRefer ? '#c2410c' : isDriverAccount ? '#cc6600' : '#000',
          fontWeight: '500',
          textDecoration: isCancelled ? 'line-through' : 'none',
          lineHeight: '1.4'
        }}>
          {displayDoNo}
        </td>
        <td style={{ 
          border: '1px solid #000',
          padding: '8px 6px',
          fontSize,
          textAlign: 'center',
          verticalAlign: 'middle',
          color: textColor,
          fontWeight: '500',
          lineHeight: '1.4'
        }}>
          {entry.truckNo}
        </td>
        <td style={{ 
          border: '1px solid #000',
          padding: '8px 6px',
          fontSize,
          textAlign: 'center',
          verticalAlign: 'middle',
          color: textColor,
          fontWeight: '500',
          textDecoration: isCancelled ? 'line-through' : 'none',
          lineHeight: '1.4'
        }}>
          {isAmended && entry.originalLiters != null && (
            // Gradient strike mid-glyph — html2canvas mishandles text-decoration / absolute overlays
            <span style={{
              display: 'inline',
              color: '#cc0000',
              marginRight: '6px',
              fontSize: '11px',
              fontWeight: 500,
              backgroundImage: 'linear-gradient(to bottom, transparent 0%, transparent 46%, #cc0000 46%, #cc0000 56%, transparent 56%)',
              backgroundRepeat: 'no-repeat',
              backgroundSize: '100% 100%',
              padding: '0 1px',
            }}>
              {entry.originalLiters.toLocaleString()}
            </span>
          )}
          {entry.liters.toLocaleString()}
        </td>
        <td style={{ 
          border: '1px solid #000',
          padding: '8px 6px',
          fontSize,
          textAlign: 'center',
          verticalAlign: 'middle',
          color: isCancelled ? '#cc0000' : '#333',
          textDecoration,
          lineHeight: '1.4'
        }}>
          {entry.rate.toLocaleString('en-US', {
            minimumFractionDigits: 1,
            maximumFractionDigits: 1
          })}
        </td>
        <td style={{ 
          border: '1px solid #000',
          padding: '8px 6px',
          fontSize,
          textAlign: 'center',
          verticalAlign: 'middle',
          color: textColor,
          fontWeight: '500',
          textDecoration,
          lineHeight: '1.4'
        }}>
          {entry.amount.toLocaleString('en-US', {
            minimumFractionDigits: 2,
            maximumFractionDigits: 2
          })}
        </td>
        <td style={{ 
          border: '1px solid #000',
          padding: '8px 6px',
          fontSize,
          textAlign: 'center',
          verticalAlign: 'middle',
          color: isCancelled ? '#cc0000' : isDriverAccount ? '#cc6600' : '#333',
          textDecoration: isCancelled ? 'line-through' : 'none',
          lineHeight: '1.4'
        }}>
          {displayDest}
        </td>
      </tr>
    );
  };

  return (
    <div ref={ref} className="bg-white lpo-print-container" style={{ 
      width: '794px', 
      minWidth: '794px',
      fontFamily: 'Arial, sans-serif',
      position: 'relative',
      boxSizing: 'border-box'
    }}>
      {pages.map((pageEntries, pageIndex) => {
        const isFirstPage = pageIndex === 0;
        const isLastPage = pageIndex === totalPages - 1;
        const pageNumber = pageIndex + 1;
        
        return (
          <div 
            key={pageIndex} 
            className="lpo-page"
            style={{
              width: '100%',
              minHeight: '297mm',
              display: 'flex',
              flexDirection: 'column',
              padding: compact ? '34px 20mm 62px' : '15mm 20mm 25mm 20mm',
              boxSizing: 'border-box',
              position: 'relative',
              pageBreakAfter: isLastPage ? 'auto' : 'always',
              backgroundColor: '#fff'
            }}
          >
            {/* Header Section - Only on first page */}
            {isFirstPage && (
              <>
                <div style={{ 
                  borderBottom: '3px solid #000',
                  paddingBottom: compact ? '10px' : '16px',
                  marginBottom: compact ? '12px' : '24px'
                }}>
                  <div style={{ 
                    display: 'flex', 
                    justifyContent: 'space-between',
                    alignItems: 'flex-start',
                    marginBottom: compact ? '8px' : '12px'
                  }}>
                    <div>
                      <h1 style={{ 
                        fontSize: '24px',
                        fontWeight: 'bold',
                        color: '#000',
                        margin: '0 0 4px 0',
                        letterSpacing: '0.5px'
                      }}>
                        LOCAL PURCHASE ORDER
                      </h1>
                      <p style={{ 
                        fontSize: '13px',
                        color: '#444',
                        margin: 0,
                        fontWeight: '500'
                      }}>
                        FUEL SUPPLY
                      </p>
                    </div>
                    <div style={{ textAlign: 'right' }}>
                      <div style={{ 
                        fontSize: '18px',
                        fontWeight: 'bold',
                        color: '#000',
                        marginBottom: '4px'
                      }}>
                        LPO No. {data.lpoNo}
                      </div>
                      <div style={{ 
                        fontSize: '15px',
                        color: '#000',
                        fontWeight: '700'
                      }}>
                        Date: {new Date(data.date).toLocaleDateString('en-GB', {
                          day: '2-digit',
                          month: '2-digit',
                          year: 'numeric'
                        })}
                      </div>
                    </div>
                  </div>
                  
                  <div style={{ 
                    display: 'grid',
                    gridTemplateColumns: '1fr 1fr',
                    gap: '16px',
                    marginTop: compact ? '8px' : '16px',
                    fontSize: '13px'
                  }}>
                    <div>
                      <span style={{ fontWeight: '400', color: '#000' }}>Station:</span>{' '}
                      <span style={{ color: '#000', fontWeight: '700', fontSize: '15px' }}>{data.station}</span>
                    </div>
                    <div>
                      <span style={{ fontWeight: 'bold', color: '#000' }}>Order of:</span>{' '}
                      <span style={{ color: '#333' }}>{data.orderOf}</span>
                    </div>
                  </div>
                </div>

                {/* Instructions */}
                <div style={{ 
                  marginBottom: compact ? '10px' : '20px',
                  padding: compact ? 0 : '8px 0',
                  borderTop: compact ? 'none' : '1px solid #ddd',
                  borderBottom: compact ? 'none' : '1px solid #ddd'
                }}>
                  <p style={{ 
                    fontSize: '13px',
                    fontWeight: 'bold',
                    textTransform: 'uppercase',
                    margin: 0,
                    color: '#000',
                    letterSpacing: '0.3px'
                  }}>
                    KINDLY SUPPLY THE FOLLOWING LITERS
                  </p>
                </div>
              </>
            )}
            
            {/* Continuation header for subsequent pages */}
            {!isFirstPage && (
              <div style={{ 
                borderBottom: '2px solid #000',
                paddingBottom: '12px',
                marginBottom: '20px'
              }}>
                <div style={{ 
                  display: 'flex', 
                  justifyContent: 'space-between',
                  alignItems: 'center'
                }}>
                  <div>
                    <h2 style={{ 
                      fontSize: '18px',
                      fontWeight: 'bold',
                      color: '#000',
                      margin: '0',
                      letterSpacing: '0.3px'
                    }}>
                      LPO No. {data.lpoNo} (Continued)
                    </h2>
                  </div>
                  <div style={{ 
                    fontSize: '15px',
                    color: '#000',
                    fontWeight: '700'
                  }}>
                    Date: {new Date(data.date).toLocaleDateString('en-GB', {
                      day: '2-digit',
                      month: '2-digit',
                      year: 'numeric'
                    })}
                  </div>
                </div>
              </div>
            )}

            {/* Table */}
            <table className="lpo-table" style={{ 
              width: '100%',
              borderCollapse: 'collapse',
              border: '2px solid #000',
              marginBottom: compact ? 0 : '20px',
              fontSize,
              tableLayout: 'fixed'
            }}>
              {renderTableHeader()}
              <tbody>
                {pageEntries.map((entry, index) => renderTableRow(entry, index))}
                
                {/* Total Row - Only on last page */}
                {isLastPage && (
                  <tr style={{ backgroundColor: '#e8e8e8' }}>
                    <td style={{ 
                      border: '1px solid #000',
                      padding: '8px 6px',
                      fontWeight: 'bold',
                      fontSize: headerFontSize,
                      textAlign: 'center',
                      verticalAlign: 'middle',
                      color: '#000',
                      lineHeight: '1.4'
                    }} colSpan={2}>
                      TOTAL
                    </td>
                    <td style={{ 
                      border: '1px solid #000',
                      padding: '8px 6px',
                      textAlign: 'center',
                      verticalAlign: 'middle',
                      fontWeight: 'bold',
                      fontSize: headerFontSize,
                      color: '#000',
                      lineHeight: '1.4'
                    }}>
                      {totalLiters.toLocaleString()}
                    </td>
                    <td style={{ 
                      border: '1px solid #000',
                      padding: '8px 6px',
                      textAlign: 'center',
                      verticalAlign: 'middle',
                      lineHeight: '1.4'
                    }}></td>
                    <td style={{ 
                      border: '1px solid #000',
                      padding: '8px 6px',
                      textAlign: 'center',
                      verticalAlign: 'middle',
                      fontWeight: 'bold',
                      fontSize: headerFontSize,
                      color: '#000',
                      lineHeight: '1.4'
                    }}>
                      {formatAmount(totalAmount)}
                    </td>
                    <td style={{ 
                      border: '1px solid #000',
                      padding: '8px 6px',
                      textAlign: 'center',
                      verticalAlign: 'middle',
                      lineHeight: '1.4'
                    }}></td>
                  </tr>
                )}
              </tbody>
            </table>

            {/* Signatures Section - Only on last page */}
            {isLastPage && (
              <>
                <div className="signatures-section" style={{ 
                  display: 'grid',
                  gridTemplateColumns: 'repeat(3, 1fr)',
                  gap: '32px',
                  marginTop: compact ? '22px' : '40px',
                  marginBottom: compact ? 0 : '24px'
                }}>
                  <div>
                    <div style={{ 
                      borderTop: '2px solid #000',
                      paddingTop: '8px',
                      minHeight: '60px'
                    }}>
                      <p style={{ 
                        fontSize: '12px',
                        fontWeight: 'bold',
                        margin: '0 0 4px 0',
                        color: '#000'
                      }}>
                        Prepared By
                      </p>
                      <p style={{ 
                        fontSize: '11px',
                        color: '#000',
                        margin: '4px 0',
                        fontWeight: '500'
                      }}>
                        {preparedBy || ''}
                      </p>
                      <p style={{ 
                        fontSize: '10px',
                        color: '#666',
                        margin: 0
                      }}>
                        Signature
                      </p>
                    </div>
                  </div>
                  <div>
                    <div style={{ 
                      borderTop: '2px solid #000',
                      paddingTop: '8px',
                      minHeight: '60px'
                    }}>
                      <p style={{ 
                        fontSize: '12px',
                        fontWeight: 'bold',
                        margin: '0 0 4px 0',
                        color: '#000'
                      }}>
                        Approved By
                      </p>
                      {approvedBy && (
                        <p style={{ 
                          fontSize: '11px',
                          color: '#000',
                          margin: '4px 0',
                          fontWeight: '500'
                        }}>
                          {approvedBy}
                        </p>
                      )}
                      <p style={{ 
                        fontSize: '10px',
                        color: '#666',
                        margin: 0
                      }}>
                        {approvedBy ? 'Signature' : 'Name & Signature'}
                      </p>
                    </div>
                  </div>
                  <div>
                    <div style={{ 
                      borderTop: '2px solid #000',
                      paddingTop: '8px',
                      minHeight: '60px'
                    }}>
                      <p style={{ 
                        fontSize: '12px',
                        fontWeight: 'bold',
                        margin: '0 0 4px 0',
                        color: '#000'
                      }}>
                        Received By
                      </p>
                      <p style={{ 
                        fontSize: '10px',
                        color: '#666',
                        margin: 0
                      }}>
                        Station Attendant
                      </p>
                    </div>
                  </div>
                </div>

                {/* Footer Notes */}
                {!verification && (
                <div style={{ 
                  marginTop: '24px',
                  paddingTop: '12px',
                  borderTop: '1px solid #ccc',
                  fontSize: '10px',
                  color: '#666',
                  marginBottom: '30px'
                }}>
                  <p style={{ margin: '0 0 4px 0' }}>
                    This is a computer-generated document. No signature is required.
                  </p>
                  <p style={{ margin: 0 }}>
                    For any queries, please contact the logistics department.
                  </p>
                </div>
                )}
              </>
            )}

            {verification && <LPOVerificationBlock stamp={verification} compact={compact} />}

            {/* Page Footer */}
            {verification ? (
              <LPOVerifiedPageFooter page={pageNumber} total={totalPages} compact={compact} />
            ) : (
            <div style={{
              position: 'absolute',
              bottom: '10mm',
              left: '20mm',
              right: '20mm',
              textAlign: 'center',
              fontSize: '11px',
              color: '#666',
              borderTop: '1px solid #ddd',
              paddingTop: '8px',
              fontWeight: '500'
            }}>
              Page {pageNumber} of {totalPages}
            </div>
            )}
          </div>
        );
      })}

      {/* Print Styles */}
      <style>{`${LPO_TABLE_CSS}
        ${compact ? `.lpo-print-container .lpo-table td { padding: ${compactCellPadding} !important; }
        .lpo-print-container .lpo-table th { padding: 4px 6px !important; }` : ''}
        @media print {
          body {
            print-color-adjust: exact !important;
            -webkit-print-color-adjust: exact !important;
          }
          
          @page {
            size: A4;
            margin: 0;
          }
          
          .no-print {
            display: none !important;
          }
          
          .lpo-page {
            page-break-after: always;
          }
          
          .lpo-page:last-child {
            page-break-after: auto;
          }
        }
        
        /* Prevent table rows from breaking across pages */
        table {
          page-break-inside: auto !important;
        }
        
        tr {
          page-break-inside: avoid !important;
          page-break-after: auto !important;
        }
        
        thead {
          display: table-header-group !important;
        }
        
        .lpo-print-container table th,
        .lpo-print-container table td {
          text-align: center !important;
          vertical-align: middle !important;
        }

        .lpo-print-container table th {
          line-height: 1.2 !important;
        }

        .lpo-print-container table td {
          line-height: 1.4 !important;
        }
        
        /* Prevent page breaks right after table header */
        thead tr {
          page-break-after: avoid !important;
        }
        
        tfoot {
          display: table-footer-group !important;
        }
        
        /* Prevent signatures section from splitting */
        .signatures-section {
          page-break-inside: avoid !important;
        }
      `}</style>
    </div>
  );
});

LPOPrint.displayName = 'LPOPrint';

export default LPOPrint;
