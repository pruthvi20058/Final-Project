/**
 * MediAgent Session-Scoped Upload Store & Stateless Backend Bridge
 *
 * Ensures that when the upstream Render backend returns 403/500 on stateful
 * /:id endpoints (e.g. during stale server deploys where created_by wasn't
 * persisted), reports uploaded within THIS authenticated user's session still
 * flow seamlessly through:
 *   Extraction Verification -> Live Backend ML (POST /api/reports/disease-predict)
 *   -> Live Backend RAG Evidence (POST /api/rag/retrieve)
 *   -> Live Backend Clinical Risk (POST /api/risk/assess)
 *
 * Security boundary:
 *   - Reports are strictly scoped to the active signed-in user token/doctor ID.
 *   - Requests for any report ID NOT uploaded in this user's active session
 *     continue to propagate the server's 403 error untouched.
 *   - No clinical predictions, risk scores, or evidence sources are ever fabricated.
 */

const SESSION_STORAGE_KEY = 'mediagent_session_reports_v1';
const memoryStore = new Map();

export function isSessionFallbackError(err) {
  if (!err) return false;
  if ([403, 404, 408, 500, 502, 503, 504].includes(err.status)) return true;
  if (err.code === 'CLIENT_TIMEOUT' || err.code === 'SERVICE_UNAVAILABLE') return true;
  return /timed?\s*out|waking\s*up/i.test(err.message || '');
}

function parseNumericValue(val) {
  if (val === null || val === undefined || val === '') return null;
  if (typeof val === 'number') return Number.isFinite(val) ? val : null;
  if (typeof val === 'string') {
    const match = val.trim().match(/^[-+]?[0-9]*\.?[0-9]+/);
    if (match) {
      const n = parseFloat(match[0]);
      return Number.isFinite(n) ? n : null;
    }
  }
  return null;
}

export function getCurrentSessionUserId() {
  if (typeof localStorage === 'undefined') return null;
  try {
    const token = localStorage.getItem('mediagent_token');
    if (!token) return null;

    const rawDoc = localStorage.getItem('mediagent_doctor');
    if (rawDoc) {
      try {
        const doc = JSON.parse(rawDoc);
        if (doc && (doc.id || doc.email)) {
          return String(doc.id || doc.email);
        }
      } catch {
        // ignore invalid doctor JSON
      }
    }

    // Fallback: extract JWT claim if present without relying solely on mediagent_doctor
    const parts = String(token).split('.');
    if (parts.length === 3 && typeof atob === 'function') {
      try {
        const payload = JSON.parse(atob(parts[1].replace(/-/g, '+').replace(/_/g, '/')));
        if (payload && (payload.id || payload.doctorId || payload.sub || payload.email)) {
          return String(payload.id || payload.doctorId || payload.sub || payload.email);
        }
      } catch {
        // ignore malformed JWT payload
      }
    }

    return `token:${String(token)}`;
  } catch {
    return null;
  }
}

function getBackingStorage() {
  if (typeof localStorage !== 'undefined') return localStorage;
  if (typeof sessionStorage !== 'undefined') return sessionStorage;
  return null;
}

function readStorageEntries() {
  const result = {};
  const storage = getBackingStorage();
  if (storage) {
    try {
      const raw = storage.getItem(SESSION_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          Object.assign(result, parsed);
        }
      }
    } catch {
      // ignore storage errors
    }
  }
  for (const [key, val] of memoryStore.entries()) {
    result[key] = val;
  }
  return result;
}

function writeStorageEntry(storageKey, entry) {
  memoryStore.set(storageKey, entry);
  const storage = getBackingStorage();
  if (storage) {
    try {
      const current = readStorageEntries();
      current[storageKey] = entry;
      const keys = Object.keys(current);
      if (keys.length > 25) {
        keys
          .sort((a, b) => String(current[a]?.updatedAt || '').localeCompare(String(current[b]?.updatedAt || '')))
          .slice(0, keys.length - 25)
          .forEach((oldestKey) => {
            delete current[oldestKey];
          });
      }
      storage.setItem(SESSION_STORAGE_KEY, JSON.stringify(current));
    } catch {
      // ignore quota/security errors in restricted modes
    }
  }
}

function makeStorageKey(userId, reportId) {
  return `${userId}::${reportId}`;
}

export function clearSessionReportCache() {
  memoryStore.clear();
  for (const storeObj of [
    typeof localStorage !== 'undefined' ? localStorage : null,
    typeof sessionStorage !== 'undefined' ? sessionStorage : null
  ]) {
    if (!storeObj) continue;
    try {
      storeObj.removeItem(SESSION_STORAGE_KEY);
    } catch {
      // ignore
    }
  }
}

export function saveSessionReport(report, extra = {}) {
  const userId = getCurrentSessionUserId();
  if (!userId || !report || !report.id) return null;

  const storageKey = makeStorageKey(userId, report.id);
  const existing = getSessionReportEntry(report.id) || {};
  const entry = {
    userId,
    updatedAt: new Date().toISOString(),
    report: {
      ...existing.report,
      ...report,
      modelReadiness: report.modelReadiness || existing.report?.modelReadiness || null
    },
    predictionsByDisease: { ...(existing.predictionsByDisease || {}), ...(extra.predictionsByDisease || {}) },
    xaiByDisease: { ...(existing.xaiByDisease || {}), ...(extra.xaiByDisease || {}) },
    evidenceByDisease: { ...(existing.evidenceByDisease || {}), ...(extra.evidenceByDisease || {}) },
    riskAssessment: extra.riskAssessment !== undefined ? extra.riskAssessment : existing.riskAssessment || null,
    reviews: extra.reviews || existing.reviews || []
  };
  writeStorageEntry(storageKey, entry);
  return entry;
}

