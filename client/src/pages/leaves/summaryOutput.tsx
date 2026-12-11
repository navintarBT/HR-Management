import { Fragment, useState, type CSSProperties } from 'react';
import { Button, Typography, message } from 'antd';
import { DownloadOutlined, FileExcelOutlined, PrinterOutlined } from '@ant-design/icons';
import dayjs, { type Dayjs } from 'dayjs';
import type { Employee } from '../../types';
import { downloadCsv, downloadXlsx, type SheetCell, type SheetSpec } from '../../utils/exportSheet';
import {
  PrintPickerModal,
  groupByPosition,
  groupBySection,
  pickedScope,
  positionHeading,
  positionsNote,
  sectionHeading,
  usePrintJob,
  type PrintSection,
} from '../../components/PrintPicker';

// ພິມ / ສົ່ງອອກ Excel / ສົ່ງອອກ CSV for the one-line-per-person summaries
// (ສະຫຼຸບລາ, ສະຫຼຸບ OT), done the way ສະຫຼຸບມື້ເຮັດວຽກ  does them (asked for
// 2026-11-28). PrintPicker asks what to print or export: every department
// (each on its own pages / under its own dividing row), chosen departments and
// positions, or just what the page shows when it's narrowed by a search. The
// print is a real <table> on A4 landscape, laid out like payroll's: ROMEO, the
// title and the print time repeating on every page, people position by
// position, the signature lines at the end. PDF = ພິມ, then "Save as PDF" in
// the print dialog, the same as on payroll. Also ຄ່າຢາ (2026-12-05), where a
// line is a bill rather than a person: `employeeOf` says whose it is.

const LAO_MONTHS = [
  'ມັງກອນ', 'ກຸມພາ', 'ມີນາ', 'ເມສາ', 'ພຶດສະພາ', 'ມິຖຸນາ',
  'ກໍລະກົດ', 'ສິງຫາ', 'ກັນຍາ', 'ຕຸລາ', 'ພະຈິກ', 'ທັນວາ',
];

// "ປະຈໍາເດືອນ ພະຈິກ 2026" for a whole month, otherwise the dates — as payroll's titles.
export function periodLabelOf(from: Dayjs, to: Dayjs) {
  const isFullMonth = from.isSame(from.startOf('month'), 'day') && to.isSame(from.endOf('month'), 'day');
  if (isFullMonth) return `ປະຈໍາເດືອນ ${LAO_MONTHS[from.month()]} ${from.year()}`;
  return `ປະຈໍາວັນທີ ${from.format('DD/MM/YYYY')} - ${to.format('DD/MM/YYYY')}`;
}

// Excel formats that keep a number a number (it still adds up) while it reads
// like the page: "3 ມື້", money with thousands and a zero as "-".
export const DAYS_FORMAT = 'General" ມື້"';
export const MONEY_FORMAT = '#,##0;-#,##0;"-"';

export type SummaryValue = {
  // What prints (as the page shows it).
  text: string;
  // What goes into the export — without it, `text`.
  cell?: SheetCell;
  bold?: boolean;
  color?: string; // #rrggbb
};

export type SummaryColumn<T = Employee> = {
  // A second line after "\n" prints smaller, under the first.
  header: string;
  printWidth: number; // px on the A4 page (shared out to fill its width)
  sheetWidth: number; // Excel column width
  value: (item: T) => SummaryValue;
  // Free text (ລາຍການ, ໝາຍເຫດ): left-aligned, and wrapping in print instead of cut off.
  text?: boolean;
  // In the Excel / CSV only — a wide table's lesser columns, so the print still
  // fits the A4 page.
  printHidden?: boolean;
  // A column marked in colour — its header, every line and its ລວມ, in the
  // print and the Excel (a CSV has no colours). ລວມຊົ່ວໂມງ on ຈັດການ OT,
  // asked for 2026-12-09.
  mark?: ColumnMark;
};
export type ColumnMark = { fill: string; header: string; color: string }; // #rrggbb

