/**
 * MediAgent Client OCR & Image Optimization Utility
 *
 * Pre-optimizes large phone/scanner photos so Render's backend OCR finishes fast,
 * and provides real browser-native Tesseract.js OCR extraction ONLY when the
 * backend upload endpoint times out (502/503/504/408) on an image report.
 * Never fabricates values: only parameters parsed directly from extracted OCR text
 * are returned, and human verification remains mandatory.
 */

const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'webp', 'bmp']);

export function isImageReportFile(file) {
  if (!file) return false;
  const type = (file.type || '').toLowerCase();
  if (type.startsWith('image/')) return true;
  const ext = (file.name || '').split('.').pop()?.toLowerCase() || '';
  return IMAGE_EXTENSIONS.has(ext);
}

/**
 * Downscales oversized camera photos before upload so server OCR runs in seconds
 * rather than hitting reverse-proxy 30s timeouts. Returns original file when not
 * an image, already compact, or running outside a browser DOM (e.g. unit tests).
 */
export async function optimizeImageForUpload(
  file,
  { maxDim = 2200, sizeThresholdBytes = 900 * 1024 } = {}
) {
  if (!isImageReportFile(file)) return file;
  if (
    typeof document === 'undefined' ||
    typeof Image === 'undefined' ||
    typeof URL === 'undefined' ||
    typeof URL.createObjectURL !== 'function'
  ) {
    return file;
  }

  return await new Promise((resolve) => {
    let settled = false;
    let objectUrl = null;
    const finish = (out) => {
      if (settled) return;
      settled = true;
      if (objectUrl) {
        try {
          URL.revokeObjectURL(objectUrl);
        } catch {
          // ignore revoke errors
        }
      }
      resolve(out);
    };

    const watchdog = setTimeout(() => finish(file), 5000);

    try {
      objectUrl = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        clearTimeout(watchdog);
        const origW = img.naturalWidth || img.width || 0;
        const origH = img.naturalHeight || img.height || 0;
        if (!origW || !origH) {
          finish(file);
          return;
        }
        const needsScale = Math.max(origW, origH) > maxDim;
        const needsCompression = typeof file.size === 'number' && file.size > sizeThresholdBytes;
        if (!needsScale && !needsCompression) {
          finish(file);
          return;
        }

        const scale = needsScale ? maxDim / Math.max(origW, origH) : 1;
        const targetW = Math.max(1, Math.round(origW * scale));
        const targetH = Math.max(1, Math.round(origH * scale));

        const canvas = document.createElement('canvas');
        canvas.width = targetW;
        canvas.height = targetH;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          finish(file);
          return;
        }
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, targetW, targetH);
        ctx.drawImage(img, 0, 0, targetW, targetH);

        canvas.toBlob(
          (blob) => {
            if (!blob || blob.size === 0 || (!needsScale && blob.size >= file.size)) {
              finish(file);
              return;
            }
            const baseName = (file.name || 'lab-report').replace(/\.[^.]+$/, '');
            try {
              const optimized = new File([blob], `${baseName}.jpg`, {
                type: 'image/jpeg',
                lastModified: Date.now()
              });
              finish(optimized);
            } catch {
              finish(file);
            }
          },
          'image/jpeg',
          0.93
        );
      };
      img.onerror = () => {
        clearTimeout(watchdog);
        finish(file);
      };
      img.src = objectUrl;
    } catch {
      clearTimeout(watchdog);
      finish(file);
    }
  });
}

