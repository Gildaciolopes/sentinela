import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import PDFDocument from 'pdfkit';
import { hasLimits, type DayRow, type Limits } from './aggregate.js';
import type { ReportProbe, TemperatureReport } from './build.js';
import { fmtDate, fmtDateTime, fmtDuration, fmtNumber, fmtWeekday } from './format.js';
import { REPORT_STRINGS, type ReportStrings } from './strings.js';

/**
 * Renders the temperature report with pdfkit. A pure function of its input: nothing here reads the
 * clock or a random source, and the PDF info dates and file id come from `generatedAtMs`, so equal
 * input gives equal bytes (FR-003). Fonts are IBM Plex (OFL) shipped in `apps/api/assets/fonts`.
 */

const FONT_FILES = {
  sans: 'IBMPlexSans-Regular.woff',
  sansBold: 'IBMPlexSans-SemiBold.woff',
  mono: 'IBMPlexMono-Regular.woff',
  monoBold: 'IBMPlexMono-Medium.woff',
} as const;
type FontName = keyof typeof FONT_FILES;

const fontCache = new Map<FontName, Buffer>();
function fontData(name: FontName): Buffer {
  let data = fontCache.get(name);
  if (!data) {
    data = readFileSync(
      fileURLToPath(new URL(`../../assets/fonts/${FONT_FILES[name]}`, import.meta.url)),
    );
    fontCache.set(name, data);
  }
  return data;
}

// Page geometry, in points (A4).
const PAGE_H = 841.89;
const MARGIN = 42;
const CONTENT_W = 511;
const TOP = MARGIN;
const BOTTOM = PAGE_H - 62;

const INK = '#1f2328';
const MUTED = '#59636e';
const RULE = '#c4cad1';
const HEAD_FILL = '#eceff2';
const ALARM = '#b42318';

/** Most gaps listed per device; the rest is counted in one line. */
const MAX_GAPS_LISTED = 40;

interface Cell {
  text: string;
  bold?: boolean;
  color?: string;
}
type CellInput = string | Cell;

interface Col {
  label: string;
  w: number;
  align?: 'left' | 'right';
  font?: 'sans' | 'mono';
  size?: number;
}

export interface RenderOptions {
  /** Compress streams (default). The reference test renders uncompressed so bytes do not depend on zlib. */
  compress?: boolean;
}

export function renderTemperatureReport(
  report: TemperatureReport,
  options: RenderOptions = {},
): Promise<Buffer> {
  const s = REPORT_STRINGS[report.locale];
  const generated = new Date(report.generatedAtMs);
  const doc = new PDFDocument({
    size: 'A4',
    margins: { top: TOP, left: MARGIN, right: MARGIN, bottom: 56 },
    bufferPages: true,
    compress: options.compress ?? true,
    lang: report.locale,
    info: {
      Title: `${s.documentTitle}: ${report.siteName}, ${report.from} ${s.periodTo} ${report.to}`,
      Author: report.tenantName,
      Subject: report.siteName,
      Creator: 'Sentinela',
      Producer: 'Sentinela (PDFKit)',
      CreationDate: generated,
      ModDate: generated,
    },
  });
  for (const name of Object.keys(FONT_FILES) as FontName[]) doc.registerFont(name, fontData(name));

  const chunks: Buffer[] = [];
  doc.on('data', (c: Buffer) => chunks.push(c));
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });

  new Writer(doc, report, s).write();
  doc.end();
  return done;
}

class Writer {
  private y = TOP;

  constructor(
    private readonly doc: PDFKit.PDFDocument,
    private readonly r: TemperatureReport,
    private readonly s: ReportStrings,
  ) {}

  write(): void {
    this.header();
    for (const device of this.r.devices) {
      for (const probe of device.probes) this.probeSection(device.name, device.serial, probe);
    }
    this.alarms();
    this.gaps();
    this.summary();
    this.signature();
    this.footers();
  }

  // --- primitives -------------------------------------------------------------------------

  private font(name: FontName, size: number, color = INK): void {
    this.doc.font(name).fontSize(size).fillColor(color);
  }

  private text(
    str: string,
    x: number,
    y: number,
    width: number,
    opts: { align?: 'left' | 'right' | 'center'; spacing?: number } = {},
  ): void {
    this.doc.text(str, x, y, {
      width,
      align: opts.align ?? 'left',
      lineBreak: true,
      characterSpacing: opts.spacing ?? 0,
    });
  }

