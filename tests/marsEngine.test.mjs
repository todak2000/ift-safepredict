import { describe, test, expect } from '@jest/globals';

import { predict, jerauldKazemi, chen2024Gmdh } from '../src/logic/predict.js';
import { marsSubcritical, marsSupercritical } from '../src/logic/marsEngine.js';
import { scaleFeatures, minMaxScale, DOMAIN_BOUNDS } from '../src/logic/scalers.js';
import { computeADStatus, HALF_WIDTH, Q_TEST, EV_COVERAGE_80 } from '../src/logic/qaValidator.js';
import { H_STAR } from '../src/logic/hatMatrix.js';
import { co2Density, computeDrho } from '../src/logic/eosEngine.js';
import { runDeterministicWorkflow, sanitizeExecutiveNarrative } from '../src/logic/agentEngine.js';
import { formatThroatRadius } from '../src/logic/presetsData.js';
import { parseCSV, batchPredict } from '../src/logic/batchPredict.js';
import { cleanScientificText, parseExecutiveBlocks, toPdfSafeText, tokenizeRichScientific } from '../src/logic/formatText.js';

const bounds = (regime) => DOMAIN_BOUNDS[regime];

describe('scalers: MinMax bounds match training scaler', () => {
  test('boundary values scale to exactly ±1 (sub)', () => {
    const sub = bounds('sub');
    for (const [, [min, max]] of Object.entries(sub)) {
      expect(minMaxScale(min, min, max)).toBeCloseTo(-1, 10);
      expect(minMaxScale(max, min, max)).toBeCloseTo(1, 10);
    }
  });

  test('boundary values scale to exactly ±1 (sup)', () => {
    const sup = bounds('sup');
    for (const [, [min, max]] of Object.entries(sup)) {
      expect(minMaxScale(min, min, max)).toBeCloseTo(-1, 10);
      expect(minMaxScale(max, min, max)).toBeCloseTo(1, 10);
    }
  });

  test('x_CH4/x_N2 bounds use mol/mol scale (max 0.890 / 0.7636)', () => {
    expect(bounds('sub').x_CH4[1]).toBeCloseTo(0.890, 10);
    expect(bounds('sub').x_N2[1]).toBeCloseTo(0.7636, 10);
    expect(bounds('sup').x_CH4[1]).toBeCloseTo(0.890, 10);
    expect(bounds('sup').x_N2[1]).toBeCloseTo(0.7636, 10);
  });
});

describe('eosEngine: Volume-translated Peng-Robinson + Rowe-Chou EOS', () => {
  test('matches NIST Span-Wagner CO2 densities across gas & supercritical states', () => {
    expect(co2Density(5.2, 305.15)).toBeCloseTo(0.133, 1);
    expect(co2Density(10.0, 323.0)).toBeCloseTo(0.383, 2);
    expect(co2Density(21.41, 373.15)).toBeCloseTo(0.503, 1);
    expect(co2Density(44.85, 407.21)).toBeCloseTo(0.710, 1);
  });

  test('computeDrho returns consistent positive density difference', () => {
    const r = computeDrho(18.0, 363.15, 0.44);
    expect(r.drho).toBeCloseTo(0.5482, 3);
    expect(r.rho_brine).toBeGreaterThan(r.rho_co2);
    expect(r.eosEstimated).toBe(true);
  });
});

describe('marsEngine & hatMatrix', () => {
  test('subcritical & supercritical references return finite physical IFT', () => {
    const sSub = scaleFeatures({ Pr: 2.35, Tr: 1.56, MCM: 2.45, BCM: 0.75, x_CH4: 0.445, x_N2: 0.3818, drho_sq: 0.65 }, 'sub');
    sSub.CH4_bin = 1; sSub.BCM_bin = -1; sSub.N2_bin = -1;
    expect(marsSubcritical(sSub)).toBeGreaterThan(10);

    const sSup = scaleFeatures({ Pr: 2.034, Tr: 1.095, MCM: 1.0, BCM: 0.0, x_CH4: 0, x_N2: 0, drho_sq: 0.1225 }, 'sup');
    sSup.BCM_bin = -1; sSup.CH4_bin = -1; sSup.N2_bin = -1;
    expect(marsSupercritical(sSup)).toBeGreaterThan(10);
  });

  test('h* = 3(p+1)/n matches thesis values and gates GREEN / AMBER / RED', () => {
    expect(H_STAR.sub).toBeCloseTo(3 * 11 / 965, 5);
    expect(H_STAR.sup).toBeCloseTo(3 * 11 / 1417, 5);

    const sGrn = scaleFeatures({ Pr: 1.3962, Tr: 1.0193, MCM: 0.6, BCM: 0, x_CH4: 0, x_N2: 0, drho_sq: 0.3916 * 0.3916 }, 'sup');
    sGrn.BCM_bin = -1; sGrn.CH4_bin = -1; sGrn.N2_bin = -1;
    expect(computeADStatus(sGrn, 'sup').adStatus).toBe('GREEN');
  });
});