const PARAMETER_RULES = [
  {
    match: /\b(estimated\s+average\s+glucose|average\s+glucose|eag)\b/i,
    testName: 'Estimated Average Glucose (eAG)',
    normalizedName: 'eag',
    units: 'mg/dL',
    referenceRange: '< 117 mg/dL',
    range: { min: 50, max: 117 }
  },
  {
    match: /\b(hba1c|hb\s*a1c|a1c|glycated\s+hemoglobin|glycosylated\s+hemoglobin)\b/i,
    testName: 'HbA1c (Glycated Hemoglobin)',
    normalizedName: 'hba1c',
    units: '%',
    referenceRange: '4.0 - 5.6%',
    range: { min: 4.0, max: 5.6 }
  },
  {
    match: /\b(random\s+blood\s+(?:glucose|sugar)|rbs)\b/i,
    testName: 'Random Blood Glucose',
    normalizedName: 'glucose_random',
    units: 'mg/dL',
    referenceRange: '< 140 mg/dL',
    range: { min: 55, max: 140 }
  },
  {
    match: /\b(fasting\s+blood\s+(?:sugar|glucose)|fasting\s+glucose|plasma\s+glucose|fbs|blood\s+sugar|blood\s+glucose|glucose\s*\(?\s*fasting\s*\)?|glucose)\b/i,
    exclude: /\b(urine|urinary|eag|average|hba1c|a1c|random|postprandial|ppbs)\b/i,
    testName: 'Fasting Blood Glucose',
    normalizedName: 'glucose',
    units: 'mg/dL',
    referenceRange: '70 - 99 mg/dL',
    range: { min: 70, max: 99 }
  },
  {
    match: /\b(2[-\s]*hour\s+serum\s+insulin|serum\s+insulin|2[-\s]*hr\s+insulin|insulin|insu)\b/i,
    exclude: /\b(antibody|igf)\b/i,
    testName: '2-Hour Serum Insulin',
    normalizedName: 'insulin',
    units: 'uU/mL',
    referenceRange: '2.6 - 24.9 uU/mL',
    range: { min: 2.6, max: 24.9 }
  },
  {
    match: /\b(diastolic\s+blood\s+pressure|diastolic\s+bp|dbp)\b/i,
    testName: 'Diastolic Blood Pressure',
    normalizedName: 'diastolic_bp',
    units: 'mmHg',
    referenceRange: '60 - 80 mmHg',
    range: { min: 60, max: 80 }
  },
  {
    match: /\b(systolic\s+blood\s+pressure|systolic\s+bp|sbp)\b/i,
    testName: 'Systolic Blood Pressure',
    normalizedName: 'systolic_bp',
    units: 'mmHg',
    referenceRange: '90 - 120 mmHg',
    range: { min: 90, max: 120 }
  },
  {
    match: /\b(triceps\s+skin\s*fold|skin\s*fold\s+thickness|skinfold|skin\s+thickness)\b/i,
    testName: 'Triceps Skinfold Thickness',
    normalizedName: 'skin_fold',
    units: 'mm',
    referenceRange: '10 - 35 mm',
    range: { min: 10, max: 35 }
  },
  {
    match: /\b(body\s+mass\s+index|bmi)\b/i,
    testName: 'Body Mass Index (BMI)',
    normalizedName: 'bmi',
    units: 'kg/m2',
    referenceRange: '18.5 - 24.9 kg/m2',
    range: { min: 18.5, max: 24.9 }
  },
  {
    match: /\b(diabetes\s+pedigree\s+function|pedigree\s+function|pedigree)\b/i,
    testName: 'Diabetes Pedigree Function',
    normalizedName: 'pedigree',
    units: 'score',
    referenceRange: '0.08 - 1.50',
    range: { min: 0.08, max: 1.5 }
  },
  {
    match: /\b(pregnancies|pregnancy\s+count|gravida)\b/i,
    testName: 'Pregnancies',
    normalizedName: 'pregnancies',
    units: 'count',
    referenceRange: '0 - 10',
    range: { min: 0, max: 10 }
  },
  {
    match: /\b(patient\s+age|age)\b/i,
    exclude: /\b(average|percentage|stage|dosage)\b/i,
    testName: 'Age',
    normalizedName: 'age',
    units: 'years',
    referenceRange: '18 - 100 years',
    range: { min: 18, max: 100 }
  },
  {
    match: /\b(platelet\s+count|platelets|thrombocytes)\b/i,
    testName: 'Platelet Count',
    normalizedName: 'platelet_count',
    units: 'cells/mcL',
    referenceRange: '150000 - 450000 cells/mcL',
    range: { min: 150000, max: 450000 }
  },
  {
    match: /\b(wbc\s*count|white\s+blood\s+cell|total\s+leukocyte|tlc|wbc)\b/i,
    testName: 'WBC Count',
    normalizedName: 'wbc',
    units: 'cells/mcL',
    referenceRange: '4000 - 11000 cells/mcL',
    range: { min: 4000, max: 11000 }
  },
  {
    match: /\b(hemoglobin|haemoglobin|hgb|hb)\b/i,
    exclude: /\b(a1c|glycated|glycosylated)\b/i,
    testName: 'Hemoglobin',
    normalizedName: 'hemoglobin',
    units: 'g/dL',
    referenceRange: '12.0 - 17.5 g/dL',
    range: { min: 12.0, max: 17.5 }
  },
  {
    match: /\b(serum\s+creatinine|creatinine)\b/i,
    testName: 'Serum Creatinine',
    normalizedName: 'creatinine',
    units: 'mg/dL',
    referenceRange: '0.6 - 1.3 mg/dL',
    range: { min: 0.6, max: 1.3 }
  },
  {
    match: /\b(total\s+cholesterol|cholesterol)\b/i,
    exclude: /\b(hdl|ldl|vldl)\b/i,
    testName: 'Total Cholesterol',
    normalizedName: 'total_cholesterol',
    units: 'mg/dL',
    referenceRange: '< 200 mg/dL',
    range: { min: 100, max: 200 }
  },
  {
    match: /\b(ns1\s*antigen|dengue\s*ns1|ns1)\b/i,
    testName: 'NS1 Antigen',
    normalizedName: 'ns1',
    units: 'qualitative',
    referenceRange: 'Negative'
  },
  {
    match: /\b(igm\s*antibody|dengue\s*igm|igm)\b/i,
    testName: 'IgM Serology',
    normalizedName: 'igm',
    units: 'qualitative',
    referenceRange: 'Negative'
  },
  {
    match: /\b(widal\s*to)\b/i,
    testName: 'Widal TO',
    normalizedName: 'widal_to',
    units: 'titer',
    referenceRange: '< 80'
  },
  {
    match: /\b(widal\s*th)\b/i,
    testName: 'Widal TH',
    normalizedName: 'widal_th',
    units: 'titer',
    referenceRange: '< 80'
  }
];