  private rule(y: number, color = RULE, width = 0.5, x1 = MARGIN, x2 = MARGIN + CONTENT_W): void {
    this.doc.lineWidth(width).strokeColor(color).moveTo(x1, y).lineTo(x2, y).stroke();
  }

  private ensure(height: number): void {
    if (this.y + height > BOTTOM) this.newPage();
  }

  private newPage(): void {
    this.doc.addPage();
    this.y = TOP;
  }

  private heightOf(str: string, font: FontName, size: number, width: number): number {
    this.font(font, size);
    return this.doc.heightOfString(str, { width });
  }

  /** A small mono caps label with a rule beneath, opening a section. */
  private sectionTitle(title: string, aside?: string): void {
    // Plain case and no tracking: the text must extract and search as written (names included).
    const titleW = aside ? CONTENT_W - 150 : CONTENT_W;
    this.font('sansBold', 10);
    this.text(title, MARGIN, this.y, titleW);
    const titleH = this.heightOf(title, 'sansBold', 10, titleW);
    if (aside) {
      this.font('mono', 7.5, MUTED);
      this.text(aside, MARGIN + CONTENT_W - 150, this.y + 1.5, 150, { align: 'right' });
    }
    this.y += Math.max(14, titleH + 3);
    this.rule(this.y, INK, 0.8);
    this.y += 6;
  }

  // --- header -----------------------------------------------------------------------------

  private header(): void {
    const { r, s } = this;
    this.font('mono', 7.5, MUTED);
    this.text(s.kicker, MARGIN, this.y, CONTENT_W);
    this.y += 14;
    this.font('sansBold', 19);
    this.text(r.siteName, MARGIN, this.y, CONTENT_W);
    this.y += this.heightOf(r.siteName, 'sansBold', 19, CONTENT_W) + 6;

    const cells: [string, string][] = [
      [s.company, r.tenantName],
      [s.site, r.siteName],
      [
        s.period,
        `${fmtDate(r.locale, s, r.from)} ${s.periodTo} ${fmtDate(r.locale, s, r.to)} (${s.periodValue(r.dayCount)})`,
      ],
      [s.timeZone, r.timeZone],
      [s.generatedAt, fmtDateTime(r.locale, s, r.generatedAtMs, r.timeZone)],
      [s.equipment, String(r.devices.length)],
    ];
    const colW = CONTENT_W / 2;
    this.rule(this.y, INK, 0.8);
    for (let i = 0; i < cells.length; i += 2) {
      const rowTop = this.y;
      let rowH = 0;
      for (let j = 0; j < 2; j++) {
        const cell = cells[i + j];
        if (!cell) continue;
        const x = MARGIN + j * colW;
        this.font('mono', 6.5, MUTED);
        this.text(cell[0], x, rowTop + 5, colW - 8);
        this.font('sans', 9.5);
        this.text(cell[1], x, rowTop + 15, colW - 8);
        rowH = Math.max(rowH, 15 + this.heightOf(cell[1], 'sans', 9.5, colW - 8) + 5);
      }
      this.y = rowTop + rowH;
      this.rule(this.y);
    }
    this.y += 14;
  }

  // --- tables -----------------------------------------------------------------------------

  private cellOf(c: CellInput): Cell {
    return typeof c === 'string' ? { text: c } : c;
  }

  private cellFont(col: Col, cell: Cell): FontName {
    if (col.font === 'mono') return cell.bold ? 'monoBold' : 'mono';
    return cell.bold ? 'sansBold' : 'sans';
  }

  private drawHeaderRow(cols: readonly Col[]): void {
    const heights = cols.map((c) => this.heightOf(c.label, 'sansBold', 7.5, c.w - 8));
    const h = Math.max(...heights) + 8;
    this.doc.rect(MARGIN, this.y, CONTENT_W, h).fill(HEAD_FILL);
    let x = MARGIN;
    cols.forEach((c) => {
      this.font('sansBold', 7.5, MUTED);
      this.text(c.label, x + 4, this.y + 4, c.w - 8, { align: c.align });
      x += c.w;
    });
    this.rule(this.y + h, INK, 0.6);
    this.y += h;
  }

