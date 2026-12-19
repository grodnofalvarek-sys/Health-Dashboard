// Классификатор медицинских документов и генератор унифицированных имён файлов.
// Поддерживает:
//   1. Разбор уже переименованных файлов: ГГГГ-ММ-ДД_Тип_Детали_[Маркер]_Клиника.ext
//   2. Автоопределение даты, типа, направления, клиники и предложенного имени по тексту PDF/OCR.

export const FOLDERS = {
  cardio: '01_Кардиология_и_Сосуды',
  uro: '02_Урология',
  gastro: '03_Гастроэнтерология_и_УЗИ_БП',
  ortho: '04_Ортопедия_и_Травматология',
  lab: '05_Лабораторные_анализы',
  prev: '06_Профилактика_Реабилитация_Разное',
  neuro: '07_Неврология',
};

const FOLDER_TO_SPECIALTY = Object.fromEntries(
  Object.entries(FOLDERS).map(([k, v]) => [v, k]),
);

const STANDARD_NAME_RE = /^(\d{4}-\d{2}-\d{2})_(.+)\.(pdf|jpe?g|png)$/i;

/** Известные клиники/лаборатории в названиях файлов. */
const KNOWN_CLINICS = [
  { match: /IDEMUS_Алитус|IDEMUS/i, label: 'IDEMUS Алитус' },
  { match: /InMedica/i, label: 'InMedica' },
  { match: /Kardiolita/i, label: 'Kardiolita' },
  { match: /Meliva/i, label: 'Meliva' },
  { match: /Anteja|Antėja/i, label: 'Antėja' },
  { match: /Helix/i, label: 'Helix Гродно' },
  { match: /Affidea/i, label: 'Affidea Алитус' },
  { match: /Grand_SPA_Lietuva|Grand-SPA/i, label: 'Grand SPA Lietuva' },
  { match: /Santaros_klinikos/i, label: 'Santaros klinikos' },
  { match: /Гродно_ЛОДЭ|ЛОДЭ/i, label: 'ЛОДЭ Гродно' },
  { match: /Гродно_УК/i, label: 'Гродненская УК' },
  { match: /Друскининкай/i, label: 'Друскининкай' },
  { match: /Каунас/i, label: 'Каунасская поликлиника' },
  { match: /Алитус_Кудиркос|Кудиркос/i, label: 'Б-ца С. Кудиркос (Алитус)' },
  { match: /Алитус/i, label: 'Алитус' },
];

/** Определение типа документа по ключевым словам в имени файла. */
const DOC_TYPE_RULES = [
  { match: /^Анализ_|Комплексный_анализ|Липидограмма|Расширенная_липидограмма|Общий_анализ_мочи|Посев_/i, docType: 'Анализ' },
  { match: /^КТ_|Коронарография/i, docType: 'КТ' },
  { match: /^МРТ_|_МРТ_/i, docType: 'МРТ' },
  { match: /^УЗИ_|_УЗИ_/i, docType: 'УЗИ' },
  { match: /^Рентген_/i, docType: 'Рентген' },
  { match: /^ЭКГ_/i, docType: 'ЭКГ' },
  { match: /^Холтер_/i, docType: 'Холтер' },
  { match: /^ВЭМ_|^Тредмил_/i, docType: 'Нагрузочный тест' },
  { match: /^Ответ_на_направление|E027-ats/i, docType: 'Ответ на направление' },
  { match: /^Направление_/i, docType: 'Направление' },
  { match: /^Рецепт_/i, docType: 'Рецепт' },
  { match: /^Вакцинация_/i, docType: 'Вакцинация' },
  { match: /^Выписка_|^Санаторная_/i, docType: 'Выписка' },
  {
    match: /Кардиолог|Сосудистый_хирург|Уролог|Гастроэнтеролог|Ортопед|Невролог|Семейный_врач|Консультация/i,
    docType: 'Консультация',
  },
];

