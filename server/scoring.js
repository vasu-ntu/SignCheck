// Compares a learner's attempt with a reference recording of the same sign.
// Both are lists of frames of hand and body points, measured from the left shoulder in shoulder widths.

const FEATURE_TYPES = ['left_hand', 'right_hand', 'pose'];
const HAND_TYPES = ['left_hand', 'right_hand'];
// Both recordings are resampled to this many frames before they're compared
const FRAME_COUNT = 32;
// How far the timing may stretch when lining the attempt up with the reference (as a share of its length)
const ALIGN_WINDOW = 0.4;
// Movement is compared over this many frames at a time, which smooths out small tracking jitter
const MOTION_STEP = 3;
// Palm movements smaller than this (in shoulder widths) count as "keeping still"
const MOTION_DEADZONE = 0.02;
const PALM_POINTS = [0, 5, 9, 13, 17];
const FINGERS = { thumb: [1, 2, 3, 4], index: [5, 6, 7, 8], middle: [9, 10, 11, 12], ring: [13, 14, 15, 16], pinky: [17, 18, 19, 20] };
const ELBOWS = [13, 14];
// Body points that swap places when a recording is mirrored (left eye with right eye, left elbow with right elbow, ...)
const POSE_PAIRS = [[1, 4], [2, 5], [3, 6], [7, 8], [9, 10], [11, 12], [13, 14], [15, 16], [17, 18], [19, 20], [21, 22], [23, 24], [25, 26], [27, 28], [29, 30], [31, 32]];
// How far off (in shoulder widths) a hand position, finger shape or single joint can be before the feedback
// calls it out. Calibrated on the dataset recordings: at these limits, about 1 in 10 people doing the right sign
// get flagged, compared with more than half of those doing a different sign.
const LIMITS = { location: 0.28, finger: 0.18, joint: 0.35 };
// Movement comparisons couldn't reliably tell right from wrong on the dataset, so movement feedback only points out
// where the movement differed most, and only when the movement score is below this
const MOVEMENT_TIP_BELOW = 50;
// Hand position counts for 80% of the score and movement for 20%: the most reliable mix measured on the dataset
const HAND_WEIGHT = 0.8;
export const MODEL_VERSION = 'landmark-trajectory-v6-dtw';

const mean = (values) => (values.length ? values.reduce((total, value) => total + value, 0) / values.length : 0);
const clampScore = (value) => Math.max(0, Math.min(100, Math.round(value)));
// Straight-line distance between two points. The comparison uses only across and up/down (x and y),
// because the depth value (z) from a normal webcam is too noisy to be useful.
const distance2d = (first, second) => Math.hypot(first[0] - second[0], first[1] - second[1]);
const pointDistance = (first, second) => Math.sqrt(first.reduce((total, value, index) => total + ((value - second[index]) ** 2), 0));
const visible = (frame, type, index) => Boolean(frame[type][index] && frame[`${type}Mask`][index]);
const hasHandType = (frame, type) => frame[`${type}Mask`].some(Boolean);

// Average distance moved by every point between two frames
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

// Cuts off the still frames before and after the sign, keeping a little padding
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

// Picks FRAME_COUNT evenly spaced frames from the active part of a recording
function sampleFrames(sequence) {
  const frames = activeFrames(sequence);
  if (!frames.length) return [];
  return Array.from({ length: FRAME_COUNT }, (_, index) => frames[Math.min(frames.length - 1, Math.round(index * (frames.length - 1) / (FRAME_COUNT - 1)))]);
}

function averageMotionEnergy(frames) {
  if (frames.length < 2) return 0;
  let total = 0;
  for (let index = 1; index < frames.length; index += 1) total += frameMotion(frames[index - 1], frames[index]);
  return total / (frames.length - 1);
}

// The middle of the palm (average of the wrist and the knuckles), or null if too few of those points were found
function palmCenter(frame, type) {
  const points = PALM_POINTS.filter((index) => visible(frame, type, index)).map((index) => frame[type][index]);
  if (points.length < 3) return null;
  return [mean(points.map((point) => point[0])), mean(points.map((point) => point[1]))];
}