describe('W1: LOCO split-conformal half-widths replace EV-fitted UIF', () => {
  test('HALF_WIDTH matches Paper 3 §8.4 LOCO values (pure & impure, 80% & 95%)', () => {
    expect(HALF_WIDTH.sub.pure.p80).toBeCloseTo(4.06, 2);
    expect(HALF_WIDTH.sub.pure.p95).toBeCloseTo(7.43, 2);
    expect(HALF_WIDTH.sub.impure.p80).toBeCloseTo(12.54, 2);
    expect(HALF_WIDTH.sub.impure.p95).toBeCloseTo(19.86, 2);
    expect(HALF_WIDTH.sup.pure.p80).toBeCloseTo(3.92, 2);
    expect(HALF_WIDTH.sup.pure.p95).toBeCloseTo(8.13, 2);
    expect(HALF_WIDTH.sup.impure.p80).toBeCloseTo(12.76, 2);
    expect(HALF_WIDTH.sup.impure.p95).toBeCloseTo(19.29, 2);
    expect(Q_TEST.sub.p80).toBeCloseTo(2.69, 2);
    expect(Q_TEST.sup.p80).toBeCloseTo(2.25, 2);
    expect(EV_COVERAGE_80.sub).toContain('75.3%');
    expect(EV_COVERAGE_80.sup).toContain('100%');
  });
});