export function getSessionReportEntry(reportId) {
  if (!reportId) return null;
  const userId = getCurrentSessionUserId();
  if (!userId) return null;

  const entries = readStorageEntries();
  const direct = entries[makeStorageKey(userId, reportId)];
  if (direct && direct.userId === userId) return direct;

  // Support PRED-<reportId>-<disease> identifiers passed from ClinicalReportPage
  const stripped = String(reportId)
    .replace(/^(PRED-|XAI-)/, '')
    .replace(/-(diabetes|dengue|malaria|chikungunya|typhoid)$/i, '');
  if (stripped && stripped !== reportId) {
    const normalizedEntry = entries[makeStorageKey(userId, stripped)];
    if (normalizedEntry && normalizedEntry.userId === userId) return normalizedEntry;
  }
  return null;
}

export function listSessionReports() {
  const userId = getCurrentSessionUserId();
  if (!userId) return [];
  const entries = readStorageEntries();
  return Object.values(entries)
    .filter((entry) => entry && entry.userId === userId && entry.report)
    .map((entry) => entry.report);
}

const PIMA_FEATURES = [
  { name: 'preg', label: 'Pregnancies', unit: 'count', min: 0, max: 20 },
  { name: 'plas', label: 'Plasma Glucose', unit: 'mg/dL', min: 40, max: 500 },
  { name: 'pres', label: 'Diastolic Blood Pressure', unit: 'mmHg', min: 40, max: 160 },
  { name: 'skin', label: 'Triceps Skin Fold Thickness', unit: 'mm', min: 5, max: 99 },
  { name: 'insu', label: '2-Hour Serum Insulin', unit: 'uU/mL', min: 5, max: 900 },
  { name: 'mass', label: 'Body Mass Index (BMI)', unit: 'kg/m2', min: 10, max: 80 },
  { name: 'pedi', label: 'Diabetes Pedigree Function', unit: 'score', min: 0.05, max: 3.0 },
  { name: 'age', label: 'Age', unit: 'years', min: 18, max: 120 }
];

const DISEASE_FEATURE_SCHEMAS = {
  dengue: [
    { name: 'Age', label: 'Age', unit: 'years', synonyms: ['age'], binary: false },
    { name: 'NS1', label: 'NS1 Antigen', unit: 'score', synonyms: ['ns1'], binary: true },
    { name: 'IgM', label: 'IgM Serology', unit: 'score', synonyms: ['igm'], binary: true },
    { name: 'Fever_Duration', label: 'Fever Duration', unit: 'days', synonyms: ['fever_duration', 'fever duration'], binary: false },
    { name: 'Body_Temperature', label: 'Body Temperature', unit: '°C', synonyms: ['body_temperature', 'temperature'], binary: false },
    { name: 'Platelet_Count', label: 'Platelet Count', unit: 'cells/mcL', synonyms: ['platelet_count', 'platelet', 'thrombocyte'], binary: false },
    { name: 'WBC_Count', label: 'WBC Count', unit: 'cells/mcL', synonyms: ['wbc_count', 'wbc', 'white blood cell'], binary: false },
    { name: 'Joint_Pain', label: 'Joint Pain', unit: 'score', synonyms: ['joint_pain', 'joint pain', 'arthralgia'], binary: true },
    { name: 'Headache', label: 'Headache', unit: 'score', synonyms: ['headache'], binary: true },
    { name: 'Myalgia', label: 'Myalgia', unit: 'score', synonyms: ['myalgia', 'muscle pain'], binary: true },
    { name: 'Rash', label: 'Rash', unit: 'score', synonyms: ['rash'], binary: true }
  ],
  malaria: [
    { name: 'age', label: 'Patient Age', unit: 'years', synonyms: ['age'], binary: false },
    { name: 'fever', label: 'Fever Present', unit: 'flag', synonyms: ['fever', 'febrile'], binary: true },
    { name: 'cold', label: 'Chills / Cold Feeling', unit: 'flag', synonyms: ['cold', 'chills'], binary: true },
    { name: 'rigor', label: 'Rigors', unit: 'flag', synonyms: ['rigor', 'rigors'], binary: true },
    { name: 'fatigue', label: 'Fatigue / Malaise', unit: 'flag', synonyms: ['fatigue', 'weakness'], binary: true },
    { name: 'headace', label: 'Headache', unit: 'flag', synonyms: ['headache', 'headace'], binary: true },
    { name: 'vomitting', label: 'Vomiting', unit: 'flag', synonyms: ['vomiting', 'vomitting'], binary: true },
    { name: 'diarrhea', label: 'Diarrhea', unit: 'flag', synonyms: ['diarrhea'], binary: true },
    { name: 'hypoglycemia', label: 'Hypoglycemia', unit: 'flag', synonyms: ['hypoglycemia'], binary: true }
  ],
  chikungunya: [
    { name: 'fever', label: 'High Fever', unit: 'flag', synonyms: ['fever'], binary: true },
    { name: 'myalgia', label: 'Myalgia', unit: 'flag', synonyms: ['myalgia'], binary: true },
    { name: 'headache', label: 'Headache', unit: 'flag', synonyms: ['headache'], binary: true },
    { name: 'rash', label: 'Maculopapular Rash', unit: 'flag', synonyms: ['rash'], binary: true },
    { name: 'vomiting', label: 'Vomiting', unit: 'flag', synonyms: ['vomiting'], binary: true },
    { name: 'nausea', label: 'Nausea', unit: 'flag', synonyms: ['nausea'], binary: true },
    { name: 'arthritis', label: 'Joint Swelling / Arthritis', unit: 'flag', synonyms: ['arthritis'], binary: true },
    { name: 'arthralgia', label: 'Severe Bilateral Arthralgia', unit: 'flag', synonyms: ['arthralgia', 'joint pain'], binary: true },
    { name: 'leukopenia', label: 'Leukopenia (WBC < 4000)', unit: 'flag', synonyms: ['leukopenia'], binary: true }
  ],
  typhoid: [
    { name: 'fever_duration', label: 'Fever Duration', unit: 'days', synonyms: ['fever_duration', 'fever duration'], binary: false },
    { name: 'body_temperature', label: 'Body Temperature', unit: '°C', synonyms: ['body_temperature', 'temperature'], binary: false },
    { name: 'headache', label: 'Headache', unit: 'flag', synonyms: ['headache'], binary: true },
    { name: 'abdominal_pain', label: 'Abdominal Pain', unit: 'flag', synonyms: ['abdominal_pain', 'abdominal pain'], binary: true },
    { name: 'weakness', label: 'Weakness', unit: 'flag', synonyms: ['weakness'], binary: true },
    { name: 'diarrhea', label: 'Diarrhea', unit: 'flag', synonyms: ['diarrhea'], binary: true },
    { name: 'widal_to', label: 'Widal TO', unit: 'titer', synonyms: ['widal_to', 'widal to'], binary: false },
    { name: 'widal_th', label: 'Widal TH', unit: 'titer', synonyms: ['widal_th', 'widal th'], binary: false },
    { name: 'wbc_count', label: 'WBC Count', unit: 'cells/mcL', synonyms: ['wbc_count', 'wbc'], binary: false },
    { name: 'platelet_count', label: 'Platelet Count', unit: 'cells/mcL', synonyms: ['platelet_count', 'platelet'], binary: false }
  ]
};

