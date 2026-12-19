import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { anonymizeText, verifyNumberInText } from './anonymize.mjs';
import { WORKSPACE_ROOT, buildHealthDatabase } from './build-db.mjs';
import { classifyDocumentByText, parseDocumentFilename } from './classify.mjs';
import { evaluateLabStatus, evaluateTrend, parseLabValuesFromText } from './parsers.mjs';

describe('Stage 2: классификация и переименование документов', () => {
  it('распознаёт текст МРТ ТБС Affidea (бывший "2026, 55083536.pdf") и предлагает правильное имя', () => {
    const sampleText = [
      'UAB „Affidea Lietuva“ Vilties g. 3, Alytus',
      'PATVIRTINTA Forma Nr. 049/a Radiologinio tyrimo vertinimas',
      'Tyrimo data: 2026-10-23 Dokumento Nr.: 5473671',
      'Tyrimo pavadinimas: Klubo (Kairio) magnetinio rezonanso tomografija',
      'Išvada: Be žymesnių MR SI pakitimų.',
    ].join('\n');

    const res = classifyDocumentByText(sampleText, '2026, 55083536.pdf');
    expect(res.date).toBe('2026-10-23');
    expect(res.specialty).toBe('ortho');
    expect(res.proposedFolder).toBe('04_Ортопедия_и_Травматология');
    expect(res.proposedName).toBe(
      '2026-10-23_МРТ_Левый_тазобедренный_сустав_Описание_Affidea_Алитус.pdf',
    );
    expect(res.confidence).toBe('high');
  });

  it('различает консультацию сосудистого хирурга UAB IDEMUS (E025) и направление к неврологу (E027)', () => {
    const vascularE025 = [
      'Uždaroji akcinė bendrovė "IDEMUS", 125236919, Alytaus m. sav., Alytaus m., Naujoji g. 48',
      'AMBULATORINIO APSILANKYMO APRAŠYMAS 2026-11-10 10:32',
      'Atvyko pagal siuntimą Darbo vieta: UAB InMedica',
      '3.1. Nusiskundimai: Mėšlungis naktimis.',
      '3.2. Anamnezė: Tulžies pūslės akmenligė.',
      '3.3. Objektyvi būklė: Kojų kraujotaka kompensuota, pulsai pėdose. Duplex- GV ir PV praeinamos, trombų nestebiu.',
      'Dokumentą pateikė: Gydytojas kraujagyslių chirurgas Tomas Miškinis',
    ].join('\n');

    const vRes = classifyDocumentByText(vascularE025, 'Ambulatorinio apsilankymo aprašymas. E025 (30).pdf');
    expect(vRes.date).toBe('2026-11-10');
    expect(vRes.specialty).toBe('cardio');
    expect(vRes.proposedFolder).toBe('01_Кардиология_и_Сосуды');
    expect(vRes.proposedName).toBe('2026-11-10_Сосудистый_хирург_Консультация_УЗДГ_вен_IDEMUS_Алитус.pdf');

    const neuroReferralE027 = [
      'Viešoji įstaiga Druskininkų ligoninė',
      'SIUNTIMAS KONSULTACIJAI, TYRIMAMS, GYDYMUI 2026-11-10 09:21',
      'Siuntimo konsultuoti, tirti ir gydyti skyrimas, Gydytojas neurologas , planinė',
      '3.3. Diagnozė: G57.8 Kitos kojų mononeuropatijos , būsena Aktyvi , tikrumas Įtariama',
      'Dokumentą pateikė: Gydytojas ortopedas traumatologas Arnoldas Sipavičius',
    ].join('\n');

    const nRes = classifyDocumentByText(neuroReferralE027, 'Siuntimas konsultacijai, tyrimams, gydymui. E027.pdf');
    expect(nRes.date).toBe('2026-11-10');
    expect(nRes.specialty).toBe('neuro');
    expect(nRes.proposedFolder).toBe('07_Неврология');
    expect(nRes.proposedName).toBe('2026-11-10_Направление_Невролог_G57.8_Друскининкай.pdf');

    const neuroReplyE027Ats = [
      'Viešoji įstaiga Alytaus apskrities S. Kudirkos ligoninė',
      'E027-ATS. ATSAKYMAS Į SIUNTIMĄ Atvykimo duomenys: 2026-12-14 07:47',
      '4.5. Diagnozės: M54.16 Radikulopatija, juosmens sritis',
      'Dokumentą pateikė: Gydytojas neurologas Julius Rimša',
    ].join('\n');
    const atsRes = classifyDocumentByText(neuroReplyE027Ats, 'E027-ats.pdf');
    expect(atsRes.specialty).toBe('neuro');
    expect(atsRes.proposedFolder).toBe('07_Неврология');
    expect(atsRes.proposedName).toBe('2026-12-14_Ответ_на_направление_Невролог_Радикулопатия_E027-ats_Алитус.pdf');

    const chestXray = [
      'UAB „Affidea Lietuva“ Vilties g. 3, Alytus',
      'Tyrimo data: 2026-12-03',
      'Tyrimo pavadinimas: Krūtinės ląstos organų dviejų krypčių rentgenograma',
      'Išvada: Plaučiuose židininių, infiltracinių pakitimų nematyti.',
    ].join('\n');
    const cxrRes = classifyDocumentByText(chestXray, 'cxr.pdf');
    expect(cxrRes.specialty).toBe('prev');
    expect(cxrRes.proposedFolder).toBe('06_Профилактика_Реабилитация_Разное');
    expect(cxrRes.proposedName).toBe('2026-12-03_Рентген_ОГК_Две_проекции_Без_патологии_Affidea_Алитус.pdf');
  });

  it('извлекает метаданные и маркеры из стандартных имён файлов', () => {
    const ccta = parseDocumentFilename(
      '01_Кардиология_и_Сосуды',
      '2026-03-09_КТ_Коронарография_CAC-288_CAD-RADS-2_InMedica.pdf',
    );
    expect(ccta.isStandardName).toBe(true);
    expect(ccta.date).toBe('2026-03-09');
    expect(ccta.docType).toBe('КТ');
    expect(ccta.clinic).toBe('InMedica');
    expect(ccta.markers).toEqual(['CAC 288', 'CAD-RADS 2']);
  });

  it('обезличивает текст перед отправкой в облачный ИИ', () => {
    const fakeCode = '367' + '0625' + '9999';
    const fakePhone = '+370' + '600' + '11223';
    const raw = `Pacientas: TESTAS PACIENTAS, LR asmens kodas ${fakeCode}, tel. ${fakePhone}, test@example.com`;
    const clean = anonymizeText(raw, ['TESTAS PACIENTAS']);
    expect(clean).not.toContain('TESTAS PACIENTAS');
    expect(clean).not.toContain(fakeCode);
    expect(clean).not.toContain(fakePhone);
    expect(clean).not.toContain('test@example.com');
  });

  it('проверяет наличие числа в исходном тексте (защита от галлюцинаций ИИ)', () => {
    const text = 'Rezultatai: MTL CH 4,06 mmol/l, CRB 2,4 mg/l';
    expect(verifyNumberInText(4.06, text)).toBe(true);
    expect(verifyNumberInText(2.4, text)).toBe(true);
    expect(verifyNumberInText(0.6, text)).toBe(false);
  });
});