describe('predict: Synchronized Case Studies & W1-W3 Interval/Status Checks', () => {
  test('Sleipner: Supercritical p50=30.87 GREEN, ±3.92 mN/m (80%), not boundary-adjacent', () => {
    const r = predict({ P: 10.30, T: 310.15, drho: 0.3916, MCM: 0.60, BCM: 0, x_CH4: 0, x_N2: 0, brineType: 'NaCl' });
    expect(r.regime).toBe('sup');
    expect(r.isNearCritical).toBe(false);
    expect(r.isBoundaryAdjacent).toBe(false);
    expect(r.p50).toBeCloseTo(30.87, 2);
    expect(r.halfWidth80).toBeCloseTo(3.92, 2);
    expect(r.p90).toBeCloseTo(30.87 - 3.92, 1);
    expect(r.p10).toBeCloseTo(30.87 + 3.92, 1);
    expect(r.status).toBe('GREEN');
    expect(r.jkPrediction).not.toBeNull();
    expect(r.jkPrediction).toBeCloseTo(31.92, 0);
    const regChk = r.checks.find(c => c.id === 'regime');
    expect(regChk.detail).toContain('unambiguous');
    expect(regChk.detail).not.toContain('boundary-adjacent');
  });

  test('In Salah (MCM=0.44, EOS drho=0.5482): Supercritical p50=30.54 GREEN, ±3.92 mN/m', () => {
    const r = predict({ P: 18.00, T: 363.15, drho: 0.5482, MCM: 0.44, BCM: 0, x_CH4: 0, x_N2: 0, brineType: 'NaCl' });
    expect(r.regime).toBe('sup');
    expect(r.p50).toBeCloseTo(30.54, 2);
    expect(r.halfWidth80).toBeCloseTo(3.92, 2);
    expect(r.status).toBe('GREEN');
    expect(r.jkPrediction).not.toBeNull();
    expect(r.jkPrediction).toBeCloseTo(31.24, 0);
  });

  test('Peterhead subcritical: p50=44.05, ±4.06 mN/m (80% LOCO pure), GREEN or AMBER (leverage only)', () => {
    const r = predict({ P: 5.20, T: 305.15, drho: 0.9169, MCM: 1.50, BCM: 0, x_CH4: 0, x_N2: 0, brineType: 'NaCl' });
    expect(r.regime).toBe('sub');
    expect(r.p50).toBeCloseTo(44.05, 2);
    expect(['GREEN', 'AMBER']).toContain(r.status);
    expect(r.halfWidth80).toBeCloseTo(4.06, 2);
    expect(r.p10).toBeCloseTo(44.05 + 4.06, 1);
    expect(r.p90).toBeCloseTo(44.05 - 4.06, 1);
    expect(r.message).not.toContain('4.21');
    const portChk = r.checks.find(c => c.id === 'portability');
    expect(portChk.label).toBe('Cross-campaign interval');
    expect(portChk.detail).toContain('75.3%');
    expect(r.jkPrediction).not.toBeNull();
    expect(Math.abs(r.jkPrediction - 43.35)).toBeLessThan(1.0);
  });

  test('W3: Subcritical pure CO2 at 120 °C, 5 MPa is RED (above 110 °C, not calibrated)', () => {
    const r = predict({ P: 5.0, T: 393.15, drho: 0.85, MCM: 0.5, BCM: 0, x_CH4: 0, x_N2: 0, brineType: 'NaCl' });
    expect(r.regime).toBe('sub');
    expect(r.subSparseHighT).toBe(true);
    expect(r.status).toBe('RED');
    expect(r.message).toContain('not calibrated');
  });

  test('W12: UAE 10,865 ft (134 °C) in supArtefactBand, RED', () => {
    const r = predict({ P: 44.85, T: 407.21, drho: 0.3941, MCM: 1.90, BCM: 0, x_CH4: 0, x_N2: 0, brineType: 'NaCl' });
    expect(r.supArtefactBand).toBe(true);
    expect(r.status).toBe('RED');
    expect(r.message).toContain('fitting artefact');
    expect(r.message).toContain('1.29 to 1.36');
  });

  test('W12: Supercritical 130 °C, 20 MPa is RED due to artefact band (any pressure)', () => {
    const r = predict({ P: 20.0, T: 403.15, drho: 0.50, MCM: 0.60, BCM: 0, x_CH4: 0, x_N2: 0, brineType: 'NaCl' });
    expect(r.supArtefactBand).toBe(true);
    expect(r.status).toBe('RED');
  });

  test('W3: Supercritical impure 25 mol% CH4, 60 °C, 20 MPa is AMBER with ±12.76 mN/m', () => {
    const r = predict({ P: 20.0, T: 333.15, drho: 0.45, MCM: 0.50, BCM: 0, x_CH4: 0.25, x_N2: 0, brineType: 'NaCl' });
    expect(r.regime).toBe('sup');
    expect(r.isImpure).toBe(true);
    expect(r.status).toBe('AMBER');
    expect(r.halfWidth80).toBeCloseTo(12.76, 2);
    expect(r.message).toContain('Chen et al. (2024)');
    expect(r.chenPrediction).not.toBeNull();
  });
});

