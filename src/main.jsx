import { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { FilesetResolver, HandLandmarker, PoseLandmarker } from '@mediapipe/tasks-vision';
import { ArrowRight, Check, ChevronDown, CircleHelp, Flame, Gauge, Hand, LockKeyhole, Play, RotateCcw, Sparkles, Target, Video } from 'lucide-react';
import './styles.css';

const CAPTURE_DURATION_MS = 3000;

const fallbackSigns = [
  { id: 'thank-you', name: 'Thank you', level: 'Beginner', category: 'Everyday', progress: 82, color: 'coral' },
  { id: 'hello', name: 'Hello', level: 'Beginner', category: 'Everyday', progress: 64, color: 'yellow' },
  { id: 'please', name: 'Please', level: 'Beginner', category: 'Everyday', progress: 38, color: 'blue' },
  { id: 'yes', name: 'Yes', level: 'Beginner', category: 'Everyday', progress: 21, color: 'pink' },
  { id: 'no', name: 'No', level: 'Beginner', category: 'Everyday', progress: 12, color: 'yellow' },
];

function App() {
  const [signs, setSigns] = useState(fallbackSigns);
  const [selected, setSelected] = useState(fallbackSigns[0]);
  const [stage, setStage] = useState('reference');
  const [score, setScore] = useState(82);
  const [analysis, setAnalysis] = useState(null);
  const [analysisError, setAnalysisError] = useState('');
  const [cameraStream, setCameraStream] = useState(null);
  const [cameraError, setCameraError] = useState('');
  const [selfTest, setSelfTest] = useState(null);
  const [view, setView] = useState('practice');
  const [search, setSearch] = useState('');
  const [attempts, setAttempts] = useState([]);
  useEffect(() => {
    fetch('/api/signs').then((response) => response.json()).then(({ signs: remoteSigns }) => {
      if (remoteSigns?.length) { setSigns(remoteSigns); setSelected(remoteSigns[0]); }
    }).catch(() => {});
  }, []);

  useEffect(() => {
    fetch('/api/attempts').then((response) => response.json()).then(({ attempts: savedAttempts }) => setAttempts(savedAttempts || [])).catch(() => {});
  }, [stage]);

  const analyse = async (capture) => {
    cameraStream?.getTracks().forEach((track) => track.stop());
    setCameraStream(null);
    setAnalysisError('');
    const response = await fetch('/api/analyze', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ signId: selected.id, sequence: capture.sequence }) }).catch(() => null);
    if (!response?.ok) {
      const errorBody = await response?.json().catch(() => null);
      setAnalysisError(errorBody?.error || 'Analysis could not be completed. Keep your hands visible and try again.');
      setStage('analysis-error');
      return;
    }
    const result = await response.json();
    setScore(result.score);
    setAnalysis(result);
    setStage('feedback');
    await fetch('/api/attempts', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ signId: selected.id, score: result.score, feedback: result.feedback, landmarkCount: capture.landmarkCount, source: result.source, modelVersion: result.modelVersion }) }).catch(() => {});
  };

  const startPractice = async () => {
    setCameraError('');
    setStage('camera');
    if (!navigator.mediaDevices?.getUserMedia) {
      setCameraError('Camera access is unavailable in this browser or page context. Open the app on localhost or HTTPS.');
      return;
    }
    try {
      setCameraError('Requesting camera access...');
      const stream = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false });
      setCameraStream(stream);
      setStage('camera');
    } catch (error) {
      const message = error.name === 'NotAllowedError' ? 'Camera permission was denied. Allow camera access in your browser settings, then choose Enable camera.' : error.name === 'NotFoundError' ? 'No camera was found. Connect a webcam and try again.' : 'The camera could not be started. Check browser permissions and try again.';
      setCameraError(message);
      setStage('camera');
    }
  };

  const runSelfTest = async () => {
    const response = await fetch(`/api/self-test/${selected.id}`);
    setSelfTest(await response.json());
  };

  return <main className="app-shell">
    <aside className="sidebar">
      <div className="brand"><span className="brand-mark"><Hand size={19} /></span><span>sign<span className="brand-accent">check</span></span></div>
      <nav className="nav-list" aria-label="Main navigation"><button className={`nav-item ${view === 'practice' ? 'active' : ''}`} onClick={() => setView('practice')}><Target size={18} /> Practice</button><button className={`nav-item ${view === 'progress' ? 'active' : ''}`} onClick={() => setView('progress')}><Gauge size={18} /> My progress</button><button className={`nav-item ${view === 'library' ? 'active' : ''}`} onClick={() => setView('library')}><Sparkles size={18} /> Sign library</button></nav>
      <div className="sidebar-bottom"><div className="streak-card"><div className="streak-icon"><Flame size={20} /></div><div><strong>4 day streak</strong><span>Keep it going!</span></div><ArrowRight size={16} /></div><a className="nav-item quiet" href="#help"><CircleHelp size={18} /> How it works</a><div className="profile"><div className="avatar">AM</div><div><strong>Alex Morgan</strong><span>Level 2 learner</span></div><ChevronDown size={16} /></div></div>
    </aside>
    <section className="workspace" id="practice">
      <header className="topbar"><div><p className="eyebrow">Tuesday, September 17</p><h1>Good morning, Alex.</h1></div><button className="icon-button" aria-label="Help"><CircleHelp size={20} /></button></header>
      {view === 'progress' && <ProgressView signs={signs} attempts={attempts} onPractice={() => setView('practice')} />}
      {view === 'library' && <LibraryView signs={signs} search={search} setSearch={setSearch} onSelect={(sign) => { setSelected(sign); setStage('reference'); setView('practice'); }} />}
      {view === 'practice' && <div className="content-grid">
        <section className="practice-column"><div className="section-heading"><div><p className="eyebrow">Today’s practice</p><h2>Choose a sign to practise</h2></div><span className="count-pill">5 supported signs</span></div><div className="sign-list">{signs.map((sign) => <button key={sign.name} className={`sign-row ${selected.name === sign.name ? 'selected' : ''}`} onClick={() => { setSelected(sign); setStage('reference'); }}><span className={`sign-glyph ${sign.color}`}><Hand size={23} /></span><span className="sign-copy"><strong>{sign.name}</strong><span>{sign.category} <i>·</i> {sign.level}</span></span><span className="progress-mini"><span style={{ width: `${sign.progress}%` }} /></span><span className="percent">{sign.progress}%</span><ChevronDown className="row-arrow" size={17} /></button>)}</div><button className="library-link">Browse full sign library <ArrowRight size={16} /></button><div className="session-note"><div className="note-icon"><Sparkles size={18} /></div><div><strong>Small steps add up</strong><p>Practising one sign well is better than rushing through ten.</p></div></div></section>
        <section className="practice-panel" aria-live="polite"><div className="panel-header"><div><p className="eyebrow">Practice sign</p><h2>{selected.name}</h2></div><span className="difficulty">{selected.level}</span></div>{stage === 'reference' && <ReferenceCard sign={selected} onStart={startPractice} onSelfTest={runSelfTest} selfTest={selfTest} />}{stage === 'camera' && <CameraCard stream={cameraStream} cameraError={cameraError} onEnable={startPractice} onAnalyse={analyse} />}{stage === 'feedback' && <FeedbackCard score={score} analysis={analysis} onRetry={() => setStage('camera')} onNext={() => setStage('reference')} />}{stage === 'analysis-error' && <AnalysisError message={analysisError} onRetry={() => setStage('camera')} />}</section>
      </div>}
    </section>
  </main>;
}