function inferStatus(numVal, range) {
  if (!Number.isFinite(numVal) || !range) return 'NORMAL';
  if (numVal > range.max) return 'HIGH';
  if (numVal < range.min) return 'LOW';
  return 'NORMAL';
}

/**
 * Deterministic parser for lab OCR text lines. Extracts only biomarkers
 * explicitly visible in the OCR text without hallucinating missing entries.
 */
export function parseClinicalOcrText(rawText) {
  const text = String(rawText || '');
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length >= 3);

  const demographics = { age: null, gender: null, patientName: null };
  const nameMatch = text.match(/patient\s*(?:name)?\s*[:\-]\s*([A-Za-z][A-Za-z\s.]{2,40})/i);
  if (nameMatch) demographics.patientName = nameMatch[1].trim();
  const ageHeader = text.match(/\bage\s*[:\-]\s*(\d{1,3})\b/i);
  if (ageHeader) demographics.age = parseInt(ageHeader[1], 10);
  const sexHeader = text.match(/\b(?:sex|gender)\s*[:\-]\s*(male|female|m|f)\b/i);
  if (sexHeader) {
    const g = sexHeader[1].toLowerCase();
    demographics.gender = g.startsWith('f') ? 'Female' : 'Male';
  }

  const labResults = [];
  const seenKeys = new Set();
  let nextIdx = 1;

  const pushResult = (entry) => {
    const dedupeKey = `${entry.normalizedName}::${String(entry.value)}`;
    if (seenKeys.has(dedupeKey)) return;
    seenKeys.add(dedupeKey);
    labResults.push({
      id: `LAB-OCR-${nextIdx++}`,
      verified: false,
      extractionSource: 'CLIENT_TESSERACT_OCR',
      ...entry
    });
  };

  for (const line of lines) {
    // Handle composite BP line e.g. "Blood Pressure: 134/86 mmHg"
    const bpMatch = line.match(
      /(?:blood\s*pressure|\bbp\b)\s*[:\-]?\s*(\d{2,3})\s*\/\s*(\d{2,3})\s*(mmhg)?/i
    );
    if (bpMatch && !/\bsystolic\b|\bdiastolic\b/i.test(line)) {
      const sys = parseFloat(bpMatch[1]);
      const dia = parseFloat(bpMatch[2]);
      if (Number.isFinite(sys) && sys >= 60 && sys <= 260) {
        pushResult({
          rawName: 'Systolic Blood Pressure',
          testName: 'Systolic Blood Pressure',
          normalizedName: 'systolic_bp',
          value: sys,
          units: 'mmHg',
          referenceRange: '90 - 120 mmHg',
          status: inferStatus(sys, { min: 90, max: 120 })
        });
      }
      if (Number.isFinite(dia) && dia >= 30 && dia <= 160) {
        pushResult({
          rawName: 'Diastolic Blood Pressure',
          testName: 'Diastolic Blood Pressure',
          normalizedName: 'diastolic_bp',
          value: dia,
          units: 'mmHg',
          referenceRange: '60 - 80 mmHg',
          status: inferStatus(dia, { min: 60, max: 80 })
        });
      }
      continue;
    }

    // Standard test line: "<Name> [:|-|spaces] <number|qualitative> [units]"
    const matchedRule = PARAMETER_RULES.find(
      (rule) => rule.match.test(line) && !(rule.exclude && rule.exclude.test(line))
    );

    if (matchedRule) {
      // Check qualitative serology result first if qualitative rule
      if (matchedRule.units === 'qualitative') {
        const qualMatch = line.match(/\b(positive|reactive|detected|negative|non[-\s]?reactive)\b/i);
        if (qualMatch) {
          const valStr = qualMatch[1];
          const isPos = /^(positive|reactive|detected)$/i.test(valStr);
          pushResult({
            rawName: matchedRule.testName,
            testName: matchedRule.testName,
            normalizedName: matchedRule.normalizedName,
            value: isPos ? 'Positive' : 'Negative',
            units: 'qualitative',
            referenceRange: matchedRule.referenceRange,
            status: isPos ? 'HIGH' : 'NORMAL'
          });
          continue;
        }
      }

      // Extract numeric value after label (skip parameter names containing numbers like "HbA1c" or "2-Hour")
      const labelStrip = line
        .replace(/hba1c/gi, 'hb_a1c')
        .replace(/2[-\s]*hour/gi, 'two_hour')
        .replace(/type\s*2/gi, 'type_two')
        .replace(/1[:\/](\d{2,4})/, '$1');
      const valMatch = labelStrip.match(/(?:[:=\-\s])([-+]?\d+(?:\.\d+)?)\s*([%a-zA-Z/µ]+)?/);
      if (valMatch) {
        const numVal = parseFloat(valMatch[1]);
        if (Number.isFinite(numVal)) {
          pushResult({
            rawName: matchedRule.testName,
            testName: matchedRule.testName,
            normalizedName: matchedRule.normalizedName,
            value: numVal,
            units: valMatch[2] && !/^(high|low|normal)$/i.test(valMatch[2]) ? valMatch[2] : matchedRule.units,
            referenceRange: matchedRule.referenceRange || '',
            status: inferStatus(numVal, matchedRule.range)
          });
        }
      }
      continue;
    }

    // Generic colon-delimited lab line fallback: "<Label>: <Number> <Unit>"
    const generic = line.match(
      /^([A-Za-z][A-Za-z0-9\s/()\-]{2,42}?)\s*:\s*([-+]?\d+(?:\.\d+)?)\s*([a-zA-Z%/µ][a-zA-Z0-9%/µ²]*)?/
    );
    if (generic) {
      const label = generic[1].trim();
      if (!/\b(date|phone|tel|fax|id|mrn|page|time|report|sample|collected|printed)\b/i.test(label)) {
        const numVal = parseFloat(generic[2]);
        const unit = generic[3] || '';
        const norm = label.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
        if (Number.isFinite(numVal) && norm) {
          pushResult({
            rawName: label,
            testName: label,
            normalizedName: norm,
            value: numVal,
            units: unit,
            referenceRange: '',
            status: 'NORMAL'
          });
        }
      }
    }
  }

  return { labResults, demographics };
}