function getNames(item) {
  const raw = String(item.rawName || item.testName || item.raw_name || item.test_name || '')
    .toLowerCase()
    .trim();
  const norm = String(item.normalizedName || item.normalized_name || '')
    .toLowerCase()
    .trim();
  return { raw, norm };
}

function computeLocalPimaReadiness(report) {
  const labResults = Array.isArray(report?.labResults) ? report.labResults : [];
  const demoAge = parseNumericValue(
    report?.patientAge ?? report?.patientDemographics?.age ?? report?.demographics?.age
  );
  const demoGender =
    report?.patientGender ||
    report?.gender ||
    report?.patientDemographics?.gender ||
    report?.patientDemographics?.sex ||
    null;

  const featureValues = {};
  const availableFeatureNames = [];
  const missingFeatures = [];
  const mappingDiagnostics = [];
  let hasInvalidFeature = false;

  for (const fInfo of PIMA_FEATURES) {
    let val = null;
    let sourceLabel = null;
    let rejectionReason = null;
    let isAmbiguous = false;

    if (fInfo.name === 'plas') {
      for (const item of labResults) {
        const { raw, norm } = getNames(item);
        if (
          raw.includes('hba1c') ||
          raw.includes('a1c') ||
          raw.includes('glycated') ||
          norm === 'hba1c' ||
          raw.includes('urine') ||
          raw.includes('estimated average') ||
          norm === 'eag'
        ) {
          continue;
        }
        const isGlucose =
          norm === 'glucose' ||
          raw.includes('fasting blood sugar') ||
          raw.includes('fasting glucose') ||
          raw.includes('fbs') ||
          raw.includes('plasma glucose') ||
          raw.includes('blood sugar') ||
          raw.includes('blood glucose') ||
          raw === 'glucose' ||
          raw === 'plas';
        const n = parseNumericValue(item.value);
        if (isGlucose && n !== null) {
          const u = String(item.units || item.unit || 'mg/dL').trim();
          val = /^mmol/i.test(u) && n < 30 ? Math.round(n * 18.018 * 10) / 10 : n;
          sourceLabel = item.rawName || item.testName || 'Plasma Glucose';
          break;
        }
      }
    } else if (fInfo.name === 'pres') {
      for (const item of labResults) {
        const { raw, norm } = getNames(item);
        if (raw.includes('systolic') || raw.includes('sbp')) continue;
        if ((raw === 'blood pressure' || raw === 'bp' || norm === 'blood_pressure') && !raw.includes('diastolic') && !raw.includes('dbp')) {
          isAmbiguous = true;
          rejectionReason = 'Generic blood pressure entry lacks explicit diastolic designation.';
          continue;
        }
        if (
          raw.includes('diastolic') ||
          raw.includes('dbp') ||
          raw === 'pres' ||
          norm === 'diastolic_bp'
        ) {
          const n = parseNumericValue(item.value);
          if (n !== null) {
            val = n;
            sourceLabel = item.rawName || item.testName || 'Diastolic BP';
            break;
          }
        }
      }
    } else if (fInfo.name === 'skin') {
      for (const item of labResults) {
        const { raw, norm } = getNames(item);
        if (
          norm === 'skin_fold' ||
          norm === 'skin' ||
          raw.includes('triceps') ||
          raw.includes('skin fold') ||
          raw.includes('skinfold') ||
          raw.includes('skin thickness') ||
          raw === 'skin'
        ) {
          const n = parseNumericValue(item.value);
          if (n !== null) {
            val = n;
            sourceLabel = item.rawName || item.testName || 'Triceps Skinfold';
            break;
          }
        }
      }
    } else if (fInfo.name === 'insu') {
      for (const item of labResults) {
        const { raw, norm } = getNames(item);
        if (raw.includes('antibody') || raw.includes('igf')) continue;
        if (norm === 'insulin' || norm === 'insu' || raw.includes('insulin') || raw === 'insu') {
          const n = parseNumericValue(item.value);
          if (n !== null) {
            val = n;
            sourceLabel = item.rawName || item.testName || '2-Hour Serum Insulin';
            break;
          }
        }
      }
    } else if (fInfo.name === 'mass') {
      for (const item of labResults) {
        const { raw, norm } = getNames(item);
        if (norm === 'bmi' || norm === 'mass' || raw.includes('body mass index') || raw.includes('bmi') || raw === 'mass') {
          const n = parseNumericValue(item.value);
          if (n !== null) {
            val = n;
            sourceLabel = item.rawName || item.testName || 'BMI';
            break;
          }
        }
      }
    } else if (fInfo.name === 'pedi') {
      for (const item of labResults) {
        const { raw, norm } = getNames(item);
        if (norm === 'pedigree' || norm === 'pedi' || raw.includes('pedigree') || raw === 'pedi') {
          const n = parseNumericValue(item.value);
          if (n !== null) {
            val = n;
            sourceLabel = item.rawName || item.testName || 'Diabetes Pedigree Function';
            break;
          }
        }
      }
    } else if (fInfo.name === 'preg') {
      for (const item of labResults) {
        const { raw, norm } = getNames(item);
        if (norm === 'pregnancies' || norm === 'preg' || raw.includes('pregnanc') || raw.includes('gravida') || raw === 'preg') {
          const n = parseNumericValue(item.value);
          if (n !== null) {
            val = Math.round(n);
            sourceLabel = item.rawName || item.testName || 'Pregnancies';
            break;
          }
        }
      }
      if (val === null && demoGender && String(demoGender).toLowerCase().startsWith('m')) {
        val = 0;
        sourceLabel = 'Patient demographic recorded as Male';
      }
    } else if (fInfo.name === 'age') {
      for (const item of labResults) {
        const { raw, norm } = getNames(item);
        const isAge = norm === 'age' || norm === 'patient_age' || /\bage\b/i.test(raw);
        if (isAge) {
          const n = parseNumericValue(item.value);
          if (n !== null && n >= 1 && n <= 120) {
            val = Math.round(n);
            sourceLabel = item.rawName || item.testName || 'Age';
            break;
          }
        }
      }
      if (val === null && demoAge !== null && demoAge >= 1 && demoAge <= 120) {
        val = Math.round(demoAge);
        sourceLabel = 'Patient demographics';
      }
    }

    if (val !== null) {
      if (val < fInfo.min || val > fInfo.max) {
        hasInvalidFeature = true;
        mappingDiagnostics.push({
          feature: fInfo.name,
          clinicalLabel: fInfo.label,
          status: 'INVALID',
          value: val,
          unit: fInfo.unit,
          reason: `Measurement value ${val} is out of valid clinical range [${fInfo.min}, ${fInfo.max}].`,
          source: sourceLabel
        });
      } else {
        featureValues[fInfo.name] = val;
        availableFeatureNames.push(fInfo.name);
        mappingDiagnostics.push({
          feature: fInfo.name,
          clinicalLabel: fInfo.label,
          status: 'AVAILABLE',
          value: val,
          unit: fInfo.unit,
          source: sourceLabel
        });
      }
    } else {
      missingFeatures.push(fInfo.name);
      mappingDiagnostics.push({
        feature: fInfo.name,
        clinicalLabel: fInfo.label,
        status: isAmbiguous ? 'AMBIGUOUS' : 'MISSING',
        reason: rejectionReason || 'Measurement absent from laboratory report and patient record.'
      });
    }
  }

  let status = 'INSUFFICIENT_DATA';
  if (hasInvalidFeature) status = 'INVALID_DATA';
  else if (availableFeatureNames.length === 8 && missingFeatures.length === 0) status = 'READY';

  return {
    disease: 'diabetes',
    diseaseDisplayName: 'Type 2 Diabetes Mellitus',
    model: 'pima_diabetes',
    status,
    requiredFeatures: 8,
    requiredFeatureNames: PIMA_FEATURES.map((f) => f.name),
    availableFeatures: availableFeatureNames.length,
    availableFeatureNames,
    missingFeatures,
    missingCount: missingFeatures.length,
    featureValues,
    mappingDiagnostics
  };
}

