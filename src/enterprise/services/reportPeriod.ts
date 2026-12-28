const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

export type ReportPeriod = { from: string; to: string; label: string };

function ymd(d: Date): string {
  return d.toISOString().slice(0, 10);
}

export function resolveReportPeriod(query: Record<string, unknown>): {
  start: Date;
  end: Date;
  period: ReportPeriod;
  year: number;
  month: number | null;
} {
  const dateFrom = query.dateFrom ? new Date(String(query.dateFrom)) : null;
  const dateTo = query.dateTo ? new Date(String(query.dateTo)) : null;
  if (dateFrom && !Number.isNaN(dateFrom.getTime()) && dateTo && !Number.isNaN(dateTo.getTime())) {
    const start = new Date(Date.UTC(dateFrom.getUTCFullYear(), dateFrom.getUTCMonth(), dateFrom.getUTCDate()));
    const end = new Date(Date.UTC(dateTo.getUTCFullYear(), dateTo.getUTCMonth(), dateTo.getUTCDate(), 23, 59, 59, 999));
    return {
      start,
      end,
      year: start.getUTCFullYear(),
      month: null,
      period: {
        from: ymd(start),
        to: ymd(end),
        label: `${ymd(start)} – ${ymd(end)}`,
      },
    };
  }

  const yearRaw = query.periodYear ?? query.year;
  const monthRaw = query.periodMonth ?? query.month;
  const quarterRaw = query.quarter;
  const year = yearRaw != null && String(yearRaw).trim() !== ""
    ? Number(yearRaw)
    : new Date().getUTCFullYear();

  if (quarterRaw != null && String(quarterRaw).trim() !== "") {
    const q = Number(quarterRaw);
    const startMonth = (Math.min(4, Math.max(1, q)) - 1) * 3;
    const start = new Date(Date.UTC(year, startMonth, 1));
    const end = new Date(Date.UTC(year, startMonth + 3, 0, 23, 59, 59, 999));
    return {
      start,
      end,
      year,
      month: null,
      period: {
        from: ymd(start),
        to: ymd(end),
        label: `Q${Math.min(4, Math.max(1, q))} ${year}`,
      },
    };
  }

  if (monthRaw != null && String(monthRaw).trim() !== "") {
    const month = Number(monthRaw);
    const start = new Date(Date.UTC(year, month - 1, 1));
    const end = new Date(Date.UTC(year, month, 0, 23, 59, 59, 999));
    return {
      start,
      end,
      year,
      month,
      period: {
        from: ymd(start),
        to: ymd(end),
        label: `${MONTHS[month - 1]} ${year}`,
      },
    };
  }

  const start = new Date(Date.UTC(year, 0, 1));
  const end = new Date(Date.UTC(year, 11, 31, 23, 59, 59, 999));
  return {
    start,
    end,
    year,
    month: null,
    period: { from: ymd(start), to: ymd(end), label: String(year) },
  };
}
