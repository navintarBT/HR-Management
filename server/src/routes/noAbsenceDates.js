const crudRouter = require('./crudFactory');
const NoAbsenceDate = require('../models/NoAbsenceDate');

// ວັນຫ້າມຂາດ by date (models/NoAbsenceDate.js). Every rule needs its date, its
// tier and who it covers — one with no positions and not "ທຸກຕຳແໜ່ງ" would
// silently do nothing, the same "configured but incomplete" gap the weekday
// rule guards against (routes/positions.js validateNoAbsenceSeverity).
function validateRule(rule) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(rule.date ?? '')) return 'ກະລຸນາເລືອກວັນທີ';
  if (!['X2', 'X3'].includes(rule.severity)) return 'ກະລຸນາເລືອກລະດັບການຕັດເງິນ';
  if (!rule.allPositions && !(rule.positions ?? []).length) return 'ກະລຸນາເລືອກຕຳແໜ່ງ ຫຼື ທຸກຕຳແໜ່ງ';
  return null;
}

module.exports = crudRouter(NoAbsenceDate, {
  // Read by ປະຫວັດການສະແກນ / ສະຫຼຸບມື້ເຮັດວຽກ to read a tier; set by admins only,
  // like the weekday rule.
  writeRoles: ['admin'],
  readRoles: ['admin', 'manager', 'employee'],
  beforeCreate: async (body) => validateRule(body),
  beforeUpdate: async (id, body) => {
    const current = await NoAbsenceDate.findById(id).lean();
    if (!current) return null;
    return validateRule({ ...current, ...body });
  },
});
