const crudRouter = require('./crudFactory');
const Holiday = require('../models/Holiday');
const Shift = require('../models/Shift');
const { recomputeLeavesAfterHolidayChange } = require('../utils/leaveDeduction');

module.exports = crudRouter(Holiday, {
  writeRoles: ['admin', 'manager'],
  readRoles: ['admin', 'manager', 'employee'],
  searchFields: ['name'],
  // Two holidays landing on the same calendar day is almost certainly a mistake.
  beforeCreate: async (body) => {
    if (!body.date) return null;
    const conflict = await Holiday.findOne({ date: body.date });
    if (conflict) return `ມີວັນພັກຮ້ານ "${conflict.name}" ຢູ່ວັນທີ່ນີ້ແລ້ວ`;
    return null;
  },
  // The client tags every Shift it creates/overwrites to 'rest' for this
  // holiday with `holiday: <this id>` — clean those up before the holiday
  // itself is gone, rather than leaving orphaned "rest" rows behind. A leave
  // over that day then counts it again as a day taken off work — worked out
  // again once the rows are gone (never failing the delete itself).
  beforeDelete: async (id) => {
    const rows = await Shift.find({ holiday: id }, 'employee date').lean();
    await Shift.deleteMany({ holiday: id });
    const byDate = new Map();
    for (const r of rows) byDate.set(r.date, [...(byDate.get(r.date) ?? []), r.employee]);
    for (const [date, employees] of byDate) {
      try {
        // eslint-disable-next-line no-await-in-loop
        await recomputeLeavesAfterHolidayChange(employees, date);
      } catch (err) {
        console.error('[holidays] recomputing leaves after a holiday delete failed', date, err);
      }
    }
    return null;
  },
});
