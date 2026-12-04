import { Refine, Authenticated, useGetIdentity } from '@refinedev/core';
import {
  ThemedLayoutV2,
  ErrorComponent,
  useNotificationProvider,
} from '@refinedev/antd';
import '@refinedev/antd/dist/reset.css';
import routerBindings, {
  NavigateToResource,
  CatchAllNavigate,
  DocumentTitleHandler,
} from '@refinedev/react-router-v6';
import { Route, Outlet, Navigate } from 'react-router-dom';
import {
  DashboardOutlined,
  TeamOutlined,
  ApartmentOutlined,
  ClockCircleOutlined,
  CalendarOutlined,
  HistoryOutlined,
  BarChartOutlined,
  ScheduleOutlined,
  SwapOutlined,
  EditOutlined,
  TagsOutlined,
  CoffeeOutlined,
  ShopOutlined,
  MedicineBoxOutlined,
  UserSwitchOutlined,
  ToolOutlined,
  DollarOutlined,
  IdcardOutlined,
  PauseCircleOutlined,
  StopOutlined,
  ScanOutlined,
  SafetyCertificateOutlined,
} from '@ant-design/icons';

import { dataProvider } from './providers/dataProvider';
import { authProvider } from './providers/authProvider';
import { i18nProvider } from './providers/i18nProvider';
import { ColorModeContextProvider } from './contexts/color-mode';
import { AppHeader } from './components/AppHeader';
import { AppTitle } from './components/AppTitle';
import { AppSider } from './components/AppSider';

import { LoginPage } from './pages/login';
import { ChangePasswordPage } from './pages/change-password';
import { DashboardPage } from './pages/dashboard';
import { EmployeeList, EmployeeCreate, EmployeeEdit, EmployeeShow, EmployeeAppAccountsPage } from './pages/employees';
import { OrganizationPage } from './pages/organization';
import { AttendanceOverviewPage, AttendanceLogsPage, AttendanceDailyPage } from './pages/attendance';
import { LeaveSummaryPage } from './pages/leaves/summary';
import { LeaveManagePage } from './pages/leaves/manage';
import { OvertimeSummaryPage } from './pages/overtime/summary';
import { OvertimeManagePage } from './pages/overtime/manage';
import { PayrollSummaryPage } from './pages/payroll-summary';
import { SchedulePage } from './pages/schedule';
import { MonthlySchedulePage } from './pages/schedule/monthly';
import { ShiftSwapListPage } from './pages/schedule/swaps';
import { BulkShiftEditPage } from './pages/schedule/bulk';
import { ShiftCategoryListPage } from './pages/schedule/categories';
import { HolidayListPage } from './pages/schedule/holidays';
import { SubstituteRulePage, RestDayRulePage, NoAbsenceRulePage } from './pages/schedule/substituteRule';
import { RestDayHistoryPage } from './pages/schedule/restDayHistory';
import { RestDayPlanPage } from './pages/schedule/restDayPlan';
import { DeviceUsersPage } from './pages/scanners/deviceUsers';
import { ScannerDevicesPage } from './pages/scanners/devices';
import { ScannerAccessPage } from './pages/scanners/access';
import { MedicineExpenseListPage } from './pages/medicine-expenses';
import { UnsavedChangesModal } from './components/UnsavedChangesModal';
import type { Identity } from './types';

function RequirePasswordChange({ children }: { children: React.ReactNode }) {
  const { data: identity, isLoading } = useGetIdentity<Identity>();
  if (!isLoading && identity?.mustChangePassword) {
    return <Navigate to="/change-password" replace />;
  }
  return <>{children}</>;
}

