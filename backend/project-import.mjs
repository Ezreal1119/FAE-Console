import ExcelJS from 'exceljs';
import yauzl from 'yauzl';
import { RequestError } from './store.mjs';

export const PROJECT_IMPORT_LIMIT_BYTES = 4 * 1024 * 1024;
const MAX_PROJECTS = 500;
const MAX_EXPANDED_BYTES = 12 * 1024 * 1024;

const COLUMNS = [
  { key: 'id', header: '项目ID', width: 12 },
  { key: 'name', header: '项目名称', width: 22 },
  { key: 'project_type', header: '项目类型', width: 14 },
  { key: 'stage', header: '项目阶段', width: 14 },
  { key: 'device_type', header: '设备类型', width: 14 },
  { key: 'project_manager', header: '项目经理', width: 16 },
  { key: 'npi_manager', header: 'NPI', width: 16 },
  { key: 'description', header: '项目描述', width: 38 }
];

const COLUMN_KEYS = new Map(COLUMNS.map(col => [col.header, col.key]));

async function validateWorkbookArchive(buffer) {
  const zip = await yauzl.fromBufferPromise(buffer, { autoClose: false, strictFileNames: true, validateEntrySizes: true });
  try {
    if (zip.entryCount > 256) throw new RequestError(400, '工作簿内容过多，请使用项目台账模板。');
    let expanded = 0;
    const names = new Set();
    for await (const entry of zip.eachEntry()) {
      expanded += entry.uncompressedSize;
      if (expanded > MAX_EXPANDED_BYTES) throw new RequestError(400, '工作簿解压后过大，请使用项目台账模板。');
      if (names.has(entry.fileName)) throw new RequestError(400, '工作簿包含重复文件，请重新另存为 .xlsx。');
      names.add(entry.fileName);
      if (entry.fileName.endsWith('/')) continue;
      const stream = await zip.openReadStreamPromise(entry);
      let bytes = 0;
      for await (const chunk of stream) {
        bytes += chunk.length;
        if (bytes > entry.uncompressedSize) throw new RequestError(400, '工作簿内容无效。');
      }
    }
    if (!names.has('[Content_Types].xml') || !names.has('xl/workbook.xml') ||
        [...names].some(name => /^xl\/vbaProject\.bin$/i.test(name))) {
      throw new RequestError(400, '请上传不含宏的 .xlsx 工作簿。');
    }
  } finally {
    zip.close();
  }
}

function cellValue(cell, key) {
  if (cell.value == null) return '';
  if (typeof cell.value === 'string' || cell.type === ExcelJS.ValueType.RichText) return cell.text.trim();
  if (typeof cell.value === 'number' && Number.isFinite(cell.value)) {
    if (key === 'id') return Number.isSafeInteger(cell.value) ? String(cell.value) : String(cell.value);
    if (key === 'npi_manager' || key === 'name' || key === 'description') return String(cell.value);
  }
  throw new RequestError(400, '请填写文本。公式请复制后粘贴为值。');
}

