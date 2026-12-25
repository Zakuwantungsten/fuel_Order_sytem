/**
 * Rounded LPO table with single hairlines. Cells draw only their right and bottom
 * edges, because collapsed borders cannot be rounded and html2canvas doubles them.
 */
export const LPO_TABLE_CSS = `
  .lpo-table {
    border-collapse: separate !important;
    border-spacing: 0 !important;
    border: 1px solid #000 !important;
    border-radius: 8px !important;
    overflow: hidden !important;
    box-shadow: none !important;
  }
  .lpo-table th, .lpo-table td { border-width: 0 1px 1px 0 !important; }
  .lpo-table tr > :last-child { border-right-width: 0 !important; }
  .lpo-table tbody tr:last-child td { border-bottom-width: 0 !important; }
`;
