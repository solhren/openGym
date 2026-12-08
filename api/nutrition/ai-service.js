import crypto from 'node:crypto';
import { effectiveRoutineId } from '../queue.js';
import {
  MASS_UNITS,
  MEALS,
  NUTRIENTS,
  NUTRITION_SCHEMA_VERSION,
  NutritionValidationError,
  VOLUME_UNITS,
} from './core/contracts.js';
import {
  isNutritionDate,
  validateConsumption,
  validateFood,
  validateFoodEntry,
  validateNutritionGoal,
  validateRecipe,
} from './core/validate.js';
import {
  nutrientsForQuantity,
  remainingNutrients,
  sumFoodEntries,
} from './core/calculate.js';
import { createRecipeSnapshot } from './core/recipe.js';
import { contentHash, jsonClone } from './core/persistence-contract.js';
import { NutritionHttpError } from './protocol.js';

export const DEFAULT_WATER_TARGET_ML = 2500;
const WATER_ML_BY_UNIT = Object.freeze({ ml: 1, cl: 10, dl: 100, l: 1000 });
const KCAL_PER_KG = 7700;
const LB_TO_KG = 0.45359237;
const MIN_DAILY_INTAKE_KCAL = 500;
const MIN_TDEE_KCAL = 800;
const MAX_TDEE_KCAL = 7000;
const MIN_FOOD_DAYS = 10;
const MIN_WEIGH_INS = 4;
const MIN_SPAN_DAYS = 10;

export const newNutritionId = () => crypto.randomBytes(16).toString('hex');

function badRequest(message, extra = {}) {
  const err = new NutritionHttpError(400, 'nutrition-invalid', extra);
  err.message = message;
  return err;
}

function notFound(message) {
  const err = new NutritionHttpError(404, 'nutrition-not-found');
  err.message = message;
  return err;
}

function formatIssue(issue) {
  const path = issue.path || '';
  const code = issue.code || 'invalid';
  if (code === 'exceeds_parent_nutrient') {
    if (path.endsWith('.sugar') || path === 'sugar') return 'sugar cannot exceed carbs';
    if (path.endsWith('.saturatedFat') || path === 'saturatedFat') return 'saturatedFat cannot exceed fat';
  }
  if (code === 'exceeds_reference_mass') return `${path} cannot exceed reference mass`;
  if (code === 'invalid_date') return `${path || 'date'} must be a valid YYYY-MM-DD date`;
  if (code === 'invalid_end_date') return 'end date must be a valid YYYY-MM-DD date on or after start date';
  if (code === 'unknown_meal') return `meal must be one of: ${MEALS.join(', ')}`;
  if (code === 'unknown_unit') return `${path || 'unit'} is not a valid quantity unit`;
  if (code === 'unknown_portion') return 'unknown portionId for this food';
  if (code === 'density_required') return 'densityGPerMl is required to convert between mass and volume units';
  if (code === 'recipe_mass_required') return 'recipe yield.grams is required to log by mass';
  if (code === 'recipe_volume_required') return 'recipe yield.ml is required to log by volume';
  if (code === 'food_portion_required') return 'unit "serving" requires a portion or recipe; use g, ml, or portion';
  if (code === 'target_required') return 'at least one non-negative nutrient target is required';
  if (code === 'ingredients_required') return 'recipe requires at least one ingredient';
  if (code === 'positive_number_required') return `${path || 'value'} must be a positive number`;
  if (code === 'nonnegative_number_required') return `${path || 'value'} must be a non-negative number`;
  return `${path}: ${code}`;
}

function assertFriendlyValid(issues, fallbackPrefix = 'Validation failed') {
  if (!issues || !issues.length) return;
  const msg = issues.slice(0, 5).map(formatIssue).join('; ');
  throw badRequest(`${fallbackPrefix}: ${msg}`, { issues: issues.slice(0, 32) });
}

export function todayInTz(tz = 'UTC', now = new Date()) {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz || 'UTC',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(now);
    const get = type => parts.find(p => p.type === type)?.value;
    const iso = `${get('year')}-${get('month')}-${get('day')}`;
    if (isNutritionDate(iso)) return iso;
  } catch {
    // Fall back to UTC if tz is invalid.
  }
  return now.toISOString().slice(0, 10);
}

export function addDaysISO(iso, deltaDays) {
  const dt = new Date(`${iso}T12:00:00Z`);
  dt.setUTCDate(dt.getUTCDate() + deltaDays);
  return dt.toISOString().slice(0, 10);
}

export function dayBefore(iso) {
  return addDaysISO(iso, -1);
}

function monthsInRange(startIso, endIso) {
  const months = [];
  const seen = new Set();
  let cur = startIso;
  while (cur <= endIso) {
    const m = cur.slice(0, 7);
    if (!seen.has(m)) {
      seen.add(m);
      months.push(m);
    }
    if (cur === endIso) break;
    cur = addDaysISO(cur, 1);
  }
  return months;
}

function previousMonth(ym) {
  const [y, m] = ym.split('-').map(Number);
  if (m === 1) return `${String(y - 1).padStart(4, '0')}-12`;
  return `${String(y).padStart(4, '0')}-${String(m - 1).padStart(2, '0')}`;
}

function workoutDayInTz(w, tz) {
  if (isNutritionDate(w?.d)) return w.d;
  const start = Number(w?.start);
  if (Number.isFinite(start) && start > 0) return todayInTz(tz, new Date(start));
  return null;
}

export function isTrainingDayForDate(state, iso, today, tz = 'UTC') {
  if (!state || typeof state !== 'object' || !isNutritionDate(iso)) return false;
  const workouts = Array.isArray(state.workouts) ? state.workouts : [];
  const logged = workouts.some(w => workoutDayInTz(w, tz) === iso);
  if (iso < today) return logged;

  const hasPlanned = () => {
    const safeState = {
      ...state,
      routines: Array.isArray(state.routines) ? state.routines : [],
      workouts,
      week: state.week && typeof state.week === 'object' ? state.week : {},
      dayPlan: state.dayPlan && typeof state.dayPlan === 'object' ? state.dayPlan : {},
    };
    const rid = effectiveRoutineId(safeState, iso);
    const routine = rid ? safeState.routines.find(r => r?.id === rid) : null;
    return Boolean(routine && Array.isArray(routine.ex) && routine.ex.length > 0);
  };

  if (iso === today) {
    if (logged) return true;
    if (state.active && !state.active.editingWorkoutId && !state.active.backfill) return true;
    return hasPlanned();
  }
  return hasPlanned();
}

export function isWaterEntry(entry) {
  return Boolean(
    entry && (
      entry.entryKind === 'water' ||
      entry.snapshot?.source?.hydration === true ||
      entry.snapshot?.id === 'opengym-water'
    )
  );
}

export function isQuickAddEntry(entry) {
  return Boolean(
    entry && (
      entry.entryKind === 'quick' ||
      entry.snapshot?.source?.quickAdd === true
    )
  );
}

function waterEntryMl(entry) {
  const q = entry?.quantity;
  if (!q || !Number.isFinite(q.amount) || q.amount <= 0) return 0;
  if (Object.hasOwn(WATER_ML_BY_UNIT, q.unit)) return q.amount * WATER_ML_BY_UNIT[q.unit];
  if (q.unit === 'portion' && Array.isArray(entry.snapshot?.portions)) {
    const portion = entry.snapshot.portions.find(p => p?.id === q.portionId);
    if (portion && Number.isFinite(portion.amount) && Object.hasOwn(WATER_ML_BY_UNIT, portion.unit)) {
      return q.amount * portion.amount * WATER_ML_BY_UNIT[portion.unit];
    }
  }
  return 0;
}

export function sumWaterEntries(entries = []) {
  const indexed = [];
  Array.from(entries ?? []).forEach((entry, idx) => {
    if (isWaterEntry(entry)) indexed.push({ entry, idx });
  });
  indexed.sort((a, b) => {
    const dCmp = String(a.entry.d ?? '').localeCompare(String(b.entry.d ?? ''));
    if (dCmp !== 0) return dCmp;
    if (a.entry.consumedAt && b.entry.consumedAt) {
      const tCmp = Date.parse(a.entry.consumedAt) - Date.parse(b.entry.consumedAt);
      if (Number.isFinite(tCmp) && tCmp !== 0) return tCmp;
    }
    return a.idx - b.idx;
  });
  const waterEntries = indexed.map(item => item.entry);
  const rawTotal = waterEntries.reduce((sum, e) => sum + waterEntryMl(e), 0);
  return {
    totalMl: Math.round(rawTotal * 100) / 100,
    entries: waterEntries,
  };
}

export function goalForDay(goals, day) {
  const applicable = (goals ?? []).filter(g => g.start <= day && (!g.end || g.end >= day));
  return {
    goal: applicable.length === 1 ? applicable[0] : null,
    overlapping: applicable.length > 1,
    overlappingGoals: applicable.length > 1 ? applicable : [],
  };
}

export function effectiveGoalTargets(goal, isTraining = false) {
  if (!goal) return null;
  if (isTraining && goal.trainingTargets && Object.values(goal.trainingTargets).some(v => v != null)) {
    const merged = {};
    for (const k of NUTRIENTS) {
      merged[k] = goal.trainingTargets[k] != null ? goal.trainingTargets[k] : (goal.targets?.[k] ?? null);
    }
    return merged;
  }
  return goal.targets;
}

