import { computeLeverage, H_STAR } from './hatMatrix.js';
import { DOMAIN_BOUNDS } from './scalers.js';

// Split-conformal half-widths (mN/m) from leave-one-campaign-out residuals of the
// 14 training-pool campaigns per regime (Paper 3 §8.4). EV campaigns are NOT used here.
export const HALF_WIDTH = {
  sub: { pure: { p80: 4.06, p95: 7.43 }, impure: { p80: 12.54, p95: 19.86 } },
  sup: { pure: { p80: 3.92, p95: 8.13 }, impure: { p80: 12.76, p95: 19.29 } },
};

// Kept for display only (within-distribution reference, Paper 3 §8.4):
export const Q_TEST = { sub: { p80: 2.69, p95: 5.84 }, sup: { p80: 2.25, p95: 5.07 } };

// Observed coverage of the 80% interval on the EV campaigns (shown to the user, not used in the maths):
export const EV_COVERAGE_80 = {
  sub: '75.3% (85 EV points inside the envelope)',
  sup: '100% (92 EV points)',
};

// Feature labels for domain-bound violation messages
const FEATURE_LABELS = {
  Pr: 'Reduced pressure (Pr)',
  Tr: 'Reduced temperature (Tr)',
  MCM: 'Monovalent cation molality (MCM)',
  BCM: 'Divalent cation molality (BCM)',
  x_CH4: 'CH₄ mole fraction',
  x_N2: 'N₂ mole fraction',
  drho_sq: 'Density difference squared (Δρ²)',
};

/**
 * Compute Williams-Plot Applicability Domain (AD) status using 10-feature Hat-matrix leverage.
 *
 * Three-tier leverage classification (Thesis §3.12.2):
 *   GREEN: h <= h*          inside training manifold
 *   AMBER: h* < h <= 3h*   graduated boundary extrapolation zone
 *   RED:   h > 3h*          strong structural extrapolation
 *
 * @param {object} scaledFeatures
 * @param {'sub'|'sup'} regime
 * @returns {{ adStatus: 'GREEN'|'AMBER'|'RED', h: number, hStar: number }}
 */
export const computeADStatus = (scaledFeatures, regime) => {
  const h = computeLeverage(scaledFeatures, regime);
  const hStar = H_STAR[regime];
  let adStatus;
  if (h <= hStar) {
    adStatus = 'GREEN';
  } else if (h <= 3 * hStar) {
    adStatus = 'AMBER';
  } else {
    adStatus = 'RED';
  }
  return { adStatus, h, hStar };
};

const TIER_RANK = { GREEN: 0, AMBER: 1, RED: 2 };
const maxTier = (a, b) => (TIER_RANK[b] > TIER_RANK[a] ? b : a);

/**
 * Check whether any continuous feature is outside its training domain bounds.
 * A scaled value outside [-1, 1] indicates the input exceeds the training range.
 * Returns an array of violations with feature name, label, and direction.
 */
const checkDomainBounds = (scaledFeatures, rawInputs, regime) => {
  const violations = [];
  const bounds = DOMAIN_BOUNDS[regime];
  const CONTINUOUS = ['Pr', 'Tr', 'MCM', 'BCM', 'x_CH4', 'x_N2', 'drho_sq'];
  for (const feat of CONTINUOUS) {
    const sv = scaledFeatures[feat];
    if (sv === undefined) continue;
    if (sv > 1.0 || sv < -1.0) {
      const [minVal, maxVal] = bounds[feat] || [0, 0];
      const rawVal = rawInputs?.[feat];
      violations.push({
        feature: feat,
        label: FEATURE_LABELS[feat] || feat,
        direction: sv > 1.0 ? 'above' : 'below',
        value: rawVal,
        min: minVal,
        max: maxVal,
      });
    }
  }
  return violations;
};

/**
 * Calculate P10/P50/P90 (80%) and 95% conformal prediction intervals and synthesise all
 * applicability checks into a single Unified Composite Trust Verdict.
 *
 * @param {number} prediction - clamped P50 (mN/m) from MARS
 * @param {object} inputs - physical + derived metadata
 * @param {object} scaledFeatures - MinMax-scaled + binary-mapped features
 * @param {'sub'|'sup'} regime
 * @returns {object}
 */