// How different two frames look: the average gap between matching hand points, plus a penalty when
// a hand is visible in one frame but not the other. Used to line the two recordings up in time.
function frameCost(attempt, reference) {
  const gaps = [];
  HAND_TYPES.forEach((type) => attempt[type].forEach((point, index) => {
    if (visible(attempt, type, index) && visible(reference, type, index)) gaps.push(distance2d(point, reference[type][index]));
  }));
  const mismatchedHands = HAND_TYPES.filter((type) => hasHandType(attempt, type) !== hasHandType(reference, type)).length;
  return (gaps.length ? mean(gaps) : 1) + mismatchedHands * 0.5;
}

// Lines the attempt up with the reference in time (dynamic time warping), so signing a bit faster or slower
// isn't punished. Returns one attempt frame for every reference frame.
function alignToReference(attemptFrames, referenceFrames) {
  const rows = attemptFrames.length;
  const columns = referenceFrames.length;
  const window = Math.max(Math.ceil(ALIGN_WINDOW * Math.max(rows, columns)), Math.abs(rows - columns));
  const cost = Array.from({ length: rows + 1 }, () => new Array(columns + 1).fill(Infinity));
  cost[0][0] = 0;
  for (let row = 1; row <= rows; row += 1) {
    for (let column = Math.max(1, row - window); column <= Math.min(columns, row + window); column += 1) {
      cost[row][column] = frameCost(attemptFrames[row - 1], referenceFrames[column - 1]) + Math.min(cost[row - 1][column], cost[row][column - 1], cost[row - 1][column - 1]);
    }
  }
  // Walk back from the end to find which attempt frames were matched with each reference frame
  const matches = Array.from({ length: columns }, () => []);
  let row = rows;
  let column = columns;
  while (row > 0 && column > 0) {
    matches[column - 1].push(row - 1);
    const diagonal = cost[row - 1][column - 1];
    const up = cost[row - 1][column];
    const left = cost[row][column - 1];
    if (diagonal <= up && diagonal <= left) { row -= 1; column -= 1; } else if (up < left) row -= 1; else column -= 1;
  }
  // When several attempt frames match one reference frame, use the middle one
  return matches.map((list) => attemptFrames[list.length ? list.sort((first, second) => first - second)[Math.floor(list.length / 2)] : 0]);
}

// Compares one hand point by point across the lined-up frames
function compareHand(attemptFrames, referenceFrames, type) {
  const jointTotals = Array(21).fill(0);
  const jointCounts = Array(21).fill(0);
  attemptFrames.forEach((attempt, frameIndex) => {
    const reference = referenceFrames[frameIndex];
    attempt[type].forEach((point, joint) => {
      if (visible(attempt, type, joint) && visible(reference, type, joint)) {
        jointTotals[joint] += distance2d(point, reference[type][joint]);
        jointCounts[joint] += 1;
      }
    });
  });
  const count = jointCounts.reduce((total, value) => total + value, 0);
  if (!count) return { score: 0, coverage: 0, distance: null, joints: Array(21).fill(null) };
  const distance = jointTotals.reduce((total, value) => total + value, 0) / count;
  return { score: clampScore(100 * Math.exp(-distance * 3)), coverage: count / (attemptFrames.length * 21), distance, joints: jointTotals.map((total, joint) => (jointCounts[joint] ? total / jointCounts[joint] : null)) };
}

