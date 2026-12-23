import { List } from '@refinedev/antd';
import { ScheduleCoversGrid } from './covers';

// ວາງແຜນວັນພັກ — one week at a time (agreed 15/11/2026): everyone's rest days,
// leave and covers for each day of the week picked, so the rest days are planned
// with the covers in view. On this week or a coming one a click on a day moves
// that person's recurring rest day, saved from the day picked in ມີຜົນແຕ່ —
// today or any later day (since 18/12/2026; a coming Monday before) — after
// the usual check (routes/restDayHistory.js planMany); 📅 by a name sets one
// person's. Days before today and past weeks are only to look at.
// The grid is ການເຮັດແທນ's own (covers.tsx, planner mode), so both show the
// same thing.
export const RestDayPlanPage: React.FC = () => (
  <List title="ວາງແຜນວັນພັກ" breadcrumb={false}>
    <ScheduleCoversGrid planner />
  </List>
);