export function daySummary(entries, goals, day, options = {}) {
  const isTraining = typeof options?.isTrainingDay === 'function'
    ? Boolean(options.isTrainingDay(day))
    : Boolean(options?.isTrainingDay);
  const dayEntries = (entries ?? []).filter(row => row.d === day);
  const foodEntries = dayEntries.filter(e => !isWaterEntry(e));
  const water = sumWaterEntries(dayEntries);
  const sum = sumFoodEntries(foodEntries);
  const { goal, overlapping, overlappingGoals } = goalForDay(goals, day);
  const activeTargets = effectiveGoalTargets(goal, isTraining);
  const remaining = remainingNutrients(sum.totals, activeTargets ?? {});
  const waterTargetMl = overlapping ? null : (goal?.waterTargetMl ?? DEFAULT_WATER_TARGET_ML);
  const waterRemainingMl = waterTargetMl != null ? waterTargetMl - water.totalMl : null;

  return {
    ...sum,
    count: foodEntries.length,
    foodEntries,
    goal,
    activeTargets,
    isTrainingDay: isTraining,
    overlapping,
    overlappingGoals,
    remaining,
    waterMl: water.totalMl,
    waterEntries: water.entries,
    waterTargetMl,
    waterRemainingMl,
  };
}

const roundNum = (n, decimals = 2) => {
  const f = 10 ** decimals;
  return Math.round(n * f) / f;
};

function daysBetween(startIso, endIso) {
  return Math.round((Date.parse(`${endIso}T00:00:00Z`) - Date.parse(`${startIso}T00:00:00Z`)) / 86400000);
}

export function buildWeightTrendSeries(bodyweight = [], { unit = 'kg', endDate = null } = {}) {
  const isLb = unit === 'lb';
  const byDay = new Map();

  for (const row of bodyweight ?? []) {
    if (!isNutritionDate(row?.d)) continue;
    if (endDate && isNutritionDate(endDate) && row.d > endDate) continue;
    const w = Number(row?.w);
    if (!Number.isFinite(w) || w <= 0) continue;
    byDay.set(row.d, w);
  }

  const sortedDays = [...byDay.keys()].sort();
  const series = [];
  let prevTrendKg = null;
  let prevDate = null;

  for (const d of sortedDays) {
    const rawInput = byDay.get(d);
    const rawKg = isLb ? rawInput * LB_TO_KG : rawInput;
    let exactTrendKg;
    if (prevTrendKg === null) {
      exactTrendKg = rawKg;
    } else {
      const deltaDays = Math.max(1, daysBetween(prevDate, d));
      const alpha = 1 - Math.pow(0.85, deltaDays);
      exactTrendKg = prevTrendKg + alpha * (rawKg - prevTrendKg);
    }
    prevTrendKg = exactTrendKg;
    prevDate = d;

    series.push({
      d,
      rawKg: roundNum(rawKg, 3),
      trendKg: roundNum(exactTrendKg, 3),
      rawDisplay: roundNum(isLb ? rawInput : rawKg, 2),
      trendDisplay: roundNum(isLb ? exactTrendKg / LB_TO_KG : exactTrendKg, 2),
      _exactTrendKg: exactTrendKg,
    });
  }

  return series;
}

export function assessGoalCalibration({
  estimatedTdeeKcal,
  goal,
  latestTrendKg = null,
  trainingDaysPerWeek = 3,
  unit = 'kg',
} = {}) {
  if (!goal || goal.targets?.kcal == null || !Number.isFinite(goal.targets.kcal)) return null;
  if (!Number.isFinite(estimatedTdeeKcal) || estimatedTdeeKcal <= 0) return null;

  const isLb = unit === 'lb';
  const baseKcal = goal.targets.kcal;
  const trainKcal = goal.trainingTargets?.kcal;
  const trainDays = Math.min(7, Math.max(0, Number(trainingDaysPerWeek) || 0));
  const targetKcal = (trainKcal != null && Number.isFinite(trainKcal) && trainDays > 0)
    ? Math.round(((baseKcal * (7 - trainDays)) + (trainKcal * trainDays)) / 7)
    : Math.round(baseKcal);

  const expectedDailyDeltaKcal = targetKcal - estimatedTdeeKcal;
  const expectedWeeklyKgRaw = (expectedDailyDeltaKcal * 7) / KCAL_PER_KG;
  const expectedWeeklyKg = roundNum(expectedWeeklyKgRaw, 3);
  const expectedWeeklyDisplay = roundNum(isLb ? expectedWeeklyKgRaw / LB_TO_KG : expectedWeeklyKgRaw, 2);
  const roundTo25 = kcal => Math.max(MIN_TDEE_KCAL, Math.round(kcal / 25) * 25);
  const hasWeight = Number.isFinite(latestTrendKg) && latestTrendKg > 0;

  const mode = goal.mode || 'custom';
  let status = 'custom';
  let suggestedKcal = roundTo25(estimatedTdeeKcal);

  if (mode === 'cut') {
    const minLossKg = hasWeight ? latestTrendKg * 0.0025 : 0.2;
    const maxLossKg = hasWeight ? latestTrendKg * 0.01 : 0.8;
    const targetDeficit = hasWeight
      ? Math.min(750, Math.max(300, (latestTrendKg * 0.005 * KCAL_PER_KG) / 7))
      : 450;
    suggestedKcal = roundTo25(estimatedTdeeKcal - targetDeficit);
    if (expectedWeeklyKgRaw > -minLossKg) status = 'too-slow';
    else if (expectedWeeklyKgRaw < -maxLossKg) status = 'too-fast';
    else status = 'well-calibrated';
  } else if (mode === 'bulk') {
    const minGainKg = hasWeight ? latestTrendKg * 0.001 : 0.1;
    const maxGainKg = hasWeight ? latestTrendKg * 0.005 : 0.4;
    const targetSurplus = hasWeight
      ? Math.min(400, Math.max(175, (latestTrendKg * 0.0028 * KCAL_PER_KG) / 7))
      : 250;
    suggestedKcal = roundTo25(estimatedTdeeKcal + targetSurplus);
    if (expectedWeeklyKgRaw < minGainKg) status = 'too-slow';
    else if (expectedWeeklyKgRaw > maxGainKg) status = 'too-fast';
    else status = 'well-calibrated';
  } else if (mode === 'maintenance') {
    suggestedKcal = roundTo25(estimatedTdeeKcal);
    if (Math.abs(expectedWeeklyKgRaw) <= 0.2) status = 'well-calibrated';
    else if (expectedWeeklyKgRaw > 0.2) status = 'above-maintenance';
    else status = 'below-maintenance';
  }

  return {
    mode,
    status,
    targetKcal,
    baseTargetKcal: baseKcal,
    trainingTargetKcal: trainKcal ?? null,
    expectedDailyDeltaKcal,
    expectedWeeklyKg,
    expectedWeeklyDisplay,
    suggestedKcal,
  };
}