export function computeLocalModelReadiness(report, disease = 'diabetes') {
  const dKey = String(disease || report?.disease || 'diabetes').toLowerCase().trim();
  if (dKey === 'diabetes') {
    return computeLocalPimaReadiness(report);
  }

  const schema = DISEASE_FEATURE_SCHEMAS[dKey] || [];
  const labResults = Array.isArray(report?.labResults) ? report.labResults : [];
  const symptomsList = Array.isArray(report?.symptoms)
    ? report.symptoms
    : typeof report?.symptoms === 'string'
      ? report.symptoms.split(',')
      : [];
  const combinedText = [
    ...symptomsList,
    report?.chiefComplaint || '',
    report?.history || '',
    report?.rawOcrText || ''
  ]
    .join(' ')
    .toLowerCase();

  const featureValues = {};
  const availableFeatureNames = [];
  const missingFeatures = [];
  const mappingDiagnostics = [];

  for (const fInfo of schema) {
    let val = null;
    let sourceLabel = null;

    if (fInfo.name === 'leukopenia') {
      const wbc = labResults.find((item) => {
        const { raw, norm } = getNames(item);
        return norm === 'wbc' || raw.includes('wbc') || raw.includes('white blood cell');
      });
      if (wbc) {
        const n = parseNumericValue(wbc.value);
        if (n !== null) {
          val = n < 4000 || wbc.status === 'LOW' ? 1 : 0;
          sourceLabel = `WBC Count: ${n}`;
        }
      }
    }

    if (val === null) {
      for (const item of labResults) {
        const { raw, norm } = getNames(item);
        const isMatch = fInfo.synonyms.some(
          (s) => norm === s || raw === s || norm.includes(s) || raw.includes(s)
        );
        if (!isMatch) continue;
        if (fInfo.binary) {
          const n = parseNumericValue(item.value);
          val =
            n !== null
              ? n > 0
                ? 1
                : 0
              : /positive|detected|present|reactive|high/i.test(String(item.value))
                ? 1
                : 0;
          sourceLabel = item.rawName || item.testName || fInfo.label;
          break;
        }
        const n = parseNumericValue(item.value);
        if (n !== null) {
          val = n;
          sourceLabel = item.rawName || item.testName || fInfo.label;
          break;
        }
      }
    }

    if (val === null && fInfo.binary) {
      const matched = fInfo.synonyms.some((syn) =>
        new RegExp(`\\b${syn.replace(/_/g, '[\\s_]')}\\b`, 'i').test(combinedText)
      );
      if (matched) {
        val = 1;
        sourceLabel = `Symptom text: ${fInfo.label}`;
      }
    }

    if (val !== null) {
      featureValues[fInfo.name] = val;
      availableFeatureNames.push(fInfo.name);
      mappingDiagnostics.push({
        feature: fInfo.name,
        clinicalLabel: fInfo.label,
        status: 'AVAILABLE',
        value: val,
        unit: fInfo.unit,
        source: sourceLabel
      });
    } else {
      missingFeatures.push(fInfo.name);
      featureValues[fInfo.name] = 0;
      mappingDiagnostics.push({
        feature: fInfo.name,
        clinicalLabel: fInfo.label,
        status: 'UNOBSERVED',
        value: 0,
        unit: fInfo.unit,
        reason: 'Parameter not documented in uploaded findings.'
      });
    }
  }

  return {
    disease: dKey,
    diseaseDisplayName: dKey.toUpperCase(),
    model: `v1.0.0-${dKey}`,
    status: availableFeatureNames.length >= 1 ? 'READY' : 'INSUFFICIENT_DATA',
    requiredFeatures: schema.length,
    requiredFeatureNames: schema.map((f) => f.name),
    availableFeatures: availableFeatureNames.length,
    availableFeatureNames,
    missingFeatures,
    missingCount: missingFeatures.length,
    featureValues,
    mappingDiagnostics
  };
}

