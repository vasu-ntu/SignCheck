const FEATURE_TYPES = ['left_hand', 'right_hand', 'pose'];
const HAND_TYPES = new Set(['left_hand', 'right_hand']);
const FRAME_COUNT = 24;

function frameMotion(first, second) {
  let total = 0;
  let count = 0;
  for (const type of FEATURE_TYPES) {
    first[type].forEach((point, index) => {
      const nextPoint = second[type][index];
      if (point && nextPoint) {
        total += pointDistance(point, nextPoint);
        count += 1;
      }
    });
  }
  return count ? total / count : 0;
}

function activeFrames(sequence) {
  const frames = sequence?.frames || [];
  if (frames.length < 4) return frames;
  const energies = frames.slice(1).map((frame, index) => frameMotion(frames[index], frame));
  const baseline = energies.slice().sort((first, second) => first - second)[Math.floor(energies.length / 2)] || 0;
  const threshold = Math.max(baseline * 2.25, 0.004);
  const active = energies.map((energy) => energy >= threshold);
  const firstActive = active.findIndex(Boolean);
  const lastActive = active.length - 1 - [...active].reverse().findIndex(Boolean);
  if (firstActive < 0 || lastActive < firstActive) return frames;
  const padding = 2;
  const start = Math.max(0, firstActive - padding);
  const end = Math.min(frames.length - 1, lastActive + 1 + padding);
  return frames.slice(start, end + 1);
}

function sampleFrames(sequence) {
  const frames = activeFrames(sequence);
  if (!frames.length) return [];
  return Array.from({ length: FRAME_COUNT }, (_, index) => {
    const sourceIndex = Math.min(frames.length - 1, Math.round(index * (frames.length - 1) / (FRAME_COUNT - 1)));
    return frames[sourceIndex];
  });
}

function pointDistance(first, second) {
  if (!first || !second) return null;
  return Math.sqrt(first.reduce((total, value, index) => total + ((value - second[index]) ** 2), 0));
}

function compareType(attemptFrames, referenceFrames, type) {
  const distances = [];
  attemptFrames.forEach((attempt, index) => {
    const reference = referenceFrames[index];
    const attemptMask = attempt[`${type}Mask`];
    const referenceMask = reference[`${type}Mask`];
    attempt[type].forEach((point, pointIndex) => {
      if (attemptMask[pointIndex] && referenceMask[pointIndex]) {
        const distance = pointDistance(point, reference[type][pointIndex]);
        if (distance !== null) distances.push(distance);
      }
    });
  });
  if (!distances.length) return { score: 0, coverage: 0, distance: null };
  const distance = distances.reduce((total, value) => total + value, 0) / distances.length;
  const coverage = distances.length / (attemptFrames.length * attemptFrames[0][type].length);
  return { score: Math.max(0, Math.min(100, Math.round(100 * Math.exp(-distance * 3)))), coverage, distance };
}

function compareMotion(attemptFrames, referenceFrames, types) {
  const similarities = [];
  for (let index = 1; index < attemptFrames.length; index += 1) {
    const previousAttempt = attemptFrames[index - 1];
    const previousReference = referenceFrames[index - 1];
    const currentAttempt = attemptFrames[index];
    const currentReference = referenceFrames[index];
    types.forEach((type) => currentAttempt[type].forEach((point, pointIndex) => {
      const referencePoint = currentReference[type][pointIndex];
      const previousPoint = previousAttempt[type][pointIndex];
      const previousReferencePoint = previousReference[type][pointIndex];
      if (!point || !referencePoint || !previousPoint || !previousReferencePoint) return;
      const attemptDelta = point.map((value, axis) => value - previousPoint[axis]);
      const referenceDelta = referencePoint.map((value, axis) => value - previousReferencePoint[axis]);
      const attemptMagnitude = Math.hypot(...attemptDelta);
      const referenceMagnitude = Math.hypot(...referenceDelta);
      const motionDeadzone = 0.008;
      const attemptMoving = attemptMagnitude >= motionDeadzone;
      const referenceMoving = referenceMagnitude >= motionDeadzone;
      if (!attemptMoving && !referenceMoving) {
        similarities.push(1);
        return;
      }
      if (!attemptMoving || !referenceMoving) {
        similarities.push(0);
        return;
      }
      const cosine = attemptDelta.reduce((total, value, axis) => total + value * referenceDelta[axis], 0) / (attemptMagnitude * referenceMagnitude);
      const directionSimilarity = Math.max(0, Math.min(1, (cosine + 1) / 2));
      const magnitudeSimilarity = Math.max(0, 1 - Math.abs(Math.log((attemptMagnitude + 0.001) / (referenceMagnitude + 0.001))) / 3);
      similarities.push(directionSimilarity * 0.7 + magnitudeSimilarity * 0.3);
    }));
  }
  if (!similarities.length) return 0;
  return Math.round(similarities.reduce((total, value) => total + value, 0) / similarities.length * 100);
}

export function compareSequences(attempt, reference) {
  const attemptActiveFrameCount = activeFrames(attempt).length;
  const referenceActiveFrameCount = activeFrames(reference).length;
  const attemptFrames = sampleFrames(attempt);
  const referenceFrames = sampleFrames(reference);
  if (!attemptFrames.length || !referenceFrames.length) throw new Error('Sequences contain no frames');

  const hand = compareType(attemptFrames, referenceFrames, 'left_hand');
  const rightHand = compareType(attemptFrames, referenceFrames, 'right_hand');
  const attemptMotionEnergy = averageMotionEnergy(attemptFrames);
  const referenceMotionEnergy = averageMotionEnergy(referenceFrames);
  const movementScore = attemptMotionEnergy < 0.008 && referenceMotionEnergy >= 0.008
    ? 0
    : compareMotion(attemptFrames, referenceFrames, ['left_hand', 'right_hand', 'pose']);
  const handScores = [hand, rightHand].filter((result) => result.coverage > 0).map((result) => result.score);
  const handScore = handScores.length ? Math.round(handScores.reduce((total, value) => total + value, 0) / handScores.length) : 0;
  const handCoverage = [hand, rightHand].filter((result) => result.coverage > 0).map((result) => result.coverage);
  const coverage = handCoverage.length ? Math.round(handCoverage.reduce((total, value) => total + value, 0) / handCoverage.length * 100) : 0;
  const score = Math.round(handScore * 0.65 + movementScore * 0.35);
  const feedback = {
    handShape: handScore >= 80 ? 'Hand landmarks are close to the reference.' : 'Try to match the reference hand shape and orientation more closely.',
    movement: attemptMotionEnergy < 0.008 ? 'Little movement was detected. Perform the sign instead of holding one pose.' : movementScore >= 80 ? 'Your movement direction and timing follow the reference well.' : 'Try to match the reference movement direction and timing more closely.',
    quality: coverage < 35 ? 'Some hand landmarks were missing; keep the signing hand visible.' : null,
  };
  return { score, handScore, movementScore, coverage, attemptActiveFrameCount, referenceActiveFrameCount, attemptMotionEnergy, referenceMotionEnergy, feedback, modelVersion: 'landmark-trajectory-poc-v5' };
}

function averageMotionEnergy(frames) {
  if (frames.length < 2) return 0;
  let total = 0;
  for (let index = 1; index < frames.length; index += 1) total += frameMotion(frames[index - 1], frames[index]);
  return total / (frames.length - 1);
}