  /**
   * A table that breaks across pages and repeats its header row. `caption` is printed on each
   * continuation page above the repeated header.
   */
  private table(
    cols: readonly Col[],
    rows: readonly (readonly CellInput[])[],
    caption: string,
  ): void {
    const headerH =
      Math.max(...cols.map((c) => this.heightOf(c.label, 'sansBold', 7.5, c.w - 8))) + 8;
    const firstRow = this.rowHeight(cols, rows[0] ?? []);
    this.ensure(headerH + firstRow + 2);
    this.drawHeaderRow(cols);
    for (const row of rows) {
      const h = this.rowHeight(cols, row);
      if (this.y + h > BOTTOM) {
        this.newPage();
        this.font('mono', 7.5, MUTED);
        this.text(`${caption} (${this.s.continued})`, MARGIN, this.y, CONTENT_W);
        this.y += 13;
        this.drawHeaderRow(cols);
      }
      let x = MARGIN;
      cols.forEach((col, i) => {
        const cell = this.cellOf(row[i] ?? '');
        this.font(this.cellFont(col, cell), col.size ?? 8.5, cell.color ?? INK);
        this.text(cell.text, x + 4, this.y + 3.5, col.w - 8, { align: col.align });
        x += col.w;
      });
      this.y += h;
      this.rule(this.y, RULE, 0.4);
    }
  }

  private rowHeight(cols: readonly Col[], row: readonly CellInput[]): number {
    let h = 0;
    cols.forEach((col, i) => {
      const cell = this.cellOf(row[i] ?? '');
      h = Math.max(
        h,
        this.heightOf(cell.text, this.cellFont(col, cell), col.size ?? 8.5, col.w - 8),
      );
    });
    return h + 7;
  }

  // --- device and probe sections ----------------------------------------------------------

  private limitsText(limits: Limits): string {
    const { r, s } = this;
    if (!hasLimits(limits)) return s.limitSource.none;
    const high = limits.highC === null ? s.limitNone : `${fmtNumber(r.locale, limits.highC, 1)} °C`;
    const low = limits.lowC === null ? s.limitNone : `${fmtNumber(r.locale, limits.lowC, 1)} °C`;
    return `${s.limitHigh} ${high} · ${s.limitLow} ${low}`;
  }

  /**
   * The limits of a probe: one line when they held for the whole period, else each stretch in
   * order ("until 20/03 14:05: max 5.0 °C; then: max 12.0 °C").
   */
  private limitsLine(probe: ReportProbe): string {
    const { r, s } = this;
    const segs = probe.segments;
    if (!probe.measured) return `${s.limits}: ${s.limitSource.none}`;
    if (segs.length <= 1) {
      return `${s.limits}: ${this.limitsText(probe.limits)} · ${s.limitSource[probe.source]}`;
    }
    const at = (ms: number) => fmtDateTime(r.locale, s, ms, r.timeZone);
    const parts = segs.map((g, i) => {
      const lead =
        i === 0
          ? s.limitsUntil(at(g.toMs))
          : i === segs.length - 1
            ? s.limitsThen
            : s.limitsFromUntil(at(g.fromMs), at(g.toMs));
      return `${lead}: ${this.limitsText(g.limits)}`;
    });
    return `${s.limits}: ${parts.join('; ')}`;
  }

  private probeSection(deviceName: string, serial: string, probe: ReportProbe): void {
    const { s } = this;
    this.ensure(120);
    const title = `${deviceName} · ${s.probe(probe.probe)}`;
    this.sectionTitle(title, `${s.serial} ${serial}`);
    this.font('mono', 8);
    const limitsLine = this.limitsLine(probe);
    this.text(limitsLine, MARGIN, this.y, CONTENT_W);
    this.y += this.heightOf(limitsLine, 'mono', 8, CONTENT_W) + 6;

    const cols: Col[] = [
      { label: s.colDate, w: 152, font: 'mono' },
      { label: s.colMin, w: 62, align: 'right', font: 'mono' },
      { label: s.colMax, w: 62, align: 'right', font: 'mono' },
      { label: s.colAvg, w: 62, align: 'right', font: 'mono' },
      { label: s.col08, w: 62, align: 'right', font: 'mono' },
      { label: s.col16, w: 62, align: 'right', font: 'mono' },
      { label: s.colOutside, w: 49, align: 'right', font: 'mono' },
    ];
    const rows = probe.rows.map((d) => this.dayCells(d));
    this.table(cols, rows, title);
    this.y += 4;
    this.font('sans', 7, MUTED);
    const note = [
      probe.measured ? null : s.noLimitsNote,
      s.tableNote,
      probe.measured ? s.outsideGapsNote : null,
      probe.segments.length > 1 ? s.limitsChangedNote : null,
    ]
      .filter((n) => n !== null)
      .join(' ');
    this.text(note, MARGIN, this.y, CONTENT_W);
    this.y += this.heightOf(note, 'sans', 7, CONTENT_W) + 16;
  }

