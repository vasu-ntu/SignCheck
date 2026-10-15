import { useEffect, useRef } from 'react';
import { FilesetResolver, HandLandmarker, PoseLandmarker } from '@mediapipe/tasks-vision';

// How fast landmark animations play. This assumes the dataset was recorded at about 30 frames per second.
export const REFERENCE_FPS = 30;

// Which landmark points get joined with lines: shoulders and arms on the body, and the bones of each hand
const ARM_CONNECTIONS = [[11, 12], [11, 13], [13, 15], [12, 14], [14, 16]];
const ARM_POINTS = [11, 12, 13, 14, 15, 16];
const HAND_CONNECTIONS = [[0, 1], [1, 2], [2, 3], [3, 4], [0, 5], [5, 6], [6, 7], [7, 8], [0, 9], [9, 10], [10, 11], [11, 12], [0, 13], [13, 14], [14, 15], [15, 16], [0, 17], [17, 18], [18, 19], [19, 20]];

const HAND_MODEL = 'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task';
const POSE_MODEL = 'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task';

// Tries the graphics card first (fastest). Some browsers or computers can't use it for this,
// so if that fails the same model is loaded on the processor instead.
async function createWithFallback(Task, vision, options) {
  try {
    return await Task.createFromOptions(vision, { ...options, baseOptions: { ...options.baseOptions, delegate: 'GPU' } });
  } catch (error) {
    console.warn('Graphics card tracking unavailable, using the processor instead:', error);
    return Task.createFromOptions(vision, { ...options, baseOptions: { ...options.baseOptions, delegate: 'CPU' } });
  }
}

// Loads the hand and body tracking models (downloaded from Google the first time)
export async function createLandmarkers() {
  const vision = await FilesetResolver.forVisionTasks('https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.1.0/wasm');
  const handLandmarker = await createWithFallback(HandLandmarker, vision, { baseOptions: { modelAssetPath: HAND_MODEL }, runningMode: 'VIDEO', numHands: 2 });
  const poseLandmarker = await createWithFallback(PoseLandmarker, vision, { baseOptions: { modelAssetPath: POSE_MODEL }, runningMode: 'VIDEO' });
  return { handLandmarker, poseLandmarker };
}

// True if at least one hand point was found in this frame
export const hasHand = (frame) => frame.left_handMask.some(Boolean) || frame.right_handMask.some(Boolean);

function toPoint(landmark) { return landmark ? [landmark.x, landmark.y, landmark.z || 0] : null; }

// Turns one frame of tracking results into the landmark format the server scores: every point measured
// from the left shoulder and divided by shoulder width, with a true/false mask for which points were found
export function normalizeLiveFrame(handResult, poseResult, frame) {
  const hands = { left_hand: Array(21).fill(null), right_hand: Array(21).fill(null) };
  // How sure the hand model was about each hand it found (0 to 1), used for the confidence value
  const detection = { left_hand: null, right_hand: null };
  (handResult.landmarks || []).forEach((landmarks, index) => {
    const category = handResult.handedness?.[index]?.[0];
    const label = category?.categoryName?.toLowerCase() || '';
    const type = label.includes('left') ? 'left_hand' : 'right_hand';
    hands[type] = landmarks.map(toPoint);
    detection[type] = Number.isFinite(category?.score) ? Number(category.score.toFixed(3)) : null;
  });
  const pose = (poseResult.landmarks?.[0] || []).map(toPoint);
  while (pose.length < 33) pose.push(null);
  const origin = pose[11];
  const otherShoulder = pose[12];
  const scale = origin && otherShoulder ? Math.hypot(...origin.map((value, index) => value - otherShoulder[index])) || 1 : 1;
  const normalize = (point) => point && origin ? point.map((value, index) => Number(((value - origin[index]) / scale).toFixed(6))) : point;
  const frameData = { frame, left_hand: hands.left_hand.map(normalize), right_hand: hands.right_hand.map(normalize), pose: pose.map(normalize), normalizationValid: Boolean(origin && otherShoulder), detection };
  ['left_hand', 'right_hand', 'pose'].forEach((type) => { frameData[`${type}Mask`] = frameData[type].map(Boolean); });
  return frameData;
}

// Every point that will actually be drawn in a frame (arms plus any detected hand points)
function visiblePoints(frame) {
  const points = ARM_POINTS.filter((index) => frame.poseMask[index] && frame.pose[index]).map((index) => frame.pose[index]);
  ['left_hand', 'right_hand'].forEach((type) => frame[type].forEach((point, index) => { if (point && frame[`${type}Mask`][index]) points.push(point); }));
  return points;
}

// The area the drawing covers across all frames, so it can be scaled to fit without moving around.
// Returns null if there's nothing to draw.
export function landmarkBounds(frames) {
  const bounds = { minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity };
  frames.forEach((frame) => visiblePoints(frame).forEach(([x, y]) => {
    bounds.minX = Math.min(bounds.minX, x);
    bounds.maxX = Math.max(bounds.maxX, x);
    bounds.minY = Math.min(bounds.minY, y);
    bounds.maxY = Math.max(bounds.maxY, y);
  }));
  return Number.isFinite(bounds.minX) ? bounds : null;
}