function ProgressView({ signs, attempts, onPractice }) {
  const average = attempts.length ? Math.round(attempts.reduce((total, attempt) => total + attempt.score, 0) / attempts.length) : 0;
  const best = attempts.length ? Math.max(...attempts.map((attempt) => attempt.score)) : 0;
  return <section className="dashboard-view"><div className="view-heading"><div><p className="eyebrow">Your learning journey</p><h2>My progress</h2><p>See how your practice is building over time.</p></div><button className="primary-button compact-button" onClick={onPractice}>Practice a sign <ArrowRight size={17} /></button></div><div className="stat-grid"><div className="stat-card"><span>Attempts</span><strong>{attempts.length}</strong><small>saved sessions</small></div><div className="stat-card"><span>Average score</span><strong>{average}%</strong><small>across your attempts</small></div><div className="stat-card"><span>Personal best</span><strong>{best}%</strong><small>highest accuracy</small></div></div><div className="progress-section"><div className="subheading"><h3>Sign confidence</h3><span>{signs.length} signs</span></div>{signs.map((sign) => <div className="progress-card" key={sign.id}><span className={`sign-glyph ${sign.color}`}><Hand size={20} /></span><div><strong>{sign.name}</strong><small>{sign.category}</small></div><div className="wide-progress"><span style={{ width: `${sign.progress}%` }} /></div><b>{sign.progress}%</b></div>)}</div></section>;
}

