// Fixed formatting templates for format_docx. A template is plain data: the model picks a name,
// nothing is generated at run time. Sizes are in points, spacing in lines (multiple) or points.

const ARABIC = { font: 'Simplified Arabic', fontCs: 'Simplified Arabic' };

export const TEMPLATES = {
  'arabic-research': {
    description: 'Arabic research / graduation paper: Simplified Arabic 16 pt, justified RTL body, bold RTL headings, centred table captions, RTL tables with a repeating header row, page numbers at the bottom centre.',
    rtl: true,
    page: { size: 'A4', marginCm: { top: 2.54, bottom: 2.54, left: 2.54, right: 2.54 } },
    styles: {
      Normal: { ...ARABIC, size: 16, align: 'justify', rtl: true, lineMultiple: 1.15, after: 0 },
      Title: { ...ARABIC, size: 22, bold: true, align: 'center', rtl: true },
      Heading1: { ...ARABIC, size: 20, bold: true, align: 'start', rtl: true, keepNext: true, before: 12, after: 6 },
      Heading2: { ...ARABIC, size: 18, bold: true, align: 'start', rtl: true, keepNext: true, before: 10, after: 4 },
      Heading3: { ...ARABIC, size: 16, bold: true, align: 'start', rtl: true, keepNext: true, before: 8, after: 4 },
      Caption: { ...ARABIC, size: 14, bold: true, align: 'center', rtl: true, keepNext: true, before: 6, after: 4 },
      TOCHeading: { ...ARABIC, size: 20, bold: true, align: 'center', rtl: true },
      TOC1: { ...ARABIC, size: 16, rtl: true, align: 'start' },
      TOC2: { ...ARABIC, size: 16, rtl: true, align: 'start' },
      TOC3: { ...ARABIC, size: 16, rtl: true, align: 'start' },
    },
    table: { size: 14, headerFill: 'D9D9D9', headerBold: true, cellAlign: 'center', repeatHeader: true, cantSplit: true, borders: true },
    pageNumbers: true,
    numberHeadings: 'auto',
  },
  'arabic-report': {
    description: 'Arabic report / memo: Simplified Arabic 14 pt, justified RTL body, compact headings, same table rules as arabic-research.',
    rtl: true,
    page: { size: 'A4', marginCm: { top: 2.5, bottom: 2.5, left: 2.5, right: 2.5 } },
    styles: {
      Normal: { ...ARABIC, size: 14, align: 'justify', rtl: true, lineMultiple: 1.1, after: 4 },
      Title: { ...ARABIC, size: 20, bold: true, align: 'center', rtl: true },
      Heading1: { ...ARABIC, size: 18, bold: true, align: 'start', rtl: true, keepNext: true, before: 12, after: 6 },
      Heading2: { ...ARABIC, size: 16, bold: true, align: 'start', rtl: true, keepNext: true, before: 8, after: 4 },
      Heading3: { ...ARABIC, size: 14, bold: true, align: 'start', rtl: true, keepNext: true, before: 6, after: 3 },
      Caption: { ...ARABIC, size: 12, bold: true, align: 'center', rtl: true, keepNext: true, before: 6, after: 4 },
      TOCHeading: { ...ARABIC, size: 18, bold: true, align: 'center', rtl: true },
      TOC1: { ...ARABIC, size: 14, rtl: true, align: 'start' },
      TOC2: { ...ARABIC, size: 14, rtl: true, align: 'start' },
      TOC3: { ...ARABIC, size: 14, rtl: true, align: 'start' },
    },
    table: { size: 12, headerFill: 'D9D9D9', headerBold: true, cellAlign: 'center', repeatHeader: true, cantSplit: true, borders: true },
    pageNumbers: true,
    numberHeadings: false,
  },
  'english-report': {
    description: 'English report: Times New Roman 12 pt, justified LTR body, numbered headings, centred captions, repeating table header, page numbers.',
    rtl: false,
    page: { size: 'A4', marginCm: { top: 2.54, bottom: 2.54, left: 2.54, right: 2.54 } },
    styles: {
      Normal: { font: 'Times New Roman', fontCs: 'Times New Roman', size: 12, align: 'justify', rtl: false, lineMultiple: 1.15, after: 6 },
      Title: { font: 'Times New Roman', fontCs: 'Times New Roman', size: 20, bold: true, align: 'center', rtl: false },
      Heading1: { font: 'Times New Roman', fontCs: 'Times New Roman', size: 16, bold: true, align: 'start', rtl: false, keepNext: true, before: 14, after: 6 },
      Heading2: { font: 'Times New Roman', fontCs: 'Times New Roman', size: 14, bold: true, align: 'start', rtl: false, keepNext: true, before: 10, after: 4 },
      Heading3: { font: 'Times New Roman', fontCs: 'Times New Roman', size: 12, bold: true, align: 'start', rtl: false, keepNext: true, before: 8, after: 4 },
      Caption: { font: 'Times New Roman', fontCs: 'Times New Roman', size: 11, bold: true, align: 'center', rtl: false, keepNext: true, before: 6, after: 4 },
      TOCHeading: { font: 'Times New Roman', fontCs: 'Times New Roman', size: 16, bold: true, align: 'center', rtl: false },
    },
    table: { size: 10.5, headerFill: 'D9D9D9', headerBold: true, cellAlign: 'center', repeatHeader: true, cantSplit: true, borders: true },
    pageNumbers: true,
    numberHeadings: 'auto',
  },
};

export const templateNames = () => Object.keys(TEMPLATES);
export const getTemplate = (name) => TEMPLATES[name] ?? null;