describe('W15: Physics-test warnings (W12-W14)', () => {
  test('Sup, 15 mol% CH4, 100 °C, 20 MPa -> RED (Tr = 1.299, band W12)', () => {
    const r = predict({ P: 20.0, T: 373.15, drho: 0.45, MCM: 0, BCM: 0, x_CH4: 0.15, x_N2: 0 });
    expect(r.regime).toBe('sup');
    expect(r.Tr).toBeCloseTo(1.299, 2);
    expect(r.supArtefactBand).toBe(true);
    expect(r.status).toBe('RED');
  });

  test('Sup, 30 mol% N2, 60 °C, 20 MPa -> RED (Tr = 1.328, band W12)', () => {
    const r = predict({ P: 20.0, T: 333.15, drho: 0.45, MCM: 0, BCM: 0, x_CH4: 0, x_N2: 0.30 });
    expect(r.regime).toBe('sup');
    expect(r.Tr).toBeCloseTo(1.328, 2);
    expect(r.supArtefactBand).toBe(true);
    expect(r.status).toBe('RED');
  });

  test('Sup, pure CO2, 130 °C, 20 MPa -> RED (band, unchanged)', () => {
    const r = predict({ P: 20.0, T: 403.15, drho: 0.50, MCM: 0, BCM: 0, x_CH4: 0, x_N2: 0 });
    expect(r.supArtefactBand).toBe(true);
    expect(r.status).toBe('RED');
  });

  test('Sub, 10 mol% CH4, 10 °C, 20 MPa -> RED (P above 6.52 MPa for subcritical CH4, W13)', () => {
    const r = predict({ P: 20.0, T: 283.15, drho: 0.80, MCM: 0, BCM: 0, x_CH4: 0.10, x_N2: 0 });
    expect(r.regime).toBe('sub');
    expect(r.impureOutOfData).toBe(true);
    expect(r.status).toBe('RED');
    expect(r.message).toContain('607 mN/m');
  });

  test('Sup, 5 mol% N2, 60 °C, 20 MPa -> AMBER (below 24.15 mol% N2, W13)', () => {
    const r = predict({ P: 20.0, T: 333.15, drho: 0.45, MCM: 0, BCM: 0, x_CH4: 0, x_N2: 0.05 });
    expect(r.regime).toBe('sup');
    expect(r.impureOutOfData).toBe(false);
    expect(r.status).toBe('AMBER');
    expect(r.message).toContain('24.15 mol%');
  });

  test('Sup, 30 mol% N2, 1 mol/kg NaCl, 40 °C, 20 MPa -> RED (N2 data are water only, W13)', () => {
    const r = predict({ P: 20.0, T: 313.15, drho: 0.45, MCM: 1.0, BCM: 0, x_CH4: 0, x_N2: 0.30 });
    expect(r.regime).toBe('sup');
    expect(r.impureOutOfData).toBe(true);
    expect(r.status).toBe('RED');
  });

  test('Sub, pure CO2, 25 °C, 15 MPa -> AMBER (liquid CO2, W14)', () => {
    const r = predict({ P: 15.0, T: 298.15, drho: 0.25, MCM: 0, BCM: 0, x_CH4: 0, x_N2: 0 });
    expect(r.regime).toBe('sub');
    expect(r.liquidCO2).toBe(true);
    expect(r.status).toBe('AMBER');
    expect(r.message).toContain('Liquid CO₂');
  });

  test('Sub, pure CO2, 50 °C, 3 MPa -> GREEN (unless leverage) (gas, inside all checks)', () => {
    const r = predict({ P: 3.0, T: 323.15, drho: 0.93, MCM: 0, BCM: 0, x_CH4: 0, x_N2: 0 });
    expect(r.regime).toBe('sub');
    expect(r.liquidCO2).toBe(false);
    expect(['GREEN', 'AMBER']).toContain(r.status);
    if (r.adStatus === 'GREEN') {
      expect(r.status).toBe('GREEN');
    }
  });
});

describe('F7: Jerauld & Kazemi (2022) correlation', () => {
  test('pure CO2 cases match Paper 3 Table 8 within 1.0 mN/m (PR vs CoolProp EoS density tolerance)', () => {
    // Sleipner
    const r1 = predict({ P: 10.30, T: 310.15, drho: 0.3916, MCM: 0.60, BCM: 0, x_CH4: 0, x_N2: 0 });
    expect(Math.abs(r1.jkPrediction - 31.92)).toBeLessThan(1.0);

    // In Salah
    const r2 = predict({ P: 18.00, T: 363.15, drho: 0.5482, MCM: 0.44, BCM: 0, x_CH4: 0, x_N2: 0 });
    expect(Math.abs(r2.jkPrediction - 31.24)).toBeLessThan(1.0);

    // Vietnam
    const r3 = predict({ P: 21.41, T: 373.15, drho: 0.4944, MCM: 0.0, BCM: 0, x_CH4: 0, x_N2: 0 });
    expect(Math.abs(r3.jkPrediction - 29.10)).toBeLessThan(1.0);
  });

  test('impure stream returns null jkPrediction (J&K shown only for pure CO2)', () => {
    const r = predict({ P: 10.0, T: 310.15, drho: 0.35, MCM: 0.60, BCM: 0, x_CH4: 0.05, x_N2: 0 });
    expect(r.jkPrediction).toBeNull();
  });
});