  private dayCells(d: DayRow): CellInput[] {
    const { r, s } = this;
    const date = `${fmtDate(r.locale, s, d.date)} ${fmtWeekday(s, d.date)}`;
    if (d.count === 0) {
      return [date, { text: `— ${s.noReadings}`, color: MUTED }, '', '', '', '', ''];
    }
    const temp = (c: number | null, out: boolean): Cell => ({
      text: fmtNumber(r.locale, c, 1),
      bold: out,
      color: out ? ALARM : INK,
    });
    const outside = d.minutesOutside;
    return [
      date,
      temp(d.minC, d.outside.min),
      temp(d.maxC, d.outside.max),
      { text: fmtNumber(r.locale, d.avgC, 1) },
      temp(d.at08C, d.outside.at08),
      temp(d.at16C, d.outside.at16),
      outside === null
        ? '—'
        : { text: String(outside), bold: outside > 0, color: outside > 0 ? ALARM : INK },
    ];
  }

  // --- alarms, gaps, summary --------------------------------------------------------------

  private alarms(): void {
    const { r, s } = this;
    this.ensure(70);
    this.sectionTitle(s.alarmsTitle, String(r.alarms.length));
    if (r.alarms.length === 0) {
      this.font('sans', 9, MUTED);
      this.text(s.alarmsNone, MARGIN, this.y, CONTENT_W);
      this.y += 24;
      return;
    }
    const cols: Col[] = [
      { label: s.colOpened, w: 88, font: 'mono', size: 7.5 },
      { label: s.colClosed, w: 88, font: 'mono', size: 7.5 },
      { label: s.colEquipment, w: 76 },
      { label: s.colAlarm, w: 76 },
      { label: s.colPeak, w: 54, align: 'right', font: 'mono', size: 7.5 },
      { label: s.colAck, w: 129 },
    ];
    const rows = r.alarms.map((a): CellInput[] => {
      const name =
        (a.code === 'ANOMALY' ? s.alarmCodes[`ANOMALY_${a.channel ?? 0}`] : undefined) ??
        s.alarmCodes[a.code] ??
        a.code;
      return [
        fmtDateTime(r.locale, s, a.openedAtMs, r.timeZone),
        a.closedAtMs === null
          ? { text: s.ongoing, color: ALARM, bold: true }
          : fmtDateTime(r.locale, s, a.closedAtMs, r.timeZone),
        a.deviceName,
        a.probe === null ? name : `${name} · ${s.probe(a.probe)}`,
        a.peakC === null && a.thresholdC === null
          ? '—'
          : `${fmtNumber(r.locale, a.peakC, 1)} / ${fmtNumber(r.locale, a.thresholdC, 1)}`,
        a.ack
          ? s.acknowledgedBy(
              a.ack.byName,
              fmtDateTime(r.locale, s, a.ack.atMs, r.timeZone),
              a.ack.viaEmail,
            )
          : { text: s.notAcknowledged, color: MUTED },
      ];
    });
    this.table(cols, rows, s.alarmsTitle);
    this.y += 18;
  }

  private gaps(): void {
    const { r, s } = this;
    this.ensure(70);
    this.sectionTitle(s.gapsTitle, String(r.totals.gaps));
    this.font('sans', 7, MUTED);
    this.text(s.gapsNote, MARGIN, this.y, CONTENT_W);
    this.y += 13;
    const rows: CellInput[][] = [];
    for (const d of r.devices) {
      d.gaps.slice(0, MAX_GAPS_LISTED).forEach((g) => {
        rows.push([
          d.name,
          fmtDateTime(r.locale, s, g.fromMs, r.timeZone),
          fmtDateTime(r.locale, s, g.toMs, r.timeZone),
          fmtDuration(s, g.toMs - g.fromMs),
        ]);
      });
      if (d.gaps.length > MAX_GAPS_LISTED) {
        rows.push([
          { text: `${d.name}: ${s.moreGaps(d.gaps.length - MAX_GAPS_LISTED)}`, color: MUTED },
          '',
          '',
          '',
        ]);
      }
    }
    if (rows.length === 0) {
      this.font('sans', 9, MUTED);
      this.text(s.gapsNone, MARGIN, this.y, CONTENT_W);
      this.y += 24;
      return;
    }
    const cols: Col[] = [
      { label: s.colEquipment, w: 175 },
      { label: s.colGapFrom, w: 110, font: 'mono', size: 8 },
      { label: s.colGapTo, w: 110, font: 'mono', size: 8 },
      { label: s.colDuration, w: 116, font: 'mono', size: 8 },
    ];
    this.table(cols, rows, s.gapsTitle);
    this.y += 18;
  }