function LibraryView({ signs, search, setSearch, onSelect }) {
  const filtered = signs.filter((sign) => `${sign.name} ${sign.category}`.toLowerCase().includes(search.toLowerCase()));
  return <section className="dashboard-view"><div className="view-heading"><div><p className="eyebrow">Build your vocabulary</p><h2>Sign library</h2><p>Choose a sign to learn and practise at your own pace.</p></div><span className="count-pill">{filtered.length} available</span></div><div className="library-search"><Sparkles size={17} /><input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search signs or categories" aria-label="Search signs" /></div><div className="library-grid">{filtered.map((sign) => <button className="library-card" key={sign.id} onClick={() => onSelect(sign)}><span className={`sign-glyph ${sign.color}`}><Hand size={27} /></span><span><strong>{sign.name}</strong><small>{sign.category} · {sign.level}</small></span><span className="library-progress">{sign.progress}%<ArrowRight size={16} /></span></button>)}</div>{!filtered.length && <div className="empty-state"><Sparkles size={25} /><strong>No matching signs</strong><p>Try another word or category.</p></div>}</section>;
}

function ReferenceCanvas({ sign }) {
  const canvasRef = useRef(null);
  useEffect(() => {
    let active = true;
    let animationFrame;
    fetch(`/api/reference/${sign.id}`).then((response) => response.json()).then(({ sequence }) => {
      const canvas = canvasRef.current;
      if (!canvas || !sequence?.frames?.length) return;
      const context = canvas.getContext('2d');
      const draw = (time) => {
        if (!active) return;
        const frame = sequence.frames[Math.floor(time / 180) % sequence.frames.length];
        context.clearRect(0, 0, canvas.width, canvas.height);
        context.fillStyle = '#dceee6';
        context.fillRect(0, 0, canvas.width, canvas.height);
        const drawPoints = (type, color, connections = []) => {
          context.fillStyle = color;
          const position = (point) => [canvas.width * (0.5 + point[0] * 0.3), canvas.height * (0.43 + point[1] * 0.3)];
          context.strokeStyle = `${color}99`;
          context.lineWidth = 2;
          const connected = new Set();
          connections.forEach(([first, second]) => {
            const firstPoint = frame[type][first];
            const secondPoint = frame[type][second];
            if (firstPoint && secondPoint && frame[`${type}Mask`][first] && frame[`${type}Mask`][second]) { connected.add(first); connected.add(second); const [firstX, firstY] = position(firstPoint); const [secondX, secondY] = position(secondPoint); context.beginPath(); context.moveTo(firstX, firstY); context.lineTo(secondX, secondY); context.stroke(); }
          });
          frame[type].forEach((point, index) => { if (point && frame[`${type}Mask`][index] && connected.has(index)) { const [x, y] = position(point); context.beginPath(); context.arc(x, y, type === 'pose' ? 2 : 3, 0, Math.PI * 2); context.fill(); } });
        };
        drawPoints('pose', '#5b947b', [[11, 12], [11, 13], [13, 15], [12, 14], [14, 16]]);
        drawPoints('left_hand', '#d8644d', [[0, 1], [1, 2], [2, 3], [3, 4], [0, 5], [5, 6], [6, 7], [7, 8], [0, 9], [9, 10], [10, 11], [11, 12], [0, 13], [13, 14], [14, 15], [15, 16], [0, 17], [17, 18], [18, 19], [19, 20]]);
        drawPoints('right_hand', '#b77d36', [[0, 1], [1, 2], [2, 3], [3, 4], [0, 5], [5, 6], [6, 7], [7, 8], [0, 9], [9, 10], [10, 11], [11, 12], [0, 13], [13, 14], [14, 15], [15, 16], [0, 17], [17, 18], [18, 19], [19, 20]]);
        animationFrame = requestAnimationFrame(draw);
      };
      animationFrame = requestAnimationFrame(draw);
    }).catch(() => {});
    return () => { active = false; cancelAnimationFrame(animationFrame); };
  }, [sign.id]);
  return <canvas ref={canvasRef} width="520" height="310" className="reference-canvas" aria-label={`${sign.name} landmark reference animation`} />;
}