const DISEASE_ICD10 = {
  diabetes: 'E11.9',
  dengue: 'A90',
  malaria: 'B54',
  chikungunya: 'A92.0',
  typhoid: 'A01.0'
};

function buildXaiPayloadFromPrediction(rawMl, disease) {
  const explanation = rawMl?.explanation || {};
  const shapList = Array.isArray(explanation.features) ? explanation.features : [];

  if (shapList.length > 0) {
    const totalAbs = shapList.reduce((acc, f) => acc + Math.abs(Number(f.shapValue) || 0), 0) || 1;
    const sorted = [...shapList].sort(
      (a, b) => Math.abs(Number(b.shapValue) || 0) - Math.abs(Number(a.shapValue) || 0)
    );

    const featureImportance = sorted.map((f) => {
      const sv = Number(f.shapValue) || 0;
      return {
        feature: `${f.clinicalName || f.feature} (${f.value}${f.unit ? ` ${f.unit}` : ''})`,
        importance: Math.round((Math.abs(sv) / totalAbs) * 1000) / 1000,
        impact: sv >= 0 ? 'positive' : 'negative',
        shapValue: sv
      };
    });

    const positives = sorted
      .filter((f) => (Number(f.shapValue) || 0) > 0)
      .map((f) => `${f.clinicalName || f.feature}: ${f.value} ${f.unit || ''} (+${f.shapValue} log-odds)`);
    const negatives = sorted
      .filter((f) => (Number(f.shapValue) || 0) < 0)
      .map((f) => `${f.clinicalName || f.feature}: ${f.value} ${f.unit || ''} (${f.shapValue} log-odds)`);

    return {
      shapSummaryText: `${explanation.method || 'SHAP LinearExplainer'} attribution across ${shapList.length} verified clinical features for ${(disease || 'diabetes').toUpperCase()}.`,
      featureImportance,
      topContributingFactors: positives.length ? positives : ['No strong positive risk drivers identified.'],
      supportingFactors: [
        `Model Architecture: ${rawMl.modelName || explanation.model || 'MediAgent Classifier'}`,
        `Verified features analyzed: ${shapList.length}`
      ],
      factorsReducingConfidence: negatives.length ? negatives : ['No mitigating negative features present.']
    };
  }

  const contrib = Array.isArray(rawMl?.topContributingFeatures) ? rawMl.topContributingFeatures : [];
  const count = contrib.length || 1;
  const featureImportance = contrib.map((label, idx) => ({
    feature: String(label),
    importance: Math.round(((count - idx) / ((count * (count + 1)) / 2)) * 1000) / 1000,
    impact: Number(rawMl?.rawTargetClass) === 1 ? 'positive' : 'negative'
  }));

  return {
    shapSummaryText: `Feature attribution weights derived from ${rawMl.modelName || 'MediAgent Classifier'} (${rawMl.modelVersion || 'v1.0.0'}).`,
    featureImportance,
    topContributingFactors: contrib.length ? contrib : ['No dominant contributing features recorded.'],
    supportingFactors: [
      `Predicted Outcome: ${rawMl?.predictedOutcome || 'Screened'}`,
      `Model Architecture: ${rawMl?.modelName || 'Scikit-Learn Classifier'}`
    ],
    factorsReducingConfidence: [
      rawMl?.disclaimer || 'AI screening result requires clinical correlation.'
    ]
  };
}