  private summary(): void {
    const { r, s } = this;
    this.ensure(110);
    this.sectionTitle(s.summaryTitle);
    const cols: Col[] = [
      { label: s.equipment, w: 175 },
      { label: s.colDaysOk, w: 90, align: 'right', font: 'mono' },
      { label: s.colDaysOut, w: 70, align: 'right', font: 'mono' },
      { label: s.colDaysNone, w: 85, align: 'right', font: 'mono' },
      { label: s.colMinutesOutside, w: 91, align: 'right', font: 'mono' },
    ];
    const rows: CellInput[][] = [];
    for (const d of r.devices) {
      for (const p of d.probes) {
        const sum = p.summary;
        const measured = sum.minutesOutside !== null;
        rows.push([
          `${d.name} · ${s.probe(p.probe)}`,
          measured ? `${sum.daysWithinLimits} / ${sum.daysWithData}` : '—',
          measured
            ? {
                text: String(sum.daysOutside),
                bold: sum.daysOutside > 0,
                color: sum.daysOutside > 0 ? ALARM : INK,
              }
            : '—',
          String(sum.daysWithoutData),
          measured
            ? {
                text: String(sum.minutesOutside),
                bold: sum.minutesOutside! > 0,
                color: sum.minutesOutside! > 0 ? ALARM : INK,
              }
            : '—',
        ]);
      }
    }
    this.table(cols, rows, s.summaryTitle);
    this.y += 8;
    const totals = s.summaryTotals({
      minutesOutside: String(r.totals.minutesOutside),
      alarms: r.totals.alarms,
      unacknowledged: r.totals.unacknowledged,
      gaps: r.totals.gaps,
      gapTime: fmtDuration(s, r.totals.gapMs),
    });
    this.font('sans', 8.5);
    this.text(totals, MARGIN, this.y, CONTENT_W);
    this.y += this.heightOf(totals, 'sans', 8.5, CONTENT_W) + 22;
  }

  // --- signature and footers --------------------------------------------------------------

  private signature(): void {
    const { s } = this;
    this.ensure(112);
    this.sectionTitle(s.signatureTitle);
    this.y += 30;
    const lineY = this.y;
    const half = (CONTENT_W - 24) / 2;
    this.rule(lineY, INK, 0.6, MARGIN, MARGIN + half);
    this.rule(lineY, INK, 0.6, MARGIN + half + 24, MARGIN + CONTENT_W);
    this.font('mono', 7, MUTED);
    this.text(s.responsible, MARGIN, lineY + 4, half);
    this.text(s.signature, MARGIN + half + 24, lineY + 4, half);
    const dateY = lineY + 40;
    this.rule(dateY, INK, 0.6, MARGIN, MARGIN + 150);
    this.font('mono', 7, MUTED);
    this.text(s.date, MARGIN, dateY + 4, 150);
    this.y = dateY + 18;
  }

  private footers(): void {
    const { doc, r, s } = this;
    const range = doc.bufferedPageRange();
    for (let i = 0; i < range.count; i++) {
      doc.switchToPage(range.start + i);
      // Below the bottom margin pdfkit would start a new page: lift the margin while writing.
      doc.page.margins.bottom = 0;
      const y = PAGE_H - 40;
      this.rule(y - 6, RULE, 0.5);
      this.font('mono', 7, MUTED);
      const left = `Sentinela · ${r.siteName} · ${fmtDate(r.locale, s, r.from)} ${s.periodTo} ${fmtDate(r.locale, s, r.to)}`;
      this.text(left, MARGIN, y, CONTENT_W - 100);
      this.text(s.page(i + 1, range.count), MARGIN, y, CONTENT_W, { align: 'right' });
    }
  }
}