describe('Optional: Chen et al. (2024) GMDH impure-stream comparison', () => {
  test('chen2024Gmdh returns physical IFT for impure streams within bounds', () => {
    const val = chen2024Gmdh(20.0, 333.15, 0.5, 0, 0, 0.10);
    expect(val).toBeGreaterThan(15);
    expect(val).toBeLessThan(60);
  });

  test('predict populates chenPrediction for impure <=80% CH4 / <=75% N2 and null for pure CO2', () => {
    const rPure = predict({ P: 10.30, T: 310.15, drho: 0.3916, MCM: 0.60, BCM: 0, x_CH4: 0, x_N2: 0 });
    expect(rPure.chenPrediction).toBeNull();

    const rImpure = predict({ P: 20.0, T: 333.15, drho: 0.45, MCM: 0.5, BCM: 0, x_CH4: 0.20, x_N2: 0 });
    expect(rImpure.chenPrediction).not.toBeNull();
    expect(rImpure.chenDelta).toBeCloseTo(rImpure.p50 - rImpure.chenPrediction, 6);
  });
});

describe('F3: Domain-bounds extrapolation replaces hard-coded ceilings', () => {
  test('subcritical BCM = 2.0 is RED (exceeds training max 1.5 mol/kg)', () => {
    const r = predict({ P: 5.0, T: 300.15, drho: 0.90, MCM: 1.0, BCM: 2.0, x_CH4: 0, x_N2: 0, brineType: 'NaCl' });
    expect(r.regime).toBe('sub');
    expect(r.status).toBe('RED');
    expect(r.message).toContain('1.50 mol/kg');
  });

  test('supercritical 158 °C pure CO2 is within training domain (Tr within bounds)', () => {
    // The old code flagged this at 140 °C. The training data goes to Tr = 2.217 (175 °C).
    // 158 °C pure CO2: Tr = 431.55/304.28 = 1.418, well within sup Tr bounds.
    const r = predict({ P: 34.56, T: 431.55, drho: 0.5672, MCM: 0.60, BCM: 0, x_CH4: 0, x_N2: 0, brineType: 'NaCl' });
    expect(r.regime).toBe('sup');
    // Not in artefact band (above 140 °C) and not out of domain bounds
    expect(r.supArtefactBand).toBe(false);
  });
});

describe('W5: Narrowed regime-boundary band (Paper 3 §8.3)', () => {
  test('pure CO2 at 30 °C, 10 MPa is in the boundary band (AMBER, ±4.06 + jump)', () => {
    // T = 303.15 K, Tc = 304.28 K. P = 10 MPa > Pc = 7.377 MPa.
    // T is within [Tc - 3.1, Tc + 3.9] = [301.18, 308.18].
    const r = predict({ P: 10.0, T: 303.15, drho: 0.90, MCM: 0.5, BCM: 0, x_CH4: 0, x_N2: 0 });
    expect(r.isBoundaryAdjacent).toBe(true);
    expect(r.boundaryDelta).toBeGreaterThan(0);
    expect(r.altP50).not.toBeNull();
    expect(r.halfWidth80).toBeCloseTo(4.06 + r.boundaryDelta, 2);
    expect(r.status).toBe('AMBER');
  });

  test('Sleipner (37 °C) is NOT in the narrowed boundary band', () => {
    const r = predict({ P: 10.30, T: 310.15, drho: 0.3916, MCM: 0.60, BCM: 0, x_CH4: 0, x_N2: 0 });
    expect(r.isBoundaryAdjacent).toBe(false);
  });
});

describe('W11: EoS disclosure', () => {
  test('eosEstimated flag adds Peng-Robinson and §7.3 sensitivity disclosure to message', () => {
    const r = predict({ P: 10.0, T: 323.0, drho: 0.38, MCM: 0.5, BCM: 0, x_CH4: 0, x_N2: 0, eosEstimated: true });
    expect(r.message).toContain('Peng–Robinson');
    expect(r.message).toContain('0.03');
    expect(r.message).toContain('0.017');
  });
});

