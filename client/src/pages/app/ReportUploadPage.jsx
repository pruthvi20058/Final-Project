import React, { useState, useEffect } from 'react';
import DemoBanner from '../../components/DemoBanner';
import SafetyDisclaimer from '../../components/SafetyDisclaimer';
import { reportService, patientService } from '../../services/api';

export default function ReportUploadPage({ onNavigate, onStartAnalysis }) {
  const [file, setFile] = useState(null);
  const [filePreview, setFilePreview] = useState(null);
  const [patients, setPatients] = useState([]);
  const [patientId, setPatientId] = useState('');
  const [disease, setDisease] = useState('');
  const [symptoms, setSymptoms] = useState('');
  const [history, setHistory] = useState('');
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [errorMessage, setErrorMessage] = useState('');
  const [uploadProgress, setUploadProgress] = useState(0);
  const [uploadStage, setUploadStage] = useState('Uploading file...');

  // Downscale oversized smartphone/camera images (> 1600px) in-browser before upload
  // so Render's low-CPU container completes OCR quickly instead of hitting 504 timeouts.
  const prepareImageForUpload = async (inputFile) => {
    if (!inputFile || !inputFile.type || !inputFile.type.startsWith('image/')) {
      return inputFile;
    }
    try {
      const bitmap = await new Promise((resolve, reject) => {
        const img = new Image();
        const url = URL.createObjectURL(inputFile);
        img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
        img.onerror = (e) => { URL.revokeObjectURL(url); reject(e); };
        img.src = url;
      });
      const maxDim = 2200;
      if (bitmap.width <= 2400 && bitmap.height <= 2400) {
        return inputFile;
      }
      const scale = Math.min(maxDim / bitmap.width, maxDim / bitmap.height);
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(bitmap.width * scale);
      canvas.height = Math.round(bitmap.height * scale);
      const ctx = canvas.getContext('2d');
      ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png', 0.92));
      if (!blob || blob.size >= inputFile.size) return inputFile;
      const baseName = inputFile.name.replace(/\.[^.]+$/, '') || 'report';
      return new File([blob], `${baseName}.png`, { type: 'image/png' });
    } catch {
      return inputFile;
    }
  };

  useEffect(() => {
    let mounted = true;
    async function loadPatients() {
      try {
        const data = await patientService.list();
        if (mounted && Array.isArray(data)) {
          setPatients(data);
        }
      } catch {
        // Patient list fetch non-fatal
      }
    }
    loadPatients();
    return () => { mounted = false; };
  }, []);

  const handleFileDrop = (e) => {
    e.preventDefault();
    setErrorMessage('');
    const droppedFile = e.dataTransfer && e.dataTransfer.files ? e.dataTransfer.files[0] : e.target.files[0];
    if (droppedFile) {
      setFile(droppedFile);
      if (droppedFile.type.startsWith('image/')) {
        const reader = new FileReader();
        reader.onload = () => setFilePreview(reader.result);
        reader.readAsDataURL(droppedFile);
      } else {
        setFilePreview(null);
      }
    }
  };

  const handleAnalyze = async () => {
    setErrorMessage('');
    setUploadProgress(0);
    if (!file) {
      setErrorMessage('Please select a laboratory report file (PDF, JPG, PNG) first.');
      return;
    }

    setIsAnalyzing(true);
    let progressTimer = null;
    try {
      setUploadStage('Optimizing document & uploading...');
      setUploadProgress(15);
      const uploadFile = await prepareImageForUpload(file);

      setUploadProgress(30);
      setUploadStage('Extracting laboratory values via OCR...');
      progressTimer = setInterval(() => {
        setUploadProgress(prev => (prev < 88 ? prev + 6 : prev));
      }, 1500);

      let result;
      try {
        result = await reportService.upload({
          file: uploadFile,
          patientId,
          disease,
          symptoms,
          history
        });
      } catch (firstErr) {
        // Retry once automatically on transient 502/503/504 cold-start or OCR warmup timeout
        if (firstErr && (firstErr.status === 502 || firstErr.status === 503 || firstErr.status === 504)) {
          setUploadStage('Backend waking up — retrying OCR upload...');
          setUploadProgress(40);
          await new Promise(r => setTimeout(r, 2000));
          result = await reportService.upload({
            file: uploadFile,
            patientId,
            disease,
            symptoms,
            history
          });
        } else {
          throw firstErr;
        }
      }

      clearInterval(progressTimer);
      setUploadStage('Analysis complete!');
      setUploadProgress(100);

      setIsAnalyzing(false);
      if (onStartAnalysis && result.report) {
        onStartAnalysis(result.report);
      }
    } catch (err) {
      if (progressTimer) clearInterval(progressTimer);
      setIsAnalyzing(false);
      setUploadProgress(0);
      setErrorMessage(err.message || 'Unable to connect to the MediAgent backend server. Please check your connection.');
    }
  };

  return (
    <div className="fade-in">
      <DemoBanner />
      <div className="page-header" style={{ marginTop: 16 }}>
        <h2>📤 Upload Laboratory Report</h2>
        <p>Upload a patient laboratory document (JPG, PNG, PDF) for backend OCR extraction, ML disease classification, and RAG decision support.</p>
      </div>

      <SafetyDisclaimer compact />

      {errorMessage && (
        <div style={{
          background: 'rgba(239, 68, 68, 0.15)', border: '1px solid rgba(239, 68, 68, 0.4)',
          borderRadius: 'var(--radius-md)', padding: '14px 18px', color: '#fca5a5',
          fontSize: '0.88rem', fontWeight: 600, marginBottom: 20, display: 'flex', alignItems: 'center', gap: 10
        }}>
          <span>⚠️ {errorMessage}</span>
        </div>
      )}

      {isAnalyzing && (
        <div style={{ marginBottom: 20 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 6 }}>
            <span style={{ fontSize: '0.78rem', color: 'var(--text-secondary)' }}>{uploadStage}</span>
            <span style={{ fontSize: '0.78rem', color: 'var(--text-primary)', fontWeight: 600 }}>{uploadProgress}%</span>
          </div>
          <div style={{
            height: 8, background: 'rgba(255,255,255,0.06)', borderRadius: 4, overflow: 'hidden'
          }}>
            <div style={{
              height: '100%', width: `${uploadProgress}%`,
              background: 'linear-gradient(90deg, var(--accent-primary), var(--accent-secondary))',
              transition: 'width 0.3s ease'
            }} />
          </div>
        </div>
      )}

      <div className="grid-2" style={{ marginTop: 10 }}>
        {/* LEFT: DRAG AND DROP ZONE */}
        <div className="card">
          <h4 style={{ color: '#fff', marginBottom: 16 }}>1. Select Laboratory Report File</h4>

          <div
            onDragOver={e => e.preventDefault()}
            onDrop={handleFileDrop}
            onClick={() => document.getElementById('report-file-input').click()}
            style={{
              border: '2px dashed var(--accent-primary)', borderRadius: 'var(--radius-lg)',
              padding: '40px 20px', textAlign: 'center', cursor: 'pointer',
              background: 'rgba(0, 212, 170, 0.03)', transition: 'var(--transition)'
            }}
          >
            <div style={{ fontSize: '3rem', marginBottom: 12 }}>📄</div>
            <h3 style={{ fontSize: '1.1rem', color: '#fff', marginBottom: 6 }}>
              Drop laboratory report here
            </h3>
            <p style={{ fontSize: '0.86rem', color: 'var(--text-secondary)', marginBottom: 16 }}>
              or <span style={{ color: '#00d4aa', fontWeight: 600, textDecoration: 'underline' }}>Browse files</span> from your device
            </p>

            <span style={{ fontSize: '0.72rem', color: 'var(--text-tertiary)', display: 'block' }}>
              Supported Formats: JPG, JPEG, PNG, PDF (Max file size: 15 MB)
            </span>
          </div>
          <input
            id="report-file-input"
            type="file"
            accept="image/*,.pdf"
            style={{ display: 'none' }}
            onChange={handleFileDrop}
          />

          {file && (
            <div style={{
              marginTop: 20, padding: 14, background: 'var(--bg-secondary)',
              border: '1px solid var(--border-color)', borderRadius: 'var(--radius-md)'
            }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                  <span style={{ fontSize: '1.4rem' }}>{file.type.includes('pdf') ? '📕' : '🖼️'}</span>
                  <div>
                    <strong style={{ fontSize: '0.88rem', color: '#fff', display: 'block' }}>{file.name}</strong>
                    <span style={{ fontSize: '0.75rem', color: 'var(--text-tertiary)' }}>{(file.size / 1024).toFixed(1)} KB</span>
                  </div>
                </div>
                <button className="btn btn-secondary" style={{ padding: '4px 10px', fontSize: '0.75rem' }} onClick={() => { setFile(null); setFilePreview(null); }}>
                  Remove
                </button>
              </div>
              {filePreview && (
                <div style={{ marginTop: 12, textAlign: 'center' }}>
                  <img src={filePreview} alt="Upload preview" style={{ maxHeight: 180, maxWidth: '100%', borderRadius: 6, border: '1px solid var(--border-color)' }} />
                </div>
              )}
            </div>
          )}
        </div>

        {/* RIGHT: OPTIONAL METADATA */}
        <div className="card">
          <h4 style={{ color: '#fff', marginBottom: 16 }}>2. Patient & Clinical Context (Optional)</h4>

          <div className="form-group" style={{ marginBottom: 14 }}>
            <label style={{ fontSize: '0.82rem', color: 'var(--text-secondary)' }}>Target Clinical Disease Module</label>
            <select className="form-select" value={disease} onChange={e => setDisease(e.target.value)}>
              <option value="">Auto-Detect from Lab Document / File Name</option>
              <option value="chikungunya">🦴 Chikungunya Arboviral Disease (ICD-10: A92.0)</option>
              <option value="dengue">🩸 Dengue Fever (ICD-10: A90)</option>
              <option value="malaria">🦟 Malaria (ICD-10: B54)</option>
              <option value="typhoid">🌡️ Typhoid Fever (ICD-10: A01.0)</option>
              <option value="diabetes">🩺 Type 2 Diabetes Mellitus (ICD-10: E11.9)</option>
            </select>
          </div>

          <div className="form-group" style={{ marginBottom: 14 }}>
            <label style={{ fontSize: '0.82rem', color: 'var(--text-secondary)' }}>Patient Identification</label>
            <select className="form-select" value={patientId} onChange={e => setPatientId(e.target.value)}>
              <option value="">Auto-Detect from Lab Document / Unspecified</option>
              {patients.map(p => (
                <option key={p.id} value={p.id}>
                  {p.id} — {p.name || 'Unnamed Patient'}
                </option>
              ))}
            </select>
            {patients.length === 0 && (
              <p style={{ fontSize: '0.75rem', color: 'var(--text-tertiary)', marginTop: 6 }}>
                No patients registered. Create a patient record first.
              </p>
            )}
          </div>

          <div className="form-group" style={{ marginBottom: 14 }}>
            <label style={{ fontSize: '0.82rem', color: 'var(--text-secondary)' }}>Presenting Symptoms</label>
            <textarea className="form-input" rows={2} value={symptoms} onChange={e => setSymptoms(e.target.value)} placeholder="e.g. fatigue, polyuria, blurred vision..." />
          </div>

          <div className="form-group" style={{ marginBottom: 20 }}>
            <label style={{ fontSize: '0.82rem', color: 'var(--text-secondary)' }}>Relevant Medical History</label>
            <textarea className="form-input" rows={2} value={history} onChange={e => setHistory(e.target.value)} placeholder="e.g. Type 2 Diabetes, Hypertension..." />
          </div>

          <div style={{ display: 'flex', gap: 12 }}>
            <button className="btn btn-secondary" style={{ flex: 1 }} onClick={() => onNavigate('dashboard')}>
              Cancel
            </button>
            <button className="btn btn-primary" style={{ flex: 2 }} onClick={handleAnalyze} disabled={isAnalyzing}>
              {isAnalyzing ? '⏳ Running OCR & ML Pipeline...' : '🤖 Upload & Run ML Pipeline →'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
