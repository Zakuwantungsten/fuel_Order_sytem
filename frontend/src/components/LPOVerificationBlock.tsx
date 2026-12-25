import type { LPOVerificationStamp } from '../services/lpoVerification';

/** Bottom-of-page block that lets a station check the LPO. Sits in a flex column page. */
export const LPOVerificationBlock = ({ stamp, compact = false }: { stamp: LPOVerificationStamp; compact?: boolean }) => {
  // 3.5 px per module is 7 whole pixels in the 2x image, so the code stays sharp (27 mm)
  const size = stamp.qrSize * 3.5;
  return (
    <div style={{ marginTop: 'auto', paddingTop: compact ? '10px' : '16px', breakInside: 'avoid' }}>
      <div style={{ borderTop: '2px solid #000', paddingTop: compact ? '14px' : '16px', display: 'flex', alignItems: 'center' }}>
        <img
          src={stamp.qrDataUrl}
          alt="QR code to check this LPO"
          style={{ display: 'block', width: `${size}px`, height: `${size}px`, maxWidth: 'none', flexShrink: 0, marginLeft: '4px', marginRight: '24px' }}
        />
        <div style={{ flex: 1, color: '#333', fontSize: '12px', lineHeight: '18px' }}>
          <div style={{ fontSize: '16px', lineHeight: '20px', fontWeight: 'bold', color: '#000', marginBottom: '5px' }}>
            Check this LPO before supplying fuel
          </div>
          <div>
            Scan with a phone camera. Trucks and liters on the phone must match this page.
          </div>
          <div style={{ fontFamily: "'Courier New', monospace", fontSize: '18px', lineHeight: '22px', fontWeight: 'bold', letterSpacing: '1px', color: '#000', margin: '8px 0 5px' }}>
            {stamp.displayCode}
          </div>
          <div>
            No camera? Enter this code at <span style={{ fontWeight: 'bold', color: '#000' }}>{stamp.manualUrl}</span>
          </div>
        </div>
      </div>
    </div>
  );
};

/** Footer line used on pages that carry the block. */
export const LPOVerifiedPageFooter = ({ page, total, compact = false }: { page: number; total: number; compact?: boolean }) => (
  <div
    style={{
      position: 'absolute', bottom: compact ? '6mm' : '10mm', left: '20mm', right: '20mm',
      display: 'flex', justifyContent: 'space-between',
      borderTop: '1px solid #ccc', paddingTop: '10px', fontSize: '11px', color: '#595959',
    }}
  >
    <span>Computer-generated document. Queries: contact the logistics department.</span>
    <span>Page {page} of {total}</span>
  </div>
);