describe('F10: Regression tests (verified case-study values)', () => {
  test('Sleipner: sup, p50=30.87, GREEN, not near-critical, not boundary-adjacent', () => {
    const r = predict({ P: 10.30, T: 310.15, drho: 0.3916, MCM: 0.60, BCM: 0, x_CH4: 0, x_N2: 0 });
    expect(r.regime).toBe('sup');
    expect(r.isNearCritical).toBe(false);
    expect(r.isBoundaryAdjacent).toBe(false);
    expect(r.p50).toBeCloseTo(30.87, 2);
  });

  test('In Salah: sup, p50=30.54', () => {
    const r = predict({ P: 18.00, T: 363.15, drho: 0.5482, MCM: 0.44, BCM: 0, x_CH4: 0, x_N2: 0 });
    expect(r.regime).toBe('sup');
    expect(r.p50).toBeCloseTo(30.54, 2);
  });

  test('UAE 7,527 ft: sup, p50=29.02', () => {
    const r = predict({ P: 34.50, T: 366.50, drho: 0.3180, MCM: 1.90, BCM: 0, x_CH4: 0, x_N2: 0 });
    expect(r.regime).toBe('sup');
    expect(r.p50).toBeCloseTo(29.02, 2);
  });

  test('Saudi BCM 1.0: sup, p50=40.34', () => {
    const r = predict({ P: 10.00, T: 323.0, drho: 0.7757, MCM: 3.419, BCM: 1.0, x_CH4: 0, x_N2: 0 });
    expect(r.regime).toBe('sup');
    expect(r.p50).toBeCloseTo(40.34, 2);
  });

  test('Vietnam: sup, p50=27.42', () => {
    const r = predict({ P: 21.41, T: 373.15, drho: 0.4944, MCM: 0.0, BCM: 0, x_CH4: 0, x_N2: 0 });
    expect(r.regime).toBe('sup');
    expect(r.p50).toBeCloseTo(27.42, 2);
  });

  test('Peterhead: sub, p50=44.05', () => {
    const r = predict({ P: 5.20, T: 305.15, drho: 0.9169, MCM: 1.50, BCM: 0, x_CH4: 0, x_N2: 0 });
    expect(r.regime).toBe('sub');
    expect(r.p50).toBeCloseTo(44.05, 2);
  });
});