export const calculateP10P90 = (prediction, inputs, scaledFeatures, regime) => {
  const { adStatus, h, hStar } = computeADStatus(scaledFeatures, regime);

  const isNearCritical = !!inputs.isNearCritical;
  const isBoundaryAdjacent = !!inputs.isBoundaryAdjacent;
  const boundaryDelta = inputs.boundaryDelta || 0;
  const p50Clipped = !!inputs.p50Clipped;
  const liEtAlFlag = inputs.brineType === 'Na2SO4';
  const subDivalentExtrap = regime === 'sub' && (inputs.BCM || 0) > 1.5;
  // W6: Supercritical 120-140 °C artefact band (Paper 3 §7.2), any pressure
  const supArtefactBand = regime === 'sup' && (inputs.T || 0) >= 393.15 && (inputs.T || 0) <= 413.15;
  // W4: Domain-bounds extrapolation check (scaled features outside [-1, 1])
  const domainViolations = checkDomainBounds(scaledFeatures, inputs, regime);
  const outOfDomain = domainViolations.length > 0;
  // W3: Subcritical sparse zone above 110 °C (383.15 K) -> RED
  const subSparseHighT = regime === 'sub' && (inputs.T || 0) > 383.15;
  const stream = (inputs.x_CH4 || 0) > 0 || (inputs.x_N2 || 0) > 0 ? 'impure' : 'pure';
  const isImpure = stream === 'impure';
  const eosEstimated = !!inputs.eosEstimated;

  const hw = HALF_WIDTH[regime][stream];
  let halfWidth80 = hw.p80;
  let halfWidth95 = hw.p95;

  // W5: Regime-boundary band adds the jump between the two equations
  if (isBoundaryAdjacent && boundaryDelta > 0) {
    halfWidth80 += boundaryDelta;
    halfWidth95 += boundaryDelta;
  }

  let status = adStatus;
  const reasons = [];

  // 1. Leverage AD (W3: screening flag, does not multiply interval)
  if (adStatus === 'AMBER') {
    reasons.push(
      `Leverage h = ${h.toFixed(4)} exceeds h* = ${hStar.toFixed(4)} (borderline extrapolation zone). Leverage is a screening flag, not a guarantee (Paper 3 §8.4).`
    );
  } else if (adStatus === 'RED') {
    reasons.push(
      `Leverage h = ${h.toFixed(4)} > 3h* = ${(3 * hStar).toFixed(4)} (strong out-of-hull extrapolation). Leverage is a screening flag, not a guarantee (Paper 3 §8.4).`
    );
  }

  // 2. Training range (W3/W4)
  if (outOfDomain) {
    status = maxTier(status, 'RED');
    for (const v of domainViolations) {
      const valStr = typeof v.value === 'number' ? v.value.toFixed(4) : String(v.value ?? '');
      reasons.push(
        `Input ${v.label} = ${valStr} is outside the training range (${v.min.toFixed(4)} to ${v.max.toFixed(4)}). Prediction is an extrapolation; indicative only.`
      );
    }
  }

  // 3. Subcritical high temperature > 110 °C (W3: RED)
  if (subSparseHighT) {
    status = maxTier(status, 'RED');
    reasons.push(
      'Subcritical data above 110 °C are sparse (28 of 1,212 training rows). MARS error at the held-out Li et al. campaign above 110 °C was 32.5% (Paper 3 §6.3). Indicative only; the interval is not calibrated here.'
    );
  }

  // 4. Subcritical divalent brine > 1.5 mol/kg (W3: RED)
  if (subDivalentExtrap) {
    status = maxTier(status, 'RED');
    reasons.push(
      `Subcritical BCM (${inputs.BCM} mol/kg) exceeds training maximum (1.50 mol/kg). Prediction is an extrapolation; indicative only.`
    );
  }

  // 5. Supercritical 120-140 °C artefact band (W3/W6: RED)
  if (supArtefactBand) {
    status = maxTier(status, 'RED');
    reasons.push(
      'The supercritical equation oscillates between the 120 °C and 125 °C training isotherms (Paper 3 §7.2). Do not use without local measurements.'
    );
  }

  // 6. Near-critical window (W3: upgraded to RED)
  if (isNearCritical) {
    status = maxTier(status, 'RED');
    reasons.push(
      'No training data within ±2 °C and ±0.5 MPa of the mixture critical point. Indicative only.'
    );
  }

  // 7. Regime-boundary band (W3/W5: AMBER)
  if (isBoundaryAdjacent) {
    status = maxTier(status, 'AMBER');
    reasons.push(
      boundaryDelta > 0
        ? `Near the regime boundary the two MARS equations differ by ${boundaryDelta.toFixed(2)} mN/m (Paper 3 §8.3). Both predictions are shown; their difference is added to the interval.`
        : 'Near the regime boundary the two MARS equations differ (Paper 3 §8.3). Both predictions are shown; their difference is added to the interval.'
    );
  }

  // 8. Impure stream (W3: AMBER)
  if (isImpure) {
    status = maxTier(status, 'AMBER');
    reasons.push(
      'CO₂ with N₂ or CH₄: errors on held-out impure campaigns were 15% to 20% nRMSE (Paper 3 Table 8). Wider impure-stream interval applied. Compare with Chen et al. (2024) where it applies.'
    );
  }

  // 9. Na₂SO₄ brine (W7: AMBER)
  if (liEtAlFlag) {
    status = maxTier(status, 'AMBER');
    reasons.push(
      'Na₂SO₄ brines are absent from the subcritical training data; treat the prediction as an extrapolation.'
    );
  }

  // 10. Output clamp (W3: AMBER)
  if (p50Clipped) {
    status = maxTier(status, 'AMBER');
    reasons.push('Raw MARS output reached physical dataset clamp [12.40, 78.88] mN/m.');
  }

  // 11. EoS disclosure (W11: informational)
  if (eosEstimated) {
    reasons.push(
      'Δρ estimated by Peng–Robinson / Rowe–Chou (typical error about 0.03 g/cm³). A Δρ error of 0.017 g/cm³ moves MARS by a median of 0.86 mN/m (subcritical) and 0.25 mN/m (supercritical) (Paper 3 §7.3). Enter measured or reference-EoS densities for permitting work.'
    );
  }

  const message =
    reasons.length === 0
      ? 'Within all checks. 80% interval from held-out training campaigns (Paper 3 §8.4). Average coverage across campaigns, not a guarantee for one site.'
      : reasons.join(' ');

  // Petroleum engineering convention: P10 = optimistic (high IFT) bound; P90 = conservative (low IFT) bound
  let rawP10 = prediction + halfWidth80;
  let rawP90 = prediction - halfWidth80;
  if (rawP10 < rawP90) [rawP10, rawP90] = [rawP90, rawP10];

  const p10_95 = Math.max(12.4, Math.min(78.88, prediction + halfWidth95));
  const p90_95 = Math.max(12.4, Math.min(78.88, prediction - halfWidth95));

  const qTest = Q_TEST[regime];
  const evCoverage80 = EV_COVERAGE_80[regime];

  const checks = [
    {
      id: 'regime',
      label: 'Thermodynamic Regime (Kay\'s Rule)',
      status: isNearCritical ? 'RED' : isBoundaryAdjacent ? 'AMBER' : 'GREEN',
      detail: isNearCritical
        ? `${regime === 'sup' ? 'Supercritical' : 'Subcritical'} (inside ±2 °C & ±0.5 MPa near-critical gap; indicative only)`
        : isBoundaryAdjacent
        ? `${regime === 'sup' ? 'Supercritical (35-term)' : 'Subcritical (16-term)'}, regime-boundary band; both equations evaluated`
        : `${regime === 'sup' ? 'Supercritical (35-term)' : 'Subcritical (16-term)'}, unambiguous phase state`,
    },
    {
      id: 'ad',
      label: 'Hat-Matrix Leverage AD',
      status: adStatus,
      detail: `h = ${h.toFixed(4)} vs h* = ${hStar.toFixed(4)} (${adStatus}; screening flag only)`,
    },
    {
      id: 'portability',
      label: 'Cross-campaign interval',
      status: subSparseHighT ? 'RED' : isImpure ? 'AMBER' : 'GREEN',
      detail: subSparseHighT
        ? 'Not calibrated above 110 °C; interval shown for reference only.'
        : regime === 'sup'
        ? `Interval calibrated on 14 held-out training campaigns; covered 100% of the 92 supercritical EV points (80% nominal).`
        : `Interval calibrated on 14 held-out training campaigns; covered 75.3% of subcritical EV points inside the envelope (80% nominal). Not calibrated above 110 °C or above 1.5 mol/kg divalent.`,
    },
    {
      id: 'chemistry',
      label: 'Brine, Thermal & Domain Audit',
      status:
        subDivalentExtrap || outOfDomain || supArtefactBand || subSparseHighT
          ? 'RED'
          : liEtAlFlag || p50Clipped || isImpure
          ? 'AMBER'
          : 'GREEN',
      detail: subDivalentExtrap
        ? 'BCM > 1.50 mol/kg subcritical ceiling'
        : outOfDomain
        ? `Out-of-domain: ${domainViolations.map(v => v.label).join(', ')}`
        : supArtefactBand
        ? 'Supercritical 120–140 °C artefact band (oscillating equation)'
        : subSparseHighT
        ? 'Subcritical >110 °C sparse training zone (not calibrated)'
        : isImpure
        ? 'Impure CO₂ stream (N₂/CH₄): wider impure-stream LOCO interval applied'
        : liEtAlFlag
        ? 'Na₂SO₄ brines absent from subcritical training data'
        : 'Within validated electrolyte & thermal envelope',
    },
  ];

  return {
    p50: prediction,
    p10: Math.max(12.4, Math.min(78.88, rawP10)),
    p90: Math.max(12.4, Math.min(78.88, rawP90)),
    p10_95,
    p90_95,
    halfWidth: halfWidth80,
    halfWidth80,
    halfWidth95,
    stream,
    qTest,
    evCoverage80,
    adStatus,
    status,
    trustVerdict: status,
    reasons,
    checks,
    message,
    h,
    hStar,
    liEtAlFlag,
    supArtefactBand,
    subSparseHighT,
    isImpure,
  };
};