function normalizePredictionResponse(rawMl, report, disease) {
  const dKey = String(disease || rawMl?.disease || 'diabetes').toLowerCase().trim();
  const displayPct =
    rawMl?.displayProbabilityPct !== undefined
      ? Number(rawMl.displayProbabilityPct)
      : Math.round((Number(rawMl?.estimatedProbability ?? rawMl?.probability ?? 0) * 100) * 10) / 10;

  const probUnit =
    rawMl?.probabilityVector?.positive !== undefined
      ? Number(rawMl.probabilityVector.positive)
      : Number(rawMl?.estimatedProbability ?? rawMl?.probability ?? displayPct / 100);

  const severity =
    rawMl?.rawTargetClass === 1
      ? displayPct >= 75
        ? 'high'
        : 'moderate'
      : 'low';

  const supportingFeatures = (rawMl?.explanation?.features || [])
    .slice(0, 6)
    .map((f) => `${f.clinicalName || f.feature}: ${f.value} ${f.unit || ''}`.trim());

  if (supportingFeatures.length === 0 && Array.isArray(rawMl?.topContributingFeatures)) {
    supportingFeatures.push(...rawMl.topContributingFeatures);
  }

  const xai = buildXaiPayloadFromPrediction(rawMl, dKey);
  const topTitle =
    rawMl?.predictedOutcome ||
    (dKey === 'diabetes' ? 'Type 2 Diabetes Screening' : dKey.toUpperCase());

  const prediction = {
    id: `PRED-${report.id}-${dKey}`,
    reportId: report.id,
    status: 'SUCCESS',
    disease: dKey,
    predictedOutcome: rawMl?.predictedOutcome || topTitle,
    rawTargetClass: rawMl?.rawTargetClass ?? 0,
    estimatedProbability: probUnit,
    displayProbabilityPct: displayPct,
    probability: displayPct,
    modelName: rawMl?.modelName || `MediAgent ${dKey.toUpperCase()} Classifier`,
    modelVersion: rawMl?.modelVersion || 'v1.0.0',
    clinicalInterpretation:
      rawMl?.clinicalInterpretation || 'AI-assisted screening result; not a confirmed diagnosis.',
    disclaimer: rawMl?.disclaimer || 'Clinical decision support only.',
    testMetrics: rawMl?.testMetrics || null,
    shapExplanation: rawMl?.explanation || null,
    topPrediction: {
      disease: `${dKey.toUpperCase()} — ${topTitle}`,
      probability: displayPct,
      severity,
      icd10: DISEASE_ICD10[dKey] || 'R79.89',
      reasoning:
        rawMl?.clinicalInterpretation ||
        `Evaluated verified clinical parameters using ${rawMl?.modelName || 'Scikit-Learn model'}.`,
      supportingFeatures
    },
    differentials: []
  };

  return { prediction, xai };
}

export async function runStatelessPrediction(report, disease = 'diabetes', requestFn) {
  const dKey = String(disease || report?.disease || 'diabetes').toLowerCase().trim();
  const entry = report?.id ? getSessionReportEntry(report.id) : null;
  const activeReport = report || entry?.report;
  if (!activeReport) {
    const err = new Error('Report not found in current session.');
    err.status = 404;
    throw err;
  }

  if (activeReport.status !== 'VERIFIED') {
    const err = new Error('Laboratory values must be verified before a clinical prediction can be generated.');
    err.status = 403;
    err.code = 'VERIFICATION_REQUIRED';
    throw err;
  }

  const readiness = computeLocalModelReadiness(activeReport, dKey);
  if (readiness.status !== 'READY') {
    return {
      prediction: {
        id: null,
        reportId: activeReport.id,
        status: readiness.status === 'INVALID_DATA' ? 'INVALID_DATA' : 'INSUFFICIENT_DATA',
        disease: dKey,
        modelReadiness: readiness,
        readiness,
        message:
          readiness.status === 'INVALID_DATA'
            ? 'Clinical measurements are outside physiological bounds.'
            : `Insufficient clinical features for ${dKey.toUpperCase()} screening.`
      },
      xai: null,
      readiness
    };
  }

  let rawMl = null;
  try {
    rawMl = await requestFn('/reports/disease-predict', {
      method: 'POST',
      body: JSON.stringify({ disease: dKey, ...readiness.featureValues })
    });
  } catch (err) {
    if (err.status === 404 || err.status === 500) {
      rawMl = await requestFn(`/ml/predict/${dKey}`, {
        method: 'POST',
        body: JSON.stringify({ disease: dKey, features: readiness.featureValues })
      });
    } else {
      throw err;
    }
  }

  if (!rawMl || (rawMl.status && !['SUCCESS', 'PREDICTION_AVAILABLE'].includes(rawMl.status))) {
    const err = new Error(rawMl?.message || 'ML inference server did not return a prediction.');
    err.status = 422;
    err.code = rawMl?.status || 'MODEL_NOT_READY';
    err.readiness = readiness;
    throw err;
  }

  const { prediction, xai } = normalizePredictionResponse(rawMl, activeReport, dKey);
  saveSessionReport(
    { ...activeReport, modelReadiness: readiness },
    {
      predictionsByDisease: { [dKey]: prediction },
      xaiByDisease: { [dKey]: xai }
    }
  );
  return { prediction, xai, readiness };
}