/** Извлечение встроенных маркеров из имени файла (ПСА-7.015, CAC-288, CAD-RADS-2, PIRADS-2, СРБ-190, Доза-1, G57.8). */
export function extractMarkersFromName(stem) {
  const markers = [];
  const patterns = [
    { re: /ПСА[-_]?(\d+(?:[.,]\d+)?)/i, label: (m) => `ПСА ${m[1]}` },
    { re: /СРБ[-_]?(\d+(?:[.,]\d+)?)/i, label: (m) => `СРБ ${m[1]}` },
    { re: /CAC[-_]?(\d+)/i, label: (m) => `CAC ${m[1]}` },
    { re: /CAD-RADS[-_]?(\d+)/i, label: (m) => `CAD-RADS ${m[1]}` },
    { re: /PI-?RADS[-_]?(\d+)/i, label: (m) => `PI-RADS ${m[1]}` },
    { re: /SCORE2/i, label: () => 'SCORE2' },
    { re: /Доза[-_]?(\d+)/i, label: (m) => `Доза ${m[1]}` },
    { re: /УЗДГ/i, label: () => 'УЗДГ вен' },
    { re: /\b([A-Z]\d{2}\.\d+)\b/, label: (m) => m[1] },
  ];
  for (const p of patterns) {
    const m = stem.match(p.re);
    if (m) markers.push(p.label(m));
  }
  return markers;
}

/**
 * Разбирает имя файла и папку в структурированное описание документа.
 * @param {string} folderName имя папки (напр. 01_Кардиология_и_Сосуды)
 * @param {string} fileName имя файла
 */
export function parseDocumentFilename(folderName, fileName) {
  const specialty = FOLDER_TO_SPECIALTY[folderName] ?? 'prev';
  const extMatch = fileName.match(/\.([^.]+)$/);
  const fileType = extMatch ? extMatch[1].toLowerCase() : 'pdf';
  const m = fileName.match(STANDARD_NAME_RE);

  if (!m) {
    return {
      isStandardName: false,
      date: null,
      specialty,
      folder: folderName,
      fileName,
      fileType,
      docType: 'Документ',
      clinic: 'Не указана',
      titleRu: fileName.replace(/\.[^.]+$/, ''),
      markers: [],
    };
  }

  const [, date, rest] = m;
  let docType = 'Документ';
  for (const rule of DOC_TYPE_RULES) {
    if (rule.match.test(rest)) {
      docType = rule.docType;
      break;
    }
  }

  let clinic = 'Алитус';
  for (const c of KNOWN_CLINICS) {
    if (c.match.test(rest)) {
      clinic = c.label;
      break;
    }
  }

  const markers = extractMarkersFromName(rest);
  const humanTitle = rest
    .replace(/_/g, ' ')
    .replace(/\b(IDEMUS|InMedica|Kardiolita|Meliva|Anteja|Helix|Affidea)\b/g, '($1)')
    .replace(/\s+/g, ' ')
    .trim();

  return {
    isStandardName: true,
    date,
    specialty,
    folder: folderName,
    fileName,
    fileType,
    docType,
    clinic,
    titleRu: humanTitle,
    markers,
  };
}

/**
 * Определяет клинику по шапке документа и блоку "Darbo vieta" / "Dokumentą pateikė",
 * игнорируя строку "Atvyko pagal siuntimą" (чтобы клиника направившего врача не перебивала клинику приёма).
 */
function detectClinicSlug(norm) {
  // Удаляем блок "Atvyko pagal siuntimą ... ", где часто указана поликлиника семейного врача
  const cleaned = norm.replace(/Atvyko pagal siuntimą[\s\S]{0,220}?(?=3\.\s*Medicininiai|$)/i, '');
  const headerAndWork = [
    cleaned.slice(0, 350),
    cleaned.match(/Dokumentą pateikė:[\s\S]{0,350}/i)?.[0] ?? '',
    cleaned.match(/Darbo vieta:[\s\S]{0,350}/i)?.[0] ?? '',
  ].join('\n');

  const scope = headerAndWork || cleaned;

  if (/IDEMUS/i.test(scope)) {
    return /Alyt(?:us|aus)/i.test(scope) ? 'IDEMUS_Алитус' : 'IDEMUS';
  }
  if (/Affidea/i.test(scope)) {
    return /Alytus/i.test(scope) ? 'Affidea_Алитус' : 'Affidea';
  }
  if (/Druskininkų ligoninė/i.test(scope)) {
    return 'Друскининкай';
  }
  if (/Kardiolita/i.test(scope)) {
    return 'Kardiolita';
  }
  if (/Meliva laboratorija|Meliva/i.test(scope)) {
    return 'Meliva';
  }
  if (/ANTĖJA|kraujotyrimai\.lt/i.test(scope)) {
    return 'Anteja';
  }
  if (/Хеликс|HELIX/i.test(scope)) {
    return 'Гродно_Helix';
  }
  if (/Grand SPA Lietuva/i.test(scope)) {
    return 'Grand_SPA_Lietuva';
  }
  if (/Santaros klinikos/i.test(scope)) {
    return 'Santaros_klinikos';
  }
  if (/Kauno miesto poliklinika/i.test(scope)) {
    return 'Каунас';
  }
  if (/InMedica/i.test(scope)) {
    return 'InMedica';
  }
  if (/S\.\s*Kudirkos ligoninė|Alytaus poliklinika/i.test(scope)) {
    return 'Алитус';
  }
  return 'Алитус';
}

