import { List } from '@refinedev/antd';
import { ScheduleCoversGrid } from './covers';

// ວາງແຜນວັນພັກ — one month at a time (since 24/12/2026; one week, agreed
// 15/11/2026, before): everyone's rest days, leave and covers for each day of
// the month picked, so the rest days are planned with the covers in view. On
// this month or a coming one a click on a day moves that person's recurring
// rest day, saved from the day picked in ມີຜົນແຕ່ — today or any later day
// (since 18/12/2026) — after the usual check (routes/restDayHistory.js
// planMany); a past day too, back-dated as 📅 does it (since 24/12/2026: the
// days from it to yesterday are put right). 📅 by a name sets one person's.
// The grid is ການເຮັດແທນ's own (covers.tsx, planner mode), so both show the
// same thing.
export const RestDayPlanPage: React.FC = () => (
  <List title="ວາງແຜນວັນພັກ" breadcrumb={false}>
    <ScheduleCoversGrid planner />
  </List>
);