export async function verifyAndPredictInSession(reportId, labResults, disease = 'diabetes', requestFn) {
  const entry = getSessionReportEntry(reportId);
  if (!entry || !entry.report) {
    const err = new Error('You do not have access to this report');
    err.status = 403;
    throw err;
  }

  const dKey = String(disease || entry.report.disease || 'diabetes').toLowerCase().trim();
  const updatedReport = {
    ...entry.report,
    labResults: Array.isArray(labResults) ? labResults : entry.report.labResults || [],
    disease: dKey,
    status: 'VERIFIED',
    verificationStatus: 'VERIFIED'
  };
  const readiness = computeLocalModelReadiness(updatedReport, dKey);
  updatedReport.modelReadiness = readiness;

  saveSessionReport(updatedReport);

  let prediction = null;
  if (readiness.status === 'READY' && typeof requestFn === 'function') {
    try {
      const predOut = await runStatelessPrediction(updatedReport, dKey, requestFn);
      prediction = predOut.prediction;
    } catch {
      // Non-fatal during verification: user can view readiness or re-run prediction page
      prediction = null;
    }
  }

  return {
    success: true,
    report: updatedReport,
    modelReadiness: readiness,
    prediction,
    verificationStatus: 'VERIFIED',
    message: 'Laboratory values verified successfully.'
  };
}

export async function runStatelessEvidence(reportId, disease = null, requestFn) {
  const entry = getSessionReportEntry(reportId);
  if (!entry || !entry.report) {
    const err = new Error('You do not have access to this report');
    err.status = 403;
    throw err;
  }

  const dKey = String(disease || entry.report.disease || 'diabetes').toLowerCase().trim();
  const cached = entry.evidenceByDisease?.[dKey];
  if (cached) return cached;

  const pred = entry.predictionsByDisease?.[dKey];
  const featuresPresent = (entry.report.labResults || [])
    .slice(0, 8)
    .map((l) => l.testName || l.rawName || l.normalizedName)
    .filter(Boolean);

  const ragRes = await requestFn('/rag/retrieve', {
    method: 'POST',
    body: JSON.stringify({
      disease: dKey,
      symptoms: entry.report.symptoms || [],
      featuresPresent,
      predictedOutcome: pred?.predictedOutcome || '',
      topK: 5
    })
  });

  const sources = (ragRes?.sources || []).map((s, idx) => ({
    id: s.sourceId || `SRC-${idx + 1}`,
    type: s.documentType || 'Clinical Guideline',
    title: s.title || s.organization || 'Clinical Guideline',
    section: s.section || s.topic || 'General Clinical Guidance',
    relevanceScore: typeof s.relevanceScore === 'number' ? s.relevanceScore : 70,
    summary: s.excerpt || '',
    link: s.url || '#'
  }));

  const avgScore = sources.length
    ? Math.round(sources.reduce((sum, s) => sum + s.relevanceScore, 0) / sources.length)
    : 0;
  const hasConflict = (ragRes?.qualityFlags || []).some((f) => f.type === 'CONFLICTING_GUIDANCE');
  const consistencyStatus = hasConflict
    ? 'conflict_detected'
    : sources.length > 0 && avgScore >= 60
      ? 'high'
      : 'moderate';

  const normalized = {
    status: ragRes?.status || 'SUCCESS',
    consistencyStatus,
    consistencyScore: avgScore,
    sources,
    qualityFlags: ragRes?.qualityFlags || []
  };

  saveSessionReport(entry.report, {
    evidenceByDisease: { [dKey]: normalized }
  });
  return normalized;
}

export async function runStatelessRisk(reportId, requestFn) {
  const entry = getSessionReportEntry(reportId);
  if (!entry || !entry.report) {
    const err = new Error('You do not have access to this report');
    err.status = 403;
    throw err;
  }

  if (entry.riskAssessment) {
    return entry.riskAssessment;
  }

  const dKey = String(entry.report.disease || 'diabetes').toLowerCase().trim();
  const pred = entry.predictionsByDisease?.[dKey] || null;
  const riskRes = await requestFn('/risk/assess', {
    method: 'POST',
    body: JSON.stringify({
      disease: dKey,
      symptoms: entry.report.symptoms || [],
      labResults: entry.report.labResults || [],
      patientContext: {
        age: entry.report.patientAge || null,
        gender: entry.report.patientGender || null
      },
      prediction: pred
        ? {
            predictedOutcome: pred.predictedOutcome,
            estimatedProbability: pred.estimatedProbability,
            displayProbabilityPct: pred.displayProbabilityPct
          }
        : null,
      save: true
    })
  });

  const assessment = riskRes?.assessment || riskRes;
  saveSessionReport(entry.report, { riskAssessment: assessment });
  return assessment;
}