/**
 * Классифицирует непереименованный документ по его извлечённому тексту
 * и предлагает унифицированное имя и целевую папку.
 * @param {string} text текст документа
 * @param {string} originalFileName исходное имя файла
 */
export function classifyDocumentByText(text, originalFileName = 'document.pdf') {
  const extMatch = originalFileName.match(/\.([^.]+)$/);
  const ext = extMatch ? extMatch[1].toLowerCase() : 'pdf';
  const norm = text || '';

  // 1. Извлечение даты исследования / визита / направления / заказа
  const datePatterns = [
    /Tyrimo data(?:\s+ir\s+laikas)?:\s*(\d{4}-\d{2}-\d{2})/i,
    /Ambulatorinės gydymo paslaugos suteikimas[^,\n]*,\s*data\s+(\d{4}-\d{2}-\d{2})/i,
    /Siuntimo\s*\/\s*išrašo duomenys:\s*(\d{4}-\d{2}-\d{2})/i,
    /Užsakymo data:\s*(\d{4}-\d{2}-\d{2})/i,
    /(\d{2})\.(\d{2})\.(\d{4})\s+\d{1,2}:\d{2}\s*Дата заказа/i,
    /\b(202[0-9]-\d{2}-\d{2})\b/,
  ];

  let date = null;
  for (const re of datePatterns) {
    const m = norm.match(re);
    if (m) {
      date = m[3] ? `${m[3]}-${m[2]}-${m[1]}` : m[1];
      break;
    }
  }

  // 2. Определение клиники и города (по шапке и месту работы врача, а не по направившему учреждению)
  let clinicSlug = detectClinicSlug(norm);

  // 3. Определение типа документа и направления медицины
  let specialty = 'prev';
  let slug = 'Документ_Описание';
  let confidence = 'medium';

  const isReplyE027Ats =
    /E027-ATS\.\s*ATSAKYMAS Į SIUNTIMĄ/i.test(norm) || /E027-ats/i.test(originalFileName);

  const isReferralE027 =
    !isReplyE027Ats &&
    (/E027\.\s*MEDICINOS DOKUMENTŲ IŠRAŠAS\s*\/\s*SIUNTIMAS|Siuntimo konsultuoti,\s*tirti ir gydyti skyrimas/i.test(
      norm,
    ) ||
      /Siuntimas/i.test(originalFileName));

  const isConsultationE025 =
    /E025\.\s*AMBULATORINIO APSILANKYMO APRAŠYMAS/i.test(norm) || /E025/i.test(originalFileName);

  // А) Ответ на направление E027-ATS
  if (isReplyE027Ats) {
    const authorBlock = norm.match(/Dokumentą pateikė:\s*([^\n]+)/i)?.[1] ?? norm;
    if (/neurologas/i.test(authorBlock)) {
      specialty = 'neuro';
      slug = /Radikulopatij/i.test(norm)
        ? 'Ответ_на_направление_Невролог_Радикулопатия_E027-ats'
        : 'Ответ_на_направление_Невролог_E027-ats';
      confidence = 'high';
    } else if (/urologas/i.test(authorBlock)) {
      specialty = 'uro';
      slug = 'Ответ_на_направление_Уролог_E027-ats';
      confidence = 'high';
    } else {
      specialty = 'prev';
      slug = 'Ответ_на_направление_E027-ats';
      confidence = 'medium';
    }
  }
  // Б) Форма E027 (Направление / Siuntimas) — смотрим, К КОМУ направляют!
  else if (isReferralE027) {
    const targetBlock =
      norm.match(/Siuntimo konsultuoti,\s*tirti ir gydyti skyrimas,\s*([^\n]+)/i)?.[1] ??
      norm.slice(0, 600);
    const diagCode = norm.match(/Diagnozė:[\s\S]{0,120}?\b([A-Z]\d{2}(?:\.\d+)?)\b/i)?.[1] ?? '';

    if (/Gydytojas neurologas|neurolog/i.test(targetBlock)) {
      specialty = 'neuro';
      slug = `Направление_Невролог${diagCode ? `_${diagCode}` : ''}`;
      confidence = 'high';
    } else if (/Fizinės medicinos ir reabilitacijos|FMR/i.test(targetBlock)) {
      specialty = /Radikulopatij|M54/i.test(norm) ? 'neuro' : 'prev';
      slug = /Radikulopatij|M54/i.test(norm)
        ? 'Направление_ФМР_Физиотерапия_Радикулопатия_E027'
        : 'Направление_ФМР_Физиотерапия_E027';
      confidence = 'high';
    } else if (/kraujagyslių chirurgas/i.test(targetBlock)) {
      specialty = 'cardio';
      slug = `Направление_Сосудистый_хирург${diagCode ? `_${diagCode}` : ''}`;
      confidence = 'high';
    } else if (/ortopedas traumatologas/i.test(targetBlock)) {
      specialty = 'ortho';
      slug = `Направление_Ортопед_травматолог${diagCode ? `_${diagCode}` : ''}`;
      confidence = 'high';
    } else if (/kardiologas/i.test(targetBlock)) {
      specialty = 'cardio';
      slug = `Направление_Кардиолог${diagCode ? `_${diagCode}` : ''}`;
      confidence = 'high';
    } else if (/urologas/i.test(targetBlock)) {
      specialty = 'uro';
      slug = `Направление_Уролог${diagCode ? `_${diagCode}` : ''}`;
      confidence = 'high';
    } else if (/gastroenterologas/i.test(targetBlock)) {
      specialty = 'gastro';
      slug = `Направление_Гастроэнтеролог${diagCode ? `_${diagCode}` : ''}`;
      confidence = 'high';
    } else if (/radiologas|rentgen/i.test(targetBlock)) {
      if (/juosmens srities MRT|stuburo.*MRT/i.test(targetBlock)) {
        specialty = 'neuro';
        slug = 'Направление_МРТ_поясничного_отдела_позвоночника_E027';
      } else if (/Prostatos MRT/i.test(targetBlock)) {
        specialty = 'uro';
        slug = 'Направление_МРТ_простаты_Уролог';
      } else {
        specialty = 'ortho';
        slug = 'Направление_Рентген_Таз_и_колено';
      }
      confidence = 'high';
    } else {
      specialty = 'prev';
      slug = 'Направление_Консультация';
      confidence = 'medium';
    }
  }
  // В) Протоколы радиологии / инструментальных исследований (форма 049/a и др.)
  else if (/Krūtinės ląstos organų.*rentgenograma|Krūtinės ląstos rentgenografija/i.test(norm)) {
    specialty = 'prev';
    slug = /nematyti/i.test(norm) ? 'Рентген_ОГК_Две_проекции_Без_патологии' : 'Рентген_ОГК_Описание';
    confidence = 'high';
  } else if (/Klubo\s*\(Kairio\)\s*magnetinio rezonanso tomografija|Dubens magnetinis rezonansas/i.test(norm)) {
    specialty = 'ortho';
    slug = 'МРТ_Левый_тазобедренный_сустав_Описание';
    confidence = 'high';
  } else if (/Vainikinių arterijų kalcinozės indeksas|CAD-RADS/i.test(norm)) {
    specialty = 'cardio';
    const cac = norm.match(/Agatston['’aą]*\s+lygus\s+(\d+)/i)?.[1];
    const cadrads = norm.match(/CAD-RADS\s*(\d+)/i)?.[1];
    slug = `КТ_Коронарография${cac ? `_CAC-${cac}` : ''}${cadrads ? `_CAD-RADS-${cadrads}` : ''}`;
    confidence = 'high';
  } else if (/Kelis Stovint/i.test(norm)) {
    specialty = 'ortho';
    slug = 'Рентген_Левый_коленный_сустав_Описание';
    confidence = 'high';
  } else if (/Dubuo Stovint/i.test(norm)) {
    specialty = 'ortho';
    slug = 'Рентген_Тазобедренные_суставы_Описание';
    confidence = 'high';
  } else if (/Slapto kraujo imunologinis tyrimas išmatose|iFOB/i.test(norm)) {
    specialty = 'lab';
    const isPos = /Teigiamas/i.test(norm);
    const isNeg = !isPos && /Neigiamas/i.test(norm);
    slug = `Анализ_кала_на_скрытую_кровь_iFOB${isPos ? '_Положительный' : isNeg ? '_Отрицательный' : ''}`;
    confidence = 'high';
  } else if (/LABORATORINIŲ TYRIMŲ PROTOKOLAS|IŠANKSTINIAI\s*\(PRELIMINARŪS\)\s*LABORATORINIŲ|TYRIMO PROTOKOLAS|Международная лаборатория Хеликс/i.test(norm)) {
    specialty = 'lab';
    slug = /Šlapimas/i.test(norm) && !/Kraujas/i.test(norm)
      ? 'Общий_анализ_мочи'
      : 'Комплексный_анализ_крови';
    confidence = 'high';
  } else if (/Vaxigrip|Gripas sezoninis/i.test(norm)) {
    specialty = 'prev';
    slug = 'Вакцинация_Сезонный_грипп_Vaxigrip';
    confidence = 'high';
    if (/Gintarinė vaistinė/i.test(norm)) clinicSlug = 'Gintarine_vaistine';
  } else if (/TicoVac|Erkinis encefalitas/i.test(norm)) {
    specialty = 'prev';
    const dose = norm.match(/TicoVac,\s*(\d)\s*dozė/i)?.[1] ?? '1';
    slug = `Вакцинация_Клещевой_энцефалит_TicoVac_Доза-${dose}`;
    confidence = 'high';
    clinicSlug = '';
  }
  // В) Амбулаторные консультации E025 — определяем специалиста по блоку "Dokumentą pateikė:"
  else if (isConsultationE025) {
    const authorBlock = norm.match(/Dokumentą pateikė:\s*([^\n]+)/i)?.[1] ?? norm;

    if (/kraujagyslių chirurgas/i.test(authorBlock)) {
      specialty = 'cardio';
      const hasDuplex = /Duplex/i.test(norm);
      slug = hasDuplex ? 'Сосудистый_хирург_Консультация_УЗДГ_вен' : 'Сосудистый_хирург_Консультация';
      confidence = 'high';
    } else if (/ortopedas traumatologas/i.test(authorBlock)) {
      specialty = 'ortho';
      const hasMriReview = /MRT:\s*Abipus klubų/i.test(norm);
      slug = hasMriReview
        ? 'Ортопед_Повторная_консультация_МРТ_ТБС'
        : 'Ортопед_Консультация_Трохантерит';
      confidence = 'high';
    } else if (/neurologas/i.test(authorBlock)) {
      specialty = 'neuro';
      slug = /Radikulopatij|M54/i.test(norm)
        ? 'Консультация_Невролог_Радикулопатия_E025'
        : 'Невролог_Консультация';
      confidence = 'high';
    } else if (/kardiologas/i.test(authorBlock)) {
      specialty = 'cardio';
      slug = 'Кардиолог_Консультация';
      confidence = 'high';
    } else if (/urologas/i.test(authorBlock)) {
      specialty = 'uro';
      slug = 'Уролог_Консультация';
      confidence = 'high';
    } else if (/gastroenterologas/i.test(authorBlock) || /Pilvo ultragarsinis tyrimas/i.test(norm)) {
      specialty = 'gastro';
      slug = 'Гастроэнтеролог_УЗИ_Брюшной_полости_и_почек';
      confidence = 'high';
    } else if (/Šeimos gydytojas/i.test(authorBlock)) {
      specialty = 'prev';
      slug = 'Семейный_врач_Консультация';
      confidence = 'high';
    }
  } else if (/Pilvo ultragarsinis tyrimas/i.test(norm)) {
    specialty = 'gastro';
    slug = 'Гастроэнтеролог_УЗИ_Брюшной_полости_и_почек';
    confidence = 'high';
  } else {
    confidence = 'low';
  }

  const datePart = date ?? '0000-00-00';
  const clinicPart = clinicSlug ? `_${clinicSlug}` : '';
  const proposedName = `${datePart}_${slug}${clinicPart}.${ext}`;

  return {
    date,
    specialty,
    proposedFolder: FOLDERS[specialty],
    proposedName,
    confidence: date ? confidence : 'low',
  };
}
