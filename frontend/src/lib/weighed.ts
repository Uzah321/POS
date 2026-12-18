/**
 * Weighed lines next to lines counted by the piece. A weighed line's quantity
 * is kilograms (1.868 kg of boerewors), so it's shown with "kg" and totalled
 * as weight, never added to a count of pieces — 2 trays of eggs and 1.868 kg
 * of boerewors are 3 items and 1.868 kg, not "3.868".
 */

type Line = {
  sold_by_weight?: boolean | number | string | null;
  soldByWeight?: boolean | null;
  label_price?: unknown;
  quantity?: unknown;
  qty?: unknown;
  product?: { sold_by_weight?: boolean | null } | null;
};

const qtyOf = (l: Line): number => Number(l.quantity ?? l.qty ?? 0) || 0;

/**
 * Whether a cart or sale line was weighed: as the line says (sale_items keep
 * it since 2026-12-18), else a scale label's line, a product ticked Sold by
 * weight, or a quantity no piece count could be.
 */
export function isWeighed(l: Line): boolean {
  if (l.soldByWeight != null) return !!l.soldByWeight;
  if (l.sold_by_weight != null && l.sold_by_weight !== '') return l.sold_by_weight === true || l.sold_by_weight === 1 || l.sold_by_weight === '1' || l.sold_by_weight === 'true';
  if (l.label_price != null || l.product?.sold_by_weight) return true;
  const q = qtyOf(l);
  return Math.abs(q - Math.round(q)) > 1e-7;
}

/** A quantity as it reads: "1.868 kg" when weighed, "2" when counted. */
export function qtyText(qty: number, weighed: boolean): string {
  return weighed ? `${(Number(qty) || 0).toFixed(3)} kg` : `${+(Number(qty) || 0).toFixed(3)}`;
}

export interface LineCounts {
  /** Items: every piece counted, plus one for each weighed pack. */
  items: number;
  /** Pieces counted by the piece only. */
  pieces: number;
  /** Kilograms on the weighed lines. */
  kg: number;
  /** How many lines were weighed. */
  weighedLines: number;
}

export function countLines(lines: Line[]): LineCounts {
  let pieces = 0, kg = 0, weighedLines = 0;
  for (const l of lines) {
    if (isWeighed(l)) { kg += qtyOf(l); weighedLines += 1; } else pieces += qtyOf(l);
  }
  pieces = Math.round(pieces * 1000) / 1000;
  kg = Math.round(kg * 1000) / 1000;
  return { items: pieces + weighedLines, pieces, kg, weighedLines };
}

/** Pieces and weight side by side: "3", "1.868 kg", or "3 + 1.868 kg". */
export function piecesAndKg(pieces: number, kg: number): string {
  const p = Math.round((Number(pieces) || 0) * 1000) / 1000;
  const w = Number(kg) || 0;
  if (w > 0 && p > 0) return `${p} + ${w.toFixed(3)} kg`;
  if (w > 0) return `${w.toFixed(3)} kg`;
  return `${p}`;
}