// Where the palm was compared with the reference, and how each finger's shape differed (measured from the palm,
// so a hand that's in the wrong place but shaped right only counts as a position problem)
function handDetails(attemptFrames, referenceFrames, type) {
  const offsets = [];
  const sideGaps = [];
  const fingerErrors = Object.fromEntries(Object.keys(FINGERS).map((finger) => [finger, []]));
  attemptFrames.forEach((attempt, frameIndex) => {
    const reference = referenceFrames[frameIndex];
    const attemptPalm = palmCenter(attempt, type);
    const referencePalm = palmCenter(reference, type);
    if (!attemptPalm || !referencePalm) return;
    offsets.push([attemptPalm[0] - referencePalm[0], attemptPalm[1] - referencePalm[1]]);
    // Distance from the middle of the body (halfway between the shoulders), to tell "too far out" from "too far in"
    const middle = (frame) => (frame.pose[12] ? frame.pose[12][0] / 2 : null);
    if (middle(attempt) !== null && middle(reference) !== null) sideGaps.push(Math.abs(attemptPalm[0] - middle(attempt)) - Math.abs(referencePalm[0] - middle(reference)));
    Object.entries(FINGERS).forEach(([finger, joints]) => {
      const gaps = joints.filter((joint) => visible(attempt, type, joint) && visible(reference, type, joint)).map((joint) => distance2d([attempt[type][joint][0] - attemptPalm[0], attempt[type][joint][1] - attemptPalm[1]], [reference[type][joint][0] - referencePalm[0], reference[type][joint][1] - referencePalm[1]]));
      if (gaps.length) fingerErrors[finger].push(mean(gaps));
    });
  });
  if (!offsets.length) return null;
  return {
    location: mean(offsets.map((offset) => Math.hypot(...offset))),
    offsetY: mean(offsets.map((offset) => offset[1])),
    sideGap: sideGaps.length ? mean(sideGaps) : 0,
    fingers: Object.fromEntries(Object.entries(fingerErrors).filter(([, values]) => values.length).map(([finger, values]) => [finger, mean(values)])),
  };
}

// Compares how the palms moved, a few frames at a time: 70% direction, 30% size of the movement
function palmMovement(attemptFrames, referenceFrames) {
  const steps = [];
  for (let index = 0; index + MOTION_STEP < referenceFrames.length; index += 1) {
    const values = [];
    HAND_TYPES.forEach((type) => {
      const attemptFrom = palmCenter(attemptFrames[index], type);
      const attemptTo = palmCenter(attemptFrames[index + MOTION_STEP], type);
      const referenceFrom = palmCenter(referenceFrames[index], type);
      const referenceTo = palmCenter(referenceFrames[index + MOTION_STEP], type);
      if (!attemptFrom || !attemptTo || !referenceFrom || !referenceTo) return;
      const attemptMove = [attemptTo[0] - attemptFrom[0], attemptTo[1] - attemptFrom[1]];
      const referenceMove = [referenceTo[0] - referenceFrom[0], referenceTo[1] - referenceFrom[1]];
      const attemptSize = Math.hypot(...attemptMove);
      const referenceSize = Math.hypot(...referenceMove);
      const attemptMoving = attemptSize >= MOTION_DEADZONE;
      const referenceMoving = referenceSize >= MOTION_DEADZONE;
      let similarity;
      if (!attemptMoving && !referenceMoving) similarity = 1;
      else if (!attemptMoving || !referenceMoving) similarity = 0;
      else {
        const cosine = (attemptMove[0] * referenceMove[0] + attemptMove[1] * referenceMove[1]) / (attemptSize * referenceSize);
        const direction = Math.max(0, Math.min(1, (cosine + 1) / 2));
        const size = Math.max(0, 1 - Math.abs(Math.log((attemptSize + 0.001) / (referenceSize + 0.001))) / 3);
        similarity = direction * 0.7 + size * 0.3;
      }
      values.push({ similarity, attemptSize, referenceSize, attemptRise: -attemptMove[1], referenceRise: -referenceMove[1] });
    });
    if (values.length) steps.push({ index, similarity: mean(values.map((value) => value.similarity)), attemptSize: mean(values.map((value) => value.attemptSize)), referenceSize: mean(values.map((value) => value.referenceSize)), attemptRise: mean(values.map((value) => value.attemptRise)), referenceRise: mean(values.map((value) => value.referenceRise)) });
  }
  return steps;
}

// Splits the movement into the start, middle and end of the sign
function movementPhases(steps, frameCount) {
  const names = ['start', 'middle', 'end'];
  return names.map((phase, part) => {
    const inPhase = steps.filter((step) => Math.min(2, Math.floor((step.index / Math.max(1, frameCount - MOTION_STEP)) * 3)) === part);
    if (!inPhase.length) return null;
    return { phase, similarity: mean(inPhase.map((step) => step.similarity)), attemptSize: mean(inPhase.map((step) => step.attemptSize)), referenceSize: mean(inPhase.map((step) => step.referenceSize)), attemptRise: mean(inPhase.map((step) => step.attemptRise)), referenceRise: mean(inPhase.map((step) => step.referenceRise)) };
  }).filter(Boolean);
}

