/**
 * Pool Dimensions & Size Intelligence Utility
 * Parses freeform dimensions from Google Sheets (e.g. "30x15 ft", "10m x 5m", "39.37008x19.68504 ft")
 * into clean rounded dimensions, surface area (sq.ft & sq.m), and size categories.
 */

export interface PoolSizeInfo {
  raw: string;
  length: number | null;
  width: number | null;
  depth: number | null;
  unit: 'ft' | 'm' | 'in' | 'unknown';
  surfaceAreaSqFt: number | null;
  surfaceAreaSqM: number | null;
  estimatedVolumeLitres?: number | null;
  category: 'Compact' | 'Medium' | 'Large' | null;
  formatted: string;
}

/**
 * Formats a parsed dimension number cleanly, rounding raw conversion floats
 * like 39.37008 -> "39.4", 19.68504 -> "19.7", and near-integers like 19.99 -> "20".
 */
function formatDimNumber(num: number): string {
  const nearestInt = Math.round(num);
  if (Math.abs(num - nearestInt) < 0.05) {
    return String(nearestInt);
  }
  const rounded = Math.round(num * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

/**
 * Parses a pool dimension string like "25x12", "30 ft x 15 ft x 5 ft", "39.37008x19.68504 ft"
 */
export function parsePoolDimensions(raw?: string | null): PoolSizeInfo | null {
  if (!raw || !raw.trim()) return null;
  const trimmed = raw.trim();

  // Detect unit
  let unit: 'ft' | 'm' | 'in' | 'unknown' = 'unknown';
  if (/\b(meter|meters|mtr|mtrs|m)\b|m\b/i.test(trimmed) && !/\b(mm|cm)\b/i.test(trimmed)) {
    unit = 'm';
  } else if (/\b(ft|feet|foot)\b|'/i.test(trimmed)) {
    unit = 'ft';
  } else if (/\b(in|inch|inches)\b|"/i.test(trimmed)) {
    unit = 'in';
  }

  // Extract numbers separated by x, X, *, ×, by
  const match = trimmed.match(/(\d+(?:\.\d+)?)\s*(?:ft|feet|m|mtr|meter|'|")?\s*[xX×*]\s*(\d+(?:\.\d+)?)(?:\s*(?:ft|feet|m|mtr|meter|'|")?\s*[xX×*]\s*(\d+(?:\.\d+)?))?/i);

  if (!match) {
    return {
      raw: trimmed,
      length: null,
      width: null,
      depth: null,
      unit,
      surfaceAreaSqFt: null,
      surfaceAreaSqM: null,
      category: null,
      formatted: trimmed,
    };
  }

  const length = parseFloat(match[1]);
  const width = parseFloat(match[2]);
  const depth = match[3] ? parseFloat(match[3]) : null;

  if (isNaN(length) || isNaN(width) || length <= 0 || width <= 0) {
    return null;
  }

  // If unit was unknown, default to feet (standard Indian residential pool quoting)
  const effectiveUnit = unit === 'unknown' ? 'ft' : unit;

  let surfaceAreaSqFt = 0;
  let surfaceAreaSqM = 0;

  if (effectiveUnit === 'm') {
    surfaceAreaSqM = length * width;
    surfaceAreaSqFt = surfaceAreaSqM * 10.7639;
  } else if (effectiveUnit === 'in') {
    surfaceAreaSqFt = (length * width) / 144;
    surfaceAreaSqM = surfaceAreaSqFt / 10.7639;
  } else {
    surfaceAreaSqFt = length * width;
    surfaceAreaSqM = surfaceAreaSqFt / 10.7639;
  }

  surfaceAreaSqFt = Math.round(surfaceAreaSqFt);
  surfaceAreaSqM = Math.round(surfaceAreaSqM * 10) / 10;

  let category: 'Compact' | 'Medium' | 'Large' = 'Medium';
  if (surfaceAreaSqFt < 200) {
    category = 'Compact';
  } else if (surfaceAreaSqFt > 450) {
    category = 'Large';
  }

  const unitLabel = effectiveUnit === 'm' ? 'm' : effectiveUnit === 'in' ? 'in' : 'ft';
  const depthStr = depth ? ` × ${formatDimNumber(depth)}` : '';
  const formatted = `${formatDimNumber(length)} × ${formatDimNumber(width)}${depthStr} ${unitLabel}`;

  let estimatedVolumeLitres: number | null = null;
  if (depth && depth > 0) {
    if (effectiveUnit === 'm') {
      estimatedVolumeLitres = Math.round(length * width * depth * 1000);
    } else if (effectiveUnit === 'in') {
      estimatedVolumeLitres = Math.round(((length * width * depth) / 1728) * 28.3168);
    } else {
      estimatedVolumeLitres = Math.round(length * width * depth * 28.3168);
    }
  }

  return {
    raw: trimmed,
    length,
    width,
    depth,
    unit: effectiveUnit,
    surfaceAreaSqFt,
    surfaceAreaSqM,
    estimatedVolumeLitres,
    category,
    formatted,
  };
}

/**
 * Convenience helper to format pool dimensions cleanly everywhere in the UI
 * (never renders raw floats like 39.37008x19.68504 ft).
 */
export function formatPoolSize(raw?: string | null): string {
  if (!raw || !raw.trim()) return '';
  const parsed = parsePoolDimensions(raw);
  return parsed?.formatted || raw.trim();
}
