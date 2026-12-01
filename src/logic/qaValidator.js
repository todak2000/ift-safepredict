import { computeLeverage, H_STAR } from './hatMatrix.js';
import { DOMAIN_BOUNDS } from './scalers.js';

// Split-conformal base half-widths q80 (80% nominal coverage on held-out 20% test/calibration set)
// sub: 2.6928 mN/m (n_calib = 247); sup: 2.2507 mN/m (n_calib = 356)
export const Q_BASE = { sub: 2.6928, sup: 2.2507 };

// Cross-laboratory empirical quantile ratios UIF_interval = q80(EV) / q80(calibration)
// 172-point corrected EV set (Paper 3 §8.4; Chow et al. 2018 exclusion)
export const UIF_PORTABILITY = { sub: 4.2147, sup: 1.0559 };

// Capped screening multiplier for strong out-of-hull extrapolation
const UIF_RED = 2.5;
const UIF_NEAR_CRIT = 1.97; // Yellow-tier escalation for near-critical gap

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
const checkDomainBounds = (scaledFeatures) => {
  const violations = [];
  const CONTINUOUS = ['Pr', 'Tr', 'MCM', 'BCM', 'x_CH4', 'x_N2', 'drho_sq'];
  for (const feat of CONTINUOUS) {
    const sv = scaledFeatures[feat];
    if (sv === undefined) continue;
    if (sv > 1.0) {
      violations.push({ feature: feat, label: FEATURE_LABELS[feat] || feat, direction: 'above' });
    } else if (sv < -1.0) {
      violations.push({ feature: feat, label: FEATURE_LABELS[feat] || feat, direction: 'below' });
    }
  }
  return violations;
};

/**
 * Calculate P10/P50/P90 conformal prediction intervals and synthesise all 5 safety checks
 * into a single Unified Composite Trust Verdict (eliminating contradictory Green + Warning signals).
 *
 * Five-gate assurance audit:
 *   1. Hat-matrix leverage AD (h vs h* and 3h*)
 *   2. Near-critical training data gap (|T - Tc,eff| <= 2.0 K AND |P - Pc,eff| <= 0.5 MPa)
 *   3. Cross-laboratory conformal portability (UIF_interval = 1.06 sup [Green] vs 4.21 sub)
 *   4. Electrolyte & divalent bounds (Na₂SO₄ unseen subcritical anion; sub BCM > 1.5 mol/kg)
 *   5. Domain-bounds extrapolation, supercritical 120-140 °C artefact band,
 *      subcritical >110 °C sparse zone & physical clamping
 *
 * @param {number} prediction - clamped P50 (mN/m) from MARS
 * @param {object} inputs - physical + derived metadata
 * @param {object} scaledFeatures - MinMax-scaled + binary-mapped features
 * @param {'sub'|'sup'} regime
 * @returns {object}
 */
