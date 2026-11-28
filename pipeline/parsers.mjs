// Расчёт статусов показателей относительно норм/целей и парсеры лабораторных бланков.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const refConfig = JSON.parse(
  readFileSync(resolve(__dirname, '..', 'src', 'config', 'reference_ranges.json'), 'utf8'),
);

export const ANALYTES = refConfig.analytes;

/**
 * Вычисляет статус значения показателя относительно референсного диапазона и целевого уровня.
 * Важно: если задан целевой уровень (например, ЛПНП < 1.8 ммоль/л), а значение 1.95 —
 * статус будет 'above_target' (жёлтый «выше цели»), а НЕ зелёный.
 *
 * @param {string} analyteCode код показателя (LDL, PSA, CRP...)
 * @param {number} value числовое значение
 * @returns {'normal' | 'above_target' | 'high' | 'low'}
 */
export function evaluateLabStatus(analyteCode, value) {
  const spec = ANALYTES[analyteCode];
  if (!spec || typeof value !== 'number' || !Number.isFinite(value)) return 'normal';

  if (typeof spec.refLow === 'number' && value < spec.refLow) {
    return 'low';
  }
  if (typeof spec.refHigh === 'number' && value > spec.refHigh) {
    return 'high';
  }
  if (typeof spec.targetHigh === 'number' && value > spec.targetHigh) {
    return 'above_target';
  }
  return 'normal';
}

/**
 * Вычисляет тренд между предыдущим и текущим значением.
 * @param {number | null | undefined} previous
 * @param {number} current
 * @returns {{direction: 'up' | 'down' | 'stable' | 'none', delta: number | null, percent: number | null}}
 */
export function evaluateTrend(previous, current) {
  if (typeof previous !== 'number' || !Number.isFinite(previous)) {
    return { direction: 'none', delta: null, percent: null };
  }
  const delta = Number((current - previous).toFixed(3));
  const percent = previous !== 0 ? Number((((current - previous) / previous) * 100).toFixed(1)) : null;
  if (Math.abs(percent ?? 0) < 1.5) {
    return { direction: 'stable', delta, percent };
  }
  return {
    direction: delta > 0 ? 'up' : 'down',
    delta,
    percent,
  };
}

function toNum(str) {
  if (!str) return null;
  const n = Number(String(str).replace(',', '.').trim());
  return Number.isFinite(n) ? n : null;
}

/**
 * Извлекает дату забора / заказа анализа из текста PDF-бланка.
 * @param {string} text
 * @returns {string | null}
 */
export function extractLabDateFromText(text) {
  if (!text) return null;
  const patterns = [
    /Ėminys paimtas:\s*(\d{4}-\d{2}-\d{2})/i,
    /Užsakymo data:\s*(\d{4}-\d{2}-\d{2})/i,
    /Nr\.\s*\d+,\s*data:\s*(\d{4}-\d{2}-\d{2})/i,
    /(\d{2})\.(\d{2})\.(\d{4})\s+\d{1,2}:\d{2}\s*Дата заказа/i,
    /Tyrimo data(?:\s+ir\s+laikas)?:\s*(\d{4}-\d{2}-\d{2})/i,
  ];
  for (const re of patterns) {
    const m = text.match(re);
    if (m) {
      return m[3] ? `${m[3]}-${m[2]}-${m[1]}` : m[1];
    }
  }
  return null;
}

/**
 * Определяет название лаборатории по тексту бланка.
 * @param {string} text
 * @param {string} [fallbackClinic]
 * @returns {string}
 */
export function detectLabNameFromText(text, fallbackClinic = 'Лаборатория') {
  if (!text) return fallbackClinic;
  if (/Meliva laboratorija|meliva\.lt/i.test(text)) return 'Meliva';
  if (/Международная лаборатория Хеликс|HELIX/i.test(text)) return 'Helix Гродно';
  if (/ANTĖJA|kraujotyrimai\.lt/i.test(text)) return 'Antėja';
  if (/Kardiolita/i.test(text)) return 'Kardiolita (InMedica)';
  if (/InMedica/i.test(text)) return 'InMedica';
  if (/Alytaus poliklinika/i.test(text)) return 'Alytaus poliklinika';
  if (/S\.\s*Kudirkos ligoninė/i.test(text)) return 'S. Kudirkos ligoninė';
  return fallbackClinic;
}

/**
 * Извлекает лабораторные показатели из текста выписок e.sveikata, Meliva, InMedica/Kardiolita, Antėja, Helix.
 * @param {string} text текст документа
 * @returns {Array<{analyte: string, value: number, date?: string}>}
 */