/**
 * Runs client-side Tesseract.js OCR strictly as a resilience mechanism
 * when server OCR times out on an image report.
 */
export async function extractReportViaClientOcr(file, metadata = {}, onProgress = null) {
  if (!isImageReportFile(file)) {
    const err = new Error(
      'Server OCR timed out processing this document. For instant OCR extraction, please upload a JPG/PNG screenshot or photo of the laboratory report.'
    );
    err.code = 'CLIENT_OCR_IMAGE_ONLY';
    throw err;
  }

  const tesseractMod = await import('tesseract.js');
  const Tesseract = tesseractMod.default || tesseractMod;
  const recognizeFn = Tesseract.recognize || tesseractMod.recognize;
  if (typeof recognizeFn !== 'function') {
    throw new Error('Browser OCR engine unavailable.');
  }

  const ocrRes = await recognizeFn(file, 'eng', {
    logger: (msg) => {
      if (onProgress && msg && msg.status === 'recognizing text') {
        onProgress(Math.round((msg.progress || 0) * 100));
      }
    }
  });

  const rawOcrText = ocrRes?.data?.text || '';
  const ocrConfidence = Math.max(
    1,
    Math.min(100, Math.round(ocrRes?.data?.confidence || (rawOcrText.trim() ? 78 : 0)))
  );
  const { labResults, demographics } = parseClinicalOcrText(rawOcrText);

  // Merge user-entered age if missing from OCR results
  const finalAge = metadata.patientAge || demographics.age || null;
  const finalGender = metadata.patientGender || demographics.gender || null;
  if (
    finalAge !== null &&
    finalAge !== '' &&
    !labResults.some((item) => item.normalizedName === 'age')
  ) {
    const parsedAge = parseInt(finalAge, 10);
    if (Number.isFinite(parsedAge) && parsedAge >= 1 && parsedAge <= 120) {
      labResults.push({
        id: `LAB-OCR-${labResults.length + 1}`,
        rawName: 'Age',
        testName: 'Age',
        normalizedName: 'age',
        value: parsedAge,
        units: 'years',
        referenceRange: '18 - 100 years',
        status: 'NORMAL',
        verified: false,
        extractionSource: 'PATIENT_INPUT'
      });
    }
  }

  return {
    rawOcrText,
    ocrConfidence,
    labResults,
    demographics: {
      patientName: demographics.patientName || null,
      age: finalAge,
      gender: finalGender
    }
  };
}