// The root route element for the data router (see main.tsx). Refine's context
// providers live here, wrapping every route via <Outlet />, since a data
// router's route tree replaces the old <Routes> that used to sit inside them.
function RootLayout() {
  return (
    <ColorModeContextProvider>
      <Refine
        dataProvider={dataProvider}
        authProvider={authProvider}
        i18nProvider={i18nProvider}
        routerProvider={routerBindings}
        notificationProvider={useNotificationProvider}
        resources={[
          {
            name: 'dashboard',
            list: '/',
            meta: { label: 'ແດຊບອດ', icon: <DashboardOutlined /> },
          },
          {
            name: 'employees',
            list: '/employees',
            create: '/employees/create',
            edit: '/employees/edit/:id',
            show: '/employees/show/:id',
            meta: { label: 'ພະນັກງານ', icon: <TeamOutlined /> },
          },
          {
            name: 'attendance',
            list: '/attendance',
            meta: { label: 'ສະແກນ', icon: <ClockCircleOutlined /> },
          },
          {
            name: 'attendance-daily',
            list: '/attendance/daily',
            meta: { label: 'ລາຍງານການສະແກນ', icon: <BarChartOutlined />, parent: 'attendance' },
          },
          {
            name: 'attendance-logs',
            list: '/attendance/logs',
            meta: { label: 'ປະຫວັດການສະແກນ', icon: <HistoryOutlined />, parent: 'attendance' },
          },
          {
            name: 'leaves',
            list: '/leaves',
            meta: { label: 'ການລາ', icon: <CalendarOutlined /> },
          },
          {
            name: 'leaves-summary',
            list: '/leaves/summary',
            meta: { label: 'ສະຫຼຸບການລາ', icon: <BarChartOutlined />, parent: 'leaves' },
          },
          {
            name: 'leaves-manage',
            list: '/leaves/manage',
            meta: { label: 'ຈັດການຄໍາຂໍລາ', icon: <EditOutlined />, parent: 'leaves' },
          },
          {
            name: 'overtime',
            list: '/overtime',
            meta: { label: 'OT', icon: <ClockCircleOutlined /> },
          },
          {
            name: 'overtime-summary',
            list: '/overtime/summary',
            meta: { label: 'ສະຫຼຸບOT', icon: <BarChartOutlined />, parent: 'overtime' },
          },
          {
            name: 'overtime-manage',
            list: '/overtime/manage',
            meta: { label: 'ຈັດການ OT', icon: <EditOutlined />, parent: 'overtime' },
          },
          {
            name: 'payroll-summary',
            list: '/payroll-summary',
            meta: { label: 'ສະຫຼຸບມື້ເຮັດວຽກ ', icon: <DollarOutlined /> },
          },
          {
            name: 'medicine-expenses',
            list: '/medicine-expenses',
            meta: { label: 'ຄ່າຢາ', icon: <MedicineBoxOutlined /> },
          },
          {
            name: 'schedule',
            list: '/schedule',
            meta: { label: 'ຕັ້ງຄ່າແຜນວຽກ', icon: <ScheduleOutlined /> },
          },
          {
            name: 'schedule-monthly',
            list: '/schedule/monthly',
            meta: { label: 'ຕັ້ງຄ່າແຜນວຽກ', icon: <CoffeeOutlined />, parent: 'schedule' },
          },
          {
            name: 'rest-day-plan',
            list: '/schedule/rest-day-plan',
            meta: { label: 'ວາງແຜນວັນພັກ', icon: <CalendarOutlined />, parent: 'schedule' },
          },
          {
            name: 'rest-day-history',
            list: '/schedule/rest-day-history',
            meta: { label: 'ປະຫວັດປ່ຽນວັນພັກ', icon: <HistoryOutlined />, parent: 'schedule' },
          },
          {
            name: 'holidays',
            list: '/schedule/holidays',
            meta: { label: 'ວັນພັກຮ້ານ', icon: <ShopOutlined />, parent: 'schedule' },
          },
          // Everything about the scanners themselves, in a group of its own.
          {
            name: 'scanner-settings',
            meta: { label: 'ຕັ້ງຄ່າເຄື່ອງສະແກນ', icon: <ScanOutlined /> },
          },
          {
            name: 'scanner-devices',
            list: '/scanners/devices',
            meta: { label: 'ເຄື່ອງສະແກນ', icon: <ScanOutlined />, parent: 'scanner-settings' },
          },
          {
            name: 'scanner-access',
            list: '/scanners/access',
            meta: { label: 'ສິດໃຊ້ເຄື່ອງສະແກນ', icon: <SafetyCertificateOutlined />, parent: 'scanner-settings' },
          },
          {
            name: 'device-users',
            list: '/scanners/device-users',
            meta: { label: 'ໄອດີທີ່ບໍ່ກົງກັບລະບົບ', icon: <IdcardOutlined />, parent: 'scanner-settings' },
          },
          {
            name: 'shift-settings',
            meta: { label: 'ຕັ້ງຄ່າກະ', icon: <ToolOutlined /> },
          },
          {
            name: 'shift-categories',
            list: '/schedule/categories',
            meta: { label: 'ໝວດໝູ່ກະ', icon: <TagsOutlined />, parent: 'shift-settings' },
          },
          {
            name: 'shift-swaps',
            list: '/schedule/swaps',
            meta: { label: 'ສະຫຼັບກະ', icon: <SwapOutlined />, parent: 'shift-settings' },
          },
          {
            name: 'schedule-bulk',
            list: '/schedule/bulk',
            meta: { label: 'ແກ້ໄຂກະແບບກຸ່ມ', icon: <EditOutlined />, parent: 'shift-settings' },
          },
          {
            name: 'organization',
            list: '/organization',
            meta: { label: 'ຕັ້ງຄ່າພະແນກ / ຕໍາແໜ່ງ', icon: <ApartmentOutlined /> },
          },
          {
            name: 'position-rules',
            meta: { label: 'ຕັ້ງຄ່າກົດຕຳແໜ່ງ', icon: <UserSwitchOutlined /> },
          },
          {
            name: 'substitute-rule',
            list: '/schedule/substitute-rule',
            meta: { label: 'ມາບໍ່ປົກກະຕິ', icon: <UserSwitchOutlined />, parent: 'position-rules' },
          },
          {
            name: 'rest-day-rule',
            list: '/schedule/rest-day-rule',
            meta: { label: 'ຂໍ້ຈຳກັດວັນພັກ', icon: <PauseCircleOutlined />, parent: 'position-rules' },
          },
          {
            name: 'no-absence-rule',
            list: '/schedule/no-absence-rule',
            meta: { label: 'ວັນຫ້າມຂາດ', icon: <StopOutlined />, parent: 'position-rules' },
          },
        ]}
        options={{
          syncWithLocation: true,
          warnWhenUnsavedChanges: true,
          disableTelemetry: true,
          projectId: 'hr-system-mvp',
        }}
      >
        <Outlet />
        <UnsavedChangesModal />
        <DocumentTitleHandler handler={() => 'ລະບົບຈັດການພະນັກງານ ROMEO'} />
      </Refine>
    </ColorModeContextProvider>
  );
}