// How far each elbow was from the reference, and whether it was higher or lower
function elbowDetails(attemptFrames, referenceFrames) {
  return ELBOWS.map((joint) => {
    const pairs = attemptFrames.map((attempt, index) => [attempt, referenceFrames[index]]).filter(([attempt, reference]) => visible(attempt, 'pose', joint) && visible(reference, 'pose', joint));
    if (!pairs.length) return null;
    return { joint, error: mean(pairs.map(([attempt, reference]) => distance2d(attempt.pose[joint], reference.pose[joint]))), offsetY: mean(pairs.map(([attempt, reference]) => attempt.pose[joint][1] - reference.pose[joint][1])) };
  }).filter(Boolean);
}

const listWords = (words) => (words.length > 1 ? `${words.slice(0, -1).join(', ')} and ${words.at(-1)}` : words[0]);

// Turns the measurements into up to three specific things to fix, most important first
function buildIssues({ hands, signingHand, phases, movementScore, littleMovement, attemptHandShare, referenceHandShare }) {
  const issues = [];
  const label = (type) => (type === signingHand ? 'Your signing hand' : 'Your other hand');
  HAND_TYPES.forEach((type) => {
    // A two-handed sign where the second hand never appeared
    if (referenceHandShare[type] >= 0.5 && attemptHandShare[type] < 0.2) {
      issues.push({ area: 'position', severity: 2, title: `${label(type)} is missing`, tip: 'This sign uses both hands. Keep both hands up and inside the camera frame.' });
      return;
    }
    const details = hands[type];
    if (!details || referenceHandShare[type] < 0.2) return;
    if (details.location > LIMITS.location) {
      const vertical = Math.abs(details.offsetY) >= Math.abs(details.sideGap);
      const tip = vertical
        ? (details.offsetY > 0 ? 'was lower than in the reference. Raise it a little.' : 'was higher than in the reference. Lower it a little.')
        : (details.sideGap > 0 ? 'was further out to the side than in the reference. Bring it closer to the middle of your body.' : 'was closer to the middle of your body than in the reference. Move it a little further out.');
      issues.push({ area: 'position', severity: details.location / LIMITS.location, title: `${label(type)} position`, tip: `${label(type)} ${tip}` });
    }
    const wrongFingers = Object.entries(details.fingers).filter(([, error]) => error > LIMITS.finger).sort((first, second) => second[1] - first[1]);
    if (wrongFingers.length) {
      const names = wrongFingers.slice(0, 3).map(([finger]) => finger);
      issues.push({ area: 'shape', severity: wrongFingers[0][1] / LIMITS.finger, title: `${label(type)} shape`, tip: `On ${label(type).toLowerCase()}, the ${listWords(names)} ${names.length > 1 ? 'fingers were' : 'finger was'} shaped differently from the reference. Check how much ${names.length > 1 ? 'they bend and spread' : 'it bends'}.` });
    }
  });
  // When the movement score is low, point to the part of the sign where the movement differed most, and how.
  // This is worded as a comparison rather than a verdict, because movement can't be judged reliably.
  const worstPhase = !littleMovement && movementScore !== null && movementScore < MOVEMENT_TIP_BELOW ? [...phases].sort((first, second) => first.similarity - second.similarity)[0] : null;
  if (worstPhase) {
    const ratio = (worstPhase.attemptSize + 0.001) / (worstPhase.referenceSize + 0.001);
    let how;
    if (worstPhase.referenceSize < MOTION_DEADZONE) how = 'the reference holds still there, while your hand kept moving. Try pausing briefly at that point.';
    else if (ratio < 0.6) how = 'your movement was smaller than the reference. Try making it bigger.';
    else if (ratio > 1.7) how = 'your movement was bigger than the reference. Try making it smaller and more controlled.';
    else if (Math.sign(worstPhase.referenceRise) !== Math.sign(worstPhase.attemptRise) && Math.abs(worstPhase.referenceRise) > MOTION_DEADZONE) how = `the reference moves ${worstPhase.referenceRise > 0 ? 'upwards' : 'downwards'}, while your hand moved ${worstPhase.referenceRise > 0 ? 'down' : 'up'}.`;
    else how = 'your hand went in a different direction. Watch the reference and follow its path.';
    issues.push({ area: 'movement', severity: (MOVEMENT_TIP_BELOW - movementScore) / MOVEMENT_TIP_BELOW + 1, title: `Movement at the ${worstPhase.phase} of the sign`, tip: `Your movement differed most from the reference at the ${worstPhase.phase} of the sign: ${how}` });
  }
  return issues.sort((first, second) => second.severity - first.severity).slice(0, 3).map(({ area, title, tip }) => ({ area, title, tip }));
}

