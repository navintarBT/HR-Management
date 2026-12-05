import { Tag } from 'antd';
import type { AttendanceStatus, LeaveStatus, LeaveType, OvertimeStatus, ShiftSwapStatus } from '../types';

const leaveStatusMap: Record<LeaveStatus, { label: string; color: string }> = {
  pending: { label: 'ລໍຖ້າອະນຸມັດ', color: 'gold' },
  approved: { label: 'ອະນຸມັດແລ້ວ', color: 'green' },
  rejected: { label: 'ບໍ່ອະນຸມັດ', color: 'red' },
};

const leaveTypeMap: Record<LeaveType, { label: string; color: string }> = {
  vacation: { label: 'ລາພັກຜ່ອນ', color: 'blue' },
  sick: { label: 'ລາເຈັບປ່ວຍ', color: 'volcano' },
  personal: { label: 'ລາກິດສ່ວນຕົວ', color: 'purple' },
};

const attendanceStatusMap: Record<AttendanceStatus, { label: string; color: string }> = {
  present: { label: 'ມາເຮັດວຽກ', color: 'green' },
  late: { label: 'ມາຊ້າ', color: 'orange' },
  absent: { label: 'ຂາດວຽກ', color: 'red' },
  leave: { label: 'ລາ', color: 'purple' },
  incomplete: { label: 'ລືມສະແກນອອກ', color: 'default' },
  substituted: { label: 'ມາແທນ', color: 'cyan' },
};

// A leave / OT request's status in words, with its colour as print and Excel
// show it (ພິມ / ສົ່ງອອກ on ຈັດການຄໍາຂໍລາ and ຈັດການ OT).
const REQUEST_STATUS_HEX: Record<LeaveStatus, string> = { pending: '#D48806', approved: '#389E0D', rejected: '#CF1322' };
export const requestStatusText = (status: LeaveStatus) => ({ text: leaveStatusMap[status]?.label ?? status, color: REQUEST_STATUS_HEX[status] });

export const LeaveStatusTag: React.FC<{ status: LeaveStatus }> = ({ status }) => {
  const item = leaveStatusMap[status];
  return <Tag color={item.color}>{item.label}</Tag>;
};

// Same pending/approved/rejected shape as leave requests — reuse the wording.
export const ShiftSwapStatusTag: React.FC<{ status: ShiftSwapStatus }> = ({ status }) => {
  const item = leaveStatusMap[status];
  return <Tag color={item.color}>{item.label}</Tag>;
};

export const OvertimeStatusTag: React.FC<{ status: OvertimeStatus }> = ({ status }) => {
  const item = leaveStatusMap[status];
  return <Tag color={item.color}>{item.label}</Tag>;
};

export const LeaveTypeTag: React.FC<{ type: LeaveType }> = ({ type }) => {
  const item = leaveTypeMap[type];
  return <Tag color={item.color}>{item.label}</Tag>;
};

export const AttendanceStatusTag: React.FC<{ status: AttendanceStatus }> = ({ status }) => {
  const item = attendanceStatusMap[status];
  return <Tag color={item.color}>{item.label}</Tag>;
};

export const employeeStatusMap = {
  draft: { label: 'ຮ່າງ', color: 'blue' },
  active: { label: 'ກຳລັງເຮັດວຽກ', color: 'green' },
  inactive: { label: 'ບໍ່ໃຊ້ງານ', color: 'default' },
  resigned: { label: 'ລາອອກ', color: 'red' },
  suspended: { label: 'ພັກວຽກ', color: 'orange' },
} as const;

export const EmployeeStatusTag: React.FC<{ status: keyof typeof employeeStatusMap }> = ({ status }) => {
  const item = employeeStatusMap[status];
  return <Tag color={item.color}>{item.label}</Tag>;
};