describe('SEAL Agent, LaTeX Text Sanitizer, & Batch Predictor', () => {
  test('"what is the best values for sarawak foramtion" resolves Sarawak at P=22.50 MPa, T=112 °C and runs 25-point optimization', () => {
    const sleipnerHud = { P: 10.3, T: 310.15, MCM: 0.6, drho: 0.3916, presetName: 'Sleipner (Utsira Fm, North Sea)' };
    const out = runDeterministicWorkflow('what is the best values for sarawak foramtion', sleipnerHud);
    expect(out.needsClarification).toBe(false);
    expect(out.resolved.siteId).toBe('sarawak');
    expect(out.resolved.inputs.P).toBeCloseTo(22.50, 2);
    expect(out.resolved.inputs.T).toBeCloseTo(385.15, 2);
    expect(out.marsResult.p50).toBeCloseTo(30.12, 2);
    expect(out.optimization).not.toBeNull();
    expect(out.optimization.evaluatedCount).toBe(25);
    expect(out.optimization.greenCount).toBeGreaterThan(0);
    expect(out.prescription.plainReport).not.toContain('\\text{');
  });

  test('cleanScientificText, tokenizeRichScientific & toPdfSafeText format subscripts, multiline bold, and PDF labels cleanly', () => {
    const raw =
      '* **Executive\n\nVerdict:** Established at $31.02\\text{ MPa}$ and $138.3^\\circ\\text{C}$ ($411.45\\text{ K}$), ' +
      'yielding a $\\text{CO}_2$ density of $536\\text{ kg/m}^3$ and buoyancy ($\\Delta\\rho$) of $0.5232\\text{ g/cm}^3$ ' +
      'with $h = 0.0077 \\le 0.0233$, r_c = 25.0 nm, γ_P90 = 25.3 mN/m, and $\\text{UIF\\_interval} = 1.06$.';
    const cleaned = cleanScientificText(raw);
    expect(cleaned).not.toContain('$');
    expect(cleaned).not.toContain('\\text');
    expect(cleaned).toContain('0.5232 g/cm³');
    expect(cleaned).toContain('CO₂');
    expect(cleaned).toContain('Δρ');
    expect(cleaned).toContain('≤');

    const blocks = parseExecutiveBlocks(raw);
    expect(blocks.length).toBe(1);
    expect(blocks[0].type).toBe('bullet');
    expect(blocks[0].segments[0]).toEqual({ bold: true, text: 'Executive Verdict:' });
    expect(blocks[0].plainText).not.toContain('**');

    const richTokens = tokenizeRichScientific(cleaned);
    expect(richTokens.some(t => t.type === 'sub' && t.value === 'c')).toBe(true);
    expect(richTokens.some(t => t.type === 'sub' && t.value === 'P90')).toBe(true);
    expect(richTokens.some(t => t.type === 'sub' && t.value === 'interval')).toBe(true);

    const pdfSafe = toPdfSafeText(raw);
    expect(pdfSafe).not.toContain('**');
    expect(pdfSafe).toContain('0.5232 g/cm³');
    expect(pdfSafe).toContain('CO2');
    expect(pdfSafe).toContain('Density Contrast');
    expect(pdfSafe).toContain('Cross-Lab UIF');
    expect(pdfSafe).toContain('<=');
  });

  test('Unrecognized formation in offline mode refuses to fake Sleipner and returns needsClarification=true', () => {
    const sleipnerHud = { P: 10.3, T: 310.15, MCM: 0.6, drho: 0.3916, presetName: 'Sleipner (Utsira Fm, North Sea)' };
    const out = runDeterministicWorkflow('what is the best values for Atlantis mythical formation', sleipnerHud);
    expect(out.needsClarification).toBe(true);
  });

  test('Sleipner 200 m decision query resolves Nordland Shale caprock, 11 horizons, zero MICP claims, and sanitizes LLM terminology', () => {
    const out = runDeterministicWorkflow('Can the Sleipner caprock safely hold a 200 m CO\u2082 column?');
    expect(out.resolved.siteId).toBe('sleipner');
    expect(out.resolved.rock.sealName).toBe('Nordland Shale caprock');
    expect(out.envelope.slices.length).toBe(11);
    expect(out.propagation.H_m.p50).toBeCloseTo(467.1, 0);
    expect(out.prescription.decision).toBe('GO');
    expect(out.prescription.nextAction).not.toContain('MICP');
    expect(out.trace[4].title).toBe('Capillary Seal Propagation (Young\u2013Laplace)');

    const badDraft =
      'The Utsira shale caprock can safely hold a 200 m column with IFT supporting a pore throat radius of 29.8 nm; DNV-RP-J203 audit reports GREEN within certified domain.';
    const sanitized = sanitizeExecutiveNarrative(badDraft, out);
    expect(sanitized).toContain('Nordland Shale caprock');
    expect(sanitized).not.toMatch(/Utsira shale/i);
    expect(sanitized).toContain('composite trust audit');
    expect(sanitized).not.toMatch(/DNV-RP-J203 audit/i);
    expect(sanitized).toContain('passes the static screening check for');
    expect(sanitized).not.toMatch(/can safely hold/i);
    expect(sanitized).toContain('assumed input pore-throat radius');
    expect(sanitized).not.toMatch(/certified/i);
  });

  test('Batch Predictor parses Site + T_C + blank drho (auto-PR-EOS) and evaluates accurately', () => {
    const csv = [
      'Site,P,T_C,MCM,BCM,x_CH4,x_N2,brineType,drho',
      'Sleipner,10.30,37.00,0.60,0,0,0,NaCl,0.3916',
      'In Salah,18.00,90.00,0.44,0,0,0,NaCl,',
      'Sarawak,22.50,112.00,0.60,0,0,0,NaCl,',
    ].join('\n');
    const rows = parseCSV(csv);
    expect(rows.length).toBe(3);
    expect(rows[0].eosEstimated).toBe(false);
    expect(rows[1].eosEstimated).toBe(true);
    expect(rows[1].drho).toBeCloseTo(0.5482, 3);

    const res = batchPredict(rows);
    expect(res[0].result.p50).toBeCloseTo(30.87, 2);
    expect(res[1].result.p50).toBeCloseTo(30.54, 2);
    expect(res[2].result.p50).toBeCloseTo(30.12, 2);
    expect(res[2].result.status).toBe('GREEN');
  });

  test('formatThroatRadius eliminates 0.000 µm rounding bug', () => {
    expect(formatThroatRadius(2.98e-8)).toBe('29.8 nm (0.0298 µm)');
    expect(formatThroatRadius(1.0e-6)).toBe('1.00 µm');
  });
});