export function estimateDynamicTdee({
  nutritionDays = [],
  bodyweight = [],
  unit = 'kg',
  goal = null,
  windowDays = 21,
  endDate = null,
  excludeIncompleteToday = true,
  minDailyKcal = MIN_DAILY_INTAKE_KCAL,
  trainingDaysPerWeek = 3,
} = {}) {
  const isLb = unit === 'lb';
  const effectiveWindowDays = Math.max(14, Math.round(Number(windowDays) || 21));

  let refEndDate = isNutritionDate(endDate) ? endDate : null;
  if (!refEndDate) {
    for (const d of [
      ...(nutritionDays ?? []).map(x => x?.d),
      ...(bodyweight ?? []).map(x => x?.d),
    ]) {
      if (isNutritionDate(d) && (!refEndDate || d > refEndDate)) refEndDate = d;
    }
  }

  if (!refEndDate) {
    return {
      status: 'insufficient-data',
      requirements: {
        foodDays: 0,
        minFoodDays: MIN_FOOD_DAYS,
        weighIns: 0,
        minWeighIns: MIN_WEIGH_INS,
        spanDays: 0,
        minSpanDays: MIN_SPAN_DAYS,
      },
      windowDays: effectiveWindowDays,
      startDate: null,
      endDate: null,
      unit,
      weightSeries: [],
      averageIntakeKcal: null,
      estimatedTdeeKcal: null,
      confidence: null,
      dailyWeightChangeKg: null,
      weeklyWeightChangeKg: null,
      weeklyWeightChangeDisplay: null,
      latestTrendKg: null,
      latestTrendDisplay: null,
      calibration: null,
    };
  }

  const startDate = addDaysISO(refEndDate, -(effectiveWindowDays - 1));
  const internalSeries = buildWeightTrendSeries(bodyweight, { unit, endDate: refEndDate });
  const weightSeries = internalSeries.map(({ _exactTrendKg, ...pub }) => pub);

  const dayByDate = new Map();
  for (const day of nutritionDays ?? []) {
    if (!isNutritionDate(day?.d) || day.d < startDate || day.d > refEndDate) continue;
    dayByDate.set(day.d, day);
  }

  let candidateFoodDays = [];
  for (const [d, day] of [...dayByDate.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const kcal = day?.totals?.kcal ?? day?.kcal ?? null;
    const count = day?.count ?? (kcal != null && kcal > 0 ? 1 : 0);
    if (count > 0 && Number.isFinite(kcal) && kcal >= minDailyKcal) {
      candidateFoodDays.push({ d, kcal });
    }
  }

  if (excludeIncompleteToday && candidateFoodDays.length >= 2) {
    const last = candidateFoodDays[candidateFoodDays.length - 1];
    if (last.d === refEndDate) {
      const prior = candidateFoodDays.slice(0, -1);
      const priorAvg = prior.reduce((s, x) => s + x.kcal, 0) / prior.length;
      if (last.kcal < priorAvg * 0.55) {
        candidateFoodDays = prior;
      }
    }
  }

  const loggedFoodDays = candidateFoodDays.length;
  const avgIntakeExact = loggedFoodDays > 0
    ? candidateFoodDays.reduce((s, x) => s + x.kcal, 0) / loggedFoodDays
    : null;
  const averageIntakeKcal = avgIntakeExact != null ? Math.round(avgIntakeExact) : null;

  const windowWeighIns = internalSeries.filter(w => w.d >= startDate && w.d <= refEndDate);
  const weighInCount = windowWeighIns.length;
  const spanDays = weighInCount >= 2
    ? daysBetween(windowWeighIns[0].d, windowWeighIns[weighInCount - 1].d)
    : 0;

  const requirements = {
    foodDays: loggedFoodDays,
    minFoodDays: MIN_FOOD_DAYS,
    weighIns: weighInCount,
    minWeighIns: MIN_WEIGH_INS,
    spanDays,
    minSpanDays: MIN_SPAN_DAYS,
  };

  const latestOverall = internalSeries.at(-1) ?? null;

  if (loggedFoodDays < MIN_FOOD_DAYS || weighInCount < MIN_WEIGH_INS || spanDays < MIN_SPAN_DAYS) {
    return {
      status: 'insufficient-data',
      requirements,
      windowDays: effectiveWindowDays,
      startDate,
      endDate: refEndDate,
      unit,
      weightSeries,
      averageIntakeKcal,
      estimatedTdeeKcal: null,
      confidence: null,
      dailyWeightChangeKg: null,
      weeklyWeightChangeKg: null,
      weeklyWeightChangeDisplay: null,
      latestTrendKg: latestOverall?.trendKg ?? null,
      latestTrendDisplay: latestOverall?.trendDisplay ?? null,
      calibration: null,
    };
  }

  const firstWeighIn = windowWeighIns[0];
  const lastWeighIn = windowWeighIns[weighInCount - 1];
  const dailyChangeExact = (lastWeighIn._exactTrendKg - firstWeighIn._exactTrendKg) / spanDays;
  const weeklyChangeExact = dailyChangeExact * 7;
  const dailyWeightChangeKg = roundNum(dailyChangeExact, 4);
  const weeklyWeightChangeKg = roundNum(weeklyChangeExact, 3);
  const weeklyWeightChangeDisplay = roundNum(isLb ? weeklyChangeExact / LB_TO_KG : weeklyChangeExact, 2);

  const rawTdee = Math.round(avgIntakeExact - dailyChangeExact * KCAL_PER_KG);

  if (!Number.isFinite(rawTdee) || rawTdee < MIN_TDEE_KCAL || rawTdee > MAX_TDEE_KCAL) {
    return {
      status: 'unreliable',
      requirements,
      windowDays: effectiveWindowDays,
      startDate,
      endDate: refEndDate,
      unit,
      weightSeries,
      averageIntakeKcal,
      rawEstimatedTdeeKcal: rawTdee,
      estimatedTdeeKcal: null,
      confidence: null,
      dailyWeightChangeKg,
      weeklyWeightChangeKg,
      weeklyWeightChangeDisplay,
      latestTrendKg: lastWeighIn.trendKg,
      latestTrendDisplay: lastWeighIn.trendDisplay,
      calibration: null,
    };
  }

  const confidence = (loggedFoodDays >= 18 && weighInCount >= 8 && spanDays >= 18) ? 'high' : 'medium';
  const calibration = assessGoalCalibration({
    estimatedTdeeKcal: rawTdee,
    goal,
    latestTrendKg: lastWeighIn.trendKg,
    trainingDaysPerWeek,
    unit,
  });

  return {
    status: 'ready',
    confidence,
    estimatedTdeeKcal: rawTdee,
    averageIntakeKcal,
    dailyWeightChangeKg,
    weeklyWeightChangeKg,
    weeklyWeightChangeDisplay,
    startTrendKg: firstWeighIn.trendKg,
    endTrendKg: lastWeighIn.trendKg,
    latestTrendKg: lastWeighIn.trendKg,
    latestTrendDisplay: lastWeighIn.trendDisplay,
    windowDays: effectiveWindowDays,
    startDate,
    endDate: refEndDate,
    unit,
    requirements,
    weightSeries,
    calibration,
  };
}

const nutritionSearchText = (text, locale = 'fr') =>
  String(text ?? '').toLocaleLowerCase(locale).normalize('NFKD').replace(/\p{M}/gu, '');

function defaultReferenceQuantity(snapshot) {
  return {
    amount: snapshot.kind === 'recipe' ? 1 : snapshot.reference.amount,
    unit: snapshot.kind === 'recipe' ? 'serving' : snapshot.reference.unit,
  };
}

function resolveSuggestedQuantity(snapshot, candidateQuantity) {
  for (const qty of [candidateQuantity, snapshot.defaultQuantity, defaultReferenceQuantity(snapshot)]) {
    if (!qty) continue;
    try {
      if (validateConsumption(snapshot, qty).length > 0) continue;
      nutrientsForQuantity(snapshot, qty);
      return structuredClone(qty);
    } catch {
      // Incompatible legacy quantity; fall through.
    }
  }
  return defaultReferenceQuantity(snapshot);
}

function isBetterQuantityEntry(candidate, currentBest, targetMeal) {
  if (!currentBest) return true;
  const dCmp = String(candidate.entry.d ?? '').localeCompare(String(currentBest.entry.d ?? ''));
  if (dCmp !== 0) return dCmp > 0;
  const candSameMeal = candidate.entry.meal === targetMeal ? 1 : 0;
  const bestSameMeal = currentBest.entry.meal === targetMeal ? 1 : 0;
  if (candSameMeal !== bestSameMeal) return candSameMeal > bestSameMeal;
  if (candidate.entry.consumedAt && currentBest.entry.consumedAt) {
    const tCmp = Date.parse(candidate.entry.consumedAt) - Date.parse(currentBest.entry.consumedAt);
    if (Number.isFinite(tCmp) && tCmp !== 0) return tCmp > 0;
  }
  return candidate.idx >= currentBest.idx;
}

export function rankMealCandidates({
  foods = [],
  recipes = [],
  recentEntries = [],
  meal = 'lunch',
  query = '',
  locale = 'fr',
  referenceDate = null,
} = {}) {
  const byKey = new Map();

  for (const f of foods ?? []) {
    if (!f?.id) continue;
    byKey.set(`food:${f.id}`, { snapshot: structuredClone(f), sourceType: 'personal', fromLibrary: true });
  }

  for (const r of recipes ?? []) {
    if (!r?.id) continue;
    const snap = r.kind === 'recipe' && r.reference?.unit === 'serving'
      ? structuredClone(r)
      : createRecipeSnapshot(r);
    byKey.set(`recipe:${snap.id}`, { snapshot: snap, sourceType: 'recipe', fromLibrary: true });
  }

  const combinedMap = new Map();
  let autoSeq = 0;
  for (const entry of recentEntries ?? []) {
    if (!entry || isWaterEntry(entry) || isQuickAddEntry(entry)) continue;
    if (!entry.snapshot?.id || !['food', 'recipe'].includes(entry.snapshot.kind)) continue;
    const mapKey = entry.id ? `id:${entry.id}` : `anon:${autoSeq++}`;
    combinedMap.set(mapKey, entry);
  }

  const statsByKey = new Map();
  let maxLoggedDate = null;
  let idx = 0;

  for (const entry of combinedMap.values()) {
    const key = `${entry.snapshot.kind}:${entry.snapshot.id}`;
    const d = isNutritionDate(entry.d) ? entry.d : null;
    if (d && (!maxLoggedDate || d > maxLoggedDate)) maxLoggedDate = d;

    let stats = statsByKey.get(key);
    if (!stats) {
      stats = { mealCount: 0, totalCount: 0, lastDate: null, bestQtyWrap: null, latestEntryWrap: null };
      statsByKey.set(key, stats);
    }

    stats.totalCount += 1;
    if (entry.meal === meal) stats.mealCount += 1;
    if (d && (!stats.lastDate || d > stats.lastDate)) stats.lastDate = d;

    const wrapped = { entry, idx: idx++ };
    if (isBetterQuantityEntry(wrapped, stats.bestQtyWrap, meal)) stats.bestQtyWrap = wrapped;
    if (!stats.latestEntryWrap || String(entry.d ?? '') >= String(stats.latestEntryWrap.entry.d ?? '')) {
      stats.latestEntryWrap = wrapped;
    }

    if (!byKey.has(key)) {
      byKey.set(key, { snapshot: structuredClone(entry.snapshot), sourceType: 'recent', fromLibrary: false });
    } else if (!byKey.get(key).fromLibrary && stats.latestEntryWrap === wrapped) {
      byKey.set(key, { snapshot: structuredClone(entry.snapshot), sourceType: 'recent', fromLibrary: false });
    }
  }

  const refDate = isNutritionDate(referenceDate) ? referenceDate : maxLoggedDate;
  const normQuery = nutritionSearchText(String(query ?? '').trim(), locale);
  const queryTokens = normQuery ? normQuery.split(/\s+/).filter(Boolean) : [];
  const ranked = [];

  for (const [key, { snapshot, sourceType }] of byKey.entries()) {
    const normName = nutritionSearchText(String(snapshot.name ?? ''), locale);
    const normBrand = nutritionSearchText(String(snapshot.brand ?? ''), locale);
    const fullText = normBrand ? `${normName} ${normBrand}` : normName;

    let prefixTier = 0;
    if (normQuery) {
      const matches = fullText.includes(normQuery) || (queryTokens.length > 1 && queryTokens.every(t => fullText.includes(t)));
      if (!matches) continue;
      if (normName.startsWith(normQuery)) prefixTier = 2;
      else if (normName.split(/\s+/).some(w => w.startsWith(normQuery)) || (normBrand && normBrand.startsWith(normQuery))) prefixTier = 1;
    }

    const stats = statsByKey.get(key);
    const mealCount = stats?.mealCount ?? 0;
    const totalCount = stats?.totalCount ?? 0;
    const lastDate = stats?.lastDate ?? null;

    let recencyBonus = 0;
    if (lastDate && refDate) {
      const daysAgo = Math.max(0, daysBetween(lastDate, refDate));
      recencyBonus = Math.max(0, 25 - daysAgo) + 5 / (1 + daysAgo);
    }

    const habitScore = mealCount * 30 + totalCount * 10 + recencyBonus;
    const suggestedQuantity = resolveSuggestedQuantity(snapshot, stats?.bestQtyWrap?.entry?.quantity ?? null);

    ranked.push({
      key,
      sourceType,
      snapshot,
      suggestedQuantity,
      mealCount,
      totalCount,
      lastDate,
      isHabit: mealCount > 0 || totalCount > 0,
      _prefixTier: prefixTier,
      _habitScore: habitScore,
      _normName: normName,
    });
  }

  ranked.sort((a, b) => {
    if (normQuery && b._prefixTier !== a._prefixTier) return b._prefixTier - a._prefixTier;
    if (b._habitScore !== a._habitScore) return b._habitScore - a._habitScore;
    const nameCmp = a._normName.localeCompare(b._normName, locale);
    if (nameCmp !== 0) return nameCmp;
    return a.key.localeCompare(b.key);
  });

  return ranked.map(({ _prefixTier, _habitScore, _normName, ...pub }) => pub);
}

function normalizeBarcodeDigits(value) {
  if (typeof value !== 'string' || !/^(?:\d{8}|\d{12,14})$/.test(value.trim())) return null;
  const digits = value.trim().replace(/^0+/, '');
  return digits.padStart(digits.length <= 8 ? 8 : digits.length <= 13 ? 13 : 14, '0');
}

function offNumber(v) {
  if (v == null || v === '') return null;
  if (typeof v === 'string' && !/^\d+(?:\.\d+)?$/.test(v.trim())) return null;
  if (typeof v !== 'number' && typeof v !== 'string') return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 && n <= 100000 ? n : null;
}

function offServing(p) {
  if (p.serving_quantity != null && ['g', 'ml'].includes(p.serving_quantity_unit)) {
    const amount = offNumber(p.serving_quantity);
    return amount > 0 ? { amount, unit: p.serving_quantity_unit } : null;
  }
  const match = typeof p.serving_size === 'string' &&
    /^(?:[^()]*\()?\s*(\d+(?:[.,]\d+)?)\s*(g|ml)\s*\)?$/i.exec(p.serving_size);
  if (!match) return null;
  const amount = Number(match[1].replace(',', '.'));
  return Number.isFinite(amount) && amount > 0 ? { amount, unit: match[2].toLowerCase() } : null;
}

export async function normalizeCatalogProduct(raw, { language = 'fr', origin = 'https://world.openfoodfacts.org' } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;

  // Already-normalized local catalog DTO (Ciqual, wger, or pre-validated local OFF)
  if (raw.food && typeof raw.food === 'object' && raw.food.kind === 'food') {
    if (validateFood(raw.food).length !== 0) return null;
    return {
      sourceType: 'catalog',
      id: raw.id || raw.food.id,
      kind: 'food',
      name: raw.name || raw.food.name,
      brand: raw.brand ?? raw.food.brand ?? '',
      barcode: raw.code ?? raw.food.source?.externalId ?? null,
      reference: raw.food.reference,
      nutrients: raw.food.nutrients,
      portions: raw.food.portions ?? [],
      food: raw.food,
    };
  }

  const code = normalizeBarcodeDigits(String(raw.code ?? ''));
  const name = String(raw[`product_name_${language}`] || raw.product_name || raw.generic_name || '').trim();
  if (!code || !name) return null;

  const brand = String(raw.brands ?? '').trim();
  const portion = offServing(raw);
  const offKeyMap = {
    protein: 'proteins',
    carbs: 'carbohydrates',
    fat: 'fat',
    fiber: 'fiber',
    sugar: 'sugars',
    saturatedFat: 'saturated-fat',
    sodium: 'sodium',
  };

  let reference = null;
  let read = () => null;
  const agg = raw.nutrition?.aggregated_set;
  if (agg && agg.preparation === 'as_sold' && ['100g', '100ml'].includes(agg.per)) {
    reference = { amount: 100, unit: agg.per === '100ml' ? 'ml' : 'g' };
    read = key => {
      const entry = agg.nutrients?.[key];
      if (!entry || typeof entry !== 'object' || entry.source === 'estimate' || entry.modifier != null) return null;
      return offNumber(entry.value);
    };
  } else {
    const nutriments = raw.nutriments ?? {};
    const per = raw.nutrition_data_per;
    const has100 = Object.keys(nutriments).some(k => k.endsWith('_100g'));
    if (has100) {
      const volumePackage = ['ml', 'cl', 'dl', 'l'].includes(raw.product_quantity_unit);
      reference = { amount: 100, unit: per === '100ml' || volumePackage ? 'ml' : 'g' };
      read = key => (nutriments[`${key}_modifier`] ? null : offNumber(nutriments[`${key}_100g`]));
    } else if (portion) {
      reference = portion;
      read = key => (nutriments[`${key}_modifier`] ? null : offNumber(nutriments[`${key}_serving`]));
    }
  }

  if (!reference) return null;

  const nutrients = Object.fromEntries(
    Object.entries(offKeyMap).map(([k, offKey]) => [k, read(offKey)])
  );
  const kcal = read('energy-kcal');
  const kj = read('energy-kj') ?? read('energy');
  nutrients.kcal = kcal ?? (kj == null ? null : Math.round((kj / 4.184) * 10) / 10);

  if (Object.values(nutrients).every(v => v == null)) return null;

  const source = {
    kind: 'open-food-facts',
    externalId: code,
    url: `${origin}/product/${code}`,
    license: {
      id: 'ODbL-1.0',
      url: 'https://opendatacommons.org/licenses/odbl/1-0/',
      attribution: 'Open Food Facts contributors',
    },
  };
  const portions = portion && portion.unit === reference.unit
    ? [{ id: 'off-serving', label: String(raw.serving_size || '').trim() || `${portion.amount} ${portion.unit}`, ...portion }]
    : [];

  const baseFood = {
    schemaVersion: NUTRITION_SCHEMA_VERSION,
    kind: 'food',
    name,
    brand,
    reference,
    nutrients,
    portions,
    source,
  };
  const id = `off-${code}-${await contentHash(baseFood)}`;
  const food = { ...baseFood, id };
  if (validateFood(food).length !== 0) return null;

  return {
    sourceType: 'catalog',
    id: food.id,
    kind: 'food',
    name: food.name,
    brand: food.brand,
    barcode: code,
    reference: food.reference,
    nutrients: food.nutrients,
    portions: food.portions,
    food,
  };
}

function optionalNutrientValue(v, field) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'boolean') throw badRequest(`${field} must be a non-negative number`);
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw badRequest(`${field} must be a non-negative number`);
  return n;
}

