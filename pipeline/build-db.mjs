#!/usr/bin/env node
// Конвейер индексации документов и сборки единой базы health_db.json (этапы 2 и 3).
// Сканирует папки 01..06, сверяет с medical_database_2024_2026.json, дополняет данными из первичных
// документов (включая МРТ ТБС от 23.10.2026, расширенные анализы Antėja / Meliva / Helix и оригиналы LT),
// связывает каждое событие и анализ с исходным файлом PDF/JPG и создаёт резервную копию перед записью.
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FOLDERS, classifyDocumentByText, parseDocumentFilename } from './classify.mjs';
import { extractPdfText } from './extract-text.mjs';
import {
  ANALYTES,
  detectLabNameFromText,
  evaluateLabStatus,
  evaluateTrend,
  extractLabDateFromText,
  parseLabValuesFromText,
} from './parsers.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const WORKSPACE_ROOT = resolve(__dirname, '..', '..');
export const HEALTH_DB_PATH = join(WORKSPACE_ROOT, 'health_db.json');
export const LEGACY_JSON_PATH = join(WORKSPACE_ROOT, 'medical_database_2024_2026.json');
export const BACKUPS_DIR = join(WORKSPACE_ROOT, 'backups');

function sha256Short(filePath) {
  const buf = readFileSync(filePath);
  return createHash('sha256').update(buf).digest('hex').slice(0, 16);
}

function daysBetween(a, b) {
  const t1 = Date.parse(a);
  const t2 = Date.parse(b);
  if (Number.isNaN(t1) || Number.isNaN(t2)) return 9999;
  return Math.round(Math.abs(t1 - t2) / 86400000);
}

/**
 * Сканирует папки 01..06, возвращает список документов и список непереименованных файлов.
 */
export async function scanWorkspaceDocuments(rootDir = WORKSPACE_ROOT) {
  const documents = [];
  const pendingRenames = [];

  for (const [specialty, folderName] of Object.entries(FOLDERS)) {
    const folderAbs = join(rootDir, folderName);
    if (!existsSync(folderAbs)) continue;

    const entries = readdirSync(folderAbs).sort();
    for (const fileName of entries) {
      const fullPath = join(folderAbs, fileName);
      const st = statSync(fullPath);
      if (!st.isFile() || !/\.(pdf|jpe?g|png)$/i.test(fileName)) continue;

      const parsed = parseDocumentFilename(folderName, fileName);
      const id = `doc_${sha256Short(fullPath)}`;
      const relativePath = `${folderName}/${fileName}`;

      let effectiveMeta = parsed;
      if (!parsed.isStandardName) {
        let extractedText = '';
        if (parsed.fileType === 'pdf') {
          try {
            const res = await extractPdfText(fullPath);
            extractedText = res.text;
          } catch {
            extractedText = '';
          }
        }
        const proposal = classifyDocumentByText(extractedText, fileName);
        const simulated = parseDocumentFilename(folderName, proposal.proposedName);
        effectiveMeta = {
          ...simulated,
          isStandardName: false,
          fileName,
          folder: folderName,
          specialty: proposal.specialty ?? specialty,
        };
        pendingRenames.push({
          id,
          currentFolder: folderName,
          currentName: fileName,
          proposedFolder: proposal.proposedFolder,
          proposedName: proposal.proposedName,
          detectedDate: proposal.date,
          specialty: proposal.specialty,
          confidence: proposal.confidence,
        });
      }

      documents.push({
        id,
        path: relativePath,
        folder: folderName,
        fileName,
        date: effectiveMeta.date ?? '2026-10-23',
        specialty: effectiveMeta.specialty ?? specialty,
        docType: effectiveMeta.docType,
        clinic: effectiveMeta.clinic,
        titleRu: effectiveMeta.titleRu,
        markers: effectiveMeta.markers,
        fileType: effectiveMeta.fileType,
        sizeBytes: st.size,
        isStandardName: parsed.isStandardName,
      });
    }
  }

  documents.sort((a, b) => b.date.localeCompare(a.date) || a.fileName.localeCompare(b.fileName));
  return { documents, pendingRenames };
}

/**
 * Находит подходящий документ для события или анализа (с допуском ±7 дней).
 */
function findMatchingDoc(documents, date, preferredSpecialties, keywordRe = null) {
  const candidates = documents.filter((d) => {
    const diff = daysBetween(d.date, date);
    if (diff > 7) return false;
    if (preferredSpecialties?.length && !preferredSpecialties.includes(d.specialty)) return false;
    if (keywordRe && !keywordRe.test(d.fileName)) return false;
    return true;
  });
  candidates.sort((a, b) => daysBetween(a.date, date) - daysBetween(b.date, date));
  return candidates[0] ?? null;
}

/**
 * Собирает полную нормализованную структуру health_db.json.
 */
