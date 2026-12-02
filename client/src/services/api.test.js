/**
 * MediAgent Frontend — API Service Unit Tests
 *
 * Tests the centralized API service (client/src/services/api.js) with mocked fetch.
 * These tests verify request construction, auth header handling, error propagation,
 * and response parsing — no clinical data is fabricated, no real backend is called.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Mock fetch globally
const mockFetch = vi.fn();
global.fetch = mockFetch;

// Mock localStorage
const localStorageMock = (() => {
  let store = {};
  return {
    getItem: vi.fn((key) => store[key] || null),
    setItem: vi.fn((key, value) => {
      store[key] = value;
    }),
    removeItem: vi.fn((key) => {
      delete store[key];
    }),
    clear: vi.fn(() => {
      store = {};
    }),
  };
})();
Object.defineProperty(window, 'localStorage', { value: localStorageMock });

// Mock environment
vi.stubGlobal('import', { meta: { env: { VITE_API_URL: undefined } } });

beforeEach(() => {
  mockFetch.mockClear();
  localStorageMock.getItem.mockReturnValue(null);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('API service — auth token handling', () => {
  it('includes Authorization header when token is present', async () => {
    localStorageMock.getItem.mockReturnValue('test-token-123');

    // Dynamically import after setting up mocks
    const api = await import('./api.js');
    const { request } = api;

    // We can't easily test the private request function directly,
    // so we test through the public service methods
    mockFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ reports: [] }), { status: 200 })
    );

    await api.reportService.list();

    expect(mockFetch).toHaveBeenCalledWith(
      expect.stringContaining('/api/reports'),
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: 'Bearer test-token-123',
        }),
      })
    );
  });

  it('does not include Authorization header when no token', async () => {
    localStorageMock.getItem.mockReturnValue(null);

    const api = await import('./api.js');
    mockFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ reports: [] }), { status: 200 })
    );

    await api.reportService.list();

    const callArgs = mockFetch.mock.calls[0];
    expect(callArgs[1].headers).not.toHaveProperty('Authorization');
  });
});

describe('API service — error propagation', () => {
  it('propagates API errors with status code', async () => {
    const api = await import('./api.js');

    mockFetch.mockResolvedValueOnce(
      new Response(
        JSON.stringify({ error: { message: 'Unauthorized', code: 'AUTH_REQUIRED' } }),
        { status: 401 }
      )
    );

    await expect(api.reportService.list()).rejects.toThrow('Unauthorized');
  });

  it('handles network failures with SERVICE_UNAVAILABLE code', async () => {
    const api = await import('./api.js');

    mockFetch.mockRejectedValueOnce(new TypeError('Failed to fetch'));

    await expect(api.reportService.list()).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
    });
  });

  it('handles empty response body gracefully', async () => {
    const api = await import('./api.js');

    mockFetch.mockResolvedValueOnce(new Response('', { status: 200 }));

    const result = await api.reportService.list();
    expect(result).toEqual([]);
  });
});

describe('API service — IS_DEMO flag', () => {
  it('IS_DEMO is false (no fabricated clinical data)', async () => {
    const api = await import('./api.js');
    expect(api.IS_DEMO).toBe(false);
  });
});

describe('API service — DEMO_PATIENTS is isolated preview data', () => {
  it('DEMO_PATIENTS contains only demo-labelled records', async () => {
    const api = await import('./api.js');
    expect(Array.isArray(api.DEMO_PATIENTS)).toBe(true);
    expect(api.DEMO_PATIENTS.length).toBeGreaterThan(0);
    // All demo patients should have PAT- IDs (isolated prefix)
    for (const patient of api.DEMO_PATIENTS) {
      expect(patient.id.startsWith('PAT-')).toBe(true);
    }
  });
});

describe('API service — clinical ontology', () => {
  it('CLINICAL_ONTOLOGY contains normalized test names', async () => {
    const api = await import('./api.js');
    expect(Array.isArray(api.CLINICAL_ONTOLOGY)).toBe(true);
    const hasGlucose = api.CLINICAL_ONTOLOGY.some(
      (t) => t.normalizedName === 'glucose'
    );
    expect(hasGlucose).toBe(true);
  });
});

describe('API service — reportService.upload validates file', () => {
  it('throws when no file provided', async () => {
    const api = await import('./api.js');

    await expect(
      api.reportService.upload({})
    ).rejects.toThrow(/valid laboratory report file/);
  });
});

describe('API service — formatHttpError', () => {
  it('identifies unconfigured VITE_API_URL on HTTP 405 from static host', async () => {
    const api = await import('./api.js');
    const msg = api.formatHttpError({ status: 405 }, null, 'Invalid email or password');
    expect(msg).toContain('VITE_API_URL');
    expect(msg).toContain('405');
  });

  it('uses backend error message when returned in JSON', async () => {
    const api = await import('./api.js');
    const msg = api.formatHttpError(
      { status: 401 },
      { error: { message: 'Invalid email or password' } },
      'Fallback'
    );
    expect(msg).toBe('Invalid email or password');
  });

  it('identifies backend wake-up state on HTTP 503', async () => {
    const api = await import('./api.js');
    const msg = api.formatHttpError({ status: 503 }, null, 'Fallback');
    expect(msg).toContain('waking up');
    expect(msg).toContain('503');
  });
});

describe('API service — session-scoped fallback on legacy 403', () => {
  it('allows getById only for session-uploaded report of current user and rejects foreign report IDs with 403', async () => {
    localStorageMock.getItem.mockImplementation((key) => {
      if (key === 'mediagent_token') return 'tok-user-A';
      if (key === 'mediagent_doctor') return JSON.stringify({ id: 'DOC-A', email: 'a@example.com' });
      return null;
    });

    const api = await import('./api.js');
    const { clearSessionReportCache } = await import('./sessionReportFallback.js');
    clearSessionReportCache();

    // 1. Upload succeeds (201) -> caches report under DOC-A session
    const uploadedReport = {
      id: 'REP-UP-100',
      filename: 'glucose.png',
      status: 'EXTRACTED_PENDING_VERIFICATION',
      disease: 'diabetes',
      labResults: [
        { testName: 'Fasting Blood Glucose', normalizedName: 'glucose', value: 148, units: 'mg/dL' },
        { testName: 'HbA1c', normalizedName: 'hba1c', value: 7.4, units: '%' },
        { testName: 'Estimated Average Glucose', normalizedName: 'eag', value: 166, units: 'mg/dL' }
      ]
    };
    mockFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ success: true, report: uploadedReport }), { status: 201 })
    );

    const file = new File(['dummy'], 'glucose.png', { type: 'image/png' });
    await api.reportService.upload({ file, disease: 'diabetes' });

    // 2. GET /reports/REP-UP-100 hits 403 on stale backend -> falls back cleanly for same user
    mockFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: { message: 'You do not have access to this report' } }), { status: 403 })
    );
    const resolved = await api.reportService.getById('REP-UP-100', 'diabetes');
    expect(resolved.id).toBe('REP-UP-100');
    expect(resolved.modelReadiness.featureValues.plas).toBe(148);

    // 3. Foreign report REP-OTHER hits 403 -> MUST STILL REJECT with 403
    mockFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: { message: 'You do not have access to this report' } }), { status: 403 })
    );
    await expect(api.reportService.getById('REP-OTHER', 'diabetes')).rejects.toThrow(/You do not have access/);

    // 4. Different logged-in user DOC-B hits 403 -> MUST NOT read DOC-A cached report
    localStorageMock.getItem.mockImplementation((key) => {
      if (key === 'mediagent_token') return 'tok-user-B';
      if (key === 'mediagent_doctor') return JSON.stringify({ id: 'DOC-B', email: 'b@example.com' });
      return null;
    });
    mockFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: { message: 'You do not have access to this report' } }), { status: 403 })
    );
    await expect(api.reportService.getById('REP-UP-100', 'diabetes')).rejects.toThrow(/You do not have access/);

    clearSessionReportCache();
  });

  it('verifies lab results via stateless /reports/disease-predict, /rag/retrieve, and /risk/assess on legacy 403', async () => {
    localStorageMock.getItem.mockImplementation((key) => {
      if (key === 'mediagent_token') return 'tok-user-A';
      if (key === 'mediagent_doctor') return JSON.stringify({ id: 'DOC-A' });
      return null;
    });

    const api = await import('./api.js');
    const { saveSessionReport, clearSessionReportCache } = await import('./sessionReportFallback.js');
    clearSessionReportCache();

    const fullLabs = [
      { testName: 'Pregnancies', normalizedName: 'pregnancies', value: 2, units: 'count' },
      { testName: 'Plasma Glucose', normalizedName: 'glucose', value: 148, units: 'mg/dL' },
      { testName: 'Diastolic BP', normalizedName: 'diastolic_bp', value: 86, units: 'mmHg' },
      { testName: 'Triceps Skinfold', normalizedName: 'skin_fold', value: 35, units: 'mm' },
      { testName: '2-Hour Insulin', normalizedName: 'insulin', value: 160, units: 'uU/mL' },
      { testName: 'BMI', normalizedName: 'bmi', value: 33.6, units: 'kg/m2' },
      { testName: 'Pedigree', normalizedName: 'pedigree', value: 0.627, units: 'score' },
      { testName: 'Age', normalizedName: 'age', value: 50, units: 'years' }
    ];

    saveSessionReport({
      id: 'REP-STATELESS-1',
      filename: 'full.png',
      disease: 'diabetes',
      status: 'EXTRACTED_PENDING_VERIFICATION',
      labResults: fullLabs
    });

    // PUT /lab-results -> 403, then POST /reports/disease-predict -> 200
    mockFetch
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { message: 'You do not have access to this report' } }), { status: 403 })
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            success: true,
            disease: 'diabetes',
            status: 'SUCCESS',
            predictedOutcome: 'Positive',
            rawTargetClass: 1,
            estimatedProbability: 0.78,
            displayProbabilityPct: 78.0,
            probabilityVector: { negative: 0.22, positive: 0.78 },
            modelName: 'MediAgent Pima Diabetes Classifier',
            modelVersion: 'v2.0.0-pima-diabetes',
            clinicalInterpretation: 'AI-assisted screening result; not a confirmed diagnosis.',
            explanation: {
              method: 'SHAP LinearExplainer',
              model: 'Logistic Regression',
              features: [
                { feature: 'plas', clinicalName: 'Plasma Glucose', value: 148, unit: 'mg/dL', shapValue: 0.65 },
                { feature: 'age', clinicalName: 'Age', value: 50, unit: 'years', shapValue: -0.15 }
              ]
            }
          }),
          { status: 200 }
        )
      );

    const verifyRes = await api.reportService.updateLabResults('REP-STATELESS-1', fullLabs, 'diabetes');
    expect(verifyRes.verificationStatus).toBe('VERIFIED');
    expect(verifyRes.prediction.status).toBe('SUCCESS');
    expect(verifyRes.prediction.topPrediction.probability).toBe(78);

    // list() merges session-uploaded reports when backend GET /reports returns []
    mockFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ success: true, reports: [] }), { status: 200 })
    );
    const listed = await api.reportService.list();
    expect(listed.some((r) => r.id === 'REP-STATELESS-1')).toBe(true);

    // getPrediction() returns SUCCESS cleanly on 403
    mockFetch.mockResolvedValueOnce(new Response(JSON.stringify({ message: 'Forbidden' }), { status: 403 }));
    const predGet = await api.predictionService.getPrediction('REP-STATELESS-1', 'diabetes');
    expect(predGet.status).toBe('SUCCESS');
    expect(predGet.topPrediction.probability).toBe(78);

    // XAI -> resolved from verified prediction SHAP weights in 0..1 normalized scale
    const xaiRes = await api.sessionFallbackService.getXAI('REP-STATELESS-1', 'diabetes');
    expect(xaiRes.featureImportance[0].importance).toBeLessThanOrEqual(1);
    expect(xaiRes.featureImportance[0].impact).toBe('positive');

    // Evidence -> POST /rag/retrieve on 403
    mockFetch
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: 'Forbidden' } }), { status: 403 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            status: 'SUCCESS',
            sources: [
              {
                sourceId: 'ADA-2025',
                title: 'ADA Standards of Care',
                documentType: 'Clinical Guideline',
                section: 'Diagnosis',
                relevanceScore: 88,
                excerpt: 'Fasting plasma glucose >= 126 mg/dL diagnostic criteria.',
                url: 'https://diabetesjournals.org'
              }
            ],
            qualityFlags: []
          }),
          { status: 200 }
        )
      );

    const evRes = await api.sessionFallbackService.getEvidence('REP-STATELESS-1', 'diabetes');
    expect(evRes.sources.length).toBe(1);
    expect(evRes.consistencyStatus).toBe('high');

    clearSessionReportCache();
  });

  it('parses canonical diabetes biomarkers deterministically without conflating HbA1c or systolic BP', async () => {
    const { parseClinicalOcrText } = await import('./clientOcrFallback.js');
    const sampleOcr = [
      'Patient Name: Priya Nair',
      'Age: 50 years',
      'Gender: Female',
      'Fasting Blood Glucose: 148 mg/dL',
      'HbA1c: 7.4 %',
      'Estimated Average Glucose (eAG): 166 mg/dL',
      'Blood Pressure: 134/86 mmHg',
      'Body Mass Index (BMI): 33.6 kg/m2',
      '2-Hour Serum Insulin: 168 uU/mL',
      'Triceps Skinfold Thickness: 35 mm',
      'Diabetes Pedigree Function: 0.627 score',
      'Pregnancies: 3'
    ].join('\n');

    const { labResults, demographics } = parseClinicalOcrText(sampleOcr);
    expect(demographics.age).toBe(50);
    expect(demographics.gender).toBe('Female');
    const byNorm = Object.fromEntries(labResults.map((l) => [l.normalizedName, l.value]));
    expect(byNorm.glucose).toBe(148);
    expect(byNorm.hba1c).toBe(7.4);
    expect(byNorm.eag).toBe(166);
    expect(byNorm.diastolic_bp).toBe(86);
    expect(byNorm.systolic_bp).toBe(134);
    expect(byNorm.bmi).toBe(33.6);
    expect(byNorm.insulin).toBe(168);
    expect(byNorm.skin_fold).toBe(35);
    expect(byNorm.pedigree).toBe(0.627);
    expect(byNorm.pregnancies).toBe(3);
  });

  it('preserves compact high-contrast PNG lab reports untouched without lossy JPEG downscaling', async () => {
    const { optimizeImageForUpload } = await import('./clientOcrFallback.js');
    const crispPng = new File([new Uint8Array(70 * 1024)], 'canonical_lab.png', { type: 'image/png' });
    const out = await optimizeImageForUpload(crispPng);
    expect(out).toBe(crispPng);
    expect(out.type).toBe('image/png');
  });

  it('recovers from HTTP 504 on updateLabResults by verifying and predicting via stateless backend endpoints', async () => {
    localStorageMock.getItem.mockImplementation((key) => {
      if (key === 'mediagent_token') return 'tok-user-504';
      if (key === 'mediagent_doctor') return JSON.stringify({ id: 'DOC-504' });
      return null;
    });

    const api = await import('./api.js');
    const { saveSessionReport, clearSessionReportCache } = await import('./sessionReportFallback.js');
    clearSessionReportCache();

    const labs = [
      { testName: 'Pregnancies', normalizedName: 'pregnancies', value: 3, units: 'count' },
      { testName: 'Plasma Glucose', normalizedName: 'glucose', value: 148, units: 'mg/dL' },
      { testName: 'Diastolic BP', normalizedName: 'diastolic_bp', value: 78, units: 'mmHg' },
      { testName: 'Triceps Skinfold', normalizedName: 'skin_fold', value: 32, units: 'mm' },
      { testName: '2-Hour Insulin', normalizedName: 'insulin', value: 135, units: 'uU/mL' },
      { testName: 'BMI', normalizedName: 'bmi', value: 31.4, units: 'kg/m2' },
      { testName: 'Pedigree', normalizedName: 'pedigree', value: 0.584, units: 'score' },
      { testName: 'Age', normalizedName: 'age', value: 45, units: 'years' }
    ];

    saveSessionReport({
      id: 'REP-504-TEST',
      filename: 'test.png',
      disease: 'diabetes',
      status: 'EXTRACTED_PENDING_VERIFICATION',
      labResults: labs
    });

    mockFetch
      .mockResolvedValueOnce(new Response(JSON.stringify({ message: 'Gateway timeout' }), { status: 504 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            success: true,
            disease: 'diabetes',
            status: 'SUCCESS',
            predictedOutcome: 'Positive',
            rawTargetClass: 1,
            estimatedProbability: 0.72,
            displayProbabilityPct: 72.0,
            probabilityVector: { negative: 0.28, positive: 0.72 },
            modelName: 'MediAgent Pima Diabetes Classifier',
            modelVersion: 'v2.0.0-pima-diabetes'
          }),
          { status: 200 }
        )
      );

    const res = await api.reportService.updateLabResults('REP-504-TEST', labs, 'diabetes');
    expect(res.verificationStatus).toBe('VERIFIED');
    expect(res.prediction.topPrediction.probability).toBe(72);

    clearSessionReportCache();
  });

  it('sends Authorization header on healthCompanionService.sendChat and formats object errors cleanly', async () => {
    localStorageMock.getItem.mockImplementation((key) => {
      if (key === 'mediagent_token') return 'tok-companion-1';
      return null;
    });

    const api = await import('./api.js');
    mockFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ success: true, reply: 'Chikungunya is a viral fever...' }), { status: 200 })
    );

    const okRes = await api.healthCompanionService.sendChat({ message: 'What is Chikungunya?' });
    expect(okRes.reply).toContain('Chikungunya');
    expect(mockFetch).toHaveBeenCalledWith(
      expect.stringContaining('/api/health-companion/chat'),
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: 'Bearer tok-companion-1'
        })
      })
    );

    mockFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: { code: 'AUTH_REQUIRED', message: 'Authentication required' } }), { status: 401 })
    );
    await expect(api.healthCompanionService.sendChat({ message: 'Hi' })).rejects.toThrow('Authentication required');
  });
});
