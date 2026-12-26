import { useMemo } from 'react';
import { useList } from '@refinedev/core';
import dayjs from 'dayjs';
import type { Employee, NoAbsenceDate } from '../types';

// The tier an absence costs under today's rules — the same reading as the
// server's severityUnderRules (server/src/utils/absenceSeverity.js), which is
// what gets locked onto an absence when it's recorded. Pages only fall back to
// this for an absence not locked yet.

type Tier = 'X2' | 'X3';
export type DateRulesByDate = Map<string, NoAbsenceDate[]>;

const RANK: Record<Tier, number> = { X2: 2, X3: 3 };
export const heavierTier = (a: Tier | null, b: Tier | null): Tier | null => ((b ? RANK[b] : 0) > (a ? RANK[a] : 0) ? b : a);

const idOf = (v: unknown): string => {
  if (!v) return '';
  if (typeof v === 'object') return String((v as { _id?: string })._id ?? '');
  return String(v);
};

// ວັນຫ້າມຂາດ by date (models/NoAbsenceDate.js) over the dates a page shows.
export function useNoAbsenceDates(fromKey: string, toKey: string): DateRulesByDate {
  const { data } = useList<NoAbsenceDate>({
    resource: 'no-absence-dates',
    filters: [
      { field: 'date', operator: 'gte', value: fromKey },
      { field: 'date', operator: 'lte', value: toKey },
    ],
    pagination: { pageSize: 1000 },
  });
  return useMemo(() => {
    const byDate: DateRulesByDate = new Map();
    for (const r of data?.data ?? []) byDate.set(r.date, [...(byDate.get(r.date) ?? []), r]);
    return byDate;
  }, [data]);
}

// Who a date rule covers: everyone, or the people in its positions.
export const dateRuleCovers = (rule: NoAbsenceDate, positionId: string) =>
  rule.allPositions || (!!positionId && (rule.positions ?? []).some((p) => idOf(p) === positionId));

// ວັນຫ້າມຂາດ for the date or the weekday — the heavier when both apply — else
// ມື້ທຳມະດາ. The employee's own weekday override replaces the position's
// entirely; a date rule goes by position.
export function severityUnderRules(emp: Employee, dateKey: string, dateRules?: DateRulesByDate): Tier | null {
  const position = emp.position && typeof emp.position === 'object' ? emp.position : undefined;
  const dow = dayjs(dateKey).day();
  const noAbsenceDays = emp.noAbsenceDays?.length ? emp.noAbsenceDays : position?.noAbsenceDays ?? [];
  const noAbsenceSeverity = emp.noAbsenceSeverity ?? position?.noAbsenceSeverity ?? null;
  const byWeekday = noAbsenceDays.includes(dow) && noAbsenceSeverity ? noAbsenceSeverity : null;
  const positionId = idOf(emp.position);
  let byDate: Tier | null = null;
  for (const r of dateRules?.get(dateKey) ?? []) if (dateRuleCovers(r, positionId)) byDate = heavierTier(byDate, r.severity);
  if (byWeekday || byDate) return heavierTier(byWeekday, byDate);
  return emp.ordinaryAbsenceSeverity ?? position?.ordinaryAbsenceSeverity ?? null;
}