// `highlights` lists joints to mark in red, for example { left_hand: [4, 8], right_hand: [], pose: [] }
function drawLandmarkFrame(context, frame, bounds, ratio, highlights) {
  const { width, height } = context.canvas;
  // Leave room around the drawing, with extra space at the bottom for the label in the corner
  const padX = 28 * ratio;
  const padTop = 24 * ratio;
  const padBottom = 52 * ratio;
  const spanX = bounds.maxX - bounds.minX || 1;
  const spanY = bounds.maxY - bounds.minY || 1;
  // One scale for both directions so the body keeps its shape, then centre it in the box
  const scale = Math.min((width - padX * 2) / spanX, (height - padTop - padBottom) / spanY);
  const offsetX = (width - spanX * scale) / 2;
  const offsetY = padTop + (height - padTop - padBottom - spanY * scale) / 2;
  const position = (point) => [offsetX + (point[0] - bounds.minX) * scale, offsetY + (point[1] - bounds.minY) * scale];
  // Clear rather than fill, so the box's own background shows through
  context.clearRect(0, 0, width, height);
  const drawPoints = (type, color, connections) => {
    context.fillStyle = color;
    context.strokeStyle = `${color}99`;
    context.lineWidth = 2 * ratio;
    const connected = new Set();
    connections.forEach(([first, second]) => {
      const firstPoint = frame[type][first];
      const secondPoint = frame[type][second];
      if (firstPoint && secondPoint && frame[`${type}Mask`][first] && frame[`${type}Mask`][second]) { connected.add(first); connected.add(second); const [firstX, firstY] = position(firstPoint); const [secondX, secondY] = position(secondPoint); context.beginPath(); context.moveTo(firstX, firstY); context.lineTo(secondX, secondY); context.stroke(); }
    });
    frame[type].forEach((point, index) => { if (point && frame[`${type}Mask`][index] && connected.has(index)) { const [x, y] = position(point); context.beginPath(); context.arc(x, y, (type === 'pose' ? 2 : 3) * ratio, 0, Math.PI * 2); context.fill(); } });
    // Joints that were furthest from the reference are drawn larger, in red
    (highlights?.[type] || []).forEach((index) => {
      const point = frame[type][index];
      if (!point || !frame[`${type}Mask`][index]) return;
      const [x, y] = position(point);
      context.fillStyle = '#d14b3c';
      context.beginPath();
      context.arc(x, y, 5 * ratio, 0, Math.PI * 2);
      context.fill();
    });
  };
  drawPoints('pose', '#5b947b', ARM_CONNECTIONS);
  drawPoints('left_hand', '#d8644d', HAND_CONNECTIONS);
  drawPoints('right_hand', '#b77d36', HAND_CONNECTIONS);
}

// Draws a recording as a moving skeleton (arms and hands) that loops while `playing` is true.
// `speed` is 1 for normal speed or 0.5 for half speed; `highlights` marks joints in red.
export function LandmarkCanvas({ frames, playing, speed = 1, highlights = null, className, label }) {
  const canvasRef = useRef(null);
  // The drawing loop reads these refs, so play/pause, speed and highlight changes work without restarting the animation
  const playingRef = useRef(playing);
  const speedRef = useRef(speed);
  const highlightsRef = useRef(highlights);
  useEffect(() => { playingRef.current = playing; }, [playing]);
  useEffect(() => { speedRef.current = speed; }, [speed]);
  useEffect(() => { highlightsRef.current = highlights; }, [highlights]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !frames?.length) return undefined;
    // Only play frames where a hand is visible, so the animation shows the actual signing movement
    const withHands = frames.filter(hasHand);
    const shown = withHands.length ? withHands : frames;
    const bounds = landmarkBounds(shown);
    if (!bounds) return undefined;
    const context = canvas.getContext('2d');
    let active = true;
    let animationFrame;
    let frameIndex = 0;
    let lastStep = null;
    const draw = (time) => {
      if (!active) return;
      // Match the canvas to its size on screen so the drawing stays sharp and nothing gets cropped
      const ratio = window.devicePixelRatio || 1;
      const width = Math.round(canvas.clientWidth * ratio);
      const height = Math.round(canvas.clientHeight * ratio);
      if (width && height && (canvas.width !== width || canvas.height !== height)) { canvas.width = width; canvas.height = height; }
      // While playing, step forward at the reference frame rate (times the chosen speed) and loop;
      // while paused, hold the current frame
      if (playingRef.current) {
        const frameMs = 1000 / (REFERENCE_FPS * speedRef.current);
        if (lastStep === null) lastStep = time;
        const steps = Math.floor((time - lastStep) / frameMs);
        if (steps > 0) { frameIndex = (frameIndex + steps) % shown.length; lastStep += steps * frameMs; }
      } else {
        lastStep = null;
      }
      drawLandmarkFrame(context, shown[frameIndex], bounds, ratio, highlightsRef.current);
      animationFrame = requestAnimationFrame(draw);
    };
    animationFrame = requestAnimationFrame(draw);
    return () => { active = false; cancelAnimationFrame(animationFrame); };
  }, [frames]);
  return <canvas ref={canvasRef} width="520" height="310" className={className} aria-label={label} />;
}
