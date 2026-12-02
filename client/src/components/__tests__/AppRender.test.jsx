/**
 * MediAgent Frontend — App & Public Navigation Render Smoke Tests
 *
 * Ensures the landing page, Navbar, public routes, and root App shell render
 * without uncaught runtime ReferenceErrors (e.g., undefined state/props).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import Navbar from '../Navbar';
import Sidebar from '../Sidebar';
import App from '../../App';
import ClinicalReportPage from '../../pages/app/ClinicalReportPage';
import { saveSessionReport, clearSessionReportCache } from '../../services/sessionReportFallback';

describe('Navbar and App root rendering', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    window.history.pushState({}, '', '/');
    HTMLCanvasElement.prototype.getContext = vi.fn(() => ({
      clearRect: vi.fn(),
      beginPath: vi.fn(),
      arc: vi.fn(),
      fill: vi.fn(),
      stroke: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      createRadialGradient: vi.fn(() => ({ addColorStop: vi.fn() })),
      createLinearGradient: vi.fn(() => ({ addColorStop: vi.fn() })),
    }));
  });

  it('renders Navbar without optional doctor/onLogout props', () => {
    render(
      <Navbar
        activePage="home"
        onNavigate={vi.fn()}
        onEnterApp={vi.fn()}
      />
    );
    expect(screen.getByText('MediAgent')).toBeDefined();
    expect(screen.getByText('Doctor Login')).toBeDefined();
    expect(screen.getByText('Register')).toBeDefined();
  });

  it('renders Navbar with authenticated doctor and logout CTA', () => {
    render(
      <Navbar
        activePage="about"
        onNavigate={vi.fn()}
        onEnterApp={vi.fn()}
        doctor={{ name: 'Jane Doe' }}
        onLogout={vi.fn()}
      />
    );
    expect(screen.getByText('Dr. Jane Doe')).toBeDefined();
    expect(screen.getByText('Dashboard')).toBeDefined();
    expect(screen.getByText('Logout')).toBeDefined();
  });

  it('renders App landing page cleanly when no auth token is present', async () => {
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText(/Launch Interactive Diagnostic Engine/i)).toBeDefined();
    });
    expect(screen.getAllByText('MediAgent').length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText('Doctor Login')).toBeDefined();
  });

  it('redirects protected routes cleanly to LoginPage when unauthenticated', async () => {
    window.history.pushState({}, '', '/?page=dashboard');
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText('Sign in to access clinical dashboard')).toBeDefined();
    });
  });

  it('excludes Analysis Progress and Trends & Comparison from Sidebar navigation', () => {
    render(
      <Sidebar
        active="dashboard"
        onNavigate={vi.fn()}
        collapsed={false}
        onToggle={vi.fn()}
        doctor={{ name: 'Jane Doe', role: 'doctor' }}
        onLogout={vi.fn()}
        onGoPublic={vi.fn()}
      />
    );
    expect(screen.queryByText('Analysis Progress')).toBeNull();
    expect(screen.queryByText('Trends & Comparison')).toBeNull();
    expect(screen.getByText('Clinical Report')).toBeDefined();
  });

  it('renders ClinicalReportPage cleanly using session report and risk recommendations', async () => {
    localStorage.setItem('mediagent_token', 'tok-clinical-render');
    localStorage.setItem('mediagent_doctor', JSON.stringify({ id: 'DOC-CLIN-1', name: 'Dr. Render' }));
    clearSessionReportCache();

    saveSessionReport(
      {
        id: 'REP-LOCAL-CR1',
        filename: 'clinical_panel.png',
        uploadDate: '2026-12-02',
        ocrConfidence: 88,
        status: 'VERIFIED',
        disease: 'diabetes',
        labResults: [
          { id: 'L1', testName: 'Plasma Glucose', normalizedName: 'glucose', value: 148, units: 'mg/dL', status: 'HIGH' }
        ]
      },
      {
        predictionsByDisease: {
          diabetes: {
            id: 'PRED-REP-LOCAL-CR1',
            status: 'SUCCESS',
            predictedOutcome: 'Positive',
            topPrediction: {
              disease: 'DIABETES — Positive',
              probability: 64.2,
              icd10: 'E11.9'
            },
            differentials: []
          }
        },
        xaiByDisease: {
          diabetes: {
            topContributingFactors: ['Plasma Glucose: 148 mg/dL (+0.65 log-odds)']
          }
        },
        evidenceByDisease: {
          diabetes: {
            consistencyStatus: 'high',
            consistencyScore: 82,
            sources: [{ id: 'ADA-1', title: 'ADA Standards of Care', relevanceScore: 82 }]
          }
        },
        riskAssessment: {
          assessmentStatus: 'COMPLETED',
          riskCategory: 'HIGH_RISK',
          riskMeaning: 'Elevated glycemic marker requires physician follow-up.',
          rulesApplied: [{ alertMessage: 'Confirm elevated fasting plasma glucose clinically.' }],
          limitations: ['Screening prototype only.']
        }
      }
    );

    render(<ClinicalReportPage reportId="REP-LOCAL-CR1" onNavigate={vi.fn()} />);
    await waitFor(() => {
      expect(screen.getAllByText(/Clinical Decision-Support Report/i).length).toBeGreaterThanOrEqual(1);
      expect(screen.getByText(/DIABETES — Positive/i)).toBeDefined();
      expect(screen.getByText(/Confirm elevated fasting plasma glucose clinically\./i)).toBeDefined();
    });

    clearSessionReportCache();
    localStorage.removeItem('mediagent_token');
    localStorage.removeItem('mediagent_doctor');
  });
});