// One comparison of an attempt (already in a particular left/right arrangement) with one reference
function compareOnce(attempt, reference) {
  const attemptActiveFrameCount = activeFrames(attempt).length;
  const referenceActiveFrameCount = activeFrames(reference).length;
  const attemptSampled = sampleFrames(attempt);
  const referenceFrames = sampleFrames(reference);
  if (!attemptSampled.length || !referenceFrames.length) throw new Error('Sequences contain no frames');
  const attemptFrames = alignToReference(attemptSampled, referenceFrames);

  const handResults = Object.fromEntries(HAND_TYPES.map((type) => [type, compareHand(attemptFrames, referenceFrames, type)]));
  const compared = HAND_TYPES.map((type) => handResults[type]).filter((result) => result.coverage > 0);
  const handScore = compared.length ? Math.round(mean(compared.map((result) => result.score))) : 0;
  const coverage = compared.length ? Math.round(mean(compared.map((result) => result.coverage)) * 100) : 0;
  const attemptMotionEnergy = averageMotionEnergy(attemptSampled);
  const referenceMotionEnergy = averageMotionEnergy(referenceFrames);
  const steps = palmMovement(attemptFrames, referenceFrames);
  const littleMovement = attemptMotionEnergy < 0.008;
  // If the palms were never tracked clearly enough to compare their movement, movement isn't measured
  // (null) and the score is based on hand position alone, rather than counting movement as 0%
  const movementMeasured = steps.length > 0 || (littleMovement && referenceMotionEnergy >= 0.008);
  const movementScore = !movementMeasured ? null : littleMovement && referenceMotionEnergy >= 0.008 ? 0 : clampScore(mean(steps.map((step) => step.similarity)) * 100);
  const score = movementScore === null ? handScore : clampScore(handScore * HAND_WEIGHT + movementScore * (1 - HAND_WEIGHT));

  // Details for the feedback: the "signing hand" is whichever hand moves most in the reference
  const share = (frames, type) => frames.filter((frame) => hasHandType(frame, type)).length / frames.length;
  const attemptHandShare = Object.fromEntries(HAND_TYPES.map((type) => [type, share(attemptSampled, type)]));
  const referenceHandShare = Object.fromEntries(HAND_TYPES.map((type) => [type, share(referenceFrames, type)]));
  const handTravel = (type) => referenceFrames.slice(1).reduce((total, frame, index) => {
    const from = palmCenter(referenceFrames[index], type);
    const to = palmCenter(frame, type);
    return from && to ? total + distance2d(from, to) : total;
  }, 0);
  const signingHand = handTravel('left_hand') >= handTravel('right_hand') ? 'left_hand' : 'right_hand';
  const hands = Object.fromEntries(HAND_TYPES.map((type) => [type, handDetails(attemptFrames, referenceFrames, type)]));
  const phases = movementPhases(steps, referenceFrames.length);
  // Elbow positions are measured for information only: on the dataset they didn't tell right from wrong
  const elbows = elbowDetails(attemptFrames, referenceFrames);
  const issues = buildIssues({ hands, signingHand, phases, movementScore, littleMovement, attemptHandShare, referenceHandShare });

  // Hand joints that were furthest from the reference, for marking in red on the replay
  const highlights = Object.fromEntries(HAND_TYPES.map((type) => [type, handResults[type].joints.map((value, joint) => (value !== null && value > LIMITS.joint ? joint : null)).filter((joint) => joint !== null)]));
  highlights.pose = [];

  const handIssue = issues.find((issue) => issue.area === 'position' || issue.area === 'shape');
  const movementIssue = issues.find((issue) => issue.area === 'movement');
  const feedback = {
    handShape: handIssue ? handIssue.tip : handScore >= 80 ? 'Hand landmarks are close to the reference.' : 'Try to match the reference hand shape and orientation more closely.',
    movement: littleMovement ? 'Little movement was detected. Perform the sign instead of holding one pose.' : movementScore === null ? 'Movement could not be measured because your palm was not tracked clearly enough. Keep your whole hand in view.' : movementIssue ? movementIssue.tip : movementScore >= 80 ? 'Your movement direction and timing follow the reference well.' : 'Try to match the reference movement direction and timing more closely.',
    quality: coverage < 35 ? 'Some hand landmarks were missing; keep the signing hand visible.' : null,
  };
  return {
    score, handScore, movementScore, coverage, attemptActiveFrameCount, referenceActiveFrameCount, attemptMotionEnergy, referenceMotionEnergy, feedback, modelVersion: MODEL_VERSION,
    details: { issues, highlights, metrics: { hands, phases, elbows, joints: Object.fromEntries(HAND_TYPES.map((type) => [type, handResults[type].joints])) } },
  };
}

