import JsBarcode from 'jsbarcode';

/**
 * A member's loyalty card, printed at bank-card size (85.6 × 54 mm) — on card
 * stock or a PVC card printer — with its number as a barcode the till scans.
 */
export interface LoyaltyCardData {
  number: string;
  memberName: string;
  programmeName: string;
  storeName: string;
  /** The company logo (a data URL from Settings), if there is one. */
  logo?: string | null;
}

const escape = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));

function barcode(value: string): string {
  try {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    JsBarcode(svg, value, { format: 'CODE128', width: 1.6, height: 38, displayValue: true, fontSize: 12, margin: 0, background: 'transparent' });
    return new XMLSerializer().serializeToString(svg);
  } catch {
    return `<div style="font-family:monospace;font-size:12pt">${escape(value)}</div>`;
  }
}

export function printLoyaltyCard(d: LoyaltyCardData): void {
  const logo = d.logo && /^data:image\//.test(d.logo) ? `<img class="logo" src="${d.logo}" alt="">` : '';
  const html = `<!DOCTYPE html><html><head><meta charset="utf-8">
<title>Loyalty card — ${escape(d.memberName)}</title>
<style>
  * { margin:0; padding:0; box-sizing:border-box; }
  body { font-family: Arial, Helvetica, sans-serif; color:#111; }
  .card { width:85.6mm; height:54mm; border-radius:3mm; border:0.3mm solid #bbb; padding:4mm 5mm;
          display:flex; flex-direction:column; justify-content:space-between; overflow:hidden; }
  .top { display:flex; align-items:center; gap:3mm; }
  .logo { max-height:10mm; max-width:22mm; object-fit:contain; }
  .store { font-size:11pt; font-weight:bold; line-height:1.15; }
  .programme { font-size:8pt; letter-spacing:0.08em; text-transform:uppercase; color:#555; }
  .member { font-size:10pt; font-weight:bold; }
  .barcode { text-align:center; }
  .barcode svg { max-width:100%; height:auto; }
  @media print { @page { margin:0; size:85.6mm 54mm; } .card { border:none; border-radius:0; } }
</style>
</head><body>
<div class="card">
  <div class="top">${logo}<div><div class="store">${escape(d.storeName)}</div><div class="programme">${escape(d.programmeName)} card</div></div></div>
  <div class="member">${escape(d.memberName)}</div>
  <div class="barcode">${barcode(d.number)}</div>
</div>
</body></html>`;

  const w = window.open('', '_blank', 'width=480,height=360,toolbar=0');
  if (!w) { alert('Allow pop-ups to print the card'); return; }
  w.document.write(html);
  w.document.close();
  w.focus();
  setTimeout(() => { w.print(); w.close(); }, 600);
}
