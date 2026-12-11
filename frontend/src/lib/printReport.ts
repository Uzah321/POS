/** A report to print: one or more tables under a title, in a window of its own. */
export interface PrintTable {
  heading?: string;
  columns: { label: string; right?: boolean }[];
  rows: (string | number)[][];
  /** The last row, in bold. */
  foot?: (string | number)[];
}

const ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
const esc = (value: string | number) => String(value).replace(/[&<>"]/g, (c) => ENTITIES[c]);

export function printReport(title: string, subtitle: string, tables: PrintTable[]): void {
  const tableHtml = (t: PrintTable) => {
    const cls = (i: number, v?: string | number) =>
      [t.columns[i]?.right ? 'n' : '', t.columns[i]?.right && String(v ?? '').startsWith('-') ? 'neg' : ''].filter(Boolean).join(' ');
    const row = (cells: (string | number)[]) => `<tr>${cells.map((v, i) => `<td class="${cls(i, v)}">${esc(v)}</td>`).join('')}</tr>`;
    return `${t.heading ? `<h2>${esc(t.heading)}</h2>` : ''}<table><thead><tr>${t.columns.map((c, i) => `<th class="${cls(i)}">${esc(c.label)}</th>`).join('')}</tr></thead>
<tbody>${t.rows.map(row).join('')}</tbody>${t.foot ? `<tfoot>${row(t.foot)}</tfoot>` : ''}</table>`;
  };
  const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${esc(title)} ${esc(subtitle)}</title><style>
  * { margin:0; padding:0; box-sizing:border-box; }
  body { font-family: Arial, sans-serif; font-size:10px; color:#000; padding:8mm; }
  h1 { font-size:15px; text-align:center; text-transform:uppercase; } h2 { font-size:11px; margin:10px 0 4px; }
  .sub { text-align:center; color:#444; margin:2px 0 8px; font-size:11px; }
  table { width:100%; border-collapse:collapse; } th, td { border:1px solid #d1d5db; padding:3px 5px; vertical-align:top; text-align:left; }
  th { background:#f3f4f6; font-size:9px; text-transform:uppercase; } th.n, td.n { text-align:right; white-space:nowrap; }
  td.neg { color:#b91c1c; } tfoot td { font-weight:bold; background:#f9fafb; }
  @media print { @page { margin:8mm; size:A4 landscape; } }
</style></head><body><h1>${esc(title)}</h1><div class="sub">${esc(subtitle)}</div>${tables.map(tableHtml).join('')}</body></html>`;
  const w = window.open('', '_blank', 'width=1100,height=750,toolbar=0,scrollbars=1');
  if (!w) { alert('Allow pop-ups to print reports'); return; }
  w.document.write(html);
  w.document.close();
  w.focus();
  setTimeout(() => w.print(), 400);
}