// Left and right hands swapped (the camera's left/right labels can be the opposite of the person's)
const swapHands = (frame) => ({ ...frame, left_hand: frame.right_hand, right_hand: frame.left_hand, left_handMask: frame.right_handMask, right_handMask: frame.left_handMask });

// The attempt as a mirror image, for someone signing with their other hand. Reflects every point across the middle
// of the body, swaps left and right, then measures from the (new) left shoulder again.
function mirrorSequence(sequence) {
  const frames = sequence?.frames || [];
  const shoulders = frames.map((frame) => frame.pose?.[12]).filter(Boolean);
  if (!shoulders.length) return null;
  const middle = mean(shoulders.map((shoulder) => shoulder[0])) / 2;
  const reflect = (point) => point && [2 * middle - point[0], point[1], point[2]];
  return {
    ...sequence,
    frames: frames.map((frame) => {
      const swapped = swapHands(frame);
      const pose = frame.pose.map(reflect);
      const poseMask = [...frame.poseMask];
      POSE_PAIRS.forEach(([first, second]) => {
        [pose[first], pose[second]] = [pose[second], pose[first]];
        [poseMask[first], poseMask[second]] = [poseMask[second], poseMask[first]];
      });
      const origin = pose[11] || [0, 0, 0];
      const recentre = (point) => point && point.map((value, axis) => value - origin[axis]);
      return { ...swapped, left_hand: swapped.left_hand.map(reflect).map(recentre), right_hand: swapped.right_hand.map(reflect).map(recentre), pose: pose.map(recentre), poseMask };
    }),
  };
}

// Puts highlighted joints back on the hands and elbows they belong to in the attempt as it was recorded
function highlightsForRecording(highlights, variant) {
  if (variant === 'as-recorded') return highlights;
  const pose = variant === 'mirrored' ? highlights.pose.map((joint) => (joint === 13 ? 14 : joint === 14 ? 13 : joint)) : highlights.pose;
  return { left_hand: highlights.right_hand, right_hand: highlights.left_hand, pose };
}

// Compares the attempt with the reference as recorded, with left and right swapped, and as a mirror image,
// and keeps the best match. The default (as recorded) wins any tie.
export function compareSequences(attempt, reference) {
  const variants = [{ variant: 'as-recorded', sequence: attempt }, { variant: 'hands-swapped', sequence: { ...attempt, frames: (attempt?.frames || []).map(swapHands) } }];
  const mirrored = mirrorSequence(attempt);
  if (mirrored) variants.push({ variant: 'mirrored', sequence: mirrored });
  const best = variants.map(({ variant, sequence }) => ({ variant, result: compareOnce(sequence, reference) })).reduce((winner, next) => (next.result.score > winner.result.score ? next : winner));
  const { result, variant } = best;
  return { ...result, details: { ...result.details, variant, usedOtherHand: variant === 'mirrored', highlights: highlightsForRecording(result.details.highlights, variant) } };
}