function parseNutrientsInput(input = {}, { allowAllNull = true } = {}) {
  const out = {};
  for (const key of NUTRIENTS) {
    out[key] = optionalNutrientValue(input[key], key);
  }
  if (out.sugar != null && out.carbs != null && out.sugar > out.carbs) {
    throw badRequest('sugar cannot exceed carbs');
  }
  if (out.saturatedFat != null && out.fat != null && out.saturatedFat > out.fat) {
    throw badRequest('saturatedFat cannot exceed fat');
  }
  if (!allowAllNull && NUTRIENTS.every(k => out[k] === null)) {
    throw badRequest('at least one non-negative nutrient target is required');
  }
  return out;
}

function computeMinReferenceMass(nutrients) {
  return Math.max(
    100,
    Math.ceil(
      (nutrients.protein || 0) +
      Math.max(nutrients.carbs || 0, nutrients.sugar || 0) +
      Math.max(nutrients.fat || 0, nutrients.saturatedFat || 0) +
      (nutrients.fiber || 0) +
      (nutrients.sodium || 0) +
      1
    )
  );
}

function formatDayEntry(entry) {
  return {
    id: entry.id,
    name: entry.snapshot.name,
    brand: entry.snapshot.brand ?? '',
    entryKind: entry.entryKind ?? (isQuickAddEntry(entry) ? 'quick' : entry.snapshot.kind),
    quantity: entry.quantity,
    nutrients: nutrientsForQuantity(entry.snapshot, entry.quantity),
    note: entry.note ?? '',
    snapshotId: entry.snapshot.id,
    snapshotKind: entry.snapshot.kind,
  };
}