function ReferenceCard({ sign, onStart, onSelfTest, selfTest }) {
  const [playing, setPlaying] = useState(false);
  return <><div className="reference-stage"><div className={`reference-hand ${sign.color} ${playing ? 'playing' : ''}`}><Hand size={92} strokeWidth={1.15} /></div><div className="reference-ring ring-one" /><div className="reference-ring ring-two" /><span className="reference-label"><Play size={12} fill="currentColor" /> Reference guide</span></div><div className="instruction"><div><strong>{playing ? 'Reference is playing' : 'Watch the movement'}</strong><p>Use the reference guide, then perform the same sign with your hands and upper body visible.</p></div><button className="text-button" aria-label={playing ? 'Pause reference' : 'Play reference'} aria-pressed={playing} onClick={() => setPlaying(!playing)}>{playing ? <span className="pause-icon">||</span> : <Play size={17} fill="currentColor" />}</button></div><button className="primary-button" onClick={onStart}>Try it yourself <ArrowRight size={18} /></button><button className="self-test-button" onClick={onSelfTest}>Run known-good 100% test</button>{selfTest && <p className="self-test-result">System self-test: {selfTest.score}% {selfTest.score === 100 ? 'passed' : 'needs investigation'}.</p>}</>;
}
function toPoint(landmark) { return landmark ? [landmark.x, landmark.y, landmark.z || 0] : null; }

function normalizeLiveFrame(handResult, poseResult, frame) {
  const hands = { left_hand: Array(21).fill(null), right_hand: Array(21).fill(null) };
  (handResult.landmarks || []).forEach((landmarks, index) => {
    const label = handResult.handedness?.[index]?.[0]?.categoryName?.toLowerCase() || '';
    const type = label.includes('left') ? 'left_hand' : 'right_hand';
    hands[type] = landmarks.map(toPoint);
  });
  const pose = (poseResult.landmarks?.[0] || []).map(toPoint);
  while (pose.length < 33) pose.push(null);
  const origin = pose[11];
  const otherShoulder = pose[12];
  const scale = origin && otherShoulder ? Math.hypot(...origin.map((value, index) => value - otherShoulder[index])) || 1 : 1;
  const normalize = (point) => point && origin ? point.map((value, index) => Number(((value - origin[index]) / scale).toFixed(6))) : point;
  const frameData = { frame, left_hand: hands.left_hand.map(normalize), right_hand: hands.right_hand.map(normalize), pose: pose.map(normalize), normalizationValid: Boolean(origin && otherShoulder) };
  ['left_hand', 'right_hand', 'pose'].forEach((type) => { frameData[`${type}Mask`] = frameData[type].map(Boolean); });
  return frameData;
}