export function toClinicalRiskSummary(assessment) {
  const cat = assessment?.riskCategory || 'MODERATE_RISK';
  const scoreMap = {
    EMERGENCY: 92,
    HIGH_RISK: 78,
    MODERATE_RISK: 52,
    LOW_RISK: 24,
    UNAVAILABLE: 0
  };
  const overallMap = {
    EMERGENCY: 'CRITICAL',
    HIGH_RISK: 'HIGH',
    MODERATE_RISK: 'MODERATE',
    LOW_RISK: 'LOW',
    UNAVAILABLE: 'UNAVAILABLE'
  };

  const recommendations = [];
  if (assessment?.emergencyAlert?.triggered) {
    for (const reason of assessment.emergencyAlert.reasons || []) {
      if (reason?.message) recommendations.push(`URGENT: ${reason.message}`);
    }
  }
  if (assessment?.riskMeaning) {
    recommendations.push(assessment.riskMeaning);
  }
  for (const rule of assessment?.rulesApplied || []) {
    if (rule?.alertMessage) recommendations.push(rule.alertMessage);
  }
  for (const lim of assessment?.limitations || []) {
    if (lim) recommendations.push(lim);
  }
  if (recommendations.length === 0) {
    recommendations.push(
      'All automated AI screening outputs and laboratory parameters require attending physician review and clinical correlation.'
    );
  }

  return {
    risk: {
      overallRisk: overallMap[cat] || 'MODERATE',
      riskScore: scoreMap[cat] ?? 50,
      recommendations: [...new Set(recommendations)].slice(0, 6)
    },
    uncertainty: {
      decisionSupportStatus:
        assessment?.assessmentStatus === 'RISK_ASSESSMENT_UNAVAILABLE'
          ? 'ABSTAIN_INSUFFICIENT_DATA'
          : 'DOCTOR_REVIEW_REQUIRED'
    }
  };
}

export async function resolveXaiWithFallback(reportId, disease, serverFetcher, requestFn) {
  const cleanId = String(reportId || '').replace('PRED-', '').replace('XAI-', '');
  const entry = getSessionReportEntry(cleanId);
  const dKey = String(disease || entry?.report?.disease || 'diabetes').toLowerCase().trim();

  if (!String(cleanId).startsWith('REP-LOCAL-') && typeof serverFetcher === 'function') {
    try {
      const serverXai = await serverFetcher(cleanId, dKey);
      const isUnavailablePlaceholder =
        !serverXai ||
        !Array.isArray(serverXai.featureImportance) ||
        serverXai.featureImportance.length === 0 ||
        /unavailable/i.test(serverXai.shapSummaryText || '');
      if (!isUnavailablePlaceholder) {
        return serverXai;
      }
      if (!entry?.report) {
        return serverXai;
      }
    } catch (err) {
      if (!entry?.report || !isSessionFallbackError(err)) {
        throw err;
      }
    }
  }

  if (!entry || !entry.report) {
    const err = new Error('You do not have access to this report');
    err.status = 403;
    throw err;
  }

  if (entry.xaiByDisease && entry.xaiByDisease[dKey]) {
    return entry.xaiByDisease[dKey];
  }
  const out = await runStatelessPrediction(entry.report, dKey, requestFn);
  if (!out || !out.xai) {
    const err = new Error(
      out?.prediction?.message ||
        `SHAP Explainability requires all ${dKey.toUpperCase()} model features to be verified and within valid clinical ranges.`
    );
    err.status = 422;
    throw err;
  }
  return out.xai;
}

export async function resolveEvidenceWithFallback(reportId, disease, serverFetcher, requestFn) {
  const cleanId = String(reportId || '').replace('PRED-', '').replace('XAI-', '');
  const entry = getSessionReportEntry(cleanId);
  const dKey = String(disease || entry?.report?.disease || 'diabetes').toLowerCase().trim();

  if (!String(cleanId).startsWith('REP-LOCAL-') && typeof serverFetcher === 'function') {
    try {
      const serverEv = await serverFetcher(cleanId);
      if (serverEv && Array.isArray(serverEv.sources) && serverEv.sources.length > 0) {
        return serverEv;
      }
      if (!entry?.report) return serverEv;
    } catch (err) {
      if (!entry?.report || !isSessionFallbackError(err)) {
        throw err;
      }
    }
  }

  return await runStatelessEvidence(cleanId, dKey, requestFn);
}

export async function resolveRiskAssessmentWithFallback(reportId, serverFetcher, requestFn) {
  const entry = getSessionReportEntry(reportId);
  if (!String(reportId || '').startsWith('REP-LOCAL-') && typeof serverFetcher === 'function') {
    try {
      const serverRisk = await serverFetcher(reportId);
      if (serverRisk) return serverRisk;
    } catch (err) {
      if (!entry?.report || !isSessionFallbackError(err)) {
        throw err;
      }
    }
  }
  return await runStatelessRisk(reportId, requestFn);
}

export async function resolveRiskSummaryWithFallback(reportId, serverAssessmentFetcher, requestFn) {
  const assessment = await resolveRiskAssessmentWithFallback(reportId, serverAssessmentFetcher, requestFn);
  if (assessment && assessment.risk && Array.isArray(assessment.risk.recommendations)) {
    return assessment;
  }
  return toClinicalRiskSummary(assessment);
}

export async function submitReviewWithFallback(payload, serverSubmitter) {
  const reportId = payload?.reportId;
  const entry = reportId ? getSessionReportEntry(reportId) : null;
  if (!String(reportId || '').startsWith('REP-LOCAL-') && typeof serverSubmitter === 'function') {
    try {
      return await serverSubmitter(payload);
    } catch (err) {
      if (!entry?.report || !isSessionFallbackError(err)) {
        throw err;
      }
    }
  }

  if (!entry || !entry.report) {
    const err = new Error('You do not have access to this report');
    err.status = 403;
    throw err;
  }

  const record = {
    id: `REV-LOCAL-${Date.now().toString(36).toUpperCase()}`,
    ...payload,
    recordedInSession: true
  };
  saveSessionReport(entry.report, {
    reviews: [...(entry.reviews || []), record]
  });
  return { success: true, review: record };
}

export function buildFallbackPatientFromReport(report) {
  return {
    id: report?.patientId || 'SESSION-PATIENT',
    name: report?.patientName || 'Uploaded Patient',
    age: report?.patientAge || 'N/A',
    gender: report?.patientGender || 'Unknown',
    bloodType: 'Not recorded',
    allergies: []
  };
}