function formatDayResponse(date, summary) {
  const meals = {};
  for (const meal of MEALS) {
    const mealEntries = summary.foodEntries.filter(e => e.meal === meal);
    const mealSum = sumFoodEntries(mealEntries);
    meals[meal] = {
      count: mealEntries.length,
      totals: mealSum.totals,
      knownTotals: mealSum.knownTotals,
      missing: mealSum.missing,
      entries: mealEntries.map(formatDayEntry),
    };
  }
  return {
    date,
    isTrainingDay: summary.isTrainingDay,
    goal: summary.goal,
    activeTargets: summary.activeTargets,
    overlappingGoals: summary.overlappingGoals,
    totals: summary.totals,
    knownTotals: summary.knownTotals,
    missing: summary.missing,
    remaining: summary.remaining,
    hydration: {
      waterMl: summary.waterMl,
      waterTargetMl: summary.waterTargetMl,
      waterRemainingMl: summary.waterRemainingMl,
      entries: summary.waterEntries.map(e => ({
        id: e.id,
        d: e.d,
        meal: e.meal,
        ml: waterEntryMl(e),
        quantity: e.quantity,
        consumedAt: e.consumedAt ?? null,
        note: e.note ?? '',
      })),
    },
    meals,
  };
}

/**
 * Creates the server-side AI nutrition service orchestrating worker reads/writes,
 * training-day/TDEE analytics, and optional catalog lookups.
 */