export const calculateP10P90 = (prediction, inputs, scaledFeatures, regime) => {
  const qBase = Q_BASE[regime];
  const { adStatus, h, hStar } = computeADStatus(scaledFeatures, regime);

  const isNearCritical = !!inputs.isNearCritical;
  const isBoundaryAdjacent = !!inputs.isBoundaryAdjacent;
  const boundaryDelta = inputs.boundaryDelta || 0;
  const p50Clipped = !!inputs.p50Clipped;
  const liEtAlFlag = inputs.brineType === 'Na2SO4';
  const subDivalentExtrap = regime === 'sub' && (inputs.BCM || 0) > 1.5;
  // F4: Supercritical 120-140 °C artefact band (Paper 3 §7.2), any pressure
  const supArtefactBand = regime === 'sup' && (inputs.T || 0) >= 393.15 && (inputs.T || 0) <= 413.15;
  // F3: Domain-bounds extrapolation check (scaled features outside [-1, 1])
  const domainViolations = checkDomainBounds(scaledFeatures);
  const outOfDomain = domainViolations.length > 0;
  // F3: Subcritical sparse zone above 110 °C (383.15 K)
  const subSparseHighT = regime === 'sub' && (inputs.T || 0) > 383.15;
  const localCalibrated = !!inputs.localCalibrated;
  const eosEstimated = !!inputs.eosEstimated;

  let status = adStatus;
  let uif = 1.0;
  const reasons = [];

  // Gate 1: Leverage AD
  if (adStatus === 'GREEN') {
    uif = 1.0;
  } else if (adStatus === 'AMBER') {
    uif = Math.max(uif, regime === 'sup' ? 1.5 : UIF_PORTABILITY.sub);
    reasons.push(
      `Leverage h = ${h.toFixed(4)} exceeds h* = ${hStar.toFixed(4)} (borderline extrapolation zone).`
    );
  } else {
    uif = UIF_RED;
    reasons.push(
      `Leverage h = ${h.toFixed(4)} > 3h* = ${(3 * hStar).toFixed(4)} (strong out-of-hull extrapolation).`
    );
  }

  // Gate 2: Near-critical data gap (|T - Tc,eff| <= 2 °C AND |P - Pc,eff| <= 0.5 MPa)
  if (isNearCritical) {
    status = maxTier(status, 'AMBER');
    uif = Math.max(uif, UIF_NEAR_CRIT);
    reasons.push(
      'Near-critical exclusion window (within ±2.0 °C and ±0.5 MPa of mixture critical point): zero training observations; interval widened to AMBER tier.'
    );
  }

  // Gate 3: Cross-laboratory conformal portability (UIF_interval)
  // F2: Full UIF_PORTABILITY.sub applied (no 2.5× cap)
  if (regime === 'sub' && !localCalibrated) {
    status = maxTier(status, 'AMBER');
    uif = Math.max(uif, UIF_PORTABILITY.sub);
    reasons.push(
      'Subcritical cross-lab portability caution (UIF_interval = 4.21): interval widened by the full portability multiplier; collect n ≥ 30 local measurements for site-specific calibration.'
    );
  }

  // Gate 4: Electrolyte & divalent domain boundaries
  if (subDivalentExtrap) {
    status = maxTier(status, 'RED');
    uif = Math.max(uif, UIF_RED);
    reasons.push(
      `Subcritical BCM (${inputs.BCM} mol/kg) exceeds training maximum (1.50 mol/kg).`
    );
  }
  // F6: Fixed Na₂SO₄ message (erroneous "+12.04%" reference removed)
  if (liEtAlFlag) {
    status = maxTier(status, 'AMBER');
    reasons.push(
      'Na₂SO₄ brines are absent from the subcritical training data; treat the prediction as an extrapolation.'
    );
  }
  // F6: NaCl+KCl message deleted (erroneous Li isotherm basis removed)

  // Gate 5: Domain bounds, supercritical artefact band, subcritical sparse zone & clamping
  // F3: Check all continuous features against training bounds
  if (outOfDomain) {
    status = maxTier(status, 'RED');
    uif = Math.max(uif, UIF_RED);
    const names = domainViolations.map(v => `${v.label} (${v.direction} training range)`).join('; ');
    reasons.push(
      `Out-of-domain extrapolation: ${names}. Prediction is indicative only.`
    );
  }
  // F4: Supercritical 120-140 °C artefact band (Paper 3 §7.2)
  if (supArtefactBand) {
    status = maxTier(status, 'RED');
    uif = Math.max(uif, UIF_RED);
    reasons.push(
      'Supercritical equation oscillates between the 120 °C and 125 °C training isotherms (Paper 3 §7.2). Do not use predictions between 120 and 140 °C without local measurements.'
    );
  }
  // F3: Subcritical sparse zone above 110 °C
  if (subSparseHighT && !outOfDomain) {
    status = maxTier(status, 'AMBER');
    reasons.push(
      'Subcritical temperature above 110 °C: only 28 of the 1,212 training-pool rows lie above this threshold, and MARS error concentrates here (nRMSE 32.5% at Li et al. above 110 °C). Treat with caution.'
    );
  }
  if (p50Clipped) {
    status = maxTier(status, 'AMBER');
    reasons.push('Raw MARS output reached physical dataset clamp [12.40, 78.88] mN/m.');
  }

  // F9: EoS disclosure
  if (eosEstimated) {
    reasons.push(
      'Density difference (Δρ) estimated by Peng-Robinson / Rowe-Chou (typical error about 0.03 g/cm³); enter measured or reference-EoS densities for permitting work.'
    );
  }

  const message =
    reasons.length === 0
      ? `Composite Assurance GREEN: Within applicability domain (h = ${h.toFixed(4)} ≤ h* = ${hStar.toFixed(4)})` +
        (regime === 'sup' ? ' and portable supercritical conformal regime (UIF_interval = 1.06)' : ' with local calibration active') +
        '. Screening-grade 80% prediction interval applied.'
      : reasons.join(' ');

  // Petroleum engineering convention: P10 = optimistic (high IFT) bound; P90 = conservative (low IFT) bound
  let halfWidth = qBase * uif;

  // F5: Wire boundaryDelta into halfWidth when boundary-adjacent (Paper 3 §8.3)
  if (isBoundaryAdjacent) {
    status = maxTier(status, 'AMBER');
    if (boundaryDelta > 0) {
      halfWidth += boundaryDelta;
    }
    reasons.push(
      boundaryDelta > 0
        ? `Regime-boundary band: alternative-regime prediction differs by ${boundaryDelta.toFixed(2)} mN/m; interval widened to cover both equations.`
        : 'Regime-boundary band: near the thermodynamic phase boundary.'
    );
  }

  let rawP10 = prediction + halfWidth;
  let rawP90 = prediction - halfWidth;
  if (rawP10 < rawP90) [rawP10, rawP90] = [rawP90, rawP10];

  // Calibration-apparatus nominal 80% interval (retained for transparent reporting)
  const calibP10 = Math.max(12.4, Math.min(78.88, prediction + qBase));
  const calibP90 = Math.max(12.4, Math.min(78.88, prediction - qBase));

  const checks = [
    {
      id: 'regime',
      label: 'Thermodynamic Regime (Kay\'s Rule)',
      status: isNearCritical ? 'AMBER' : isBoundaryAdjacent ? 'AMBER' : 'GREEN',
      detail: isNearCritical
        ? `${regime === 'sup' ? 'Supercritical' : 'Subcritical'} (inside ±2 °C & ±0.5 MPa near-critical gap)`
        : isBoundaryAdjacent
        ? `${regime === 'sup' ? 'Supercritical (35-term)' : 'Subcritical (16-term)'}, boundary-adjacent; both equations evaluated`
        : `${regime === 'sup' ? 'Supercritical (35-term)' : 'Subcritical (16-term)'}, unambiguous phase state`,
    },
    {
      id: 'ad',
      label: 'Hat-Matrix Leverage AD',
      status: adStatus,
      detail: `h = ${h.toFixed(4)} vs h* = ${hStar.toFixed(4)} (${adStatus})`,
    },
    {
      id: 'portability',
      label: 'Cross-Lab Interval Portability',
      status: regime === 'sup' ? 'GREEN' : localCalibrated ? 'GREEN' : 'AMBER',
      detail:
        regime === 'sup'
          ? 'UIF_interval = 1.06 (Green portable, 75.0% EV coverage)'
          : 'UIF_interval = 4.21 (interval widened by full portability multiplier until n ≥ 30 local calibration)',
    },
    {
      id: 'chemistry',
      label: 'Brine, Thermal & Domain Audit',
      status:
        subDivalentExtrap || outOfDomain || supArtefactBand
          ? 'RED'
          : liEtAlFlag || subSparseHighT || p50Clipped
          ? 'AMBER'
          : 'GREEN',
      detail: subDivalentExtrap
        ? 'BCM > 1.50 mol/kg subcritical ceiling'
        : outOfDomain
        ? `Out-of-domain: ${domainViolations.map(v => v.label).join(', ')}`
        : supArtefactBand
        ? 'Supercritical 120-140 °C artefact band (oscillating equation)'
        : subSparseHighT
        ? 'Subcritical >110 °C sparse training zone'
        : liEtAlFlag
        ? 'Na₂SO₄ brines absent from subcritical training data'
        : 'Within validated electrolyte & thermal knot envelope',
    },
  ];

  return {
    p50: prediction,
    p10: Math.max(12.4, Math.min(78.88, rawP10)),
    p90: Math.max(12.4, Math.min(78.88, rawP90)),
    calibP10,
    calibP90,
    qBase,
    halfWidth,
    adStatus,
    status,
    trustVerdict: status,
    reasons,
    checks,
    message,
    uif,
    uifPortability: UIF_PORTABILITY[regime],
    h,
    hStar,
    liEtAlFlag,
    supArtefactBand,
  };
};