function CameraCard({ stream, cameraError, onEnable, onAnalyse }) {
  const videoRef = useRef(null);
  const sequenceRef = useRef([]);
  const [landmarkStatus, setLandmarkStatus] = useState('Loading hand and pose models...');
  const [landmarkCount, setLandmarkCount] = useState(0);
  const [captureState, setCaptureState] = useState('ready');
  const [countdown, setCountdown] = useState(null);
  const [captureProgress, setCaptureProgress] = useState(0);
  const captureTimerRef = useRef(null);
  const progressTimerRef = useRef(null);

  useEffect(() => {
    if (!stream || !videoRef.current) return undefined;
    const video = videoRef.current;
    video.srcObject = stream;
    let animationFrame;
    let active = true;
    let handLandmarker;
    let poseLandmarker;
    const loadAndDetect = async () => {
      try {
        const vision = await FilesetResolver.forVisionTasks('https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.1.0/wasm');
        handLandmarker = await HandLandmarker.createFromOptions(vision, { baseOptions: { modelAssetPath: 'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task', delegate: 'GPU' }, runningMode: 'VIDEO', numHands: 2 });
        poseLandmarker = await PoseLandmarker.createFromOptions(vision, { baseOptions: { modelAssetPath: 'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task', delegate: 'GPU' }, runningMode: 'VIDEO' });
        setLandmarkStatus('Landmark tracking active');
        const detect = () => {
          if (!active) return;
          if (video.readyState >= 2) {
            const timestamp = performance.now();
            const hands = handLandmarker.detectForVideo(video, timestamp);
            const pose = poseLandmarker.detectForVideo(video, timestamp);
            const frame = normalizeLiveFrame(hands, pose, sequenceRef.current.length);
            const validPoints = [...frame.left_handMask, ...frame.right_handMask, ...frame.poseMask].filter(Boolean).length;
            if (validPoints > 0) { sequenceRef.current = [...sequenceRef.current.slice(-47), frame]; setLandmarkCount(sequenceRef.current.length); }
          }
          animationFrame = requestAnimationFrame(detect);
        };
        detect();
      } catch (error) {
        console.error(error);
        setLandmarkStatus('Landmark model could not load. Check network access and try again.');
      }
    };
    loadAndDetect();
    return () => { active = false; cancelAnimationFrame(animationFrame); clearTimeout(captureTimerRef.current); clearInterval(progressTimerRef.current); handLandmarker?.close(); poseLandmarker?.close(); };
  }, [stream]);

  const finishCapture = () => { clearInterval(progressTimerRef.current); setCaptureProgress(100); setCaptureState('analysing'); stream?.getTracks().forEach((track) => track.stop()); onAnalyse({ landmarkCount, sequence: { frameCount: sequenceRef.current.length, frames: sequenceRef.current } }); };
  const startCapture = () => {
    if (captureState !== 'ready' || landmarkCount < 8) return;
    sequenceRef.current = [];
    setLandmarkCount(0);
    setCaptureState('countdown');
    let value = 3;
    setCountdown(value);
    const tick = () => {
      value -= 1;
      if (value > 0) { setCountdown(value); captureTimerRef.current = setTimeout(tick, 700); }
      else {
        setCountdown(null);
        setCaptureState('capturing');
        setCaptureProgress(0);
        const startedAt = Date.now();
        progressTimerRef.current = setInterval(() => setCaptureProgress(Math.min(100, ((Date.now() - startedAt) / CAPTURE_DURATION_MS) * 100)), 100);
        captureTimerRef.current = setTimeout(finishCapture, CAPTURE_DURATION_MS);
      }
    };
    captureTimerRef.current = setTimeout(tick, 700);
  };
  return <><div className="camera-stage">{stream ? <><video ref={videoRef} autoPlay muted playsInline className="camera-video" /><div className="landmark-status">{landmarkStatus} · {landmarkCount} frames</div>{countdown && <div className="countdown-overlay"><span>{countdown}</span><small>Get ready</small></div>}{captureState === 'capturing' && <div className="capture-overlay"><span className="capture-dot" /><span>Attempt window · {Math.max(0, (CAPTURE_DURATION_MS / 1000) - Math.ceil((captureProgress / 100) * (CAPTURE_DURATION_MS / 1000)))}s left</span><span className="capture-progress"><span style={{ width: `${captureProgress}%` }} /></span></div>}</> : <><Video className="camera-icon" size={34} /><p>{cameraError || 'Camera preview'}</p><span>{cameraError ? 'Your camera is required for practice.' : 'Camera access starts when you choose to enable it.'}</span></>}<div className="camera-status"><span className={`status-dot ${stream ? '' : 'off'}`} /> {stream ? 'Camera ready' : 'Camera not connected'}</div></div><div className="capture-guidance"><span>Frame: head to waist</span><span>Distance: about 1 metre</span><span>Face and hands visible</span><span>Natural sign speed</span></div><div className="instruction"><div><strong>{captureState === 'capturing' ? 'Perform once, then hold' : 'Ready when you are'}</strong><p>{captureState === 'capturing' ? 'Perform the sign at your natural speed, then hold the final position briefly.' : 'Position yourself about 1 metre from the camera. Perform the sign naturally, then hold the final position briefly.'}</p></div><LockKeyhole size={18} className="muted-icon" /></div>{!stream && <button className="secondary-button camera-button" onClick={onEnable}><Video size={17} /> Enable camera</button>}{stream && <button className="primary-button" onClick={startCapture} disabled={captureState !== 'ready' || landmarkCount < 8}>{captureState === 'countdown' ? 'Get ready...' : captureState === 'capturing' ? 'Recording...' : 'Start timed attempt'} <Sparkles size={18} /></button>}</>;
}
function FeedbackCard({ score, analysis, onRetry, onNext }) { const feedback = analysis?.feedback || {}; const note = analysis?.demo ? 'Proof-of-concept comparison using processed Kaggle landmark samples.' : 'Live MediaPipe landmarks compared with the selected sign reference.'; const windowNote = analysis?.attemptActiveFrameCount ? `Active signing interval scored: ${analysis.attemptActiveFrameCount} frames.` : ''; return <><div className="score-stage"><div className="score-ring"><span>{score}</span><small>/100</small></div><div><p className="eyebrow">Your accuracy</p><h3>{score >= 80 ? 'Nice work!' : 'Keep practising'}</h3><p className="score-summary">{windowNote || 'Landmark distance comparison complete.'}</p></div></div><div className="feedback-list"><div className="feedback-item good"><span><Check size={16} /></span><div><strong>Hand position · {analysis?.handScore ?? score}%</strong><p>{feedback.handShape || 'Hand comparison complete.'}</p></div></div><div className="feedback-item improve"><span><ArrowRight size={16} /></span><div><strong>Movement · {analysis?.movementScore ?? score}%</strong><p>{feedback.movement || 'Movement comparison complete.'}</p></div></div></div><p className="demo-note">{note}</p><div className="button-row"><button className="secondary-button" onClick={onRetry}><RotateCcw size={17} /> Try again</button><button className="primary-button" onClick={onNext}>Next sign <ArrowRight size={18} /></button></div></>; }
function AnalysisError({ message, onRetry }) { return <><div className="error-stage"><CircleHelp size={32} /><h3>Unable to analyse this sign</h3><p>{message}</p></div><button className="primary-button" onClick={onRetry}>Try again <RotateCcw size={17} /></button></>; }

export default App;

createRoot(document.getElementById('root')).render(<App />);