const PRINT_TH: CSSProperties = {
  border: '1px solid #999',
  padding: '3px 4px',
  textAlign: 'center',
  background: '#FBF3E0',
  color: '#5C4315',
  fontWeight: 600,
  lineHeight: 1.25,
};
const PRINT_POSITION_ROW: CSSProperties = {
  border: '1px solid #999',
  padding: '3px 8px',
  background: '#FBF3E0',
  color: '#5C4315',
  fontWeight: 700,
  textAlign: 'left',
};
const PRINT_TD: CSSProperties = {
  border: '1px solid #ccc',
  padding: '3px 4px',
  textAlign: 'center',
  whiteSpace: 'nowrap',
  overflow: 'hidden',
};

const PRINT_TEXT_TD: CSSProperties = { ...PRINT_TD, textAlign: 'left', whiteSpace: 'normal', overflow: 'visible', wordBreak: 'break-word' };
const PRINT_TOTAL: CSSProperties = { ...PRINT_TH, textAlign: 'center' };

const fullName = (emp: Employee) => `${emp.firstName ?? ''} ${emp.lastName ?? ''}`.trim();
const asEmployee = <T,>(item: T) => item as unknown as Employee;
const ownId = <T,>(item: T) => (item as unknown as { _id: string })._id;

export function useSummaryOutput<T = Employee>({
  prefix,
  name,
  fileName,
  periodLabel,
  everyone,
  shown,
  columns,
  departmentFilter,
  positionFilter,
  filterLabel,
  narrowed,
  employeeOf = asEmployee,
  keyOf = ownId,
  codeOf,
  totals,
  combinedPrint,
  nameWidth = 210,
}: {
  // Class prefix for this page's print rules, e.g. 'leave-summary'.
  prefix: string;
  // ສະຫຼຸບການລາ — the titles and the sheet's name.
  name: string;
  // Without the extension, e.g. leave-summary_2026-11-01_2026-11-30.
  fileName: string;
  periodLabel: string;
  // Every person with a line this period, whatever the page is filtered to —
  // what ທັງໝົດ and the chosen departments are taken from.
  everyone: T[];
  // The lines on screen now.
  shown: T[];
  columns: SummaryColumn<T>[];
  departmentFilter?: string;
  positionFilter?: string;
  // The page's filters in words ("ພະແນກ ເສີບ ຄົ້ນຫາ "ສິດ""), for the title of
  // what's shown; empty when it shows everyone.
  filterLabel?: string;
  // Narrowed in a way the picker can't repeat (a code/name search): offer
  // printing just what's shown.
  narrowed?: boolean;
  // Whose a line is — the line itself when it's a person (the default).
  employeeOf?: (item: T) => Employee;
  // A line's own id (a person's or a bill's).
  keyOf?: (item: T) => string;
  // What the ລະຫັດ column shows — the employee code unless the page shows another.
  codeOf?: (item: T) => string | undefined;
  // A closing ລວມ row: one value per column (null leaves it empty), worked out
  // from the lines printed or exported.
  totals?: (items: T[]) => (SummaryValue | null)[];
  // ພິມ as one table — the departments picked together, no page per department
  // and no ຕຳແໜ່ງ rows — its lines in this order (Excel / CSV stay grouped).
  combinedPrint?: (a: T, b: T) => number;
  // The print's ຊື່ column, px.
  nameWidth?: number;
}) {
  const [printPickerOpen, setPrintPickerOpen] = useState(false);
  // Whether ພິມ was asked for every department (a combined print's title says ທັງໝົດ).
  const [printAll, setPrintAll] = useState(false);
  const { job: printJob, print: printSections } = usePrintJob();
  const [exportFormat, setExportFormat] = useState<'excel' | 'csv' | null>(null);
  const [exporting, setExporting] = useState(false);

  const titleOf = (scope: string) => `${name} — ${scope} ${periodLabel}`;
  const shownTitle = titleOf(filterLabel || 'ພະນັກງານທັງໝົດ');
  const printedAt = () => dayjs().format('DD/MM/YYYY HH:mm');
  const currentLabel = narrowed ? filterLabel : undefined;
  const employeeIdOf = (item: T) => employeeOf(item)._id;
  const code = (item: T) => (codeOf ? codeOf(item) : employeeOf(item).employeeCode) || '-';
  // The columns the print has room for, each with its place among all of them
  // (what `totals` lines up with).
  const printColumns = columns.map((column, index) => ({ column, index })).filter(({ column }) => !column.printHidden);
  // Headings count people, not lines (one person can have several bills).
  const peopleIn = (items: T[]) => new Set(items.map(employeeIdOf)).size;
  const people = [...new Map(everyone.map((item) => [employeeIdOf(item), employeeOf(item)])).values()];

  const exportSpec = (scope?: { sections: PrintSection[]; all: boolean }): SheetSpec => {
    const rowCells = (item: T, idx: number) => {
      const emp = employeeOf(item);
      return [
        idx + 1,
        code(item),
        { value: fullName(emp), align: 'left' as const },
        ...columns.map((c) => {
          const v = c.value(item);
          return {
            ...(v.cell ?? { value: v.text }),
            ...(c.text ? { align: 'left' as const } : {}),
            ...(c.mark ? { fill: c.mark.fill, color: c.mark.color, bold: true } : {}),
            ...(v.bold ? { bold: true } : {}),
            ...(v.color ? { color: v.color } : {}),
          };
        }),
      ];
    };
    // Position by position, each under its ຕຳແໜ່ງ row, numbered down the list.
    const positionRows = (items: T[]) => {
      let n = 0;
      return groupByPosition(items, employeeOf).flatMap((g) => [
        { section: positionHeading(g.name, peopleIn(g.items)), level: 2 as const },
        ...g.items.map((item) => rowCells(item, n++)),
      ]);
    };
    const groups = scope ? groupBySection(scope.sections, everyone, employeeIdOf) : null;
    const exported = groups ? groups.flatMap((g) => g.items) : shown;
    return {
      fileName,
      sheetName: name,
      title: scope ? titleOf(pickedScope(scope.sections, scope.all) || 'ພະນັກງານທັງໝົດ') : shownTitle,
      printedAt: printedAt(),
      frozenColumns: 3,
      columns: [
        { header: 'ລ/ດ', width: 5 },
        { header: 'ລະຫັດ', width: 9 },
        { header: 'ຊື່', width: 28 },
        ...columns.map((c) => ({ header: c.header, width: c.sheetWidth, ...(c.mark ? { fill: c.mark.header, color: c.mark.color } : {}) })),
      ],
      rows: groups
        ? groups.flatMap(({ section, items }) => [{ section: sectionHeading(section, peopleIn(items)) }, ...positionRows(items)])
        : positionRows(shown),
      ...(totals
        ? {
            totals: [
              '',
              '',
              'ລວມ',
              ...totals(exported).map((v, i) => {
                const mark = columns[i]?.mark;
                const marked = mark ? { fill: mark.header, color: mark.color } : {};
                return v ? { ...(v.cell ?? { value: v.text }), bold: true, ...marked } : mark ? { value: '', ...marked } : '';
              }),
            ],
          }
        : {}),
    };
  };

  const runExport = async (format: 'excel' | 'csv', spec: SheetSpec) => {
    if (format === 'csv') {
      downloadCsv(spec);
      return;
    }
    setExporting(true);
    try {
      await downloadXlsx(spec);
    } catch {
      message.error('ສົ່ງອອກ Excel ບໍ່ສຳເລັດ');
    } finally {
      setExporting(false);
    }
  };

  // What's on screen, or each department picked in ພິມ — each on new pages;
  // or, combined, everything picked in one table.
  const printBlocks = combinedPrint
    ? [
        {
          key: 'combined',
          title: printJob ? titleOf(pickedScope(printJob, printAll) || 'ພະນັກງານທັງໝົດ') : shownTitle,
          rows: [...(printJob ? groupBySection(printJob, everyone, employeeIdOf).flatMap((g) => g.items) : shown)].sort(combinedPrint),
        },
      ]
    : printJob
      ? printJob.map((section) => ({
          key: section.key,
          title: titleOf(`${section.departmentName}${positionsNote(section)}`),
          rows: groupBySection([section], everyone, employeeIdOf)[0]?.items ?? [],
        }))
      : [{ key: 'shown', title: shownTitle, rows: shown }];
  const totalColumns = 3 + printColumns.length;

  const printButton = (
    <Button icon={<PrinterOutlined />} className={`${prefix}-print-button`} onClick={() => setPrintPickerOpen(true)}>
      ພິມ
    </Button>
  );
  const buttons = (
    <>
      {printButton}
      <Button icon={<FileExcelOutlined />} className={`${prefix}-excel-button`} loading={exporting} onClick={() => setExportFormat('excel')}>
        ສົ່ງອອກ Excel
      </Button>
      <Button icon={<DownloadOutlined />} className={`${prefix}-csv-button`} onClick={() => setExportFormat('csv')}>
        ສົ່ງອອກ CSV
      </Button>
    </>
  );

  const printArea = (
    <>
      <style>{`
        .${prefix}-print-only { display: none; }
        .${prefix}-print-table { display: none; }
        @media print {
          @page { size: A4 landscape; margin: 5mm; }
          .${prefix}-no-print { display: none !important; }
          .${prefix}-print-only { display: flex !important; }
          .${prefix}-print-table { display: table !important; }
          /* Chrome/Edge drop background colors on print by default. */
          .${prefix}-print-table, .${prefix}-print-table *, .${prefix}-print-only, .${prefix}-print-only * { -webkit-print-color-adjust: exact !important; print-color-adjust: exact !important; }
          body:has(.${prefix}-print-table) .ant-layout-header { display: none !important; }
          body:has(.${prefix}-print-table) .ant-page-header-heading { display: none !important; }
          /* This page keeps the side menu on screen; the print drops it and the
             space held for it (as ການເຮັດແທນ does). */
          body:has(.${prefix}-print-table) .ant-layout-has-sider > aside.ant-layout-sider,
          body:has(.${prefix}-print-table) .ant-layout-has-sider > div:not(.ant-layout) { display: none !important; }
          /* The ພິມ dialog may still be closing when the print starts. */
          .ant-modal-root { display: none !important; }
        }
      `}</style>

      {printBlocks.map((block, blockIndex) => {
        let n = 0;
        return (
          <div key={block.key} className={`${prefix}-print-block`} style={blockIndex ? { breakBefore: 'page', pageBreakBefore: 'always' } : undefined}>
            <table className={`${prefix}-print-table`} style={{ width: '100%', borderCollapse: 'collapse', tableLayout: 'fixed', fontSize: 11 }}>
              <colgroup>
                <col style={{ width: 34 }} />
                <col style={{ width: 64 }} />
                <col style={{ width: nameWidth }} />
                {printColumns.map(({ column: c }) => (
                  <col key={c.header} style={{ width: c.printWidth }} />
                ))}
              </colgroup>
              <thead>
                <tr>
                  <th colSpan={totalColumns} style={{ border: '1px solid #999', borderBottom: '2px solid #A9761E', padding: '6px 10px', background: '#fff' }}>
                    <div style={{ display: 'flex', alignItems: 'center', fontSize: 11 }}>
                      <div style={{ fontWeight: 700, letterSpacing: 1, minWidth: 90, textAlign: 'left' }}>ROMEO</div>
                      <div style={{ flex: 1, textAlign: 'center', fontWeight: 600, fontSize: 13 }}>{block.title}</div>
                      <div style={{ minWidth: 110, textAlign: 'right', color: '#8c8c8c', fontWeight: 400 }}>ພິມ: {printedAt()}</div>
                    </div>
                  </th>
                </tr>
                <tr>
                  <th style={PRINT_TH}>ລ/ດ</th>
                  <th style={PRINT_TH}>ລະຫັດ</th>
                  <th style={PRINT_TH}>ຊື່</th>
                  {printColumns.map(({ column: c }) => {
                    const [main, sub] = c.header.split('\n');
                    return (
                      <th key={c.header} style={c.mark ? { ...PRINT_TH, background: c.mark.header, color: c.mark.color } : PRINT_TH}>
                        {main}
                        {sub && <div style={{ fontSize: 9, fontWeight: 400, color: '#8c8c8c' }}>{sub}</div>}
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <tbody>
                {(combinedPrint ? [{ key: 'all', name: '', items: block.rows }] : groupByPosition(block.rows, employeeOf)).map((group) => (
                  <Fragment key={group.key}>
                    {!combinedPrint && (
                      <tr className="print-position-row">
                        <td colSpan={totalColumns} style={PRINT_POSITION_ROW}>
                          {positionHeading(group.name, peopleIn(group.items))}
                        </td>
                      </tr>
                    )}
                    {group.items.map((item) => {
                      const idx = n++;
                      const emp = employeeOf(item);
                      return (
                        <tr key={keyOf(item)}>
                          <td style={PRINT_TD}>{idx + 1}</td>
                          <td style={PRINT_TD}>{code(item)}</td>
                          <td style={{ ...PRINT_TD, textAlign: 'left' }}>{fullName(emp)}</td>
                          {printColumns.map(({ column: c }) => {
                            const v = c.value(item);
                            return (
                              <td
                                key={c.header}
                                style={{
                                  ...(c.text ? PRINT_TEXT_TD : PRINT_TD),
                                  ...(c.mark ? { background: c.mark.fill, color: c.mark.color, fontWeight: 700 } : {}),
                                  ...(v.bold ? { fontWeight: 700 } : {}),
                                  ...(v.color ? { color: v.color } : {}),
                                }}
                              >
                                {v.text}
                              </td>
                            );
                          })}
                        </tr>
                      );
                    })}
                  </Fragment>
                ))}
                {totals && block.rows.length > 0 && (
                  <tr className="print-total-row">
                    <td colSpan={3} style={PRINT_TOTAL}>
                      ລວມ
                    </td>
                    {(() => {
                      const values = totals(block.rows);
                      return printColumns.map(({ column: c, index }) => (
                        <td key={c.header} style={c.mark ? { ...PRINT_TOTAL, background: c.mark.header, color: c.mark.color } : PRINT_TOTAL}>
                          {values[index]?.text ?? ''}
                        </td>
                      ));
                    })()}
                  </tr>
                )}
              </tbody>
            </table>

            {/* The signature lines never split from their names, nor land on a
                page of their own: when they don't fit, the table's last rows
                go over with them (seen 2026-12-12 on ລາຍງານການສະແກນ). */}
            <div
              className={`${prefix}-print-only`}
              style={{ justifyContent: 'space-between', marginTop: 64, padding: '0 24px', breakInside: 'avoid', pageBreakInside: 'avoid', breakBefore: 'avoid', pageBreakBefore: 'avoid' }}
            >
              {['ຜູ້ຮັບຜິດຊອບ', 'ຜູ້ກວດສອບ', 'ຜູ້ກວດສອບ'].map((label, i) => (
                <div key={i} style={{ textAlign: 'center', width: 220 }}>
                  <div style={{ height: 48 }} />
                  <div style={{ borderTop: '1px solid #000' }} />
                  <Typography.Title level={4} style={{ marginTop: 4, marginBottom: 0 }}>
                    {label}
                  </Typography.Title>
                </div>
              ))}
            </div>
          </div>
        );
      })}

      <PrintPickerModal
        open={!!exportFormat}
        verb="ສົ່ງອອກ"
        okText={exportFormat === 'csv' ? 'ສົ່ງອອກ CSV' : 'ສົ່ງອອກ Excel'}
        allNote="ມີແຖວແບ່ງແຕ່ລະພະແນກ"
        className="export-picker"
        onCancel={() => setExportFormat(null)}
        employees={people}
        initialDepartment={departmentFilter}
        initialPosition={positionFilter}
        currentLabel={currentLabel}
        onPrintCurrent={() => {
          const format = exportFormat ?? 'excel';
          setExportFormat(null);
          runExport(format, exportSpec());
        }}
        onPrint={(sections, { all }) => {
          const format = exportFormat ?? 'excel';
          setExportFormat(null);
          runExport(format, exportSpec({ sections, all }));
        }}
      />

      <PrintPickerModal
        open={printPickerOpen}
        onCancel={() => setPrintPickerOpen(false)}
        employees={people}
        initialDepartment={departmentFilter}
        initialPosition={positionFilter}
        currentLabel={currentLabel}
        onPrintCurrent={() => {
          setPrintPickerOpen(false);
          window.setTimeout(() => window.print(), 300);
        }}
        onPrint={(sections, { all }) => {
          setPrintPickerOpen(false);
          setPrintAll(all);
          printSections(sections);
        }}
      />
    </>
  );

  // `printButton` alone: for a page that keeps its own Excel / CSV (ລາຍງານການສະແກນ).
  return { buttons, printButton, printArea, noPrintClass: `${prefix}-no-print` };
}