export async function buildProjectExportWorkbook({ projects = [], deviceTypes = [], projectManagers = [], people = [], stagesByType = {} } = {}) {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = '工程小管家';
  workbook.created = new Date();

  const sheet = workbook.addWorksheet('项目台账');
  sheet.columns = COLUMNS.map(({ header, key, width }) => ({ header, key, width }));

  const headerRow = sheet.getRow(1);
  headerRow.font = { bold: true, color: { argb: 'FF1F2937' } };
  headerRow.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEFF4FF' } };
  headerRow.alignment = { vertical: 'middle', horizontal: 'left' };
  headerRow.height = 24;

  const sorted = [...projects].sort((a, b) =>
    String(a.name ?? '').localeCompare(String(b.name ?? ''), 'zh-CN') ||
    String(a.project_type ?? '').localeCompare(String(b.project_type ?? ''), 'zh-CN') ||
    (Number(a.id) || 0) - (Number(b.id) || 0)
  );
  for (const project of sorted) {
    sheet.addRow({
      id: project.id ?? '',
      name: project.name ?? '',
      project_type: project.project_type || '标准项目',
      stage: project.stage ?? '',
      device_type: project.device_type ?? '',
      project_manager: project.project_manager ?? '',
      npi_manager: project.npi_manager ?? '',
      description: project.description ?? ''
    });
  }
  sheet.views = [{ state: 'frozen', ySplit: 1 }];

  // Add dropdown validations for rows 2..501
  const typeList = ['标准项目', 'SKD', 'CKD'];
  for (let r = 2; r <= 501; r++) {
    sheet.getCell(r, 3).dataValidation = {
      type: 'list',
      allowBlank: true,
      formulae: [`"${typeList.join(',')}"`]
    };
    if (deviceTypes.length && deviceTypes.join(',').length <= 240) {
      sheet.getCell(r, 5).dataValidation = {
        type: 'list',
        allowBlank: true,
        formulae: [`"${deviceTypes.join(',')}"`]
      };
    }
  }

  const guide = workbook.addWorksheet('填写说明');
  guide.columns = [
    { header: '字段 / 规则', key: 'item', width: 24 },
    { header: '说明与可选值', key: 'detail', width: 76 }
  ];
  const guideHeader = guide.getRow(1);
  guideHeader.font = { bold: true };
  guideHeader.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF3F4F6' } };

  const stageLines = Object.entries(stagesByType)
    .map(([type, list]) => `${type}：${list.join(' / ')}`)
    .join('；');
  const peopleSample = people.map(p => p.emp_no ? `${p.name}（${p.emp_no}）` : p.name).join('、');

  guide.addRows([
    { item: '使用方式', detail: '修改已有项目请保留「项目ID」不要改动；新增项目请在表格末尾追加新行并将「项目ID」留空。' },
    { item: '静默同步原则', detail: '批量同步仅更新项目台账基本信息，不会自动推送阶段需求/任务，也不会发送企微通知；上传后先预览全部差异，确认无误再落库。' },
    { item: '项目名称（必填）', detail: '同一「项目类型」下项目名称不可重复。' },
    { item: '项目类型（必填）', detail: `可选：${typeList.join(' / ')}。已有项目创建后不可修改项目类型。` },
    { item: '项目阶段（必填）', detail: stageLines || '标准项目/SKD：立项 / EVT / DVT / PVT / MP；CKD：P1 / P2 / P3 / P4 / P5' },
    { item: '设备类型（必填）', detail: deviceTypes.length ? `可选：${deviceTypes.join('、')}` : '请填写基础配置中的设备类型。' },
    { item: '项目经理（选填）', detail: projectManagers.length ? `留空表示不设置；可选：${projectManagers.join('、')}` : '留空表示不设置；须为项目经理配置中的姓名。' },
    { item: 'NPI（选填）', detail: peopleSample ? `填写在职成员姓名或工号（重名时请填工号）；当前在职：${peopleSample}` : '填写在职成员姓名或工号。' },
    { item: '项目描述（选填）', detail: '最多 1000 字，留空则清空原描述。' }
  ]);

  const buffer = await workbook.xlsx.writeBuffer();
  return Buffer.from(buffer);
}

export async function readProjectWorkbook(buffer) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) throw new RequestError(400, '请上传有效的 .xlsx 工作簿。');
  if (buffer.length > PROJECT_IMPORT_LIMIT_BYTES) throw new RequestError(413, '文件大小不能超过 4 MB。');
  try {
    await validateWorkbookArchive(buffer);
  } catch (error) {
    if (error instanceof RequestError) throw error;
    throw new RequestError(400, '无法读取这份 Excel 文件，请确认是有效的 .xlsx 文件。');
  }
  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.load(buffer);
  } catch {
    throw new RequestError(400, '无法读取这份 Excel 文件，请确认是有效的 .xlsx 文件。');
  }
  const sheet = workbook.getWorksheet('项目台账') ?? workbook.worksheets[0];
  if (!sheet) throw new RequestError(400, '工作簿中没有工作表。');

  const columns = new Map();
  sheet.getRow(1).eachCell((cell, number) => {
    if (typeof cell.value !== 'string') return;
    const label = cell.value.trim();
    const key = COLUMN_KEYS.get(label);
    if (!key) return;
    if (columns.has(key)) throw new RequestError(422, '表头重复：' + label + '。');
    columns.set(key, { label, number });
  });
  for (const required of ['name', 'project_type', 'stage', 'device_type']) {
    if (!columns.has(required)) {
      const header = COLUMNS.find(c => c.key === required)?.header;
      throw new RequestError(422, `第 1 行缺少必填表头「${header}」，请使用导出的项目台账模板。`);
    }
  }

  const rows = [];
  const errors = [];
  let populated = 0;
  sheet.eachRow((row, rowNumber) => {
    if (rowNumber === 1) return;
    const relevant = [...columns.values()].some(({ number }) => {
      const value = row.getCell(number).value;
      return value != null && (typeof value !== 'string' || value.trim() !== '');
    });
    if (!relevant) return;
    if (++populated > MAX_PROJECTS) throw new RequestError(422, `一次最多同步 ${MAX_PROJECTS} 个项目，请拆分文件。`);
    const fields = {};
    for (const [key, { label, number }] of columns) {
      try {
        fields[key] = cellValue(row.getCell(number), key);
      } catch (error) {
        if (!(error instanceof RequestError)) throw error;
        errors.push({ rowNumber, message: `第 ${rowNumber} 行「${label}」${error.message}` });
      }
    }
    rows.push({ rowNumber, fields });
  });

  if (!rows.length && !errors.length) {
    throw new RequestError(422, '表内没有项目记录，请从第 2 行开始填写。');
  }
  return { rows, parseErrors: errors };
}