export async function buildHealthDatabase(rootDir = WORKSPACE_ROOT) {
  const { documents, pendingRenames } = await scanWorkspaceDocuments(rootDir);
  const legacy = existsSync(join(rootDir, 'medical_database_2024_2026.json'))
    ? JSON.parse(readFileSync(join(rootDir, 'medical_database_2024_2026.json'), 'utf8'))
    : null;

  const birthDate = legacy?.patient_summary?.birth_date ?? '1967-06-25';

  // 1. Активные диагнозы (обновлён статус ортопедии с учётом выполненного МРТ ТБС от 23.10.2026)
  const diagnoses = [
    {
      id: 'diag_cardio',
      code: 'I20.8 / E78.0 / I49.3',
      specialty: 'cardio',
      domain: 'Кардиология и сосуды',
      titleRu: 'Коронарный атеросклероз (CAD-RADS 2/P2, CAC 288), дислипидемия, желудочковая экстрасистолия',
      titleLt: 'Vainikinių arterijų aterosklerozė (CAD-RADS 2/P2, CAC 288), dislipidemija, skilvelinė ekstrasistolija',
      status: 'Контроль на терапии',
      statusLevel: 'controlled',
      therapy: 'Аторвастатин 10 мг вечером, Метопролола сукцинат 23.75 мг по 0.5 таб. утром, Триметазидин 35 мг ×2/сут, Аспирин 100 мг вечером (целевой ЛПНП < 1.8 ммоль/л)',
      therapyLt: 'Atorvastatinas 10 mg ×1 vakare, Metoprololio sukcinatas 23,75 mg po 0,5 tab. ryte, Trimetazidinas 35 mg ×2/d., Aspirinas 100 mg ×1 vakare (tikslinis MTL-C < 1,8 mmol/l)',
    },
    {
      id: 'diag_uro',
      code: 'N40 / N41.1',
      specialty: 'uro',
      domain: 'Урология',
      titleRu: 'Доброкачественная гиперплазия предстательной железы (ДГПЖ), хронический простатит без обострения (PI-RADS 2)',
      titleLt: 'Priešinės liaukos (prostatos) gerybinė hiperplazija (GPH), lėtinis prostatitas be paūmėjimo (PI-RADS 2)',
      status: 'Осмотр 16.12.2026 · назначена МРТ простаты',
      statusLevel: 'attention',
      therapy: 'Тамсулозин 0.4 мг ×1/сут; направление E027 на повторную МРТ простаты (действительно до 14.06.2027) в связи с ПСА 7.76 мкг/л',
      therapyLt: 'Tamsulozinas 0,4 mg ×1/d.; siuntimas E027 pakartotinei prostatos MRT (galioja iki 2027-06-14) dėl PSA 7,76 µg/l',
    },
    {
      id: 'diag_gastro',
      code: 'K80.2',
      specialty: 'gastro',
      domain: 'Гастроэнтерология',
      titleRu: 'Желчнокаменная болезнь (холецистолитиаз, билиарный сладж и конкременты до 10–15 мм)',
      titleLt: 'Tulžies pūslės akmenligė (cholecistolitiazė, „sludge“ ir konkrementai iki 10–15 mm)',
      status: 'Ремиссия / контроль iFOB',
      statusLevel: 'attention',
      therapy: 'Щадящая диета, УЗИ ОБП 1 раз в год; требуется консультация по положительному тесту кала iFOB (26.11.2026)',
      therapyLt: 'Tikslinga dieta, pilvo organų echoskopija 1 k./m.; reikalinga konsultacija dėl teigiamo iFOB testo (2026-11-26)',
    },
    {
      id: 'diag_neuro',
      code: 'M54.16',
      specialty: 'neuro',
      domain: 'Неврология',
      titleRu: 'Люмбальная радикулопатия слева (лёгкая степень), остеохондроз позвоночника',
      titleLt: 'Juosmens srities radikulopatija kairėje (lengvas sunkumas), stuburo osteochondrozė (M54.16)',
      status: 'Подтверждена 14.12.2026 · МРТ поясницы + ФМР',
      statusLevel: 'attention',
      therapy: 'Направления E027 от 14.12.2026: врач ФМР / физиотерапия (до 12.02.2027) и МРТ поясничного отдела позвоночника (до 12.06.2027) с повторным визитом к неврологу',
      therapyLt: 'Siuntimai E027 nuo 2026-12-14: FMR gydytojas / fizioterapija (iki 2027-02-12) ir stuburo juosmens srities MRT (iki 2027-06-12), atvykti po tyrimo',
    },
    {
      id: 'diag_ortho',
      code: 'M65.85 / M79.66',
      specialty: 'ortho',
      domain: 'Ортопедия и травматология',
      titleRu: 'Костно-суставная патология левого ТБС и колена исключена (рентген 12.10, МРТ ТБС 23.10.2026 — норма); причина боли верифицирована неврологом (M54.16)',
      titleLt: 'Kairio klubo ir kelio sąnarių struktūrinė patologija atmesta (2026-10-23 MRT norma); skausmo priežastis nustatyta neurologo (M54.16)',
      status: 'Суставная патология исключена ✓',
      statusLevel: 'remission',
      therapy: 'Ведение передано неврологу (M54.16) и врачу ФМР (физиотерапия и коррекция мышечного баланса)',
      therapyLt: 'Tolimesnė priežiūra pas gyd. neurologą (M54.16) ir FMR gydytoją (fizioterapija, raumenų balanso gerinimas)',
    },
  ];

  // 2. Нормализованный массив лабораторных измерений (JSON + извлечённые показатели из первичных бланков)
  const rawLabPoints = [
    // 2024-10-15 (Kardiolita — острый эпизод ИМП/простатита)
    { date: '2024-10-15', lab: 'Kardiolita (InMedica)', analyte: 'CRP', value: 190.98, note: 'Острый эпизод ИМП / простатита' },
    { date: '2024-10-15', lab: 'Kardiolita (InMedica)', analyte: 'WBC', value: 5.7 },
    { date: '2024-10-15', lab: 'Kardiolita (InMedica)', analyte: 'HGB', value: 139 },
    { date: '2024-10-15', lab: 'Kardiolita (InMedica)', analyte: 'PLT', value: 148 },
    { date: '2024-10-15', lab: 'Kardiolita (InMedica)', analyte: 'URINE_LEU', value: 125 },

    // 2024-10-18 (Kardiolita — контроль на терапии)
    { date: '2024-10-18', lab: 'Kardiolita (InMedica)', analyte: 'CRP', value: 39.32, note: 'Быстрое снижение СРБ на терапии, посев E. coli >10⁵' },
    { date: '2024-10-18', lab: 'Kardiolita (InMedica)', analyte: 'WBC', value: 8.1 },
    { date: '2024-10-18', lab: 'Kardiolita (InMedica)', analyte: 'HGB', value: 129 },
    { date: '2024-10-18', lab: 'Kardiolita (InMedica)', analyte: 'PLT', value: 214 },
    { date: '2024-10-18', lab: 'Kardiolita (InMedica)', analyte: 'URINE_LEU', value: 70 },

    // 2024-11-06 (Alytaus poliklinika — программа SCORE2 + контроль ИМП)
    { date: '2024-11-06', lab: 'Alytaus poliklinika', analyte: 'CHOL', value: 5.6, note: 'До старта статинов' },
    { date: '2024-11-06', lab: 'Alytaus poliklinika', analyte: 'LDL', value: 4.06, note: 'Исходный уровень без статинов' },
    { date: '2024-11-06', lab: 'Alytaus poliklinika', analyte: 'HDL', value: 0.99 },
    { date: '2024-11-06', lab: 'Alytaus poliklinika', analyte: 'TG', value: 1.2 },
    { date: '2024-11-06', lab: 'Alytaus poliklinika', analyte: 'NON_HDL', value: 4.61 },
    { date: '2024-11-06', lab: 'Alytaus poliklinika', analyte: 'CRP', value: 2.4, note: 'Полная нормализация СРБ после курса лечения ИМП' },
    { date: '2024-11-06', lab: 'Alytaus poliklinika', analyte: 'CREA', value: 72.1 },
    { date: '2024-11-06', lab: 'Alytaus poliklinika', analyte: 'EGFR', value: 102.36 },
    { date: '2024-11-06', lab: 'Alytaus poliklinika', analyte: 'TSH', value: 2.16 },
    { date: '2024-11-06', lab: 'Alytaus poliklinika', analyte: 'GLU', value: 5.5 },
    { date: '2024-11-06', lab: 'Alytaus poliklinika', analyte: 'ALT', value: 31 },
    { date: '2024-11-06', lab: 'Alytaus poliklinika', analyte: 'AST', value: 24 },
    { date: '2024-11-06', lab: 'Alytaus poliklinika', analyte: 'HGB', value: 141 },
    { date: '2024-11-06', lab: 'Alytaus poliklinika', analyte: 'WBC', value: 5.52 },
    { date: '2024-11-06', lab: 'Alytaus poliklinika', analyte: 'PLT', value: 281 },
    { date: '2024-11-06', lab: 'Alytaus poliklinika', analyte: 'K', value: 3.9 },
    { date: '2024-11-06', lab: 'Alytaus poliklinika', analyte: 'NA', value: 139 },
    { date: '2024-11-05', lab: 'Alytaus poliklinika', analyte: 'URINE_LEU', value: 250 },

    // 2025-02-14 (Alytaus poliklinika — ПСА)
    { date: '2025-02-14', lab: 'Alytaus poliklinika', analyte: 'PSA', value: 7.015, note: 'Повышен ПСА после перенесённого воспаления; направлен на мпМРТ простаты' },

    // 2025-03-12 (Alytaus poliklinika — контроль мочи и креатинина)
    { date: '2025-03-12', lab: 'Alytaus poliklinika', analyte: 'CREA', value: 67.6 },
    { date: '2025-03-12', lab: 'Alytaus poliklinika', analyte: 'EGFR', value: 104.15 },
    { date: '2025-03-12', lab: 'Alytaus poliklinika', analyte: 'URINE_LEU', value: 500, note: 'Рецидив бактериурии E. coli, курс антибиотикотерапии' },

    // 2025-06-05 (Alytaus poliklinika — перед назначением розувастатина)
    { date: '2025-06-05', lab: 'Alytaus poliklinika', analyte: 'CHOL', value: 5.6 },
    { date: '2025-06-05', lab: 'Alytaus poliklinika', analyte: 'LDL', value: 4.01, note: '06.06.2025 назначен Розувастатин 10 мг (30.07 заменён на Аторвастатин 10 мг)' },
    { date: '2025-06-05', lab: 'Alytaus poliklinika', analyte: 'HDL', value: 1.0 },
    { date: '2025-06-05', lab: 'Alytaus poliklinika', analyte: 'TG', value: 1.3 },
    { date: '2025-06-05', lab: 'Alytaus poliklinika', analyte: 'NON_HDL', value: 4.6 },

    // 2025-09-03 (Alytaus poliklinika — 1 мес на Аторвастатине 10 мг)
    { date: '2025-09-03', lab: 'Alytaus poliklinika', analyte: 'CHOL', value: 5.5 },
    { date: '2025-09-03', lab: 'Alytaus poliklinika', analyte: 'LDL', value: 3.95, note: 'Аторвастатин 10 мг' },
    { date: '2025-09-03', lab: 'Alytaus poliklinika', analyte: 'HDL', value: 1.1 },
    { date: '2025-09-03', lab: 'Alytaus poliklinika', analyte: 'TG', value: 1.0 },

    // 2025-10-15 (Antėja — расширенный профиль из первичного PDF)
    { date: '2025-10-15', lab: 'Antėja', analyte: 'CHOL', value: 4.67 },
    { date: '2025-10-15', lab: 'Antėja', analyte: 'LDL', value: 3.28, note: 'Извлечено из протокола Antėja (на фоне Аторвастатина 10 мг)' },
    { date: '2025-10-15', lab: 'Antėja', analyte: 'HDL', value: 0.94 },
    { date: '2025-10-15', lab: 'Antėja', analyte: 'TG', value: 0.99 },
    { date: '2025-10-15', lab: 'Antėja', analyte: 'NON_HDL', value: 3.73 },
    { date: '2025-10-15', lab: 'Antėja', analyte: 'GLU', value: 4.8 },
    { date: '2025-10-15', lab: 'Antėja', analyte: 'HBA1C', value: 5.2 },
    { date: '2025-10-15', lab: 'Antėja', analyte: 'ALT', value: 22 },
    { date: '2025-10-15', lab: 'Antėja', analyte: 'AST', value: 17 },
    { date: '2025-10-15', lab: 'Antėja', analyte: 'GGT', value: 15 },
    { date: '2025-10-15', lab: 'Antėja', analyte: 'ALP', value: 45 },
    { date: '2025-10-15', lab: 'Antėja', analyte: 'URIC_ACID', value: 315 },
    { date: '2025-10-15', lab: 'Antėja', analyte: 'K', value: 4.64 },
    { date: '2025-10-15', lab: 'Antėja', analyte: 'NA', value: 142 },
    { date: '2025-10-15', lab: 'Antėja', analyte: 'FPSA', value: 0.45 },
    { date: '2025-10-15', lab: 'Antėja', analyte: 'VITD', value: 33.1, note: 'Достаточный уровень (30–100 мкг/л)' },
    { date: '2025-10-15', lab: 'Antėja', analyte: 'HGB', value: 147 },
    { date: '2025-10-15', lab: 'Antėja', analyte: 'WBC', value: 4.89 },
    { date: '2025-10-15', lab: 'Antėja', analyte: 'PLT', value: 255 },

    // 2025-11-12 (Meliva — комплексный анализ + ПСА)
    { date: '2025-11-12', lab: 'Meliva', analyte: 'CHOL', value: 3.75 },
    { date: '2025-11-12', lab: 'Meliva', analyte: 'LDL', value: 2.25, note: 'Аторвастатин 10 мг' },
    { date: '2025-11-12', lab: 'Meliva', analyte: 'HDL', value: 1.06 },
    { date: '2025-11-12', lab: 'Meliva', analyte: 'TG', value: 0.96 },
    { date: '2025-11-12', lab: 'Meliva', analyte: 'NON_HDL', value: 2.69 },
    { date: '2025-11-12', lab: 'Meliva', analyte: 'PSA', value: 6.62, note: 'Снижение ПСА с 7.015 до 6.62 мкг/л' },
    { date: '2025-11-12', lab: 'Meliva', analyte: 'CREA', value: 65.12 },
    { date: '2025-11-12', lab: 'Meliva', analyte: 'EGFR', value: 105.2 },
    { date: '2025-11-12', lab: 'Meliva', analyte: 'GLU', value: 5.17 },
    { date: '2025-11-12', lab: 'Meliva', analyte: 'ALT', value: 23.49 },
    { date: '2025-11-12', lab: 'Meliva', analyte: 'AST', value: 21.47 },
    { date: '2025-11-12', lab: 'Meliva', analyte: 'TSH', value: 2.71 },
    { date: '2025-11-12', lab: 'Meliva', analyte: 'K', value: 4.23 },
    { date: '2025-11-12', lab: 'Meliva', analyte: 'NA', value: 141.85 },
    { date: '2025-11-12', lab: 'Meliva', analyte: 'HGB', value: 156 },
    { date: '2025-11-12', lab: 'Meliva', analyte: 'WBC', value: 7.44 },
    { date: '2025-11-12', lab: 'Meliva', analyte: 'PLT', value: 312 },
    { date: '2025-11-12', lab: 'Meliva', analyte: 'URINE_LEU', value: 70 },

    // 2026-01-30 (S. Kudirkos ligoninė — кардиологический чекап)
    { date: '2026-01-30', lab: 'S. Kudirkos ligoninė', analyte: 'CHOL', value: 4.24 },
    { date: '2026-01-30', lab: 'S. Kudirkos ligoninė', analyte: 'LDL', value: 3.09, note: 'Прямой метод; Аторвастатин 10 мг' },
    { date: '2026-01-30', lab: 'S. Kudirkos ligoninė', analyte: 'HDL', value: 1.17 },
    { date: '2026-01-30', lab: 'S. Kudirkos ligoninė', analyte: 'TG', value: 1.02 },
    { date: '2026-01-30', lab: 'S. Kudirkos ligoninė', analyte: 'CREA', value: 65.0 },
    { date: '2026-01-30', lab: 'S. Kudirkos ligoninė', analyte: 'EGFR', value: 116 },
    { date: '2026-01-30', lab: 'S. Kudirkos ligoninė', analyte: 'URIC_ACID', value: 248 },
    { date: '2026-01-30', lab: 'S. Kudirkos ligoninė', analyte: 'NT_PROBNP', value: 71 },
    { date: '2026-01-30', lab: 'S. Kudirkos ligoninė', analyte: 'TSH', value: 1.89 },
    { date: '2026-01-30', lab: 'S. Kudirkos ligoninė', analyte: 'ALT', value: 16 },
    { date: '2026-01-30', lab: 'S. Kudirkos ligoninė', analyte: 'AST', value: 17 },
    { date: '2026-01-30', lab: 'S. Kudirkos ligoninė', analyte: 'K', value: 4.5 },
    { date: '2026-01-30', lab: 'S. Kudirkos ligoninė', analyte: 'NA', value: 141 },
    { date: '2026-01-30', lab: 'S. Kudirkos ligoninė', analyte: 'MG', value: 0.8 },
    { date: '2026-01-30', lab: 'S. Kudirkos ligoninė', analyte: 'HGB', value: 149 },
    { date: '2026-01-30', lab: 'S. Kudirkos ligoninė', analyte: 'WBC', value: 7.52 },
    { date: '2026-01-30', lab: 'S. Kudirkos ligoninė', analyte: 'PLT', value: 222 },

    // 2026-05-05 (Helix Гродно — расширенная липидограмма + АпоА1/АпоВ + липаза)
    { date: '2026-05-05', lab: 'Helix Гродно', analyte: 'CHOL', value: 3.48 },
    { date: '2026-05-05', lab: 'Helix Гродно', analyte: 'LDL', value: 2.0, note: 'Аторвастатин 10 мг' },
    { date: '2026-05-05', lab: 'Helix Гродно', analyte: 'HDL', value: 1.12 },
    { date: '2026-05-05', lab: 'Helix Гродно', analyte: 'TG', value: 0.8 },
    { date: '2026-05-05', lab: 'Helix Гродно', analyte: 'APOA1', value: 1.25 },
    { date: '2026-05-05', lab: 'Helix Гродно', analyte: 'APOB', value: 0.72, note: 'В пределах целевого уровня кардиолога (≤ 0.80 г/л)' },
    { date: '2026-05-05', lab: 'Helix Гродно', analyte: 'APOB_APOA1', value: Number((0.72 / 1.25).toFixed(2)), note: 'Расчёт 0.72 / 1.25 = 0.58 (оптимальный < 0.80)' },
    { date: '2026-05-05', lab: 'Helix Гродно', analyte: 'LIPASE', value: 36.72 },

    // 2026-05-27 (Meliva — комплексный анализ)
    { date: '2026-05-27', lab: 'Meliva', analyte: 'CHOL', value: 3.41 },
    { date: '2026-05-27', lab: 'Meliva', analyte: 'LDL', value: 1.95, note: 'Снижение на 52 % от исходного 4.06; чуть выше целевого < 1.8' },
    { date: '2026-05-27', lab: 'Meliva', analyte: 'HDL', value: 1.1 },
    { date: '2026-05-27', lab: 'Meliva', analyte: 'TG', value: 0.79 },
    { date: '2026-05-27', lab: 'Meliva', analyte: 'NON_HDL', value: 2.31 },
    { date: '2026-05-27', lab: 'Meliva', analyte: 'CREA', value: 63.24 },
    { date: '2026-05-27', lab: 'Meliva', analyte: 'EGFR', value: 106.1 },
    { date: '2026-05-27', lab: 'Meliva', analyte: 'GLU', value: 5.59 },
    { date: '2026-05-27', lab: 'Meliva', analyte: 'ALT', value: 25.53 },
    { date: '2026-05-27', lab: 'Meliva', analyte: 'AST', value: 19.71 },
    { date: '2026-05-27', lab: 'Meliva', analyte: 'GGT', value: 14.67 },
    { date: '2026-05-27', lab: 'Meliva', analyte: 'ALP', value: 50.64 },
    { date: '2026-05-27', lab: 'Meliva', analyte: 'BILIRUBIN', value: 9.11 },
    { date: '2026-05-27', lab: 'Meliva', analyte: 'TSH', value: 2.18 },
    { date: '2026-05-27', lab: 'Meliva', analyte: 'K', value: 4.16 },
    { date: '2026-05-27', lab: 'Meliva', analyte: 'NA', value: 140.61 },
    { date: '2026-05-27', lab: 'Meliva', analyte: 'HGB', value: 154 },
    { date: '2026-05-27', lab: 'Meliva', analyte: 'WBC', value: 6.2 },
    { date: '2026-05-27', lab: 'Meliva', analyte: 'PLT', value: 262 },
  ];

  // Автоматическое извлечение новых лабораторных точек из PDF-протоколов папки 05_Лабораторные_анализы
  const labPdfDocs = documents.filter((d) => d.specialty === 'lab' && d.fileType === 'pdf');
  const hasExistingPoint = (analyte, date) =>
    rawLabPoints.some((p) => p.analyte === analyte && daysBetween(p.date, date) <= 1);

  for (const doc of labPdfDocs) {
    const fullPath = join(rootDir, doc.path);
    if (!existsSync(fullPath)) continue;
    let pdfText = '';
    try {
      const extracted = await extractPdfText(fullPath);
      pdfText = extracted.text;
    } catch {
      continue;
    }
    const parsedItems = parseLabValuesFromText(pdfText);
    if (!parsedItems.length) continue;

    const fallbackDate = extractLabDateFromText(pdfText) ?? doc.date;
    const labName = detectLabNameFromText(pdfText, doc.clinic || 'Лаборатория');
    const addedByDate = new Map();

    for (const item of parsedItems) {
      const ptDate = item.date ?? fallbackDate;
      if (!ptDate || hasExistingPoint(item.analyte, ptDate)) continue;
      const point = {
        date: ptDate,
        lab: labName,
        analyte: item.analyte,
        value: item.value,
        note: 'Автоматически извлечено из PDF-протокола',
        documentId: doc.id,
        documentPath: doc.path,
      };
      rawLabPoints.push(point);
      if (!addedByDate.has(ptDate)) addedByDate.set(ptDate, new Map());
      addedByDate.get(ptDate).set(item.analyte, item.value);
    }

    // Авторасчёт производных индексов (ApoB/ApoA1 и Не-ЛПВП), если исходные маркеры найдены, а индекс не указан
    for (const [ptDate, valuesMap] of addedByDate.entries()) {
      if (valuesMap.has('APOB') && valuesMap.has('APOA1') && !hasExistingPoint('APOB_APOA1', ptDate)) {
        const ratio = Number((valuesMap.get('APOB') / valuesMap.get('APOA1')).toFixed(2));
        rawLabPoints.push({
          date: ptDate,
          lab: labName,
          analyte: 'APOB_APOA1',
          value: ratio,
          note: `Авторасчёт ${valuesMap.get('APOB')} / ${valuesMap.get('APOA1')} = ${ratio}`,
          documentId: doc.id,
          documentPath: doc.path,
        });
      }
      if (valuesMap.has('CHOL') && valuesMap.has('HDL') && !valuesMap.has('NON_HDL') && !hasExistingPoint('NON_HDL', ptDate)) {
        const nonHdl = Number((valuesMap.get('CHOL') - valuesMap.get('HDL')).toFixed(2));
        rawLabPoints.push({
          date: ptDate,
          lab: labName,
          analyte: 'NON_HDL',
          value: nonHdl,
          note: `Авторасчёт ОХС (${valuesMap.get('CHOL')}) − ЛПВП (${valuesMap.get('HDL')})`,
          documentId: doc.id,
          documentPath: doc.path,
        });
      }
    }
  }

  rawLabPoints.sort((a, b) => a.date.localeCompare(b.date) || a.analyte.localeCompare(b.analyte));

  const dateDiscrepancies = [];
  const labResults = rawLabPoints.map((pt, idx) => {
    const spec = ANALYTES[pt.analyte];
    const matchedDoc = pt.documentPath
      ? { id: pt.documentId, path: pt.documentPath, date: pt.date }
      : (findMatchingDoc(documents, pt.date, ['lab']) ??
        findMatchingDoc(documents, pt.date, ['cardio', 'uro']));
    if (matchedDoc && matchedDoc.date !== pt.date) {
      dateDiscrepancies.push({
        kind: 'lab',
        analyte: pt.analyte,
        recordDate: pt.date,
        documentDate: matchedDoc.date,
        documentPath: matchedDoc.path,
        diffDays: daysBetween(matchedDoc.date, pt.date),
      });
    }
    return {
      id: `lab_${idx + 1}_${pt.analyte}_${pt.date}`,
      analyte: pt.analyte,
      group: spec?.group ?? 'other',
      nameRu: spec?.nameRu ?? pt.analyte,
      shortName: spec?.shortName ?? pt.analyte,
      value: pt.value,
      unit: spec?.unit ?? '',
      date: pt.date,
      lab: pt.lab,
      refLow: spec?.refLow ?? null,
      refHigh: spec?.refHigh ?? null,
      targetHigh: spec?.targetHigh ?? null,
      status: evaluateLabStatus(pt.analyte, pt.value),
      note: pt.note ?? null,
      documentId: matchedDoc?.id ?? null,
      documentPath: matchedDoc?.path ?? null,
      verificationStatus: 'confirmed',
    };
  });

  // 3. Ключевые диагностические и клинические события (с двуязычными заключениями LT + RU и привязкой к документам)
  const rawEvents = [
    {
      id: 'ev_2024_10_15_us_uro',
      date: '2024-10-15',
      specialty: 'uro',
      episodeId: 'ep_uti_2024',
      kind: 'УЗИ и консультация уролога',
      titleRu: 'Первичный приём уролога и УЗИ почек, мочевого пузыря и простаты',
      clinic: 'Kardiolita (Вильнюс), врач Ю. Макевичюс',
      findingsRu:
        'Почки обычных размеров (паренхима 17 мм), без конкрементов и стаза. Остаточной мочи нет. На фоне острого воспаления объём простаты увеличен до 75 мл. СРБ 190.98 мг/л. Назначены Бисептол, Тамсулозин 0.4 мг и Фитолизин.',
      findingsLt:
        'Šlapimo pūslė tuščia, liekamojo šlapimo nėra. Prostatos tūris 75 ml, jos ribos aiškios. Dešinysis ir kairysis inkstai normalaus dydžio, parenchimos storis 17 mm, kolektorika neišplėsta. CRB 190,98 mg/l.',
      docMatchRe: /2024-10-15_Уролог|2024-10-15_УЗИ/,
    },
    {
      id: 'ev_2024_10_18_uti_ctrl',
      date: '2024-10-18',
      specialty: 'uro',
      episodeId: 'ep_uti_2024',
      kind: 'Лабораторный контроль и посев мочи',
      titleRu: 'Контроль СРБ (снижение 190.98 → 39.32 мг/л) и посев мочи',
      clinic: 'Kardiolita (Вильнюс) / Alytaus poliklinika',
      findingsRu:
        'Положительная динамика на терапии: СРБ снизился до 39.32 мг/л (к 06.11.2024 нормализовался до 2.4 мг/л). В посеве мочи E. coli > 10⁵ КОЕ/мл, чувствительна к нитрофурантоину (Увамин).',
      findingsLt:
        '2024-10-18: C reaktyvus baltymas 39,32 mg/l, BŠT leukocitai 70. Šlapimo pasėlis TEIGIAMAS: Escherichia coli >100000 KSV/ml (jautri Nitrofurantoinui). 2024-11-06 CRB 2,4 mg/l.',
      docMatchRe: /2024-10-18|2024-10-28/,
    },
    {
      id: 'ev_2024_11_11_score2',
      date: '2024-11-11',
      specialty: 'cardio',
      episodeId: 'ep_cardio_2024_2026',
      kind: 'Превентивная программа ССЗ',
      titleRu: 'Оценка сердечно-сосудистого риска (SCORE2 = 11 %) и ЭКГ в покое',
      clinic: 'Alytaus poliklinika, врач В. Менкевичене',
      findingsRu:
        'Рост 176 см, вес 82 кг, ИМТ 26.47 кг/м², окружность талии 95 см, АД 130/83 мм рт. ст., ЧСС 69 уд/мин. ЭКГ — синусовый ритм. ОХС 5.60, ЛПНП 4.06 ммоль/л. Кал на скрытую кровь (iFOB) и анти-HCV — отрицательные.',
      findingsLt:
        'Atvyko pagal ŠKL prevencijos programą. Ūgis 176 cm, svoris 82 kg, KMI 26,47 kg/m², AKS 130/83 mmHg. Pagal SCORE2 - 11%, nustatoma labai didelė ŠKL rizika. EKG - SR. iFOB ir aHCV - neigiami.',
      docMatchRe: /2024-11-11_Семейный_врач_Программа_ССЗ/,
    },
    {
      id: 'ev_2025_01_08_us_abd',
      date: '2025-01-08',
      specialty: 'gastro',
      episodeId: 'ep_gastro_2025_2026',
      kind: 'УЗИ брюшной полости',
      titleRu: 'УЗИ органов брюшной полости и почек',
      clinic: 'Гродненская университетская клиника',
      findingsRu:
        'Печень и поджелудочная железа в норме. Желчный пузырь с перегибом, застойное содержимое (сладж), конкремент 12 мм. В почках мелкие гиперэхогенные включения (микролиты).',
      findingsLt: null,
      docMatchRe: /2025-01-08_УЗИ/,
    },
    {
      id: 'ev_2025_01_10_treadmill',
      date: '2025-01-10',
      specialty: 'cardio',
      episodeId: 'ep_cardio_2024_2026',
      kind: 'Тредмил-тест и рентген ОГК',
      titleRu: 'Нагрузочный тредмил-тест (протокол Брюса) и рентгенография ОГК',
      clinic: 'ЛОДЭ (Гродно)',
      findingsRu:
        'Тредмил-тест: толерантность к нагрузке выше средней (7.0 МЕТ), ЧСС макс 146 уд/мин, АД макс 180/80 мм рт. ст., ишемических изменений ST нет, проба отрицательная. Рентген ОГК: без очаговых и инфильтративных изменений.',
      findingsLt: null,
      docMatchRe: /2025-01-10_Тредмил|2025-01-10_Рентген/,
    },
    {
      id: 'ev_2025_03_04_spa',
      date: '2025-03-04',
      specialty: 'prev',
      episodeId: null,
      kind: 'Санаторная реабилитация',
      titleRu: 'Курс санаторно-курортной реабилитации',
      clinic: 'Grand SPA Lietuva (Друскининкай), врач О. Ломот',
      findingsRu:
        'Проведены кинезитерапия, лечебный массаж, жемчужные минеральные ванны, магнитотерапия, фитотерапия.',
      findingsLt:
        'Kineziterapija, gydomasis masažas, perlinė mineralinė vonia, magnetoterapija, fitoterapija.',
      docMatchRe: /2025-03-04_Выписка/,
    },
    {
      id: 'ev_2025_03_19_mri_prostate',
      date: '2025-03-19',
      specialty: 'uro',
      episodeId: 'ep_psa_mri_2025',
      kind: 'мпМРТ простаты',
      titleRu: 'Мультипараметрическая МРТ предстательной железы (PI-RADS 2)',
      clinic: 'Алитус / Каунас (радиолог Й. Кемешене, уролог А. Алишаускас)',
      findingsRu:
        'Простата ~3.5×4.5×4.2 см, объём ~35 мл (после купирования октябрьского воспаления уменьшился с 75 до 35 мл), PSAd 0.2. В транзиторной зоне признаки ДГПЖ (PI-RADS 1), в периферической зоне поствоспалительные изменения (PI-RADS 2). Подозрительных очагов PI-RADS > 3 не выявлено.',
      findingsLt:
        'Prostatos mpMRT tyrimas Nr. 18576: Prostata ~3,5x4,5x4,2 cm dydžio (~35 ml tūrio), PSAd 0,2. Tranzitorinėje zonoje vyrauja GPH požymiai (PIRADS 1). Periferinė zona „marga“ - PIRADS 2 (lėt. prostatitas); jų fone įtartinų PIRADS>3 židinių nematyti.',
      docMatchRe: /2025-03-24_Уролог_Консультация_и_описание_МРТ/,
    },
    {
      id: 'ev_2025_05_17_ticovac',
      date: '2025-05-17',
      specialty: 'prev',
      episodeId: null,
      kind: 'Вакцинация',
      titleRu: 'Вакцинация против клещевого энцефалита TicoVac (доза 1 — 26.04.2025, доза 2 — 17.05.2025)',
      clinic: 'Gintarinė vaistinė, П. Жукаускас',
      findingsRu:
        'Выполнены первые 2 дозы первичного курса TicoVac. 3-я доза по схеме вводится через 5–12 месяцев после второй дозы для завершения базовой иммунизации.',
      findingsLt: 'Erkinis encefalitas, vaistinis preparatas TicoVac, 1 dozė (2025-04-26) ir 2 dozė (2025-05-17).',
      docMatchRe: /TicoVac/,
    },
    {
      id: 'ev_2025_07_30_statin',
      date: '2025-07-30',
      specialty: 'cardio',
      episodeId: 'ep_cardio_2024_2026',
      kind: 'Коррекция липидснижающей терапии',
      titleRu: 'Старт статинотерапии (06.06.2025 Розувастатин 10 мг → 30.07.2025 замена на Аторвастатин 10 мг)',
      clinic: 'Alytaus poliklinika, врач В. Менкевичене',
      findingsRu:
        'При целевом уровне ЛПНП < 1.8 ммоль/л 06.06.2025 назначен Розувастатин 10 мг; из-за побочного эффекта со стороны ЖКТ 30.07.2025 заменён на Аторвастатин 10 мг/сут с отличной переносимостью.',
      findingsLt:
        'Tikslinis MTL-ch < 1.8 mmol/l. Paskirtas Rozuvastatinas 10 mg, tačiau dėl netoleravimo 2025-07-30 gydymas keičiamas: Atorvastatini 10 mg × 1 k/p.',
      docMatchRe: /2025-07-30|2025-06-06/,
    },
    {
      id: 'ev_2025_12_03_uro_ctrl',
      date: '2025-12-03',
      specialty: 'uro',
      episodeId: 'ep_psa_mri_2025',
      kind: 'Плановый приём уролога',
      titleRu: 'Плановый контроль у уролога (ПСА снизился до 6.62 мкг/л)',
      clinic: 'S. Kudirkos ligoninė (Алитус), врач А. Алишаускас',
      findingsRu:
        'Обострения простатита нет. ПСА снизился с 7.015 до 6.62 мкг/л (от 12.11.2025). Продлён приём Тамсулозина 0.4 мг ×1/сут на 90 дней.',
      findingsLt:
        '2025.11.12 PSA 6,62 ng/ml. Prostatito paūmėjimo nėra. Rp Tamsulozino hidrochloridas 0,4 mg × 1 k./d.',
      docMatchRe: /2025-12-03_Уролог/,
    },
    {
      id: 'ev_2026_01_30_echo',
      date: '2026-01-30',
      specialty: 'cardio',
      episodeId: 'ep_cardio_2024_2026',
      kind: 'ЭхоКГ и консультация кардиолога',
      titleRu: 'Трансторакальная ЭхоКГ (УЗИ сердца) и консультация кардиолога',
      clinic: 'S. Kudirkos ligoninė (Алитус), кардиолог Ю. Юргайтите',
      findingsRu:
        'ФВ ЛЖ (IF) 55 %, склеротические изменения створок аортального клапана с сохранной функцией, восходящая аорта 39 мм, синусы Ао 34 мм, МЖП 14 мм, псевдонормальная диастолическая дисфункция. NT-proBNP 71 пмоль/л (норма до 133). Добавлен Триметазидин 35 мг ×2/сут.',
      findingsLt:
        'Transtorakalinė echokardiografija: Aortos žiedas 23 mm; Aorta ties sinusais 34 mm; Kylančioji dalis 39 mm; TSP 14 mm; IF 55 %. Išvada: AoV burių sklerotiniai pakitimai, vožtuvo funkcija išlikusi gera. Sistolinė KS funkcija gera, pseudonormali diastolinė disfunkcija.',
      docMatchRe: /2026-01-30_Кардиолог/,
    },
    {
      id: 'ev_2026_02_17_holter',
      date: '2026-02-17',
      specialty: 'cardio',
      episodeId: 'ep_cardio_2024_2026',
      kind: 'Холтер-мониторирование ЭКГ',
      titleRu: 'Суточное мониторирование ЭКГ по Холтеру (21 ч 26 мин)',
      clinic: 'S. Kudirkos ligoninė (Алитус)',
      findingsRu:
        'В течение всего исследования — синусовый ритм. ЧСС мин 48, средн 69, макс 118 уд/мин. Зарегистрированы одиночные мономорфные ЖЭС (26 за сутки) и НЖЭС (271 за сутки). Пауз не зарегистрировано.',
      findingsLt:
        'Holter tyrimas: monitoruota 21 val. 26 min. Viso tyrimo metu - sinusinis ritmas. Min ŠSD 48, vid. 69, maks. 118 k./min. Aptiktos pavienės skilvelinės Ex. - monomorfinės bei nedidelis kiekis suprav. Ex. Pauzių neregistruota.',
      docMatchRe: /2026-02-17_Холтер/,
    },
    {
      id: 'ev_2026_02_27_vem',
      date: '2026-02-27',
      specialty: 'cardio',
      episodeId: 'ep_cardio_2024_2026',
      kind: 'Велоэргометрия (ВЭМ)',
      titleRu: 'Нагрузочный тест (ВЭМ 150 W, 7.5 METS) и назначение метопролола',
      clinic: 'S. Kudirkos ligoninė (Алитус), кардиолог Ю. Юргайтите',
      findingsRu:
        'Достигнута нагрузка 150 W (7.5 METS), ЧСС 142 уд/мин (87 %), гипертензивная реакция на нагрузку (АД до 214/53 мм рт. ст.), желудочковая экстрасистолия по типу бигеминии на нагрузке. Назначен Метопролола сукцинат 23.75 мг по 0.5 таб. утром; направлен на КТ-коронарографию.',
      findingsLt:
        'VEM: pasiektas krūvis 150W; METS - 7,5; krūvio metu fiksuotos skilvelinės Ex., nutraukus krūvį - SR. Hipertenzinė reakcija į krūvį. Paskirtas Metoprololio sukcinatas 23,75 mg po 0,5 tab. ryte; nukreipiamas į širdies VA KT angiografiją.',
      docMatchRe: /2026-02-27_ВЭМ|2026-02-27_Кардиолог/,
    },
    {
      id: 'ev_2026_03_09_ccta',
      date: '2026-03-09',
      specialty: 'cardio',
      episodeId: 'ep_cardio_2024_2026',
      kind: 'КТ-коронарография',
      titleRu: 'КТ-ангиография коронарных артерий (Agatston CAC = 288, CAD-RADS 2/P2)',
      clinic: 'InMedica (Вильнюс), радиолог К. Гайжаускене / кардиолог Ю. Юргайтите (20.03.2026)',
      findingsRu:
        'Индекс коронарного кальция Agatston = 288 (LM 0, LAD 11, LCX 268, RCA 9). Синусы Ао 39 мм, восходящая Ао 40 мм. Стенозы: ПМЖВ (RIA) S6 < 25 %, S6/7 ~25–30 % + поверхностный мышечный мостик в S7 (20 мм); ОВ (RCX) S11 ~25–49 %; ПКА (ACD) S1 < 25 %. CAD-RADS 2/P2. В лёгких единичные мелкие очаги до 5 мм — КТ-контроль через 12 мес. (март 2027). По итогам консультации 20.03.2026 рекомендованы: Метопролола сукцинат 23.75 мг 0.5 таб. утром, Аторвастатин 10 мг вечером, Триметазидин 35 мг ×2, Аспирин 100 мг вечером.',
      findingsLt:
        'Vainikinių arterijų kalcinozės indeksas pagal Agatston lygus 288 (LM 0/ LAD 11/ LCX 268/ RCA 9). RIA S6 <25 proc., S6/7 ~25-30 proc., RIA S7 20 mm negilus raumeninis tiltelis, RCX S11 ~25-49 proc., ACD S1 <25 proc. CAD-RADS 2/P2. Plaučiuose pavieniai smulkūs židiniai iki 5 mm - KT kontrolė po 12 mėn.',
      docMatchRe: /2026-03-09_КТ|2026-03-20_Кардиолог/,
    },
    {
      id: 'ev_2026_05_05_bca',
      date: '2026-05-05',
      specialty: 'cardio',
      episodeId: 'ep_cardio_2024_2026',
      kind: 'УЗИ БЦА и брюшной полости',
      titleRu: 'УЗИ брахиоцефальных артерий и УЗИ брюшной полости (06.05.2026)',
      clinic: 'ЛОДЭ / Гродненская УК (Гродно)',
      findingsRu:
        'УЗИ БЦА: атеросклеротические бляшки в бифуркациях общих сонных артерий со стенозом справа 15 %, слева 20 %. УЗИ БП (06.05.2026): желчный пузырь с застойной желчью и 2 конкрементами до 15 мм.',
      findingsLt: null,
      docMatchRe: /2026-05-05_УЗИ|2026-05-06_УЗИ/,
    },
    {
      id: 'ev_2026_05_25_us_abd',
      date: '2026-05-25',
      specialty: 'gastro',
      episodeId: 'ep_gastro_2025_2026',
      kind: 'УЗИ брюшной полости и уропоэтической системы',
      titleRu: 'Консультация гастроэнтеролога и УЗИ брюшной полости, почек и простаты',
      clinic: 'S. Kudirkos ligoninė (Алитус), гастроэнтеролог Г. Куратчик',
      findingsRu:
        'Печень однородная (правая доля 150 мм), холедох 8 мм. Желчный пузырь 90×44 мм со сладжем и конкрементами (несколько по 3–5 мм и один 10 мм), стенки тонкие. Поджелудочная железа и селезёнка (124 мм) без патологии. Почки без конкрементов и стаза (паренхима 16 мм). Объём простаты 47 мл.',
      findingsLt:
        'Tulžies pūslė 90x44 mm, užpildyta „sludge“, matosi keletas 3-5 mm ir vienas 10 mm konkrementai, sienelės plonos, bendras tulžies latakas 8 mm. Inkstų kolektorika neišplėsta, konkrementų nėra. Prostata: V-47 ml. Išvada: tulžies pūslės akmenligė ir „sludge“, prostatos hiperplazija.',
      docMatchRe: /2026-05-25_Гастроэнтеролог/,
    },
    {
      id: 'ev_2026_10_12_ortho_xr',
      date: '2026-10-12',
      specialty: 'ortho',
      episodeId: 'ep_ortho_2026',
      kind: 'Рентгенография и консультация ортопеда',
      titleRu: 'Рентген таза и левого коленного сустава (12.10) + консультация ортопеда (20.10.2026)',
      clinic: 'Каунасская поликлиника (Р. Баришаускене) / больница Друскининкай (А. Сипавичюс)',
      findingsRu:
        'Рентген таза и левого колена (12.10.2026): суставные щели сохранены, костной рентгенологической патологии не выявлено. Ортопед (20.10.2026): боль в области большого вертела левого бедра по ходу широкой фасции (трохантерит / синовит M65.85); направлен на МРТ левого ТБС. Также 08.10.2026 выдано направление к сосудистому хирургу (подозрение на варикоз вен левой ноги, I83.9).',
      findingsLt:
        '2026-10-12 Rentgenas: Kairio kelio ir abiejų klubų sąnarinių tarpų aukščiai nepakitę. Išvada: be kaulinės rentgenologinės patologijos. 2026-10-20 Ortopedas: K. klubo judesiai kiek skausmingi, ribota vidinė rotacija skausminga didžiojo gumburo srityje, plinta šlaunimi distalyn pagal fascia lata eigą (M65.85).',
      docMatchRe: /2026-10-12_Рентген|2026-10-20_Ортопед/,
    },
    {
      id: 'ev_2026_10_23_mri_hip',
      date: '2026-10-23',
      specialty: 'ortho',
      episodeId: 'ep_ortho_2026',
      kind: 'МРТ тазобедренного сустава',
      titleRu: 'МРТ левого тазобедренного сустава (1.5 Тл) — без структурной патологии',
      clinic: 'Affidea Lietuva (Алитус), радиолог С. Инокайтене',
      findingsRu:
        'В обоих тазобедренных суставах выпота нет, субхондральных повреждений не выявлено. Вертлужная губа (labrum acetabulare) без разрывов и паралабральных кист. Сухожилия, связки, мышцы и мягкие ткани без структурных МР-изменений. В вертельных сумках (бурсах) избытка жидкости нет. Сосудисто-нервные пучки без изменений. Заключение: без значимых МР-изменений.',
      findingsLt:
        'Abipus klubų sąnariuose skysčio nepadaugėję, subchondraliai pažeidimų nematyti. Labrum acetabulare aiškių plyšimų, paralabrinių cistų nematyti. Sausgyslėse ir raiščiuose žymesnių pažeidimų, plyšimų nematyti. Raumenyse, minkštuosiuose audiniuose struktūrinių MR pakitimų nematyti. Klubų bursose skysčio nepadaugėję. Išvada: Be žymesnių MR SI pakitimų.',
      docMatchRe: /2026-10-23_МРТ/,
    },
    {
      id: 'ev_2026_11_10_ortho_neuro',
      date: '2026-11-10',
      specialty: 'ortho',
      episodeId: 'ep_ortho_2026',
      kind: 'Повторный осмотр ортопеда и направление к неврологу',
      titleRu: 'Повторная консультация ортопеда по результатам МРТ ТБС + направление к неврологу (G57.8)',
      clinic: 'Больница Друскининкай (VšĮ Druskininkų ligoninė), ортопед-травматолог А. Сипавичюс',
      findingsRu:
        'Ортопед оценил результаты МРТ левого ТБС (выпота в суставах и вертельных сумках нет, суставная губа, сухожилия и мышцы без повреждений). Клинически сохраняется болезненность при внутренней ротации в области большого вертела с распространением по ходу широкой фасции бедра (fascia lata) от ягодицы до коленного сустава. Выдано направление E027 к неврологу с подозрением на мононевропатию нижней конечности (G57.8, действительно до 09.05.2027), рекомендованы консультация реабилитолога и коррекция мышечного баланса.',
      findingsLt:
        'MRT: Abipus klubų sąnariuose ir bursose skysčio nepadaugėję, labrum acetabulare, sausgyslėse, raiščiuose ir raumenyse struktūrinių MR pakitimų nematyti. Rekomendacijos: Neurologo konsultacijai (išduotas siuntimas E027 dėl G57.8 Kitos kojų mononeuropatijos, skausmas plintantis koja nuo sėdmens link kelio sąn.), raumenų balanso gerinimas, reabilitologo konsultacijai.',
      docMatchRe: /2026-11-10_Ортопед|2026-11-10_Направление_Невролог|E025\s*\(29\)|E027\.pdf/,
    },
    {
      id: 'ev_2026_11_10_vascular_idemus',
      date: '2026-11-10',
      specialty: 'cardio',
      episodeId: 'ep_ortho_2026',
      kind: 'Консультация сосудистого хирурга и УЗДГ вен',
      titleRu: 'Консультация сосудистого хирурга и дуплексное сканирование вен (Duplex) — сосудистая патология исключена',
      clinic: 'UAB «IDEMUS» (Алитус, Naujoji g. 48), сосудистый хирург Томас Мишкинис',
      findingsRu:
        'Обратился по направлению (I83.9), жалобы на ночные судороги (Mėšlungis naktimis) и боль в голени (M79.66). Объективно: кровообращение в нижних конечностях компенсировано, пульсация на стопах отчётливая. Дуплексное УЗДГ (Duplex): глубокие (GV) и поверхностные (PV) вены полностью проходимы, тромбов не выявлено. Рекомендованы консультация невролога и наблюдение семейного врача.',
      findingsLt:
        'Nusiskundimai: Mėšlungis naktimis. Būklės įvertinimas objektyviai: Kojų kraujotaka kompensuota, pulsai pėdose. Duplex - GV ir PV praeinamos, trombų nestebiu. Diagnozė: M79.66 Galūnės skausmas, blauzda. Rekomendacijos: Gyd. neurologo konsultacija, Šeimos gyd. priežiūra ir kontrolė.',
      docMatchRe: /2026-11-10_Сосудистый_хирург|IDEMUS|E025\s*\(30\)/,
    },
    {
      id: 'ev_2026_11_22_flu_vax',
      date: '2026-11-22',
      specialty: 'prev',
      episodeId: null,
      kind: 'Вакцинация (сезонный грипп)',
      titleRu: 'Вакцинация от сезонного гриппа (Vaxigrip, 1 доза)',
      clinic: 'UAB «Gintarinė vaistinė» (фармацевт Р. Балтрушайтите)',
      findingsRu:
        'Введена 1 доза вакцины против сезонного гриппа Vaxigrip (Sanofi Winthrop Industrie, серия 6DG53D1, внутримышечно).',
      findingsLt:
        'E063 Vakcinacijos įrašas: Gripas sezoninis, Vaxigrip (1 dozė į raumenis, serija 6DG53D1, Sanofi Winthrop Industrie).',
      docMatchRe: /2026-11-22_Вакцинация.*Vaxigrip/i,
    },
    {
      id: 'ev_2026_11_26_meliva_labs',
      date: '2026-11-26',
      specialty: 'uro',
      episodeId: 'ep_psa_mri_2025',
      kind: 'Комплексный лабораторный чекап (Meliva)',
      titleRu: 'Комплексный анализ крови и мочи: липиды стабильны (ЛПНП 1.99), ПСА вырос до 7.76 мкг/л, в ОАМ нитриты+ и лейкоциты 70',
      clinic: 'Meliva laboratorija (Алитус / Каунас, направление К. Юшка)',
      findingsRu:
        'Липиды на Аторвастатине 10 мг стабильны: ОХС 3.40, ЛПНП 1.99, ЛПВП 1.08, ТГ 0.72, Не-ЛПВП 2.32 ммоль/л. Печень и почки в норме: АЛТ 29.72, АСТ 23.29, креатинин 65.69, СКФ 104.3, глюкоза 5.26, ТТГ 2.24, ОАК без отклонений (HGB 149, WBC 6.69, PLT 268). Важно: ПСА вырос с 6.62 до 7.76 мкг/л на фоне изменений в ОАМ — лейкоциты 70 кл/мкл, эритроциты 25 кл/мкл, нитриты положительные (признаки ИМП/бактериурии).',
      findingsLt:
        'Lipidai (Atorvastatinas 10 mg): CHOL 3,40, MTL 1,99, DTL 1,08, TG 0,72, Ne-DTL 2,32 mmol/l. ALT 29,72, AST 23,29, CREA 65,69, GFG 104,3, gliukozė 5,26, TTH 2,24, BKT norma. PSA padidėjo iki 7,76 µg/l (buvo 6,62); BŠT: leukocitai 70, eritrocitai 25, nitritai RASTA (ŠTI požymiai).',
      docMatchRe: /2026-11-26_Комплексный_анализ/,
    },
    {
      id: 'ev_2026_11_26_ifob_pos',
      date: '2026-11-26',
      specialty: 'gastro',
      episodeId: 'ep_gastro_2025_2026',
      kind: 'Скрининг скрытой крови в кале (iFOB)',
      titleRu: 'Иммунохимический тест кала на скрытую кровь (iFOB) — ПОЛОЖИТЕЛЬНЫЙ (Teigiamas)',
      clinic: 'Meliva laboratorija (Алитус / Каунас, врач Л. Плаускене)',
      findingsRu:
        'Иммунохроматографический тест на скрытую кровь в кале (iFOB) показал положительный результат (в ноябре 2025 года был отрицательным). Требуется консультация семейного врача / гастроэнтеролога для решения вопроса о плановой колоноскопии (учитывая постоянный приём Аспирина 100 мг).',
      findingsLt:
        'Slapto kraujo imunologinis tyrimas išmatose (iFOB, imunochromatografinis): TEIGIAMAS (norma Neigiamas). Reikalinga šeimos gydytojo / gastroenterologo konsultacija dėl kolonoskopijos (vartoja Aspiriną 100 mg).',
      docMatchRe: /2026-11-26_Анализ_кала.*iFOB/i,
    },
    {
      id: 'ev_2026_11_26_ecg_inmedica',
      date: '2026-11-26',
      specialty: 'cardio',
      episodeId: 'ep_cardio_2024_2026',
      kind: 'ЭКГ в покое (12 отведений)',
      titleRu: 'ЭКГ в покое: синусовый ритм, ЧСС 78 уд/мин, QTc 434 мс (машинная пометка для врача)',
      clinic: 'UAB «InMedica» (Алитус)',
      findingsRu:
        'Запись 12-канальной ЭКГ покоя (08:01): синусовый ритм, ЧСС 78 уд/мин, P 110 мс, PR 128 мс, QRS 90 мс, QT 382 мс, QTc 434 мс, ось нормальная (47°), индекс Соколова 23.8 мм (признаков ГЛЖ нет). Примечание: автоматический алгоритм аппарата вывел скрининговую пометку «short PR segment; possible inferior myocardial infarction, probably old» — рекомендуется показать запись кардиологу на плановом визите для врачебной интерпретации (с учётом нормальной ЭхоКГ ФВ 55 % и отрицательной ВЭМ 175 Вт).',
      findingsLt:
        'Ramybės EKG (12 derivacijų, 2026-11-26): sinusinis ritmas, ŠSD 78 k./min., PR 128 ms, QRS 90 ms, QTc 434 ms, Sokolow 23,8 mm. Automatinė (aparatinė) pastaba: „short PR segment; possible inferior myocardial infarction, probably old“ — rekomenduojama įvertinti kardiologui planinės konsultacijos metu.',
      docMatchRe: /2026-11-26_ЭКГ/i,
    },
    {
      id: 'ev_2026_12_03_cxr_affidea',
      date: '2026-12-03',
      specialty: 'prev',
      episodeId: null,
      kind: 'Рентгенография ОГК (2 проекции)',
      titleRu: 'Рентгенография органов грудной клетки в 2 проекциях — без патологии',
      clinic: 'UAB «Affidea Lietuva» (Алитус, Vilties g. 3), радиолог П. Чепанаускас',
      findingsRu:
        'Выполнены прямая и левая боковая рентгенограммы ОГК по направлению семейного врача (Z01.6). В лёгких очаговых и инфильтративных изменений не выявлено, корни структурны и не расширены, в плевральных полостях жидкости и воздуха нет, тень сердца не расширена, аорта без изменений. (Не заменяет плановую КТ лёгких в марте 2027 для контроля мелких узелков < 5 мм.)',
      findingsLt:
        'Krūtinės ląstos organų tiesinė ir kairė šoninė rentgenogramos (2026-12-03, Affidea Alytus): Plaučiuose židininių, infiltracinių pakitimų nematyti. Šaknys struktūrinės, pleuros ertmėse skysčio/oro nematyti, širdies šešėlis neprasiplėtęs, aorta nepakitusi.',
      docMatchRe: /2026-12-03_Рентген_ОГК/i,
    },
    {
      id: 'ev_2026_12_14_neuro_radiculopathy',
      date: '2026-12-14',
      specialty: 'neuro',
      episodeId: 'ep_neuro_2026',
      kind: 'Консультация невролога и направления E027',
      titleRu: 'Невролог подтвердил люмбальную радикулопатию слева (M54.16) · выданы направления на МРТ поясницы и ФМР',
      clinic: 'Больница С. Кудиркос (VšĮ Alytaus apskrities S. Kudirkos ligoninė), невролог Юлиус Римша',
      findingsRu:
        'Приём по направлению ортопеда (G57.8) из-за боли в левом бедре и ноге. Объективно: болезненные паравертебральные точки в пояснице, ограничение движений, положительный симптом Ласега; чувствительность не нарушена, сухожильные рефлексы симметричны. Подтверждён диагноз M54.16 — люмбальная радикулопатия слева (лёгкая степень), остеохондроз позвоночника. В протоколе рекомендованы Диклофенак, Нейрорубин и физиотерапия, явка после МРТ. Выданы направления E027: к врачу ФМР (физиотерапия, действительно до 12.02.2027) и на МРТ поясничного отдела позвоночника (действительно до 12.06.2027).',
      findingsLt:
        'Gyd. neurologas J. Rimša (2026-12-14, S. Kudirkos ligoninė): skausmingi paravertebraliniai taškai juosmenyje, riboti judesiai, Lasego simptomas teigiamas, jutimai nesutrikę, refleksai simetriški. Patvirtinta diagnozė: M54.16 Juosmens srities radikulopatija kairėje (lengvas sunkumas), stuburo osteochondrozė. Paskirta: Diklofenakas, Neurorubinas, fizioterapija. Išduoti siuntimai E027: FMR gydytojui (iki 2027-02-12) ir stuburo juosmens srities MRT (iki 2027-06-12).',
      docMatchRe: /2026-12-14_(?:Консультация_Невролог|Ответ_на_направление|Направление_МРТ_поясничного|Направление_ФМР)/i,
    },
    {
      id: 'ev_2026_12_16_uro_mri_ref',
      date: '2026-12-16',
      specialty: 'uro',
      episodeId: 'ep_psa_mri_2025',
      kind: 'Консультация уролога и направление на МРТ простаты',
      titleRu: 'Уролог: обострения простатита нет, продолжать Тамсулозин 0.4 мг · выдано направление на повторную МРТ простаты',
      clinic: 'Больница С. Кудиркос (Алитус), уролог Арунас Алишаускас',
      findingsRu:
        'Жалоб на мочеиспускание нет. При ректальном осмотре (DRT): простата умеренно увеличена, эластичная, без узлов, безболезненная. Обострения хронического простатита нет («Prostatito paūmėjimo nėra»). Оценены анализы от 26.11.2026 (ПСА 7.76 мкг/л, креатинин 65.6 мкмоль/л, ОАМ: лейкоциты 70, эритроциты 25) и динамика с 2025 года. Рекомендовано продолжать Тамсулозин 0.4 мг ×1/сут; выдано направление E027 на повторную МРТ простаты (действительно до 14.06.2027).',
      findingsLt:
        'Gyd. urologas A. Ališauskas (2026-12-16, S. Kudirkos ligoninė): šlapinimosi sutrikimų nėra, DRT prostata nedaug padidinta, elastinga, be mazgų, neskausminga. Prostatito paūmėjimo nėra. Tęsti Tamsulozinum 0,4 mg ×1/d. Išduotas siuntimas E027 pakartotinei prostatos MRT (galioja iki 2027-06-14) dėl PSA 7,76 ng/ml.',
      docMatchRe: /2026-12-16_(?:Уролог_Консультация|Направление_МРТ_простаты)/i,
    },
  ];

  const clinicalEvents = rawEvents
    .map((ev) => {
      const matchedDocs = documents.filter(
        (d) => ev.docMatchRe?.test(d.fileName) || (d.specialty === ev.specialty && daysBetween(d.date, ev.date) <= 2),
      );
      return {
        id: ev.id,
        date: ev.date,
        specialty: ev.specialty,
        episodeId: ev.episodeId,
        kind: ev.kind,
        titleRu: ev.titleRu,
        clinic: ev.clinic,
        findingsRu: ev.findingsRu,
        findingsLt: ev.findingsLt,
        documentIds: matchedDocs.map((d) => d.id),
        documentPaths: matchedDocs.map((d) => d.path),
      };
    })
    .sort((a, b) => b.date.localeCompare(a.date));

  // 4. Клинические эпизоды (группировка связанных событий для хронологии)
  const episodes = [
    {
      id: 'ep_neuro_2026',
      titleRu: 'Люмбальная радикулопатия слева (M54.16): диагностика и реабилитация (12.2026 – 2027)',
      specialty: 'neuro',
      period: '11.2026 – 2027',
      summary:
        'Направление ортопеда к неврологу (10.11.2026) → консультация невролога Ю. Римши (14.12.2026): положительный симптом Ласега, подтверждена люмбальная радикулопатия слева (M54.16) и остеохондроз → выданы направления E027 к врачу ФМР (до 12.02.2027) и на МРТ поясничного отдела позвоночника (до 12.06.2027).',
    },
    {
      id: 'ep_ortho_2026',
      titleRu: 'Исключение суставной и сосудистой патологии левой ноги (10–11.2026)',
      specialty: 'ortho',
      period: '10.2026 – 11.2026',
      summary:
        'Направления семейного врача (08.10) → рентген таза и колена без костной патологии (12.10) → осмотр ортопеда M65.85 (20.10) → МРТ левого ТБС без структурных изменений (23.10) → повторный осмотр ортопеда и УЗДГ вен в UAB IDEMUS (10.11.2026: вены проходимы, кровоток компенсирован) → ведение передано неврологу.',
    },
    {
      id: 'ep_cardio_2024_2026',
      titleRu: 'Кардиологическое обследование и контроль липидов (2024–2026)',
      specialty: 'cardio',
      period: '11.2024 – 11.2026',
      summary:
        'SCORE2 11 % (ЛПНП 4.06) → старт статинов (06–07.2025, Аторвастатин 10 мг) → ЭхоКГ (ФВ 55 %), Холтер, ВЭМ → КТ-коронарография (CAC 288, CAD-RADS 2/P2) → стабильный ЛПНП 1.95–1.99 ммоль/л (−51 %), ApoB 0.72 г/л, ЭКГ 26.11.2026 (СР, ЧСС 78).',
    },
    {
      id: 'ep_gastro_2025_2026',
      titleRu: 'Наблюдение ЖКБ и скрининг ЖКТ (2025–2026)',
      specialty: 'gastro',
      period: '01.2025 – 11.2026',
      summary:
        'УЗИ БП 01.2025 и 05.2026 (сладж, конкременты 3–5 мм и 10–15 мм, стенки тонкие, холедох 8 мм, печёночные пробы и липаза в норме) → 26.11.2026 получен положительный скрининг-тест кала на скрытую кровь (iFOB) на фоне Аспирина 100 мг.',
    },
    {
      id: 'ep_psa_mri_2025',
      titleRu: 'Наблюдение ДГПЖ, динамика ПСА и мпМРТ простаты (2025–2026)',
      specialty: 'uro',
      period: '02.2025 – 12.2026',
      summary:
        'ПСА 7.015 (02.2025) → мпМРТ простаты (03.2025: 35 мл, PI-RADS 2) → ПСА 6.62 (11.2025) → ПСА 7.76 (26.11.2026) → осмотр уролога А. Алишаускаса (16.12.2026: обострения простатита нет, DRT без узлов, выдано направление E027 на повторную МРТ простаты до 14.06.2027).',
    },
    {
      id: 'ep_uti_2024',
      titleRu: 'Острый эпизод ИМП / простатита (октябрь – ноябрь 2024)',
      specialty: 'uro',
      period: '10.2024 – 11.2024',
      summary:
        'Острый дебют с лихорадкой и СРБ 190.98 мг/л, отёк простаты до 75 мл (15.10.2024) → быстрое снижение СРБ до 39.32 (18.10) и 2.4 мг/л (06.11) после терапии по посеву E. coli.',
    },
  ];

  // 5. Курсы медикаментозной терапии (для диаграммы Ганта и карточки визита к врачу)
  const medications = [
    {
      id: 'med_atorva',
      drugRu: 'Аторвастатин',
      drugLt: 'Atorvastatinas',
      dose: '10 мг × 1 раз вечером',
      specialty: 'cardio',
      start: '2025-07-30',
      end: null,
      active: true,
      reason: 'Дислипидемия, коронарный атеросклероз CAD-RADS 2 (цель ЛПНП < 1.8 ммоль/л)',
    },
    {
      id: 'med_tamsu',
      drugRu: 'Тамсулозин (Фокусин)',
      drugLt: 'Tamsulozino hidrochloridas',
      dose: '0.4 мг × 1 раз в сутки',
      specialty: 'uro',
      start: '2024-10-15',
      end: null,
      active: true,
      reason: 'ДГПЖ (N40), нормализация уродинамики',
    },
    {
      id: 'med_metoprolol',
      drugRu: 'Метопролола сукцинат',
      drugLt: 'Metoprololio sukcinatas',
      dose: '23.75 мг по 0.5 таб. (11.88 мг) утром',
      specialty: 'cardio',
      start: '2026-02-27',
      end: null,
      active: true,
      reason: 'Желудочковая экстрасистолия на нагрузке (I49.3), контроль ЧСС и АД',
    },
    {
      id: 'med_trimetazidine',
      drugRu: 'Триметазидин МВ',
      drugLt: 'Trimetazidino dihidrochloridas',
      dose: '35 мг × 2 раза в сутки (утром и вечером)',
      specialty: 'cardio',
      start: '2026-01-30',
      end: null,
      active: true,
      reason: 'Метаболическая кардиопротекция (назначен кардиологом 30.01 и 20.03.2026)',
    },
    {
      id: 'med_aspirin',
      drugRu: 'Ацетилсалициловая кислота (Аспирин)',
      drugLt: 'Aspirinas',
      dose: '100 мг × 1 раз вечером',
      specialty: 'cardio',
      start: '2026-03-20',
      end: null,
      active: true,
      reason: 'Профилактика при коронарном кальцинозе CAC 288 / CAD-RADS 2 (рекомендация кардиолога 20.03.2026)',
    },
    {
      id: 'med_rosuva',
      drugRu: 'Розувастатин',
      drugLt: 'Rozuvastatinas',
      dose: '10 мг × 1 раз в сутки',
      specialty: 'cardio',
      start: '2025-06-06',
      end: '2025-07-30',
      active: false,
      reason: 'Заменён на Аторвастатин 10 мг из-за побочного эффекта со стороны ЖКТ',
    },
    {
      id: 'med_nitro_2025',
      drugRu: 'Нитрофурантоин',
      drugLt: 'Nitrofurantoinas',
      dose: '100 мг × 2 раза в сутки (10 дней)',
      specialty: 'uro',
      start: '2025-04-07',
      end: '2025-04-17',
      active: false,
      reason: 'Санация E. coli > 10⁵ по результатам посева мочи',
    },
    {
      id: 'med_cipro_2025',
      drugRu: 'Ципрофлоксацин',
      drugLt: 'Ciprofloksacinas',
      dose: '500 мг × 2 раза в сутки (5 дней)',
      specialty: 'uro',
      start: '2025-03-12',
      end: '2025-03-17',
      active: false,
      reason: 'Эмпирический курс при лейкоцитурии до результата посева',
    },
    {
      id: 'med_uvamin_2024',
      drugRu: 'Бисептол → Увамин (Нитрофурантоин)',
      drugLt: 'Biseptol 960 mg → Uvamin 100 mg',
      dose: 'Курс антибактериальной терапии',
      specialty: 'uro',
      start: '2024-10-15',
      end: '2024-11-02',
      active: false,
      reason: 'Купирование острого эпизода ИМП / простатита (СРБ 190.98 → 2.4 мг/л)',
    },
  ];

  // 6. План контрольных обследований и чекапов (формирует и блок «Требует внимания»)
  const followUps = [
    {
      id: 'fu_fmr_2027',
      titleRu: 'Консультация врача ФМР и курс физиотерапии (радикулопатия M54.16)',
      titleLt: 'FMR gydytojo konsultacija ir fizioterapija (radikulopatija M54.16)',
      specialty: 'neuro',
      dueDate: '2027-02-12',
      dueLabel: 'Срочный срок направления E027: действует до 12.02.2027!',
      status: 'pending',
      priority: 'high',
      source: 'Направление E027 невролога Ю. Римши (б-ца С. Кудиркос) от 14.12.2026',
    },
    {
      id: 'fu_ifob_2026',
      titleRu: 'Консультация семейного врача / гастроэнтеролога: положительный тест кала iFOB (26.11.2026)',
      titleLt: 'Šeimos gydytojo / gastroenterologo konsultacija dėl teigiamo iFOB tyrimo (2026-11-26)',
      specialty: 'gastro',
      dueDate: '2026-12-28',
      dueLabel: 'В ближайшее время (оценка показаний к колоноскопии на фоне Аспирина 100 мг)',
      status: 'pending',
      priority: 'high',
      source: 'Анализ кала iFOB (Meliva) от 26.11.2026 — Teigiamas (положительный)',
    },
    {
      id: 'fu_mri_lumbar_2027',
      titleRu: 'МРТ поясничного отдела позвоночника + повторный визит к неврологу',
      titleLt: 'Stuburo juosmens srities MRT + pakartotinis neurologo vizitas',
      specialty: 'neuro',
      dueDate: '2027-06-12',
      dueLabel: 'Направление E027 от 14.12.2026 (действует до 12.06.2027; явка к неврологу после МРТ)',
      status: 'pending',
      priority: 'high',
      source: 'Направление E027 невролога Ю. Римши (б-ца С. Кудиркос) от 14.12.2026',
    },
    {
      id: 'fu_mri_prostate_2027',
      titleRu: 'Повторная МРТ предстательной железы (контроль при ПСА 7.76 мкг/л)',
      titleLt: 'Pakartotinė prostatos MRT (kontrolė dėl PSA 7,76 µg/l)',
      specialty: 'uro',
      dueDate: '2027-06-14',
      dueLabel: 'Направление E027 от 16.12.2026 (действует до 14.06.2027)',
      status: 'pending',
      priority: 'high',
      source: 'Направление E027 уролога А. Алишаускаса (б-ца С. Кудиркос) от 16.12.2026',
    },
    {
      id: 'fu_uro_psa_uti_2026',
      titleRu: 'Консультация уролога по ПСА 7.76 мкг/л и ОАМ (выполнено 16.12.2026)',
      titleLt: 'Urologo konsultacija dėl PSA 7,76 µg/l ir BŠT (atlikta 2026-12-16)',
      specialty: 'uro',
      dueDate: '2026-12-16',
      dueLabel: 'Выполнено 16.12.2026 у А. Алишаускаса: обострения простатита нет, выдано направление на МРТ простаты',
      status: 'done',
      priority: 'high',
      source: 'Протокол уролога А. Алишаускаса (б-ца С. Кудиркос) от 16.12.2026',
    },
    {
      id: 'fu_neuro_2026',
      titleRu: 'Первичная консультация врача-невролога по направлению E027 (выполнено 14.12.2026)',
      titleLt: 'Pirminė gyd. neurologo konsultacija pagal E027 siuntimą (atlikta 2026-12-14)',
      specialty: 'neuro',
      dueDate: '2026-12-14',
      dueLabel: 'Выполнено 14.12.2026 у Ю. Римши: подтверждена радикулопатия M54.16, выданы направления на МРТ поясницы и ФМР',
      status: 'done',
      priority: 'high',
      source: 'Протокол невролога Ю. Римши (б-ца С. Кудиркос) от 14.12.2026',
    },
    {
      id: 'fu_psa_2026',
      titleRu: 'Плановый годовой контроль ПСА и ОАМ (выполнено 26.11.2026)',
      titleLt: 'Planinė metinė PSA ir BŠT kontrolė (atlikta 2026-11-26)',
      specialty: 'uro',
      dueDate: '2026-11-26',
      dueLabel: 'Выполнено 26.11.2026 в Meliva: ПСА 7.76 мкг/л, в ОАМ нитриты+ и лейкоциты 70',
      status: 'done',
      priority: 'high',
      source: 'Протокол Meliva от 26.11.2026',
    },
    {
      id: 'fu_vascular_2026',
      titleRu: 'Консультация сосудистого хирурга и УЗДГ вен (выполнено 10.11.2026 — норма)',
      titleLt: 'Kraujagyslių chirurgo konsultacija ir Duplex UG (atlikta 2026-11-10 — be patologijos)',
      specialty: 'cardio',
      dueDate: '2026-11-10',
      dueLabel: 'Выполнено 10.11.2026 в UAB IDEMUS: вены проходимы, кровоток компенсирован',
      status: 'done',
      priority: 'medium',
      source: 'Протокол сосудистого хирурга Т. Мишкиниса (UAB IDEMUS Алитус) от 10.11.2026',
    },
    {
      id: 'fu_ortho_followup',
      titleRu: 'Повторная оценка у ортопеда после МРТ левого ТБС (выполнено 10.11.2026)',
      titleLt: 'Pakartotinė ortopedo konsultacija po kairio klubo MRT (atlikta 2026-11-10)',
      specialty: 'ortho',
      dueDate: '2026-11-10',
      dueLabel: 'Выполнено 10.11.2026 в Друскининкай: выдано направление к неврологу (G57.8)',
      status: 'done',
      priority: 'medium',
      source: 'Протокол ортопеда А. Сипавичюса (Друскининкай) от 10.11.2026',
    },
    {
      id: 'fu_ticovac_dose3',
      titleRu: 'Проверить срок 3-й дозы вакцины TicoVac (клещевой энцефалит)',
      titleLt: 'Patikrinti TicoVac 3-iosios dozės terminą (erkinis encefalitas)',
      specialty: 'prev',
      dueDate: '2026-11-15',
      dueLabel: 'Проверить статус (2-я доза была 17.05.2025; 3-я доза вводится через 5–12 мес.)',
      status: 'pending',
      priority: 'medium',
      source: 'Вакцинация TicoVac (доза 1 — 26.04.2025, доза 2 — 17.05.2025)',
    },
    {
      id: 'fu_ct_lungs_2027',
      titleRu: 'Контрольная низкодозная КТ лёгких (очаги до 5 мм)',
      titleLt: 'Kontrolinė krūtinės ląstos KT po 12 mėn. (židiniai iki 5 mm)',
      specialty: 'cardio',
      dueDate: '2027-03-09',
      dueLabel: 'Март 2027 (через 12 мес. после КТ от 09.03.2026)',
      status: 'scheduled',
      priority: 'high',
      source: 'КТ-коронарография InMedica от 09.03.2026 («Plaučiuose pavieniai smulkūs židiniai - KT kontrolė po 12 mėn.»)',
    },
    {
      id: 'fu_lipids_2027',
      titleRu: 'Контроль липидограммы (ЛПНП, цель < 1.8 ммоль/л) и печёночных проб (АЛТ, АСТ)',
      titleLt: 'Lipidogramos (tikslinis MTL-C < 1,8 mmol/l) ir kepenų fermentų (ALT, AST) kontrolė',
      specialty: 'cardio',
      dueDate: '2027-05-01',
      dueLabel: 'Весна 2027 (или раньше при коррекции дозы статина)',
      status: 'scheduled',
      priority: 'medium',
      source: 'Консультация кардиолога Ю. Юргайтите от 20.03.2026',
    },
    {
      id: 'fu_us_abd_2027',
      titleRu: 'Ежегодное УЗИ органов брюшной полости и почек + УЗИ БЦА',
      titleLt: 'Kasmetinė pilvo organų ir kaklo kraujagyslių echoskopija',
      specialty: 'gastro',
      dueDate: '2027-05-25',
      dueLabel: 'Май 2027 (контроль конкрементов желчного пузыря и бляшек БЦА)',
      status: 'scheduled',
      priority: 'medium',
      source: 'УЗИ брюшной полости от 25.05.2026 и УЗИ БЦА от 05.05.2026',
    },
  ];

  // 7. Шаблоны «Карточка визита к врачу» (RU + LT, проверенные по реальным выпискам)
  const visitTemplates = [
    {
      id: 'visit_neuro',
      specialistRu: 'Невролог / Врач ФМР (реабилитолог)',
      specialistLt: 'Gydytojas neurologas / FMR gydytojas',
      specialty: 'neuro',
      reasonRu: 'Подтверждённая люмбальная радикулопатия слева (M54.16, 14.12.2026) и остеохондроз позвоночника: подготовка к курсу ФМР/физиотерапии (направление E027 до 12.02.2027) и повторному визиту к неврологу после МРТ поясничного отдела (направление E027 до 12.06.2027).',
      reasonLt: 'Patvirtinta juosmens srities radikulopatija kairėje (M54.16, 2026-12-14) ir stuburo osteochondrozė: FMR / fizioterapijos konsultacija (siuntimas iki 2027-02-12) ir pakartotinė neurologo konsultacija po juosmens MRT (siuntimas iki 2027-06-12).',
      keyFactsRu: [
        'Осмотр невролога Ю. Римши (14.12.2026, б-ца С. Кудиркос): болезненные паравертебральные точки поясницы, ограничение движений, положительный симптом Ласега, чувствительность и рефлексы сохранены. Диагноз: M54.16 (лёгкая степень). Выданы направления E027 на ФМР (до 12.02.2027) и МРТ поясницы (до 12.06.2027).',
        'Важно по медикаментам: пациент ежедневно принимает Аспирин 100 мг (CAD-RADS 2, CAC 288) и имел положительный тест кала iFOB от 26.11.2026 — системные НПВС (Диклофенак) требуют особой осторожности / согласования.',
        'МРТ левого тазобедренного сустава (23.10.2026, Affidea) и рентген таза/колена (12.10.2026): без костной и суставной патологии.',
        'Осмотр сосудистого хирурга + УЗДГ вен (10.11.2026, UAB IDEMUS): артериальный и венозный кровоток ног в норме, тромбов нет.',
      ],
      keyFactsLt: [
        '2026-12-14 Neurologas J. Rimša (S. Kudirkos ligoninė): skausmingi paravertebraliniai taškai juosmenyje, riboti judesiai, Lasego simptomas (+), jutimai ir refleksai simetriški. Diagnozė: M54.16 (lengvas sunkumas). Išduoti siuntimai FMR (iki 2027-02-12) ir juosmens MRT (iki 2027-06-12).',
        'Svarbu dėl vaistų: nuolat vartoja Aspiriną 100 mg (CAD-RADS 2, CAC 288), o 2026-11-26 nustatytas teigiamas iFOB testas — sisteminiai NVNU (pvz., Diklofenakas) reikalauja atsargumo.',
        '2026-10-23 Kairio klubo MRT (Affidea Alytus) ir 2026-10-12 rentgenogramos: be struktūrinės patologijos.',
        '2026-11-10 Kraujagyslių chirurgas (UAB IDEMUS): kojų kraujotaka kompensuota, Duplex — venos praeinamos, trombų nėra.',
      ],
      questionsRu: [
        'Какие физиотерапевтические процедуры и упражнения ЛФК наиболее безопасны и эффективны до и после получения результатов МРТ поясничного отдела?',
        'Какая альтернатива системным НПВС (Диклофенаку) предпочтительна при боли в спине/ноге с учётом приёма Аспирина 100 мг и положительного теста iFOB?',
        'Есть ли ограничения по осевым нагрузкам (ходьба, плавание, спортзал) до выполнения МРТ поясницы?',
      ],
      questionsLt: [
        'Kokios fizioterapijos procedūros ir kineziterapijos pratimai yra saugiausi ir efektyviausi prieš ir po juosmens MRT?',
        'Kokia saugi alternatyva sisteminiams NVNU (Diklofenakui) rekomenduojama vartojant Aspiriną 100 mg ir esant teigiamam iFOB testui?',
        'Kokie fizinio krūvio apribojimai taikomi iki juosmens MRT atlikimo?',
      ],
    },
    {
      id: 'visit_vascular',
      specialistRu: 'Сосудистый хирург',
      specialistLt: 'Kraujagyslių chirurgas',
      specialty: 'cardio',
      reasonRu: 'Консультация выполнена 10.11.2026 в UAB «IDEMUS» (Алитус): артериальная и венозная патология нижних конечностей исключена.',
      reasonLt: 'Konsultacija atlikta 2026-11-10 UAB „IDEMUS“ (Alytus): kojų arterinė ir veninė patologija atmesta.',
      keyFactsRu: [
        'Осмотр сосудистого хирурга Т. Мишкиниса (10.11.2026, UAB IDEMUS): кровообращение нижних конечностей компенсировано, пульсы на стопах сохранены. Дуплексное УЗДГ (Duplex): глубокие и поверхностные вены проходимы, тромбов нет.',
        'МРТ левого тазобедренного сустава (23.10.2026, Affidea) и рентген таза/левого колена (12.10.2026): без костной и суставной патологии.',
        'УЗИ брахиоцефальных артерий (05.05.2026): бляшки в каротидных бифуркациях (справа 15 %, слева 20 %).',
        'КТ-коронарография (09.03.2026): CAC Agatston 288, CAD-RADS 2/P2. ЛПНП снижен до 1.95 ммоль/л на Аторвастатине 10 мг.',
      ],
      keyFactsLt: [
        '2026-11-10 Kraujagyslių chirurgas T. Miškinis (UAB IDEMUS): Kojų kraujotaka kompensuota, pulsai pėdose. Duplex - GV ir PV praeinamos, trombų nestebiu. Rekomenduota neurologo konsultacija.',
        '2026-10-23 Kairio klubo MRT (Affidea) ir 2026-10-12 rentgenogramos: be žymesnių MR SI ir kaulinių pakitimų.',
        '2026-05-05 Kaklo kraujagyslių UG: plokštelės miego arterijų bifurkacijose (deš. 15 %, kair. 20 %).',
        '2026-03-09 Širdies VA KT: Agatston 288, CAD-RADS 2/P2. MTL-C 1,95 mmol/l (Atorvastatinas 10 mg).',
      ],
      questionsRu: [
        'Требуется ли плановый УЗДГ-контроль вен нижних конечностей через 1–2 года?',
        'Показан ли профилактический компрессионный трикотаж при длительных переездах или перелётах?',
      ],
      questionsLt: [
        'Ar reikalinga planinė kojų kraujagyslių UG kontrolė po 1–2 metų?',
        'Ar rekomenduojama profilaktinė kompresinė terapija ilgų kelionių metu?',
      ],
    },
    {
      id: 'visit_ortho',
      specialistRu: 'Ортопед-травматолог',
      specialistLt: 'Ortopedas traumatologas',
      specialty: 'ortho',
      reasonRu: 'Повторная консультация выполнена 10.11.2026 (Друскининкай, А. Сипавичюс): по данным МРТ ТБС патология сустава исключена, выдано направление к неврологу (G57.8) и реабилитологу.',
      reasonLt: 'Pakartotinė konsultacija atlikta 2026-11-10 (Druskininkų ligoninė, A. Sipavičius): klubo sąnario patologija atmesta, išduotas siuntimas neurologui (G57.8) ir reabilitologui.',
      keyFactsRu: [
        'Повторный осмотр ортопеда (10.11.2026): оценено МРТ левого ТБС — выпота в суставах и бурсах нет, labrum, сухожилия и мышцы интактны. Рекомендованы консультация невролога, реабилитолога и улучшение мышечного баланса.',
        'МРТ левого ТБС (23.10.2026, Affidea Alytus, 1.5T): Be žymesnių MR SI pakitimų.',
        'Рентген таза и левого колена стоя (12.10.2026, Каунас): суставные щели сохранены, без костной патологии.',
      ],
      keyFactsLt: [
        '2026-11-10 Ortopedo įvertinimas po MRT: sąnariuose ir bursose skysčio nepadaugėję, struktūrinių MR pakitimų nematyti. Nukreiptas neurologo ir reabilitologo konsultacijai, raumenų balanso gerinimui.',
        '2026-10-23 Kairio klubo MRT (Affidea Alytus): Be žymesnių MR SI pakitimų.',
        '2026-10-12 Dubens ir kairio kelio rentgenogramos: sąnarinių tarpų aukščiai nepakitę.',
      ],
      questionsRu: [
        'Какие упражнения для улучшения мышечного баланса тазового пояса и растяжки широкой фасции бедра (fascia lata) включить в ежедневную гимнастику?',
        'Какие процедуры у врача-реабилитолога (ФМР) наиболее эффективны при данном синдроме?',
      ],
      questionsLt: [
        'Kokie kineziterapijos pratimai raumenų balansui ir fascia lata tempimui rekomenduojami kasdieniam atlikimui?',
        'Kokios FMR (reabilitacijos) procedūros būtų efektyviausios?',
      ],
    },
    {
      id: 'visit_cardio',
      specialistRu: 'Кардиолог',
      specialistLt: 'Gydytojas kardiologas',
      specialty: 'cardio',
      reasonRu: 'Плановый контроль коронарного атеросклероза (CAD-RADS 2/P2, CAC 288), дислипидемии и желудочковой экстрасистолии.',
      reasonLt: 'Planinė kardiologo kontrolė dėl vainikinių arterijų aterosklerozės (CAD-RADS 2/P2, CAC 288), dislipidemijos ir skilvelinės ekstrasistolijos.',
      keyFactsRu: [
        'КТ-коронарография (09.03.2026): Agatston 288 (LM 0, LAD 11, LCX 268, RCA 9). Стенозы: LAD S6/7 25–30 % + мышечный мостик S7; LCX S11 25–49 %; RCA S1 < 25 %. CAD-RADS 2/P2. В лёгких узелки до 5 мм (КТ-контроль 03.2027).',
        'Динамика липидов на Аторвастатине 10 мг: ЛПНП 4.06 → 1.95 (27.05.2026) → 1.99 ммоль/л (26.11.2026), ОХС 3.40, ТГ 0.72, ЛПВП 1.08, Не-ЛПВП 2.32; ApoB 0.72 г/л, ApoA1 1.25 г/л (ApoB/ApoA1 = 0.58).',
        'ЭКГ покоя (26.11.2026, InMedica): синусовый ритм, ЧСС 78, PR 128 мс, QRS 90 мс, QTc 434 мс; в машинной авторасшифровке указано «short PR segment; possible inferior MI, probably old» (требует врачебного взгляда).',
        'Безопасность терапии (26.11.2026): АЛТ 29.7 Ед/л, АСТ 23.3 Ед/л, креатинин 65.7 мкмоль/л, СКФ 104.3 мл/мин — норма. Важно: 26.11.2026 получен положительный тест кала на скрытую кровь (iFOB) на фоне приёма Аспирина 100 мг.',
      ],
      keyFactsLt: [
        '2026-03-09 Širdies VA KT: Agatston 288 (LM 0, LAD 11, LCX 268, RCA 9); RIA S6/7 ~25-30 %, S7 raumeninis tiltelis; RCX S11 ~25-49 %; CAD-RADS 2/P2.',
        'Lipidų dinamika (Atorvastatinas 10 mg): MTL-C sumažėjo nuo 4,06 iki 1,95 (2026-05-27) ir 1,99 mmol/l (2026-11-26), CHOL 3,40, TG 0,72, DTL 1,08, Ne-DTL 2,32; ApoB 0,72 g/l, ApoB/ApoA1 = 0,58.',
        '2026-11-26 Ramybės EKG (InMedica): SR, ŠSD 78, PR 128 ms, QTc 434 ms; automatinė pastaba „short PR; possible old inferior MI“ (reikalingas gydytojo įvertinimas).',
        'Kepenų ir inkstų rodikliai (2026-11-26): ALT 29,7 U/l, AST 23,3 U/l, kreatininas 65,7 µmol/l, GFG 104,3 ml/min. Svarbu: 2026-11-26 gautas teigiamas iFOB testas vartojant Aspiriną 100 mg.',
      ],
      questionsRu: [
        'Нужно ли корректировать приём Аспирина 100 мг (или добавить гастропротекцию ИПП) в связи с положительным тестом iFOB от 26.11.2026 до проведения колоноскопии?',
        'Есть ли клиническое значение у машинной пометки на ЭКГ от 26.11.2026 («short PR / possible old inferior MI») с учётом нормальной ЭхоКГ (ФВ 55 %) и ВЭМ?',
        'Достаточно ли текущего уровня ЛПНП 1.99 ммоль/л (−51 % от исходного, ApoB 0.72 г/л) на Аторвастатине 10 мг, и когда повторять ЭхоКГ (аорта 39–40 мм) и Холтер?',
      ],
      questionsLt: [
        'Ar reikalinga koreguoti Aspirino 100 mg vartojimą (ar skirti PSI gastroprotekciją) dėl teigiamo iFOB testo (2026-11-26) iki kolonoskopijos?',
        'Ar turi klinikinę reikšmę 2026-11-26 EKG automatinė pastaba („short PR / possible old inferior MI“), atsižvelgiant į normalią EchoKG (IF 55 %) ir VEM?',
        'Ar pakanka dabartinio MTL-C lygio 1,99 mmol/l (−51 %, ApoB 0,72 g/l) vartojant Atorvastatiną 10 mg, ir kada kartoti EchoKG (aorta 39–40 mm) bei Holter?',
      ],
    },
    {
      id: 'visit_uro',
      specialistRu: 'Уролог',
      specialistLt: 'Gydytojas urologas',
      specialty: 'uro',
      reasonRu: 'Повторный визит с результатами новой МРТ предстательной железы (направление E027 от 16.12.2026 до 14.06.2027) в связи с ростом ПСА до 7.76 мкг/л.',
      reasonLt: 'Pakartotinis vizitas po naujos prostatos MRT (siuntimas E027 nuo 2026-12-16 iki 2027-06-14) dėl PSA padidėjimo iki 7,76 µg/l.',
      keyFactsRu: [
        'Консультация уролога А. Алишаускаса (16.12.2026, б-ца С. Кудиркос): жалоб на мочеиспускание нет, DRT — простата умеренно увеличена, эластичная, без узлов, обострения простатита нет. Продолжать Тамсулозин 0.4 мг ×1/сут; выдано направление на повторную МРТ простаты (до 14.06.2027).',
        'Динамика ПСА: 7.015 (14.02.2025) → 6.62 (12.11.2025) → 7.76 мкг/л (26.11.2026); в ОАМ от 26.11.2026 лейкоциты 70, эритроциты 25, нитриты+.',
        'Предыдущая мпМРТ простаты (19.03.2025): объём ~35 мл, PSAd 0.2; TZ PI-RADS 1 (ДГПЖ), PZ PI-RADS 2 (хр. простатит), очагов PI-RADS > 3 нет.',
        'УЗИ простаты (25.05.2026): объём 47 мл, почки без стаза и конкрементов. Креатинин 65.69 мкмоль/л, СКФ 104.3 (26.11.2026).',
      ],
      keyFactsLt: [
        '2026-12-16 Urologas A. Ališauskas (S. Kudirkos ligoninė): šlapinimosi sutrikimų nėra, DRT prostata elastinga, be mazgų, prostatito paūmėjimo nėra. Tęsti Tamsuloziną 0,4 mg ×1/d. Išduotas siuntimas pakartotinei prostatos MRT (iki 2027-06-14).',
        'PSA dinamika: 7,015 (2025-02-14) → 6,62 (2025-11-12) → 7,76 µg/l (2026-11-26); BŠT (2026-11-26): leukocitai 70, eritrocitai 25, nitritai+.',
        '2025-03-19 Prostatos mpMRT: tūris ~35 ml, PSAd 0,2; TZ PIRADS 1 (GPH), PZ PIRADS 2 (lėt. prostatitas), įtartinų PIRADS>3 židinių nematyti.',
        '2026-05-25 UG: prostata V-47 ml. 2026-11-26 kreatininas 65,69 µmol/l, GFG 104,3.',
      ],
      questionsRu: [
        'Есть ли изменения на новой МРТ простаты по сравнению с мпМРТ от 19.03.2025 (PI-RADS 2, объём 35 мл)?',
        'Нужно ли пересдать ОАМ / посев мочи (с учётом нитритов+ и лейкоцитов 70 от 26.11.2026) и общий + свободный ПСА?',
        'Продолжать ли монотерапию Тамсулозином 0.4 мг в прежнем режиме?',
      ],
      questionsLt: [
        'Ar naujoje prostatos MRT matoma dinamika lyginant su 2025-03-19 mpMRT (PI-RADS 2, tūris 35 ml)?',
        'Ar tikslinga pakartoti BŠT / šlapimo pasėlį (dėl 2026-11-26 nitritų+ ir leukocitų 70) bei bendrą + laisvą PSA?',
        'Ar tęsti monoterapiją Tamsulozinu 0,4 mg ta pačia doze?',
      ],
    },
    {
      id: 'visit_gastro',
      specialistRu: 'Гастроэнтеролог / Семейный врач',
      specialistLt: 'Gydytojas gastroenterologas / Šeimos gydytojas',
      specialty: 'gastro',
      reasonRu: 'Положительный тест кала на скрытую кровь (iFOB, 26.11.2026) на фоне приёма Аспирина 100 мг + наблюдение ЖКБ (K80.2) и печёночных проб.',
      reasonLt: 'Teigiamas slapto kraujo išmatose tyrimas (iFOB, 2026-11-26) vartojant Aspiriną 100 mg + tulžies pūslės akmenligės (K80.2) stebėsena.',
      keyFactsRu: [
        'Скрининг колоректального рака iFOB (26.11.2026, Meliva): ПОЛОЖИТЕЛЬНЫЙ (Teigiamas). Ранее (12.11.2025) iFOB и анти-HCV были отрицательными. С 20.03.2026 пациент ежедневно принимает Аспирин 100 мг.',
        'Общий анализ крови (26.11.2026, Meliva): гемоглобин 149 г/л, эритроциты 5.08, MCV 86.5 fl, тромбоциты 268 — признаков анемии нет.',
        'УЗИ брюшной полости (25.05.2026, Алитус): желчный пузырь 90×44 мм со сладжем, несколько конкрементов 3–5 мм и один 10 мм (в Гродно 06.05.2026 — до 15 мм), стенки тонкие, холедох 8 мм. Печень и поджелудочная железа без патологии.',
        'Биохимия печени (26.11.2026, Meliva): АЛТ 29.7 Ед/л, АСТ 23.3 Ед/л (в мае 2026 также в норме ГГТП 14.7, ЩФ 50.6, билирубин 9.11, липаза 36.7) — все показатели в пределах нормы.',
      ],
      keyFactsLt: [
        '2026-11-26 iFOB (slaptas kraujas išmatose, Meliva): TEIGIAMAS (2025-11-12 buvo neigiamas). Nuo 2026-03-20 kasdien vartoja Aspiriną 100 mg.',
        '2026-11-26 BKT (Meliva): HGB 149 g/l, RBC 5,08, MCV 86,5 fl, PLT 268 — anemijos požymių nėra.',
        '2026-05-25 Pilvo UG: tulžies pūslė 90x44 mm su „sludge“, keli 3-5 mm ir vienas 10 mm konkrementai, sienelės plonos, bendras tulžies latakas 8 mm.',
        '2026-11-26 Kepenų fermentai: ALT 29,7 U/l, AST 23,3 U/l (2026-05 GGT 14,7, ALP 50,6, bilirubinas 9,11, lipazė 36,7 — visi normos ribose).',
      ],
      questionsRu: [
        'Показано ли направление на диагностическую колоноскопию по программе скрининга в связи с положительным результатом iFOB от 26.11.2026?',
        'Нужно ли временно отменять Аспирин 100 мг при подготовке к колоноскопии и нужна ли гастропротекция (ИПП)?',
        'Какова тактика наблюдения желчнокаменной болезни (конкременты 10–15 мм, сладж) при нормальных печёночных пробах?',
      ],
      questionsLt: [
        'Ar reikalingas siuntimas diagnostinei kolonoskopijai dėl teigiamo iFOB rezultato (2026-11-26)?',
        'Ar reikia laikinai nutraukti Aspiriną 100 mg ruošiantis kolonoskopijai ir ar reikalinga gastroprotekcija?',
        'Kokia taktika rekomenduojama dėl tulžies pūslės akmenligės (10–15 mm konkrementai, „sludge“) esant normaliems kepenų fermentams?',
      ],
    },
  ];

  // 8. Расчёт сводных KPI и автоматических алертов «Требует внимания» (строго по правилам!)
  const latestByAnalyte = {};
  const seriesByAnalyte = {};
  for (const r of labResults) {
    (seriesByAnalyte[r.analyte] ??= []).push(r);
  }
  for (const [code, list] of Object.entries(seriesByAnalyte)) {
    list.sort((a, b) => a.date.localeCompare(b.date));
    const curr = list[list.length - 1];
    const prev = list.length >= 2 ? list[list.length - 2] : null;
    const first = list[0];
    latestByAnalyte[code] = {
      ...curr,
      trendFromPrev: evaluateTrend(prev?.value, curr.value),
      trendFromBaseline: evaluateTrend(first?.value, curr.value),
      baselineValue: first?.value ?? null,
      baselineDate: first?.date ?? null,
      history: list.map((x) => ({ date: x.date, value: x.value, lab: x.lab, status: x.status })),
    };
  }

  // Автоматическая сборка блока «Требует внимания»
  const attentionItems = [];
  const ldl = latestByAnalyte.LDL;
  if (ldl && ldl.status === 'above_target') {
    const dropPct =
      ldl.baselineValue && ldl.baselineValue > 0
        ? Math.round(((ldl.baselineValue - ldl.value) / ldl.baselineValue) * 100)
        : 51;
    attentionItems.push({
      id: 'att_ldl',
      kind: 'lab_target',
      specialty: 'cardio',
      severity: 'warn',
      titleRu: `ЛПНП ${ldl.value} ммоль/л — выше целевого уровня (< ${ldl.targetHigh} ммоль/л)`,
      detailRu: `Стабильный ответ на Аторвастатин 10 мг (снижение с ${ldl.baselineValue} до ${ldl.value} ммоль/л, −${dropPct} %, ApoB 0.72 г/л в норме), но целевой порог < ${ldl.targetHigh} ммоль/л формально ещё не достигнут.`,
      date: ldl.date,
    });
  }
  const psa = latestByAnalyte.PSA;
  if (psa && psa.status === 'high') {
    const prevPsa = psa.history.length >= 2 ? psa.history[psa.history.length - 2] : null;
    const psaTrendText = prevPsa
      ? `Динамика: ${prevPsa.value} → ${psa.value} мкг/л.`
      : `Значение: ${psa.value} мкг/л.`;
    attentionItems.push({
      id: 'att_psa',
      kind: 'lab_high',
      specialty: 'uro',
      severity: 'warn',
      titleRu: `ПСА общий ${psa.value} мкг/л (норма ≤ ${psa.refHigh} мкг/л) — назначена повторная МРТ простаты`,
      detailRu: `${psaTrendText} Осмотрен урологом 16.12.2026 (обострения простатита нет, DRT без узлов, продолжать Тамсулозин 0.4 мг) — выдано направление E027 на повторную МРТ простаты (действительно до 14.06.2027).`,
      date: psa.date,
    });
  }
  for (const fu of followUps.filter((f) => f.status === 'pending')) {
    attentionItems.push({
      id: `att_${fu.id}`,
      kind: 'followup',
      specialty: fu.specialty,
      severity: fu.priority === 'high' ? 'warn' : 'info',
      titleRu: fu.titleRu,
      detailRu: `${fu.dueLabel}. Источник: ${fu.source}.`,
      date: fu.dueDate,
    });
  }

  return {
    schemaVersion: '2.0',
    generatedAt: new Date().toISOString(),
    patient: {
      birthDate,
      gender: 'male',
      anthropometry: {
        heightCm: 176,
        weightKg: 80,
        bmi: 25.83,
        score2Percent: 11,
        cacAgatston: 288,
        cadRads: '2/P2',
        lvefPercent: 55,
        ascendingAortaMm: 40,
        piRads: 2,
        prostateVolumeMl: 47,
      },
    },
    diagnoses,
    attentionItems,
    latestByAnalyte,
    labResults,
    clinicalEvents,
    episodes,
    medications,
    followUps,
    visitTemplates,
    documents,
    pipelineReport: {
      totalDocuments: documents.length,
      standardNamedCount: documents.filter((d) => d.isStandardName).length,
      pendingRenames,
      dateDiscrepancies,
    },
  };
}

/**
 * Записывает health_db.json с предварительным созданием резервной копии в папке backups/.
 */
export async function saveHealthDatabase(rootDir = WORKSPACE_ROOT) {
  const db = await buildHealthDatabase(rootDir);
  const dbPath = join(rootDir, 'health_db.json');
  const backupsDir = join(rootDir, 'backups');

  if (existsSync(dbPath)) {
    mkdirSync(backupsDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    copyFileSync(dbPath, join(backupsDir, `health_db_${stamp}.json`));
  }

  writeFileSync(dbPath, JSON.stringify(db, null, 2), 'utf8');
  return db;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const db = await saveHealthDatabase();
  console.log(
    `✅ База health_db.json собрана: документов=${db.documents.length}, анализов=${db.labResults.length}, событий=${db.clinicalEvents.length}, требуют переименования=${db.pipelineReport.pendingRenames.length}`,
  );
}