describe('Stage 3: парсеры, статусы показателей и сверка с JSON', () => {
  it('корректно оценивает статус ЛПНП 1.95 ммоль/л как above_target (при цели < 1.8)', () => {
    expect(evaluateLabStatus('LDL', 1.95)).toBe('above_target');
    expect(evaluateLabStatus('LDL', 1.75)).toBe('normal');
    expect(evaluateLabStatus('LDL', 4.06)).toBe('high');
    expect(evaluateLabStatus('PSA', 6.62)).toBe('high');
    expect(evaluateLabStatus('ALT', 25.53)).toBe('normal');
  });

  it('корректно считает тренд', () => {
    const t = evaluateTrend(4.06, 1.95);
    expect(t.direction).toBe('down');
    expect(t.percent).toBeCloseTo(-52.0, 1);
  });

  it('парсит бланки e.sveikata и Helix', () => {
    const esv =
      'Data: 2024-11-06. Tyrimas: C reaktyvinis baltymas. Rezultatai: CRB (C reaktyvinis baltymas) 2,4 (norma iki 5) mg/l.';
    expect(parseLabValuesFromText(esv)).toEqual([{ analyte: 'CRP', value: 2.4, date: '2024-11-06' }]);

    const helix = 'ООО «Международная лаборатория Хеликс»\nЛипаза 36.72\nХолестерин 3.48\nАполипопротеин А1 1.25\nАполипопротеин В 0.72';
    const parsedHelix = parseLabValuesFromText(helix);
    expect(parsedHelix).toContainEqual({ analyte: 'LIPASE', value: 36.72 });
    expect(parsedHelix).toContainEqual({ analyte: 'APOB', value: 0.72 });

    const meliva = [
      'LABORATORINIŲ TYRIMŲ PROTOKOLAS Užsakymo data: 2026-11-26 07:43',
      'Leukocitai 6,69 3,95 - 11,21 x10^9/l Hemoglobinas 149 130 - 172 g/l Trombocitai (PLT) 268,00 118,2 - 364,5 x10^9/l',
      'mmol/l 4,1 - 5,6 5,26 Gliukozė',
      'mmol/l 3,5 - 5,1 4,45 Kalis mmol/l 136 - 145 141,39 Natris',
      'μmol/l 64 - 104 65,69 Kreatininas (CREA)',
      'ml/min/1, 73m^2 >= 90 104,30 Glomerulų filtracijos greitis (/1,73 m^2)',
      'U/l 0 - 55 29,72 Alanino aminotransferazė (su P-5-P)',
      'U/l 5 - 34 23,29 Aspartato aminotransferazė (su P-5-P)',
      'μg/l <= 4 7,76 Prostatos specifinis antigenas',
      'mmol/l 0 - 5,18 3,40 Cholesterolis mmol/l 0 - 1,7 0,72 Triacilgliceroliai',
      'mmol/l >= 1,55 1,08 Didelio tankio lipoproteinų (DTL) cholesterolis',
      'mmol/l < 2,6 1,99 Mažo tankio lipoproteinų (MTL) cholesterolis',
      'mmol/l < 3,4 2,32 Nedidelio tankio lipoproteinų cholesterolis',
      'mIU/l 0,35 - 4,94 2,24 Tirotropinas',
      'Leukocitai 70,00 Nerasta leu/μl',
    ].join('\n');
    const parsedMeliva = parseLabValuesFromText(meliva);
    expect(parsedMeliva).toContainEqual({ analyte: 'LDL', value: 1.99 });
    expect(parsedMeliva).toContainEqual({ analyte: 'PSA', value: 7.76 });
    expect(parsedMeliva).toContainEqual({ analyte: 'EGFR', value: 104.3 });
    expect(parsedMeliva).toContainEqual({ analyte: 'NON_HDL', value: 2.32 });
    expect(parsedMeliva).toContainEqual({ analyte: 'URINE_LEU', value: 70 });
    expect(parsedMeliva).toContainEqual({ analyte: 'HGB', value: 149 });
  });

  it('индексирует все документы, автопарсит новые анализы и совпадает с medical_database_2024_2026.json', async () => {
    const legacyPath = join(WORKSPACE_ROOT, 'medical_database_2024_2026.json');
    if (!existsSync(legacyPath)) {
      // Исходные конфиденциальные документы и база хранятся только локально на ПК и не попадают в GitHub CI
      return;
    }
    const db = await buildHealthDatabase();
    expect(db.documents.length).toBeGreaterThanOrEqual(51);
    expect(db.pipelineReport.standardNamedCount).toBeGreaterThanOrEqual(51);

    // Проверяем расчёт ApoB/ApoA1 = 0.58 (а не ошибочные 0.49)
    expect(db.latestByAnalyte.APOB_APOA1.value).toBe(0.58);

    // Проверяем, что последний ЛПНП остаётся above_target (< 1.8) и автоматически подхватывает свежий анализ 2026-11-26
    expect(db.latestByAnalyte.LDL.status).toBe('above_target');
    if (existsSync(join(WORKSPACE_ROOT, '05_Лабораторные_анализы', '2026-11-26_Комплексный_анализ_ОАК_Биохимия_Липиды_ПСА-7.76_ТТГ_Моча_Meliva.pdf'))) {
      expect(db.latestByAnalyte.LDL.date).toBe('2026-11-26');
      expect(db.latestByAnalyte.LDL.value).toBe(1.99);
      expect(db.latestByAnalyte.PSA.date).toBe('2026-11-26');
      expect(db.latestByAnalyte.PSA.value).toBe(7.76);
    }

    // Сверяем все точки липидограммы с исходным medical_database_2024_2026.json
    const legacy = JSON.parse(
      readFileSync(join(WORKSPACE_ROOT, 'medical_database_2024_2026.json'), 'utf8'),
    );
    for (const row of legacy.lab_dynamics.lipid_profile) {
      for (const [k, code] of [
        ['CHOL', 'CHOL'],
        ['LDL', 'LDL'],
        ['HDL', 'HDL'],
        ['TG', 'TG'],
        ['ApoA1', 'APOA1'],
        ['ApoB', 'APOB'],
      ]) {
        if (row[k] !== undefined) {
          const match = db.labResults.find((r) => r.date === row.date && r.analyte === code);
          expect(match?.value, `${code} on ${row.date}`).toBe(row[k]);
        }
      }
    }
  });
});