// Bare <Route> tree (no <Routes> wrapper) so it can be handed to
// createRoutesFromElements() for the data router in main.tsx.
export const appRoutes = (
  <Route element={<RootLayout />}>
    <Route
      element={
        <Authenticated key="authenticated-layout" fallback={<CatchAllNavigate to="/login" />}>
          <RequirePasswordChange>
            <ThemedLayoutV2 Header={AppHeader} Title={AppTitle} Sider={AppSider}>
              <Outlet />
            </ThemedLayoutV2>
          </RequirePasswordChange>
        </Authenticated>
      }
    >
      <Route index element={<DashboardPage />} />

      <Route path="/employees">
        <Route index element={<EmployeeList />} />
        <Route path="create" element={<EmployeeCreate />} />
        <Route path="edit/:id" element={<EmployeeEdit />} />
        <Route path="show/:id" element={<EmployeeShow />} />
        <Route path="app-accounts" element={<EmployeeAppAccountsPage />} />
      </Route>

      <Route path="/organization" element={<OrganizationPage />} />

      <Route path="/attendance">
        <Route index element={<AttendanceOverviewPage />} />
        <Route path="daily" element={<AttendanceDailyPage />} />
        <Route path="logs" element={<AttendanceLogsPage />} />
      </Route>

      <Route path="/leaves">
        <Route index element={<Navigate to="/leaves/summary" replace />} />
        <Route path="summary" element={<LeaveSummaryPage />} />
        <Route path="manage" element={<LeaveManagePage />} />
      </Route>
      <Route path="/payroll-summary" element={<PayrollSummaryPage />} />
      <Route path="/medicine-expenses" element={<MedicineExpenseListPage />} />
      <Route path="/overtime">
        <Route index element={<Navigate to="/overtime/summary" replace />} />
        <Route path="summary" element={<OvertimeSummaryPage />} />
        <Route path="manage" element={<OvertimeManagePage />} />
      </Route>

      <Route path="/schedule">
        <Route index element={<SchedulePage />} />
        <Route path="monthly" element={<MonthlySchedulePage />} />
        <Route path="swaps" element={<ShiftSwapListPage />} />
        <Route path="bulk" element={<BulkShiftEditPage />} />
        <Route path="categories" element={<ShiftCategoryListPage />} />
        <Route path="holidays" element={<HolidayListPage />} />
        <Route path="substitute-rule" element={<SubstituteRulePage />} />
        <Route path="rest-day-rule" element={<RestDayRulePage />} />
        <Route path="no-absence-rule" element={<NoAbsenceRulePage />} />
        <Route path="rest-day-plan" element={<RestDayPlanPage />} />
        <Route path="rest-day-history" element={<RestDayHistoryPage />} />
      </Route>

      <Route path="/scanners">
        <Route index element={<Navigate to="/scanners/devices" replace />} />
        <Route path="devices" element={<ScannerDevicesPage />} />
        <Route path="access" element={<ScannerAccessPage />} />
        <Route path="device-users" element={<DeviceUsersPage />} />
      </Route>

      <Route path="*" element={<ErrorComponent />} />
    </Route>

    {/* The scanner pages' old addresses (bookmarks, notes), now under /scanners —
        redirected before the layout mounts, so the menu opens the right group. */}
    <Route path="/schedule/devices" element={<Navigate to="/scanners/devices" replace />} />
    <Route path="/schedule/scanner-access" element={<Navigate to="/scanners/access" replace />} />
    <Route path="/schedule/device-users" element={<Navigate to="/scanners/device-users" replace />} />

    <Route
      element={
        <Authenticated key="authenticated-auth" fallback={<Outlet />}>
          <NavigateToResource resource="dashboard" />
        </Authenticated>
      }
    >
      <Route path="/login" element={<LoginPage />} />
    </Route>

    <Route
      element={
        <Authenticated key="authenticated-change-password" fallback={<CatchAllNavigate to="/login" />}>
          <Outlet />
        </Authenticated>
      }
    >
      <Route path="/change-password" element={<ChangePasswordPage />} />
    </Route>
  </Route>
);