export function createNutritionAiService({
  executor,
  origin,
  readState = () => null,
  getCatalogRelay = () => null,
}) {
  const serverOrigin = new URL(origin).origin;

  const scopeFor = user => ({
    namespace: { serverOrigin, profileId: user.id },
    generation: 'generation-1',
  });

  const authFor = (user, auth) => ({
    sv: user.sv || 0,
    exp: Number.isFinite(auth?.exp) ? auth.exp : Date.now() + 60_000,
  });

  const runJob = async ({ user, auth, job }) => {
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await executor.perform(execute => execute({
          ...job,
          scope: scopeFor(user),
          authorization: authFor(user, auth),
        }));
        if (res.status >= 400) {
          const code = res.body?.code || res.body?.error || 'nutrition-error';
          throw new NutritionHttpError(res.status, code, res.body ?? {});
        }
        return res.body;
      } catch (error) {
        const busy = error?.code === 'nutrition-busy' || error?.code === 'nutrition-server-busy';
        if (busy && attempt < 4) {
          const base = 80 * (2 ** attempt);
          const delayMs = Math.round(base * (0.75 + Math.random() * 0.5));
          await new Promise(resolve => setTimeout(resolve, delayMs));
          continue;
        }
        throw error;
      }
    }
  };

  const getUserState = user => {
    const state = readState(user.id);
    const tz = state?.reminder?.tz || 'UTC';
    const today = todayInTz(tz);
    return { state, tz, today };
  };

  const collectRecords = domains => {
    const entries = [];
    const customFoods = [];
    const savedFoods = [];
    const recipes = [];
    const goals = [];
    for (const domain of domains ?? []) {
      entries.push(...(domain.records?.foodEntries ?? []));
      customFoods.push(...(domain.records?.customFoods ?? []));
      savedFoods.push(...(domain.records?.savedFoods ?? []));
      recipes.push(...(domain.records?.recipes ?? []));
      goals.push(...(domain.records?.nutritionGoals ?? []));
    }
    return { entries, customFoods, savedFoods, recipes, goals };
  };

  const resolveCatalogByBarcodeOrId = async ({ barcode, foodId }) => {
    const relay = getCatalogRelay?.();
    if (!relay || relay.available === false) return null;
    try {
      if (barcode) {
        const clean = normalizeBarcodeDigits(String(barcode));
        if (!clean) return null;
        const res = await relay.read('product', `/api/nutrition/catalog/product?code=${encodeURIComponent(clean)}`);
        return await normalizeCatalogProduct(res?.body?.product);
      }
      if (foodId) {
        if (/^(?:ciqual:\d+|wger:[0-9a-f-]+|off:\d+)$/i.test(foodId)) {
          const res = await relay.read('product', `/api/nutrition/catalog/product?id=${encodeURIComponent(foodId)}`);
          return await normalizeCatalogProduct(res?.body?.product);
        }
        const offMatch = /^off-(\d{8}|\d{12,14})-[a-f0-9]{64}$/.exec(foodId);
        if (offMatch) {
          const res = await relay.read('product', `/api/nutrition/catalog/product?code=${encodeURIComponent(offMatch[1])}`);
          return await normalizeCatalogProduct(res?.body?.product);
        }
      }
    } catch {
      return null;
    }
    return null;
  };

  const getDay = async ({ user, auth, date, isTrainingDay } = {}) => {
    const { state, tz, today } = getUserState(user);
    const targetDate = date ?? today;
    if (!isNutritionDate(targetDate)) throw badRequest('date must be YYYY-MM-DD');

    const trainingDay = typeof isTrainingDay === 'boolean'
      ? isTrainingDay
      : isTrainingDayForDate(state, targetDate, today, tz);

    const read = await runJob({
      user,
      auth,
      job: { action: 'ai_read', query: { includeLibrary: true, months: [targetDate.slice(0, 7)] } },
    });
    const { entries, goals } = collectRecords(read.domains);
    const summary = daySummary(entries, goals, targetDate, { isTrainingDay: trainingDay });
    return formatDayResponse(targetDate, summary);
  };

  const getSummary = async ({ user, auth, days = 14, endDate } = {}) => {
    const { state, tz, today } = getUserState(user);
    const numDays = Math.min(90, Math.max(1, Math.round(Number(days) || 14)));
    const end = endDate ?? today;
    if (!isNutritionDate(end)) throw badRequest('endDate must be YYYY-MM-DD');

    const start = addDaysISO(end, -(numDays - 1));
    const tdeeWindowDays = Math.max(numDays, 21);
    const tdeeStart = addDaysISO(end, -(tdeeWindowDays - 1));
    const months = monthsInRange(tdeeStart, end);

    const read = await runJob({
      user,
      auth,
      job: { action: 'ai_read', query: { includeLibrary: true, months } },
    });
    const { entries, goals } = collectRecords(read.domains);

    const allDays = [];
    for (let d = tdeeStart; d <= end;) {
      const isTraining = isTrainingDayForDate(state, d, today, tz);
      const s = daySummary(entries, goals, d, { isTrainingDay: isTraining });
      const val = k => s.totals[k] ?? (s.count > 0 && s.missing[k] < s.count ? s.knownTotals[k] : (s.count === 0 ? 0 : null));
      allDays.push({
        d,
        date: d,
        isTrainingDay: isTraining,
        count: s.count,
        kcal: val('kcal'),
        protein: val('protein'),
        carbs: val('carbs'),
        fat: val('fat'),
        sugar: val('sugar'),
        fiber: val('fiber'),
        saturatedFat: val('saturatedFat'),
        sodium: val('sodium'),
        waterMl: s.waterMl,
        totals: s.totals,
        knownTotals: s.knownTotals,
        missing: s.missing,
        targetKcal: s.activeTargets?.kcal ?? null,
      });
      if (d === end) break;
      d = addDaysISO(d, 1);
    }

    const daily = allDays.filter(row => row.date >= start && row.date <= end);
    const logged = daily.filter(row => row.count > 0);
    const avgOf = field => {
      const vals = logged.map(r => r[field]).filter(v => typeof v === 'number' && Number.isFinite(v));
      if (!vals.length) return null;
      return roundNum(vals.reduce((a, b) => a + b, 0) / vals.length, 1);
    };
    const waterDays = daily.filter(r => r.waterMl > 0);
    const avgWater = waterDays.length
      ? roundNum(waterDays.reduce((a, b) => a + b.waterMl, 0) / waterDays.length, 0)
      : 0;

    const unit = state?.unit === 'lb' ? 'lb' : 'kg';
    const rawBw = Array.isArray(state?.bodyweight) ? state.bodyweight : [];
    const recentBodyweight = rawBw
      .filter(r => isNutritionDate(r?.d) && r.d <= end && Number.isFinite(Number(r?.w)) && Number(r.w) > 0)
      .sort((a, b) => a.d.localeCompare(b.d))
      .slice(-30);

    const activeGoal = goalForDay(goals, end).goal;
    const recent7 = allDays.slice(-7);
    const trainingDaysPerWeek = recent7.filter(d => d.isTrainingDay).length || 3;

    const tdeeResult = estimateDynamicTdee({
      nutritionDays: allDays,
      bodyweight: rawBw,
      unit,
      goal: activeGoal,
      windowDays: 21,
      endDate: end,
      excludeIncompleteToday: end === today,
      trainingDaysPerWeek,
    });

    return {
      startDate: start,
      endDate: end,
      daysCount: daily.length,
      loggedDays: logged.length,
      unit,
      daily: daily.map(({ d: _d, ...rest }) => rest),
      averages: {
        kcal: avgOf('kcal'),
        protein: avgOf('protein'),
        carbs: avgOf('carbs'),
        fat: avgOf('fat'),
        sugar: avgOf('sugar'),
        fiber: avgOf('fiber'),
        waterMl: avgWater,
      },
      bodyweight: recentBodyweight,
      tdee: {
        status: tdeeResult.status,
        estimatedTdeeKcal: tdeeResult.estimatedTdeeKcal,
        averageIntakeKcal: tdeeResult.averageIntakeKcal,
        weeklyWeightChangeKg: tdeeResult.weeklyWeightChangeKg,
        weeklyWeightChangeDisplay: tdeeResult.weeklyWeightChangeDisplay,
        latestTrendKg: tdeeResult.latestTrendKg,
        latestTrendDisplay: tdeeResult.latestTrendDisplay,
        confidence: tdeeResult.confidence,
        requirements: tdeeResult.requirements,
        calibration: tdeeResult.calibration,
      },
    };
  };

  const searchFoods = async ({
    user,
    auth,
    query = '',
    barcode = '',
    meal = 'lunch',
    includeCatalog = true,
    limit = 15,
  } = {}) => {
    const { today } = getUserState(user);
    const maxItems = Math.min(50, Math.max(1, Math.round(Number(limit) || 15)));
    const targetMeal = MEALS.includes(meal) ? meal : 'lunch';
    const cleanQuery = String(query ?? '').trim();
    const cleanBarcode = String(barcode ?? '').trim();
    const normCode = normalizeBarcodeDigits(cleanBarcode);

    const curMonth = today.slice(0, 7);
    const prevMonth = previousMonth(curMonth);
    const read = await runJob({
      user,
      auth,
      job: { action: 'ai_read', query: { includeLibrary: true, months: [curMonth, prevMonth] } },
    });
    const { entries, customFoods, savedFoods, recipes } = collectRecords(read.domains);
    const personalFoods = [...customFoods, ...savedFoods];

    let candidates = rankMealCandidates({
      foods: personalFoods,
      recipes,
      recentEntries: entries,
      meal: targetMeal,
      query: cleanBarcode ? '' : cleanQuery,
      referenceDate: today,
    });

    if (cleanBarcode) {
      candidates = candidates.filter(c => {
        const ext = String(c.snapshot?.source?.externalId ?? '').trim();
        if (!ext) return false;
        if (ext === cleanBarcode) return true;
        return normCode !== null && normalizeBarcodeDigits(ext) === normCode;
      });
    }

    const personalResults = candidates.slice(0, maxItems).map(c => ({
      sourceType: c.sourceType,
      id: c.snapshot.id,
      kind: c.snapshot.kind,
      name: c.snapshot.name,
      brand: c.snapshot.brand ?? '',
      barcode: c.snapshot.source?.externalId ?? null,
      reference: c.snapshot.reference,
      nutrients: c.snapshot.nutrients,
      portions: c.snapshot.portions ?? [],
      suggestedQuantity: c.suggestedQuantity,
      mealCount: c.mealCount,
      totalCount: c.totalCount,
      lastDate: c.lastDate,
    }));

    const catalogResults = [];
    let catalogStatus = includeCatalog ? 'ok' : 'disabled';
    if (includeCatalog && (normCode || cleanQuery.length >= 2)) {
      const relay = getCatalogRelay?.();
      if (!relay || relay.available === false) {
        catalogStatus = 'unavailable';
      } else {
        try {
          if (normCode) {
            const res = await relay.read('product', `/api/nutrition/catalog/product?code=${encodeURIComponent(normCode)}`);
            const item = await normalizeCatalogProduct(res?.body?.product);
            if (item) {
              const { food: _f, ...pub } = item;
              catalogResults.push(pub);
            }
          } else {
            const q = cleanQuery.normalize('NFC').replace(/\s+/g, ' ').slice(0, 120);
            const res = await relay.read('search', `/api/nutrition/catalog/search?q=${encodeURIComponent(q)}&page=1&lc=fr`);
            const products = Array.isArray(res?.body?.products) ? res.body.products : [];
            for (const raw of products) {
              if (catalogResults.length >= maxItems) break;
              const item = await normalizeCatalogProduct(raw);
              if (item) {
                const { food: _f, ...pub } = item;
                catalogResults.push(pub);
              }
            }
          }
        } catch (error) {
          catalogStatus = error?.code || 'unavailable';
        }
      }
    }

    const combined = [...personalResults, ...catalogResults].slice(0, maxItems);
    return {
      query: cleanQuery,
      barcode: cleanBarcode || null,
      meal: targetMeal,
      catalogStatus,
      personalCount: personalResults.length,
      catalogCount: catalogResults.length,
      items: combined,
    };
  };

  const logDishes = async ({ user, auth, date, meal, items } = {}) => {
    const { tz, today } = getUserState(user);
    const targetDate = date ?? today;
    if (!isNutritionDate(targetDate)) throw badRequest('date must be YYYY-MM-DD');
    if (!MEALS.includes(meal)) throw badRequest(`meal must be one of: ${MEALS.join(', ')}`);
    if (!Array.isArray(items) || items.length < 1 || items.length > 25) {
      throw badRequest('items must be a non-empty array of 1 to 25 dishes');
    }

    const curMonth = targetDate.slice(0, 7);
    const prevMonth = previousMonth(curMonth);
    const read = await runJob({
      user,
      auth,
      job: { action: 'ai_read', query: { includeLibrary: true, months: [curMonth, prevMonth] } },
    });
    const { entries, customFoods, savedFoods, recipes } = collectRecords(read.domains);

    const foodById = new Map();
    for (const f of [...savedFoods, ...customFoods]) foodById.set(f.id, f);
    const recipeById = new Map();
    for (const r of recipes) recipeById.set(r.id, r);
    const recentSnapshotById = new Map();
    for (const e of entries) {
      if (e?.snapshot?.id && !isWaterEntry(e) && !isQuickAddEntry(e)) {
        recentSnapshotById.set(e.snapshot.id, e.snapshot);
      }
    }
    const findPersonalByBarcode = code => {
      const norm = normalizeBarcodeDigits(code);
      const match = snap => {
        const ext = String(snap?.source?.externalId ?? '').trim();
        return ext && (ext === code || (norm && normalizeBarcodeDigits(ext) === norm));
      };
      for (const f of [...customFoods, ...savedFoods]) if (match(f)) return f;
      for (const s of recentSnapshotById.values()) if (match(s)) return s;
      return null;
    };

    const commands = [];
    const plannedEntries = [];

    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        throw badRequest(`items[${i}] must be an object`);
      }

      let snapshot = null;
      let entryKind;
      let quantity = null;

      if (item.recipeId || item.foodId || item.barcode) {
        if (item.recipeId) {
          const rec = recipeById.get(item.recipeId);
          if (rec) snapshot = createRecipeSnapshot(rec);
          else if (recentSnapshotById.get(item.recipeId)?.kind === 'recipe') {
            snapshot = jsonClone(recentSnapshotById.get(item.recipeId));
          }
          if (!snapshot) throw notFound(`Recipe "${item.recipeId}" not found`);
        } else if (item.foodId) {
          const personal = foodById.get(item.foodId) ?? recentSnapshotById.get(item.foodId) ?? null;
          if (personal) {
            snapshot = jsonClone(personal);
          } else {
            const cat = await resolveCatalogByBarcodeOrId({ foodId: item.foodId, barcode: item.barcode });
            if (cat?.food) snapshot = cat.food;
          }
          if (!snapshot) throw notFound(`Food "${item.foodId}" not found`);
        } else if (item.barcode) {
          const codeStr = String(item.barcode).trim();
          const personal = findPersonalByBarcode(codeStr);
          if (personal) {
            snapshot = jsonClone(personal);
          } else {
            const cat = await resolveCatalogByBarcodeOrId({ barcode: codeStr });
            if (cat?.food) snapshot = cat.food;
          }
          if (!snapshot) throw notFound(`Product with barcode "${codeStr}" not found`);
        }

        if (item.amount != null || item.unit != null || item.portionId != null) {
          const defaultUnit = snapshot.kind === 'recipe' ? 'serving' : snapshot.reference.unit;
          const defaultAmount = snapshot.kind === 'recipe' ? 1 : snapshot.reference.amount;
          quantity = {
            amount: Number(item.amount ?? defaultAmount),
            unit: item.unit ?? (item.portionId ? 'portion' : defaultUnit),
            ...(item.portionId ? { portionId: item.portionId } : {}),
          };
        } else {
          quantity = resolveSuggestedQuantity(snapshot, null);
        }
      } else {
        const cleanName = String(item.name ?? '').trim();
        if (!cleanName) throw badRequest(`items[${i}].name is required`);
        if (item.kcal === null || item.kcal === undefined || item.kcal === '' || typeof item.kcal === 'boolean') {
          throw badRequest(`items[${i}].kcal is required and must be a non-negative number`);
        }
        const kcalNum = Number(item.kcal);
        if (!Number.isFinite(kcalNum) || kcalNum < 0) {
          throw badRequest(`items[${i}].kcal must be a non-negative number`);
        }
        const nutrients = parseNutrientsInput({ ...item, kcal: kcalNum });
        const minRef = computeMinReferenceMass(nutrients);

        if (item.saveToPersonalFoods === true) {
          const refUnit = item.unit === 'ml' ? 'ml' : 'g';
          const refAmount = (typeof item.referenceGrams === 'number' && Number.isFinite(item.referenceGrams) && item.referenceGrams > 0)
            ? item.referenceGrams
            : minRef;
          const foodId = newNutritionId();
          const food = {
            schemaVersion: NUTRITION_SCHEMA_VERSION,
            kind: 'food',
            id: foodId,
            name: cleanName,
            brand: typeof item.brand === 'string' ? item.brand.trim() : '',
            reference: { amount: refAmount, unit: refUnit },
            nutrients,
            portions: [{ id: 'serving', label: '1 serving', amount: refAmount, unit: refUnit }],
            defaultQuantity: { amount: 1, unit: 'portion', portionId: 'serving' },
            source: { kind: 'custom' },
          };
          assertFriendlyValid(validateFood(food), `items[${i}]`);
          commands.push({ collection: 'customFoods', id: food.id, value: food });
          snapshot = food;
          if (item.amount != null && item.unit != null) {
            quantity = {
              amount: Number(item.amount),
              unit: item.unit,
              ...(item.portionId ? { portionId: item.portionId } : {}),
            };
          } else if (item.amount != null && Number(item.amount) > 0) {
            quantity = { amount: Number(item.amount), unit: 'portion', portionId: 'serving' };
          } else {
            quantity = { amount: 1, unit: 'portion', portionId: 'serving' };
          }
        } else {
          const refGrams = Math.max(
            100,
            Math.ceil(
              (nutrients.protein || 0) +
              Math.max(nutrients.carbs || 0, nutrients.sugar || 0) +
              (nutrients.fat || 0) +
              (nutrients.fiber || 0) +
              1
            )
          );
          const safeRef = Math.max(refGrams, minRef);
          const entryId = newNutritionId();
          entryKind = 'quick';
          snapshot = {
            schemaVersion: NUTRITION_SCHEMA_VERSION,
            id: `quick-${entryId}`,
            kind: 'food',
            name: cleanName,
            brand: typeof item.brand === 'string' ? item.brand.trim() : '',
            reference: { amount: safeRef, unit: 'g' },
            nutrients,
            portions: [{ id: 'quick', label: '1×', amount: safeRef, unit: 'g' }],
            defaultQuantity: { amount: 1, unit: 'portion', portionId: 'quick' },
            source: { kind: 'custom', quickAdd: true },
          };
          quantity = { amount: 1, unit: 'portion', portionId: 'quick' };
          const entry = {
            schemaVersion: NUTRITION_SCHEMA_VERSION,
            id: entryId,
            d: targetDate,
            meal,
            entryKind,
            snapshot,
            quantity,
            note: typeof item.note === 'string' ? item.note : '',
          };
          assertFriendlyValid(validateFoodEntry(entry), `items[${i}]`);
          commands.push({ collection: 'foodEntries', id: entry.id, value: entry });
          plannedEntries.push(entry);
          continue;
        }
      }

      const entryId = newNutritionId();
      const entry = {
        schemaVersion: NUTRITION_SCHEMA_VERSION,
        id: entryId,
        d: targetDate,
        meal,
        ...(entryKind ? { entryKind } : {}),
        snapshot,
        quantity,
        note: typeof item.note === 'string' ? item.note : '',
      };
      assertFriendlyValid(validateFoodEntry(entry), `items[${i}]`);
      commands.push({ collection: 'foodEntries', id: entry.id, value: entry });
      plannedEntries.push(entry);
    }

    const mutated = await runJob({ user, auth, job: { action: 'ai_mutate', commands } });
    const day = await getDay({ user, auth, date: targetDate, isTrainingDay: isTrainingDayForDate(readState(user.id), targetDate, today, tz) });

    return {
      commitId: mutated.commitId,
      date: targetDate,
      meal,
      loggedEntries: plannedEntries.map(formatDayEntry),
      day,
    };
  };

  const updateEntry = async ({ user, auth, id, patch } = {}) => {
    if (typeof id !== 'string' || !id.trim()) throw badRequest('id is required');
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw badRequest('patch must be an object');

    const read = await runJob({
      user,
      auth,
      job: { action: 'ai_read', query: { includeLibrary: false, findEntryId: id } },
    });
    const existing = read.domains?.[0]?.records?.foodEntries?.find(e => e.id === id) ?? null;
    if (!existing) throw notFound(`Entry "${id}" not found`);

    const updated = jsonClone(existing);
    if (patch.date != null) {
      if (!isNutritionDate(patch.date)) throw badRequest('date must be YYYY-MM-DD');
      updated.d = patch.date;
    }
    if (patch.meal != null) {
      if (!MEALS.includes(patch.meal)) throw badRequest(`meal must be one of: ${MEALS.join(', ')}`);
      updated.meal = patch.meal;
    }
    if (patch.note !== undefined) {
      if (patch.note !== null && typeof patch.note !== 'string') throw badRequest('note must be a string');
      updated.note = patch.note;
    }

    if (patch.quantity != null || patch.amount != null || patch.unit != null || patch.portionId !== undefined) {
      const baseQty = patch.quantity && typeof patch.quantity === 'object' ? patch.quantity : updated.quantity;
      const nextQty = {
        ...baseQty,
        ...(patch.amount != null ? { amount: Number(patch.amount) } : {}),
        ...(patch.unit != null ? { unit: patch.unit } : {}),
        ...(patch.portionId !== undefined ? { portionId: patch.portionId } : {}),
      };
      if (nextQty.unit !== 'portion') delete nextQty.portionId;
      updated.quantity = nextQty;
    }

    const macroKeys = ['name', ...NUTRIENTS];
    const hasMacroPatch = macroKeys.some(k => Object.hasOwn(patch, k) && patch[k] !== undefined);
    if (hasMacroPatch) {
      if (!isQuickAddEntry(existing)) {
        throw badRequest('Macro edits are only supported on quick-add entries; edit quantity or log a new food');
      }
      if (patch.name !== undefined) {
        const cleanName = String(patch.name ?? '').trim();
        if (!cleanName) throw badRequest('name must be non-empty');
        updated.snapshot.name = cleanName;
      }
      const nextNutrients = { ...updated.snapshot.nutrients };
      for (const k of NUTRIENTS) {
        if (Object.hasOwn(patch, k) && patch[k] !== undefined) {
          nextNutrients[k] = optionalNutrientValue(patch[k], k);
        }
      }
      if (nextNutrients.sugar != null && nextNutrients.carbs != null && nextNutrients.sugar > nextNutrients.carbs) {
        throw badRequest('sugar cannot exceed carbs');
      }
      if (nextNutrients.saturatedFat != null && nextNutrients.fat != null && nextNutrients.saturatedFat > nextNutrients.fat) {
        throw badRequest('saturatedFat cannot exceed fat');
      }
      updated.snapshot.nutrients = nextNutrients;
      if (updated.snapshot.reference?.unit === 'g') {
        const minRef = computeMinReferenceMass(nextNutrients);
        if (updated.snapshot.reference.amount < minRef) {
          updated.snapshot.reference.amount = minRef;
          if (Array.isArray(updated.snapshot.portions) && updated.snapshot.portions[0]?.id === 'quick') {
            updated.snapshot.portions[0].amount = minRef;
          }
        }
      }
    }

    assertFriendlyValid(validateFoodEntry(updated), 'Invalid entry update');
    const mutated = await runJob({
      user,
      auth,
      job: { action: 'ai_mutate', commands: [{ collection: 'foodEntries', id, value: updated }] },
    });
    const resItem = mutated.results?.[0] ?? { actualId: id, movedFromId: null };
    const finalEntry = { ...updated, id: resItem.actualId };
    const day = await getDay({ user, auth, date: finalEntry.d });

    return {
      entry: formatDayEntry(finalEntry),
      previousId: id,
      movedFromId: resItem.movedFromId ?? null,
      day,
    };
  };

  const deleteEntry = async ({ user, auth, id } = {}) => {
    if (typeof id !== 'string' || !id.trim()) throw badRequest('id is required');
    const read = await runJob({
      user,
      auth,
      job: { action: 'ai_read', query: { includeLibrary: false, findEntryId: id } },
    });
    const existing = read.domains?.[0]?.records?.foodEntries?.find(e => e.id === id) ?? null;
    if (!existing) throw notFound(`Entry "${id}" not found`);

    await runJob({
      user,
      auth,
      job: { action: 'ai_mutate', commands: [{ collection: 'foodEntries', id, value: null }] },
    });
    const day = await getDay({ user, auth, date: existing.d });
    return { deleted: true, id, date: existing.d, day };
  };

  const logWater = async ({ user, auth, date, ml } = {}) => {
    const { today } = getUserState(user);
    const targetDate = date ?? today;
    if (!isNutritionDate(targetDate)) throw badRequest('date must be YYYY-MM-DD');
    const amount = Number(ml);
    if (ml === null || ml === '' || typeof ml === 'boolean' || !Number.isFinite(amount) || amount <= 0) {
      throw badRequest('ml must be a positive number');
    }

    const entry = {
      schemaVersion: NUTRITION_SCHEMA_VERSION,
      id: newNutritionId(),
      d: targetDate,
      meal: 'snack',
      entryKind: 'water',
      snapshot: {
        schemaVersion: NUTRITION_SCHEMA_VERSION,
        id: 'opengym-water',
        kind: 'food',
        name: 'Water',
        brand: '',
        reference: { amount: 100, unit: 'ml' },
        nutrients: {
          kcal: 0,
          protein: 0,
          carbs: 0,
          fat: 0,
          fiber: 0,
          sugar: 0,
          saturatedFat: 0,
          sodium: 0,
        },
        portions: [],
        source: { kind: 'custom', hydration: true },
      },
      quantity: { amount, unit: 'ml' },
      note: '',
    };
    assertFriendlyValid(validateFoodEntry(entry), 'Invalid water entry');

    await runJob({
      user,
      auth,
      job: { action: 'ai_mutate', commands: [{ collection: 'foodEntries', id: entry.id, value: entry }] },
    });
    const day = await getDay({ user, auth, date: targetDate });
    return {
      entry: {
        id: entry.id,
        d: entry.d,
        meal: entry.meal,
        ml: amount,
        quantity: entry.quantity,
      },
      hydration: day.hydration,
    };
  };

  const savePersonalFood = async ({ user, auth, input } = {}) => {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw badRequest('food input must be an object');
    const cleanName = String(input.name ?? '').trim();
    if (!cleanName) throw badRequest('name is required');

    const nutrientSrc = input.nutrients && typeof input.nutrients === 'object' ? input.nutrients : input;
    const nutrients = parseNutrientsInput(nutrientSrc);
    const refObj = input.reference && typeof input.reference === 'object'
      ? { amount: Number(input.reference.amount), unit: input.reference.unit }
      : {
          amount: Number(input.referenceAmount ?? 100),
          unit: input.referenceUnit ?? 'g',
        };

    const portions = Array.isArray(input.portions)
      ? input.portions.map(p => ({
          id: p?.id || newNutritionId(),
          label: String(p?.label ?? '').trim(),
          amount: Number(p?.amount),
          unit: p?.unit,
        }))
      : [];

    const source = {
      kind: 'custom',
      ...(typeof input.barcode === 'string' && input.barcode.trim() ? { externalId: input.barcode.trim() } : {}),
    };

    const food = {
      schemaVersion: NUTRITION_SCHEMA_VERSION,
      kind: 'food',
      id: typeof input.id === 'string' && input.id.trim() ? input.id.trim() : newNutritionId(),
      name: cleanName,
      brand: typeof input.brand === 'string' ? input.brand.trim() : '',
      reference: refObj,
      nutrients,
      portions,
      ...(input.densityGPerMl != null ? { densityGPerMl: Number(input.densityGPerMl) } : {}),
      ...(input.defaultQuantity != null ? { defaultQuantity: input.defaultQuantity } : {}),
      source,
    };
    assertFriendlyValid(validateFood(food), 'Invalid food');

    await runJob({
      user,
      auth,
      job: { action: 'ai_mutate', commands: [{ collection: 'customFoods', id: food.id, value: food }] },
    });
    return { food };
  };

  const saveRecipe = async ({ user, auth, input } = {}) => {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw badRequest('recipe input must be an object');
    const cleanName = String(input.name ?? '').trim();
    if (!cleanName) throw badRequest('name is required');
    if (!Array.isArray(input.ingredients) || input.ingredients.length === 0) {
      throw badRequest('ingredients must be a non-empty array');
    }

    const read = await runJob({
      user,
      auth,
      job: { action: 'ai_read', query: { includeLibrary: true, months: [] } },
    });
    const { customFoods, savedFoods } = collectRecords(read.domains);
    const foodById = new Map();
    for (const f of [...savedFoods, ...customFoods]) foodById.set(f.id, f);

    const ingredients = [];
    for (let i = 0; i < input.ingredients.length; i++) {
      const item = input.ingredients[i];
      if (!item || typeof item !== 'object') throw badRequest(`ingredients[${i}] must be an object`);
      let food;
      if (item.food && typeof item.food === 'object') {
        const inline = {
          schemaVersion: NUTRITION_SCHEMA_VERSION,
          kind: 'food',
          id: item.food.id || newNutritionId(),
          name: item.food.name,
          brand: typeof item.food.brand === 'string' ? item.food.brand : '',
          reference: item.food.reference,
          nutrients: parseNutrientsInput(item.food.nutrients ?? {}),
          portions: Array.isArray(item.food.portions) ? item.food.portions : [],
          ...(item.food.densityGPerMl != null ? { densityGPerMl: Number(item.food.densityGPerMl) } : {}),
          source: item.food.source ?? { kind: 'custom' },
        };
        assertFriendlyValid(validateFood(inline), `ingredients[${i}].food`);
        food = inline;
      } else if (item.foodId) {
        const found = foodById.get(item.foodId);
        if (found) food = jsonClone(found);
        else {
          const cat = await resolveCatalogByBarcodeOrId({ foodId: item.foodId });
          if (cat?.food) food = cat.food;
        }
        if (!food) throw notFound(`Ingredient food "${item.foodId}" not found`);
      } else {
        throw badRequest(`ingredients[${i}] requires foodId or food`);
      }

      const quantity = item.quantity && typeof item.quantity === 'object'
        ? {
            amount: Number(item.quantity.amount),
            unit: item.quantity.unit,
            ...(item.quantity.portionId ? { portionId: item.quantity.portionId } : {}),
          }
        : {
            amount: Number(item.amount),
            unit: item.unit,
            ...(item.portionId ? { portionId: item.portionId } : {}),
          };

      ingredients.push({
        id: item.id || newNutritionId(),
        food,
        quantity,
      });
    }

    const rawYield = input.yield && typeof input.yield === 'object' ? input.yield : {};
    const recipeYield = {
      servings: Number(rawYield.servings ?? input.servings ?? 1),
      ...(rawYield.grams != null || input.yieldGrams != null ? { grams: Number(rawYield.grams ?? input.yieldGrams) } : {}),
      ...(rawYield.ml != null || input.yieldMl != null ? { ml: Number(rawYield.ml ?? input.yieldMl) } : {}),
    };

    const recipe = {
      schemaVersion: NUTRITION_SCHEMA_VERSION,
      id: typeof input.id === 'string' && input.id.trim() ? input.id.trim() : newNutritionId(),
      name: cleanName,
      yield: recipeYield,
      ingredients,
    };

    assertFriendlyValid(validateRecipe(recipe), 'Invalid recipe');
    const snapshot = createRecipeSnapshot(recipe);

    await runJob({
      user,
      auth,
      job: { action: 'ai_mutate', commands: [{ collection: 'recipes', id: recipe.id, value: recipe }] },
    });
    return { recipe, snapshot };
  };

  const setGoals = async ({ user, auth, input } = {}) => {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw badRequest('goal input must be an object');
    const { today } = getUserState(user);
    const start = input.start ?? today;
    if (!isNutritionDate(start)) throw badRequest('start must be YYYY-MM-DD');

    const mode = input.mode ?? 'custom';
    if (!['custom', 'maintenance', 'bulk', 'cut'].includes(mode)) {
      throw badRequest('mode must be one of: custom, maintenance, bulk, cut');
    }

    const targetSrc = input.targets && typeof input.targets === 'object' ? input.targets : input;
    const targets = parseNutrientsInput(targetSrc, { allowAllNull: false });

    const goal = {
      schemaVersion: NUTRITION_SCHEMA_VERSION,
      id: typeof input.id === 'string' && input.id.trim() ? input.id.trim() : newNutritionId(),
      mode,
      start,
      end: input.end ?? null,
      targets,
      ...(input.trainingTargets != null ? { trainingTargets: parseNutrientsInput(input.trainingTargets) } : {}),
      ...(input.waterTargetMl != null ? { waterTargetMl: Number(input.waterTargetMl) } : {}),
      ...(input.basis != null ? { basis: input.basis } : {}),
    };
    assertFriendlyValid(validateNutritionGoal(goal), 'Invalid goal');

    const read = await runJob({
      user,
      auth,
      job: { action: 'ai_read', query: { includeLibrary: true, months: [] } },
    });
    const { goals: existingGoals } = collectRecords(read.domains);

    const commands = [];
    const adjustedGoals = [];
    const newEnd = goal.end ?? '9999-12-31';

    for (const existing of existingGoals) {
      if (existing.id === goal.id) continue;
      const existingEnd = existing.end ?? '9999-12-31';
      if (existing.start <= newEnd && existingEnd >= goal.start) {
        if (existing.start < goal.start) {
          const updatedExisting = { ...jsonClone(existing), end: dayBefore(goal.start) };
          assertFriendlyValid(validateNutritionGoal(updatedExisting), 'Invalid existing goal adjustment');
          commands.push({ collection: 'nutritionGoals', id: existing.id, value: updatedExisting });
          adjustedGoals.push(updatedExisting);
        } else {
          // Existing goal starts on or after the new goal and overlaps it: tombstone to avoid conflict.
          commands.push({ collection: 'nutritionGoals', id: existing.id, value: null });
          adjustedGoals.push({ id: existing.id, deleted: true });
        }
      }
    }

    commands.push({ collection: 'nutritionGoals', id: goal.id, value: goal });

    await runJob({
      user,
      auth,
      job: { action: 'ai_mutate', commands },
    });

    return { goal, adjustedGoals };
  };

  return {
    getDay,
    getSummary,
    searchFoods,
    logDishes,
    updateEntry,
    deleteEntry,
    logWater,
    savePersonalFood,
    saveRecipe,
    setGoals,
  };
}
