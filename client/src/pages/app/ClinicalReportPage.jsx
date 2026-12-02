import React, { useState, useEffect } from 'react';
import DemoBanner from '../../components/DemoBanner';
import SafetyDisclaimer from '../../components/SafetyDisclaimer';
import StatusBadge from '../../components/StatusBadge';
import { reportService, patientService, predictionService, sessionFallbackService } from '../../services/api';
import { buildFallbackPatientFromReport, getSessionReportEntry } from '../../services/sessionReportFallback';

export default function ClinicalReportPage({ reportId = null, onNavigate }) {
  const [report, setReport] = useState(null);
  const [patient, setPatient] = useState(null);
  const [pred, setPred] = useState(null);
  const [xai, setXai] = useState(null);
  const [evidence, setEvidence] = useState(null);
  const [riskData, setRiskData] = useState(null);
  const [predNotice, setPredNotice] = useState(null);
  const [errorMsg, setErrorMsg] = useState(null);
  const [noReport, setNoReport] = useState(false);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let mounted = true;
    async function loadAll() {
      try {
        setLoading(true);
        setErrorMsg(null);
        setPredNotice(null);
        setNoReport(false);

        let targetId = reportId;
        if (!targetId) {
          const allReports = await reportService.list().catch(() => []);
          if (Array.isArray(allReports) && allReports.length > 0) {
            targetId = allReports[0].id;
          }
        }

        if (!targetId) {
          if (mounted) {
            setNoReport(true);
            setLoading(false);
          }
          return;
        }

        const rep = await reportService.getById(targetId);
        let pat = null;
        if (rep?.patientId) {
          pat = await patientService.getById(rep.patientId).catch(() => null);
        }
        if (!pat) {
          pat = buildFallbackPatientFromReport(rep);
        }

        const disease = rep.disease || 'diabetes';
        const [predSettled, xaiSettled, evSettled, riskSettled] = await Promise.allSettled([
          predictionService.getPrediction(rep.id, disease),
          sessionFallbackService.getXAI(rep.id, disease),
          sessionFallbackService.getEvidence(rep.id, disease),
          sessionFallbackService.getRiskSummary(rep.id)
        ]);

        const resolvedPred = predSettled.status === 'fulfilled' ? predSettled.value : null;
        const resolvedXai = xaiSettled.status === 'fulfilled' ? xaiSettled.value : null;
        const resolvedEv = evSettled.status === 'fulfilled' ? evSettled.value : null;
        const resolvedRisk = riskSettled.status === 'fulfilled' ? riskSettled.value : null;

        let notice = null;
        if (predSettled.status === 'rejected') {
          notice = predSettled.reason?.message || 'Verification or complete clinical features required for ML screening.';
        } else if (resolvedPred && resolvedPred.status && resolvedPred.status !== 'SUCCESS') {
          notice = resolvedPred.message || `ML prediction status: ${resolvedPred.status}`;
        }

        if (mounted) {
          setReport(rep);
          setPatient(pat);
          setPred(resolvedPred);
          setXai(resolvedXai);
          setEvidence(resolvedEv || { consistencyStatus: 'moderate', consistencyScore: 0, sources: [] });
          setRiskData(
            resolvedRisk || {
              risk: {
                overallRisk: 'MODERATE',
                riskScore: 50,
                recommendations: ['Complete physician verification and clinical correlation before clinical action.']
              },
              uncertainty: { decisionSupportStatus: 'DOCTOR_REVIEW_REQUIRED' }
            }
          );
          setPredNotice(notice);
          setErrorMsg(null);
          setLoading(false);
        }
      } catch (err) {
        if (mounted) {
          setErrorMsg(err.message || 'Unable to connect to the MediAgent server. Please try again.');
          setLoading(false);
        }
      }
    }
    loadAll();
    return () => { mounted = false; };
  }, [reportId]);

  if (noReport) {
    return (
      <div className="fade-in" style={{ padding: 48, textAlign: 'center', maxWidth: 620, margin: '40px auto' }}>
        <div className="card" style={{ background: 'var(--bg-secondary)', padding: 36 }}>
          <div style={{ fontSize: '3rem', marginBottom: 12 }}>📄</div>
          <h3 style={{ color: '#fff', marginBottom: 10 }}>No Laboratory Report Selected</h3>
          <p style={{ color: 'var(--text-secondary)', marginBottom: 24, fontSize: '0.9rem' }}>
            Upload a laboratory report or choose an existing report from the directory to generate a 13-section Clinical Decision-Support Report.
          </p>
          <div style={{ display: 'flex', justifyContent: 'center', gap: 12 }}>
            <button className="btn btn-primary" onClick={() => onNavigate && onNavigate('upload')}>
              📤 Upload Lab Report
            </button>
            <button className="btn btn-secondary" onClick={() => onNavigate && onNavigate('reports')}>
              📋 View Reports List
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (errorMsg) {
    return (
      <div className="fade-in" style={{ padding: 40, textAlign: 'center' }}>
        <div style={{ fontSize: '3rem', marginBottom: 12 }}>🔌</div>
        <h3 style={{ color: '#ef4444', marginBottom: 12 }}>Unable to load clinical report</h3>
        <p style={{ color: 'var(--text-secondary)', marginBottom: 24 }}>{errorMsg}</p>
        <div style={{ display: 'flex', justifyContent: 'center', gap: 12 }}>
          <button className="btn btn-secondary" onClick={() => onNavigate && onNavigate('reports')}>
            📋 Reports List
          </button>
          <button className="btn btn-primary" onClick={() => window.location.reload()}>
            Retry ↻
          </button>
        </div>
      </div>
    );
  }

  if (loading || !report || !patient || !riskData) {
    return (
      <div className="fade-in" style={{ padding: 40, textAlign: 'center' }}>
        <div className="spinner" style={{ margin: '0 auto 16px' }} />
        <p style={{ color: 'var(--text-secondary)' }}>Compiling 13-Section Multimodal Clinical Report...</p>
      </div>
    );
  }

  const risk = riskData?.risk || { overallRisk: 'MODERATE', riskScore: 50, recommendations: [] };
  const uncertainty = riskData?.uncertainty || { decisionSupportStatus: 'DOCTOR_REVIEW_REQUIRED' };
  const recommendations = Array.isArray(risk.recommendations) ? risk.recommendations : [];
  const labResults = Array.isArray(report.labResults) ? report.labResults : [];
  const topPred = pred?.topPrediction || null;
  const differentials = Array.isArray(pred?.differentials) ? pred.differentials : [];
  const topShapFactors = Array.isArray(xai?.topContributingFactors) ? xai.topContributingFactors : [];
  const evidenceSources = Array.isArray(evidence?.sources) ? evidence.sources : [];
  const consistencyStatus = String(evidence?.consistencyStatus || 'moderate').toUpperCase();
  const consistencyScore = evidence?.consistencyScore ?? 0;
  const sessionReviews = getSessionReportEntry(report.id)?.reviews || [];
  const latestReview = sessionReviews.length > 0 ? sessionReviews[sessionReviews.length - 1] : null;

  const handlePrint = () => {
    window.print();
  };

  return (
    <div className="fade-in">
      <DemoBanner />
      <div className="page-header" style={{ marginTop: 16, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <div>
          <h2>📄 Clinical Decision-Support Report</h2>
          <p>Comprehensive 13-section AI-assisted report for: <strong style={{ color: '#00d4aa' }}>{report.filename}</strong></p>
        </div>
        <div style={{ display: 'flex', gap: 10 }}>
          <button className="btn btn-secondary" onClick={handlePrint}>
            🖨️ Print / Save PDF
          </button>
          <button className="btn btn-primary" onClick={() => onNavigate('review')}>
            🩺 Open Doctor Review Panel →
          </button>
        </div>
      </div>

      <div className="card" style={{ background: '#090d16', border: '1px solid var(--border-color)', padding: 32 }}>
        {/* REPORT HEADER */}
        <div style={{ borderBottom: '2px solid var(--accent-primary)', paddingBottom: 16, marginBottom: 24, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <span style={{ fontSize: '1.8rem' }}>⚕️</span>
              <h1 style={{ fontSize: '1.6rem', color: '#fff', margin: 0 }}>MEDIAGENT</h1>
            </div>
            <span style={{ fontSize: '0.75rem', color: '#00d4aa', fontWeight: 700, letterSpacing: '0.08em' }}>
              MULTIMODAL CLINICAL DECISION-SUPPORT REPORT
            </span>
          </div>
          <div style={{ textAlign: 'right', fontSize: '0.78rem', color: 'var(--text-tertiary)' }}>
            <div>Report ID: <strong>{report.id}</strong></div>
            <div>Generated: {report.uploadDate || 'Today'}</div>
            <div>Status: <StatusBadge status={report.status} /></div>
          </div>
        </div>

        <SafetyDisclaimer />

        {/* SECTION 1: PATIENT SUMMARY */}
        <div style={{ marginBottom: 24 }}>
          <h3 style={{ color: '#00d4aa', fontSize: '1.05rem', borderBottom: '1px solid var(--border-color)', paddingBottom: 6, marginBottom: 12 }}>
            1. Patient Summary
          </h3>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 12, fontSize: '0.84rem' }}>
            <div><span style={{ color: 'var(--text-tertiary)' }}>Name:</span> <strong style={{ color: '#fff' }}>{patient.name}</strong></div>
            <div><span style={{ color: 'var(--text-tertiary)' }}>ID / Age / Gender:</span> <strong style={{ color: '#fff' }}>{patient.id} / {patient.age}y / {patient.gender}</strong></div>
            <div><span style={{ color: 'var(--text-tertiary)' }}>Blood Group:</span> <strong style={{ color: '#fff' }}>{patient.bloodType || 'Not recorded'}</strong></div>
            <div><span style={{ color: 'var(--text-tertiary)' }}>Allergies:</span> <strong style={{ color: '#ef4444' }}>{(patient.allergies || []).join(', ') || 'None'}</strong></div>
          </div>
        </div>

        {/* SECTION 2 & 3: LAB & ABNORMAL FINDINGS */}
        <div style={{ marginBottom: 24 }}>
          <h3 style={{ color: '#00d4aa', fontSize: '1.05rem', borderBottom: '1px solid var(--border-color)', paddingBottom: 6, marginBottom: 12 }}>
            2 & 3. Extracted Laboratory Findings & Abnormal Highlights ({report.filename})
          </h3>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.84rem', marginBottom: 12 }}>
            <thead>
              <tr style={{ borderBottom: '1px solid var(--border-color)', color: 'var(--text-secondary)', textAlign: 'left' }}>
                <th style={{ padding: 6 }}>Test Parameter</th>
                <th style={{ padding: 6 }}>Result</th>
                <th style={{ padding: 6 }}>Units</th>
                <th style={{ padding: 6 }}>Reference Range</th>
                <th style={{ padding: 6 }}>Status</th>
              </tr>
            </thead>
            <tbody>
              {labResults.map((r, idx) => {
                const stLower = String(r.status || 'NORMAL').toLowerCase();
                return (
                  <tr key={r.id || idx} style={{ borderBottom: '1px solid var(--border-color)' }}>
                    <td style={{ padding: 6, color: '#fff' }}>{r.testName}</td>
                    <td style={{ padding: 6, fontWeight: 700, color: stLower === 'high' || stLower === 'critical' ? '#ef4444' : stLower === 'low' ? '#f59e0b' : '#10b981' }}>{r.value}</td>
                    <td style={{ padding: 6, color: 'var(--text-secondary)' }}>{r.units || r.unit || '—'}</td>
                    <td style={{ padding: 6, color: 'var(--text-tertiary)' }}>{r.referenceRange || '—'}</td>
                    <td style={{ padding: 6 }}><StatusBadge status={r.status || 'NORMAL'} /></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        {/* SECTION 4 & 5: EXTRACTION CONFIDENCE & TOP PREDICTIONS */}
        <div style={{ marginBottom: 24 }}>
          <h3 style={{ color: '#00d4aa', fontSize: '1.05rem', borderBottom: '1px solid var(--border-color)', paddingBottom: 6, marginBottom: 12 }}>
            4 & 5. OCR Confidence & Top Disease Risk Probabilities
          </h3>
          <div style={{ background: 'var(--bg-elevated)', padding: 16, borderRadius: 8, fontSize: '0.86rem', marginBottom: 12 }}>
            <div>OCR Character Extraction Confidence: <strong>{report.ocrConfidence ?? 'N/A'}%</strong></div>
            {topPred ? (
              <>
                <div style={{ marginTop: 6, color: '#ef4444', fontWeight: 700 }}>
                  Primary Differential: {topPred.disease} ({topPred.probability}% probability, ICD-10: {topPred.icd10})
                </div>
                <div style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', marginTop: 4 }}>
                  Secondary Differentials: {differentials.map(d => `${d.disease} (${d.probability}%)`).join('; ') || 'None'}
                </div>
              </>
            ) : (
              <div style={{ marginTop: 8, color: '#f59e0b', display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10 }}>
                <span>⚠️ {predNotice || 'Verify laboratory values on Extraction Verification to generate ML risk probabilities.'}</span>
                <button className="btn btn-secondary" style={{ fontSize: '0.76rem', padding: '4px 10px' }} onClick={() => onNavigate('extraction')}>
                  Go to Verification →
                </button>
              </div>
            )}
          </div>
        </div>

        {/* SECTION 6 & 7: EXPLAINABILITY & MEDICAL EVIDENCE */}
        <div style={{ marginBottom: 24 }}>
          <h3 style={{ color: '#00d4aa', fontSize: '1.05rem', borderBottom: '1px solid var(--border-color)', paddingBottom: 6, marginBottom: 12 }}>
            6 & 7. SHAP Explainability & RAG Medical Evidence Citations
          </h3>
          <div style={{ fontSize: '0.82rem', color: 'var(--text-secondary)', marginBottom: 10 }}>
            <strong>Dominant SHAP Factors:</strong> {topShapFactors.length > 0 ? topShapFactors.join(' | ') : 'Pending verified ML feature attribution.'}
          </div>
          <div style={{ fontSize: '0.82rem', color: 'var(--text-secondary)' }}>
            <strong>Clinical Guidelines Cited:</strong> {evidenceSources.length > 0 ? evidenceSources.map(s => `${s.title} (${s.relevanceScore}% match)`).join('; ') : 'No guidelines retrieved yet.'}
          </div>
        </div>

        {/* SECTION 8, 9, 10: CONSISTENCY, RISK & UNCERTAINTY */}
        <div style={{ marginBottom: 24 }}>
          <h3 style={{ color: '#00d4aa', fontSize: '1.05rem', borderBottom: '1px solid var(--border-color)', paddingBottom: 6, marginBottom: 12 }}>
            8, 9 & 10. Evidence Consistency, Risk Level & Uncertainty Metrics
          </h3>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 12, fontSize: '0.84rem' }}>
            <div style={{ background: 'var(--bg-elevated)', padding: 12, borderRadius: 8 }}>
              <span style={{ color: 'var(--text-tertiary)' }}>Evidence Consistency:</span>
              <strong style={{ display: 'block', color: '#10b981' }}>{consistencyStatus} ({consistencyScore}%)</strong>
            </div>
            <div style={{ background: 'var(--bg-elevated)', padding: 12, borderRadius: 8 }}>
              <span style={{ color: 'var(--text-tertiary)' }}>Calculated Risk Score:</span>
              <strong style={{ display: 'block', color: risk.overallRisk === 'HIGH' || risk.overallRisk === 'CRITICAL' ? '#ef4444' : '#f59e0b' }}>{risk.overallRisk} ({risk.riskScore}/100)</strong>
            </div>
            <div style={{ background: 'var(--bg-elevated)', padding: 12, borderRadius: 8 }}>
              <span style={{ color: 'var(--text-tertiary)' }}>Decision Support Status:</span>
              <strong style={{ display: 'block', color: '#00d4aa' }}>{uncertainty.decisionSupportStatus}</strong>
            </div>
          </div>
        </div>

        {/* SECTION 11 & 12: SUGGESTED NEXT STEPS */}
        <div style={{ marginBottom: 24 }}>
          <h3 style={{ color: '#00d4aa', fontSize: '1.05rem', borderBottom: '1px solid var(--border-color)', paddingBottom: 6, marginBottom: 12 }}>
            11 & 12. Clinical Rationale & Suggested Next Steps
          </h3>
          <div style={{ fontSize: '0.84rem', color: 'var(--text-secondary)', lineHeight: 1.6 }}>
            {recommendations.map((rec, idx) => (
              <div key={idx}>• {rec}</div>
            ))}
          </div>
        </div>

        {/* SECTION 13: DOCTOR REVIEW Persisted Status */}
        <div style={{ borderTop: '1px dashed var(--border-color)', paddingTop: 16 }}>
          <h3 style={{ color: '#fff', fontSize: '1rem', marginBottom: 6 }}>13. Attending Physician Review & Signature</h3>
          {latestReview ? (
            <p style={{ fontSize: '0.82rem', color: '#10b981' }}>
              ✓ Reviewed by <strong>{latestReview.doctorName || 'Attending Physician'}</strong> — Decision: <strong>{String(latestReview.decision || '').toUpperCase()}</strong> ({latestReview.timestamp ? new Date(latestReview.timestamp).toLocaleString() : 'Recorded'})
            </p>
          ) : (
            <p style={{ fontSize: '0.8rem', color: 'var(--text-tertiary)' }}>
              Status: Pending Attending Physician Signature. Final diagnostic decision must be recorded in the Doctor Review Panel.
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