export function parseLabValuesFromText(text) {
  if (!text) return [];
  const results = [];
  const seen = new Set();
  const add = (analyte, rawVal, date) => {
    const value = toNum(rawVal);
    if (value !== null) {
      const key = `${analyte}|${date ?? ''}`;
      if (seen.has(key)) return;
      seen.add(key);
      results.push({ analyte, value, ...(date ? { date } : {}) });
    }
  };

  // 1. Формат e.sveikata E025: "Data: 2024-11-06. Tyrimas: ... Rezultatai: CODE (...) 4,06 (norma ...)"
  const esveikataRe =
    /Data:\s*(\d{4}-\d{2}-\d{2})\.\s*Tyrimas:\s*([^.]+)\.\s*Rezultatai:\s*([^\n]+)/gi;
  for (const m of text.matchAll(esveikataRe)) {
    const [, date, tyrimas, rez] = m;
    if (/Bendras cholesterolis/i.test(tyrimas)) {
      add('CHOL', rez.match(/CHOL\s*\([^)]+\)\s*(\d+[.,]\d+|\d+)/i)?.[1], date);
    } else if (/MTL cholesterolis/i.test(tyrimas)) {
      add('LDL', rez.match(/MTL CH\s*\([^)]+\)\s*(\d+[.,]\d+|\d+)/i)?.[1], date);
    } else if (/DTL cholesterolis/i.test(tyrimas) && !/Ne DTL/i.test(tyrimas)) {
      add('HDL', rez.match(/DTL CH\s*\([^)]+\)\s*(\d+[.,]\d+|\d+)/i)?.[1], date);
    } else if (/Ne DTL cholesterolis/i.test(tyrimas)) {
      add('NON_HDL', rez.match(/Ne DTL\s*\([^)]+\)\s*(\d+[.,]\d+|\d+)/i)?.[1], date);
    } else if (/Trigliceridai/i.test(tyrimas)) {
      add('TG', rez.match(/TG\s*\([^)]+\)\s*(\d+[.,]\d+|\d+)/i)?.[1], date);
    } else if (/C reaktyvinis baltymas/i.test(tyrimas)) {
      add('CRP', rez.match(/CRB\s*\([^)]+\)\s*(\d+[.,]\d+|\d+)/i)?.[1], date);
    } else if (/Prostatos specifinis antigenas/i.test(tyrimas)) {
      add('PSA', rez.match(/PSA\s*\([^)]+\)\s*(\d+[.,]\d+|\d+)/i)?.[1], date);
    } else if (/Kreatininas/i.test(tyrimas)) {
      add('CREA', rez.match(/CREA\s*\([^)]+\)\s*(\d+[.,]\d+|\d+)/i)?.[1], date);
      add('EGFR', rez.match(/formulę\)\s*\.\)\s*(\d+[.,]\d+|\d+)/i)?.[1], date);
    }
  }

  // 2. Формат Хеликс (Гродно)
  if (/Международная лаборатория Хеликс|HELIX/i.test(text)) {
    add('LIPASE', text.match(/Липаза\s+(\d+[.,]\d+|\d+)/i)?.[1]);
    add('CHOL', text.match(/Холестерин\s+(\d+[.,]\d+|\d+)/i)?.[1]);
    add('HDL', text.match(/ЛПВП-холестерин\s*\(HDL\)\s*(\d+[.,]\d+|\d+)/i)?.[1]);
    add('LDL', text.match(/ЛПНП-холестерин\s*\(LDL\)\s*(\d+[.,]\d+|\d+)/i)?.[1]);
    add('TG', text.match(/Триглицериды\s+(\d+[.,]\d+|\d+)/i)?.[1]);
    add('APOA1', text.match(/Аполипопротеин\s+А1\s+(\d+[.,]\d+|\d+)/i)?.[1]);
    add('APOB', text.match(/Аполипопротеин\s+В\s+(\d+[.,]\d+|\d+)/i)?.[1]);
  }

  // 3. Формат Meliva / InMedica Kardiolita (поддержка μ и µ, расширенный набор показателей)
  if (/LABORATORINIŲ TYRIMŲ PROTOKOLAS|IŠANKSTINIAI\s*\(PRELIMINARŪS\)\s*LABORATORINIŲ TYRIMŲ/i.test(text)) {
    const refRange = '(?:\\d+[.,]?\\d*\\s*-\\s*\\d+[.,]?\\d*|[<>]=?\\s*\\d+[.,]?\\d*)';

    // ОАК (BKT, BKV): порядок "Название Значение Референс Ед."
    add('WBC', text.match(/Leukocitai\s+(\d+[.,]\d+|\d+)\s+\d+[.,]?\d*\s*-\s*\d+[.,]?\d*\s*x10\^9\/l/i)?.[1]);
    add('HGB', text.match(/Hemoglobinas\s+(\d+[.,]\d+|\d+)\s+\d+[.,]?\d*\s*-\s*\d+[.,]?\d*\s*g\/l/i)?.[1]);
    add('PLT', text.match(/Trombocitai\s*\(PLT\)\s+(\d+[.,]\d+|\d+)\s+\d+[.,]?\d*\s*-\s*\d+[.,]?\d*\s*x10\^9\/l/i)?.[1]);

    // Биохимия / гормоны / липиды / ПСА: порядок "Ед. Референс Значение Название"
    add('GLU', text.match(new RegExp(`mmol\\/l\\s+${refRange}\\s+(\\d+[.,]\\d+|\\d+)\\s+Gliukozė`, 'i'))?.[1]);
    add('K', text.match(new RegExp(`mmol\\/l\\s+${refRange}\\s+(\\d+[.,]\\d+|\\d+)\\s+Kalis`, 'i'))?.[1]);
    add('NA', text.match(new RegExp(`mmol\\/l\\s+${refRange}\\s+(\\d+[.,]\\d+|\\d+)\\s+Natris`, 'i'))?.[1]);
    add('MG', text.match(new RegExp(`mmol\\/l\\s+${refRange}\\s+(\\d+[.,]\\d+|\\d+)\\s+Magnis`, 'i'))?.[1]);
    add('CREA', text.match(new RegExp(`[μµu]mol\\/l\\s+${refRange}\\s+(\\d+[.,]\\d+|\\d+)\\s+Kreatininas`, 'i'))?.[1]);
    add('EGFR', text.match(/ml\/min\/1,\s*73m\^2\s*>=\s*\d+\s+(\d+[.,]\d+|\d+)\s+Glomerulų filtracijos greitis/i)?.[1]);
    add('URIC_ACID', text.match(new RegExp(`[μµu]mol\\/l\\s+${refRange}\\s+(\\d+[.,]\\d+|\\d+)\\s+Šlapimo rūgštis`, 'i'))?.[1]);
    add('ALT', text.match(new RegExp(`U\\/l\\s+${refRange}\\s+(\\d+[.,]\\d+|\\d+)\\s+Alanino aminotransferazė`, 'i'))?.[1]);
    add('AST', text.match(new RegExp(`U\\/l\\s+${refRange}\\s+(\\d+[.,]\\d+|\\d+)\\s+Aspartato aminotransferazė`, 'i'))?.[1]);
    add('GGT', text.match(new RegExp(`U\\/l\\s+${refRange}\\s+(\\d+[.,]\\d+|\\d+)\\s+Gama[- ]?glutamiltransferazė`, 'i'))?.[1]);
    add('ALP', text.match(new RegExp(`U\\/l\\s+${refRange}\\s+(\\d+[.,]\\d+|\\d+)\\s+Šarminė fosfatazė`, 'i'))?.[1]);
    add('BILIRUBIN', text.match(new RegExp(`[μµu]mol\\/l\\s+${refRange}\\s+(\\d+[.,]\\d+|\\d+)\\s+Bilirubinas`, 'i'))?.[1]);
    add('CRP', text.match(new RegExp(`mg\\/l\\s+${refRange}\\s+(\\d+[.,]\\d+|\\d+)\\s+C reaktyv`, 'i'))?.[1]);
    add('PSA', text.match(new RegExp(`[μµu]g\\/l\\s+${refRange}\\s+(\\d+[.,]\\d+|\\d+)\\s+Prostatos specifinis antigenas`, 'i'))?.[1]);
    add('CHOL', text.match(new RegExp(`mmol\\/l\\s+${refRange}\\s+(\\d+[.,]\\d+|\\d+)\\s+Cholesterolis`, 'i'))?.[1]);
    add('TG', text.match(new RegExp(`mmol\\/l\\s+${refRange}\\s+(\\d+[.,]\\d+|\\d+)\\s+Triacilgliceroliai`, 'i'))?.[1]);
    add('HDL', text.match(new RegExp(`mmol\\/l\\s+${refRange}\\s+(\\d+[.,]\\d+|\\d+)\\s+Didelio tankio`, 'i'))?.[1]);
    add('LDL', text.match(new RegExp(`mmol\\/l\\s+${refRange}\\s+(\\d+[.,]\\d+|\\d+)\\s+Mažo tankio`, 'i'))?.[1]);
    add('NON_HDL', text.match(new RegExp(`mmol\\/l\\s+${refRange}\\s+(\\d+[.,]\\d+|\\d+)\\s+Nedidelio tankio`, 'i'))?.[1]);
    add('TSH', text.match(new RegExp(`mIU\\/l\\s+${refRange}\\s+(\\d+[.,]\\d+|\\d+)\\s+Tirotropinas`, 'i'))?.[1]);
    add('HBA1C', text.match(new RegExp(`%\\s+${refRange}\\s+(\\d+[.,]\\d+|\\d+)\\s+Glikozilintas hemoglobinas`, 'i'))?.[1]);
    add('VITD', text.match(new RegExp(`(?:[μµu]g\\/l|ng\\/ml|nmol\\/l)\\s+${refRange}\\s+(\\d+[.,]\\d+|\\d+)\\s+(?:25-OH\\s*)?Vitaminas D`, 'i'))?.[1]);

    // ОАМ (BŠT): лейкоциты мочи (только числовое значение; "Nerasta" пропускается)
    add('URINE_LEU', text.match(/Leukocitai\s+(\d+[.,]\d+|\d+)\s+(?:Nerasta|\d+[.,]?\d*\s*-\s*\d+[.,]?\d*)\s*leu\/[μµu]l/i)?.[1]);
  }

  return results;
}
