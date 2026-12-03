import { type ClassValue, clsx } from "clsx";
import { twMerge } from "tailwind-merge";
import {
  calendarDateToAnchorUtcMs,
  DEFAULT_COMPLEX_TIMEZONE,
  formatCalendarDateEs,
  parseTemporalValue,
  parseYmdParts,
  resolveTemporalTimeZone,
  type TemporalContext,
} from "../shared/temporal";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

function resolveOptionsContext(options?: any): TemporalContext {
  if (!options) return DEFAULT_COMPLEX_TIMEZONE;
  if (typeof options === "string") return options;
  if (typeof options === "object" && ("timeZone" in options || "schedule" in options)) {
    return options as TemporalContext;
  }
  return DEFAULT_COMPLEX_TIMEZONE;
}

export function safeFormatDate(
  dateVal: any,
  formatStr: string,
  options?: any,
  fallback = "-"
): string {
  if (!dateVal) return fallback;
  try {
    const tz = resolveTemporalTimeZone(resolveOptionsContext(options));
    const parsed = parseTemporalValue(dateVal, tz);
    if (!parsed.valid || !parsed.calendarDate) return fallback;

    const ymd = parsed.calendarDate;
    const parts = parseYmdParts(ymd);
    if (!parts) return fallback;
    const hhmm = parsed.clockTime ?? "00:00";

    switch (formatStr) {
      case "yyyy-MM-dd":
        return ymd;
      case "HH:mm":
        return parsed.hasExplicitTime && parsed.clockTime ? parsed.clockTime : "00:00";
      case "dd/MM/yyyy":
        return formatCalendarDateEs(ymd, "dd_mm_yyyy", fallback);
      case "dd/MM":
        return formatCalendarDateEs(ymd, "dd_mm", fallback);
      case "d MMM, yyyy":
        return formatCalendarDateEs(ymd, "short_month_year", fallback);
      case "d MMM, yyyy, HH:mm":
        return `${formatCalendarDateEs(ymd, "short_month_year", fallback)}, ${hhmm}`;
      case "d 'de' MMMM":
        return formatCalendarDateEs(ymd, "day_de_month_long", fallback);
      case "EEEE d 'de' MMMM, HH:mm":
        return `${formatCalendarDateEs(ymd, "weekday_day_month_long", fallback)}, ${hhmm}`;
      default: {
        const dd = String(parts.day).padStart(2, "0");
        const mm = String(parts.month).padStart(2, "0");
        const yyyy = String(parts.year).padStart(4, "0");
        const [hh, min] = hhmm.split(":");
        return formatStr
          .replace(/yyyy/g, yyyy)
          .replace(/MM/g, mm)
          .replace(/dd/g, dd)
          .replace(/HH/g, hh || "00")
          .replace(/mm/g, min || "00");
      }
    }
  } catch {
    return fallback;
  }
}

export function safeParseDate(
  dateVal: any,
  context: TemporalContext = DEFAULT_COMPLEX_TIMEZONE
): Date | null {
  if (!dateVal) return null;
  try {
    const tz = resolveTemporalTimeZone(context);
    const parsed = parseTemporalValue(dateVal, tz);
    if (!parsed.valid) return null;
    if (parsed.utcMs !== null) {
      return new Date(parsed.utcMs);
    }
    if (parsed.calendarDate) {
      const anchorMs = calendarDateToAnchorUtcMs(parsed.calendarDate, tz, "12:00");
      return anchorMs !== null ? new Date(anchorMs) : null;
    }
    return null;
  } catch {
    return null;
  }
}
