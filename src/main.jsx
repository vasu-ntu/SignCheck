import { useEffect, useId, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Navigate, Route, Routes, useLocation, useMatch, useNavigate } from 'react-router';
import { ArrowRight, Check, ChevronDown, CircleHelp, Eye, EyeOff, Flame, Gauge, Hand, LockKeyhole, LogOut, Play, RotateCcw, ShieldCheck, Sparkles, Target, UserRound, Video, X } from 'lucide-react';
import { api } from './api.js';
import { LandmarkCanvas, createLandmarkers, landmarkBounds, normalizeLiveFrame } from './landmarks.jsx';
import { AdminView } from './admin.jsx';
import { ForgotPasswordPage, ProfileView, ResetPasswordPage, emailProblem, passwordProblem } from './account.jsx';
import './styles.css';

const CAPTURE_DURATION_MS = 3000;
// Safety limit on how many frames one attempt can keep, in case detection runs unusually fast
const MAX_ATTEMPT_FRAMES = 600;

const fallbackSigns = [
  { id: 'thank-you', name: 'Thank you', level: 'Beginner', category: 'Everyday', color: 'coral' },
  { id: 'hello', name: 'Hello', level: 'Beginner', category: 'Everyday', color: 'yellow' },
  { id: 'please', name: 'Please', level: 'Beginner', category: 'Everyday', color: 'blue' },
  { id: 'yes', name: 'Yes', level: 'Beginner', category: 'Everyday', color: 'pink' },
  { id: 'no', name: 'No', level: 'Beginner', category: 'Everyday', color: 'yellow' },
];

// The same rules the server checks, so people see problems before the form is sent
function signupProblem({ name, username, email, password, confirmPassword }) {
  if (!name.trim() || name.trim().length > 40) return 'Enter your name (up to 40 characters).';
  if (!/^[a-z0-9]{3,20}$/i.test(username.trim())) return 'Usernames must be 3–20 letters or numbers.';
  if (emailProblem(email)) return emailProblem(email);
  if (passwordProblem(password)) return passwordProblem(password);
  if (password !== confirmPassword) return 'The two passwords do not match.';
  return '';
}

// Turns a date into a "year-month-day" label in the learner's own timezone
function dayKey(date) {
  const day = new Date(date);
  return `${day.getFullYear()}-${day.getMonth()}-${day.getDate()}`;
}

// Counts how many days in a row the learner has practised, ending today
function currentStreak(attempts) {
  const practisedDays = new Set(attempts.map((attempt) => dayKey(attempt.createdAt)));
  const day = new Date();
  // No attempt yet today doesn't break the streak, so start counting from yesterday
  if (!practisedDays.has(dayKey(day))) day.setDate(day.getDate() - 1);
  let streak = 0;
  while (practisedDays.has(dayKey(day))) {
    streak += 1;
    day.setDate(day.getDate() - 1);
  }
  return streak;
}

// Best and average score for one sign, from this learner's attempts only
function signStats(attempts, signId) {
  const scores = attempts.filter((attempt) => attempt.signId === signId).map((attempt) => attempt.score);
  if (!scores.length) return { best: 0, average: 0 };
  return { best: Math.max(...scores), average: Math.round(scores.reduce((total, value) => total + value, 0) / scores.length) };
}

function Root() {
  // undefined = still checking for a saved session, null = signed out
  const [user, setUser] = useState(undefined);
  useEffect(() => {
    api('/api/auth/me').then(({ ok, data }) => setUser(ok ? data.user : null)).catch(() => setUser(null));
  }, []);
  if (user === undefined) return null;
  return <BrowserRouter>
    <Routes>
      <Route path="/login" element={user ? <SignedInRedirect /> : <AuthPage key="login" mode="login" onSignedIn={setUser} />} />
      <Route path="/signup" element={user ? <SignedInRedirect /> : <AuthPage key="signup" mode="signup" onSignedIn={setUser} />} />
      {/* Every other page needs a signed-in user */}
      {/* Password reset pages work whether or not someone is signed in */}
      <Route path="/forgot-password" element={<ForgotPasswordPage />} />
      <Route path="/reset-password" element={<ResetPasswordPage onPasswordReset={() => setUser(null)} />} />
      <Route path="*" element={user ? <App user={user} onSignedOut={() => setUser(null)} onUserChanged={setUser} /> : <RedirectToLogin />} />
    </Routes>
  </BrowserRouter>;
}

// Remembers which page was asked for, so we can go back there after signing in
function RedirectToLogin() {
  const location = useLocation();
  return <Navigate to="/login" replace state={{ from: location.pathname }} />;
}

function SignedInRedirect() {
  const location = useLocation();
  return <Navigate to={location.state?.from || '/practice'} replace />;
}

function App({ user, onSignedOut, onUserChanged }) {
  const navigate = useNavigate();
  const location = useLocation();
  const practiceMatch = useMatch('/practice/:signId');
  const [signs, setSigns] = useState(fallbackSigns);
  const [lastSignId, setLastSignId] = useState(null);
  const [stage, setStage] = useState('reference');
  const [score, setScore] = useState(82);
  const [analysis, setAnalysis] = useState(null);
  const [analysisError, setAnalysisError] = useState('');
  const [cameraStream, setCameraStream] = useState(null);
  const [cameraError, setCameraError] = useState('');
  const [selfTest, setSelfTest] = useState(null);
  const [search, setSearch] = useState('');
  const [attempts, setAttempts] = useState([]);
  const [helpOpen, setHelpOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const profileAreaRef = useRef(null);

  // Which page to show comes from the address bar, so refreshing keeps you on the same page
  const view = location.pathname.startsWith('/progress') ? 'progress' : location.pathname.startsWith('/library') ? 'library' : location.pathname.startsWith('/admin') ? 'admin' : location.pathname.startsWith('/profile') ? 'profile' : 'practice';
  const isAdmin = user.role === 'admin';
  // The chosen sign is in the address too (/practice/hello). Outside Practice, remember the last one picked.
  const signId = practiceMatch?.params.signId;
  useEffect(() => { if (signId) setLastSignId(signId); }, [signId]);
  const selected = signs.find((sign) => sign.id === (signId || lastSignId)) || signs[0];

  // Wraps api() so that a "please sign in" reply (for example an expired session) sends the user back to sign in
  const authed = async (path, options) => {
    const result = await api(path, options);
    if (result.status === 401) onSignedOut();
    return result;
  };

  // Load the sign list; the admin page calls this again after signs are added, edited or removed
  const loadSigns = () => {
    authed('/api/signs').then(({ ok, data }) => { if (ok && data.signs?.length) setSigns(data.signs); }).catch(() => {});
  };
  useEffect(loadSigns, []);

  // Reload this learner's attempts whenever the practice stage changes or they open another page
  useEffect(() => {
    authed('/api/attempts').then(({ ok, data }) => { if (ok) setAttempts(data.attempts || []); }).catch(() => {});
  }, [stage, location.pathname]);

  // When the camera stream is replaced, or this screen closes on sign out, switch the old stream off
  useEffect(() => () => cameraStream?.getTracks().forEach((track) => track.stop()), [cameraStream]);

  // Close the profile menu when the user clicks anywhere outside it
  useEffect(() => {
    if (!menuOpen) return undefined;
    const closeIfOutside = (event) => { if (!profileAreaRef.current?.contains(event.target)) setMenuOpen(false); };
    document.addEventListener('mousedown', closeIfOutside);
    return () => document.removeEventListener('mousedown', closeIfOutside);
  }, [menuOpen]);

  const analyse = async (capture) => {
    cameraStream?.getTracks().forEach((track) => track.stop());
    setCameraStream(null);
    setAnalysisError('');
    const response = await authed('/api/analyze', { method: 'POST', body: { signId: selected.id, sequence: capture.sequence } }).catch(() => null);
    if (!response?.ok) {
      setAnalysisError(response?.data?.error || 'Analysis could not be completed. Keep your hands visible and try again.');
      setStage('analysis-error');
      return;
    }
    const result = response.data;
    setScore(result.score);
    setAnalysis(result);
    setStage('feedback');
    const saved = await authed('/api/attempts', { method: 'POST', body: { signId: selected.id, score: result.score, feedback: result.feedback, landmarkCount: capture.landmarkCount, source: result.source, modelVersion: result.modelVersion } }).catch(() => null);
    // Add the new attempt straight away so My progress is up to date without waiting for a reload
    if (saved?.ok) setAttempts((current) => [...current, saved.data.attempt]);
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
    const { data } = await authed(`/api/self-test/${selected.id}`);
    setSelfTest(data);
  };

  // Picking a sign changes the address, which is what selects it. Switching signs within Practice replaces
  // the history entry, so the back button goes to the previous page instead of through every sign clicked.
  const selectSign = (sign) => { navigate(`/practice/${sign.id}`, { replace: view === 'practice' }); setStage('reference'); };

  const signOut = async () => {
    setMenuOpen(false);
    await api('/api/auth/logout', { method: 'POST', body: {} }).catch(() => {});
    onSignedOut();
    navigate('/login', { replace: true });
  };

  // Real numbers for this learner, worked out from their own saved attempts
  const stats = Object.fromEntries(signs.map((sign) => [sign.id, signStats(attempts, sign.id)]));
  const streak = currentStreak(attempts);
  const now = new Date();
  const greeting = now.getHours() < 12 ? 'Good morning' : now.getHours() < 18 ? 'Good afternoon' : 'Good evening';
  const today = now.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });
  const firstName = user.name.split(' ')[0];
  const initials = user.name.split(' ').map((word) => word[0]).join('').slice(0, 2).toUpperCase();

  const practiceView = <div className="content-grid">
    <section className="practice-column"><div className="section-heading"><div><p className="eyebrow">Today’s practice</p><h2>Choose a sign to practise</h2></div><span className="count-pill">{signs.length} supported signs</span></div><div className="sign-list">{signs.map((sign) => <button key={sign.name} className={`sign-row ${selected.name === sign.name ? 'selected' : ''}`} onClick={() => selectSign(sign)}><span className={`sign-glyph ${sign.color}`}><Hand size={23} /></span><span className="sign-copy"><strong>{sign.name}</strong><span>{sign.category} <i>·</i> {sign.level}</span></span><span className="progress-mini"><span style={{ width: `${stats[sign.id].best}%` }} /></span><span className="percent">{stats[sign.id].best}%</span><ChevronDown className="row-arrow" size={17} /></button>)}</div><button className="library-link" onClick={() => navigate('/library')}>Browse full sign library <ArrowRight size={16} /></button><div className="session-note"><div className="note-icon"><Sparkles size={18} /></div><div><strong>Small steps add up</strong><p>Practising one sign well is better than rushing through ten.</p></div></div></section>
    <section className="practice-panel" aria-live="polite"><div className="panel-header"><div><p className="eyebrow">Practice sign</p><h2>{selected.name}</h2></div><span className="difficulty">{selected.level}</span></div>{stage === 'reference' && <ReferenceCard key={selected.id} sign={selected} onStart={startPractice} onSelfTest={runSelfTest} selfTest={selfTest} />}{stage === 'camera' && <CameraCard stream={cameraStream} cameraError={cameraError} onEnable={startPractice} onAnalyse={analyse} />}{stage === 'feedback' && <FeedbackCard score={score} analysis={analysis} onRetry={startPractice} onNext={() => setStage('reference')} />}{stage === 'analysis-error' && <AnalysisError message={analysisError} onRetry={startPractice} />}</section>
  </div>;

  return <main className="app-shell">
    <aside className="sidebar">
      <div className="brand"><span className="brand-mark"><Hand size={19} /></span><span>sign<span className="brand-accent">check</span></span></div>
      <nav className="nav-list" aria-label="Main navigation"><button className={`nav-item ${view === 'practice' ? 'active' : ''}`} onClick={() => navigate(`/practice/${selected.id}`)}><Target size={18} /> Practice</button><button className={`nav-item ${view === 'progress' ? 'active' : ''}`} onClick={() => navigate('/progress')}><Gauge size={18} /> My progress</button><button className={`nav-item ${view === 'library' ? 'active' : ''}`} onClick={() => navigate('/library')}><Sparkles size={18} /> Sign library</button>{isAdmin && <button className={`nav-item ${view === 'admin' ? 'active' : ''}`} onClick={() => navigate('/admin')}><ShieldCheck size={18} /> Admin</button>}</nav>
      <div className="sidebar-bottom">
        <button className="streak-card" onClick={() => navigate('/progress')}><div className="streak-icon"><Flame size={20} /></div><div><strong>{streak} day streak</strong><span>{streak > 0 ? 'Keep it going!' : 'Practise today to start one'}</span></div><ArrowRight size={16} /></button>
        <a className="nav-item quiet" href="#help" onClick={(event) => { event.preventDefault(); setHelpOpen(true); }}><CircleHelp size={18} /> How it works</a>
        <div className="profile-area" ref={profileAreaRef}>
          {menuOpen && <div className="profile-menu" role="menu"><button role="menuitem" onClick={() => { setMenuOpen(false); navigate('/profile'); }}><UserRound size={16} /> Edit profile</button><button role="menuitem" onClick={signOut}><LogOut size={16} /> Log out</button></div>}
          <button className="profile" aria-haspopup="menu" aria-expanded={menuOpen} onClick={() => setMenuOpen(!menuOpen)}><div className="avatar">{initials}</div><div><strong>{user.name}</strong><span>@{user.username}</span></div><ChevronDown size={16} /></button>
        </div>
      </div>
    </aside>
    <section className="workspace" id="practice">
      <header className="topbar"><div><p className="eyebrow">{today}</p><h1>{greeting}, {firstName}.</h1></div><button className="icon-button" aria-label="Help" onClick={() => setHelpOpen(true)}><CircleHelp size={20} /></button></header>
      <Routes>
        <Route path="practice/:signId?" element={practiceView} />
        <Route path="progress" element={<ProgressView signs={signs} stats={stats} attempts={attempts} onPractice={() => navigate(`/practice/${selected.id}`)} />} />
        <Route path="library" element={<LibraryView signs={signs} stats={stats} search={search} setSearch={setSearch} onSelect={selectSign} />} />
        {/* Only the admin gets the admin page; anyone else is sent to Practice (the server also refuses them) */}
        <Route path="admin" element={isAdmin ? <AdminView onSignsChanged={loadSigns} /> : <Navigate to="/practice" replace />} />
        <Route path="profile" element={<ProfileView user={user} onUserChanged={onUserChanged} />} />
        {/* Any other address (including "/") goes to Practice */}
        <Route path="*" element={<Navigate to="/practice" replace />} />
      </Routes>
    </section>
    {helpOpen && <HelpPanel onClose={() => setHelpOpen(false)} />}
  </main>;
}

function AuthPage({ mode, onSignedIn }) {
  const navigate = useNavigate();
  const location = useLocation();
  const fieldId = useId();
  const isSignup = mode === 'signup';
  const [form, setForm] = useState({ name: '', username: '', email: '', password: '', confirmPassword: '' });
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const update = (field) => (event) => setForm({ ...form, [field]: event.target.value });

  const submit = async (event) => {
    event.preventDefault();
    setError('');
    // Catch simple mistakes here first; the server checks everything again anyway
    const problem = isSignup ? signupProblem(form) : (!form.username.trim() || !form.password ? 'Enter your username and password.' : '');
    if (problem) {
      setError(problem);
      return;
    }
    setSubmitting(true);
    try {
      const { ok, data } = await api(isSignup ? '/api/auth/signup' : '/api/auth/login', { method: 'POST', body: isSignup ? form : { username: form.username, password: form.password } });
      if (!ok) {
        setError(data.error || 'Something went wrong. Please try again.');
        return;
      }
      // Telling Root who signed in moves them on to the app
      onSignedIn(data.user);
    } catch {
      setError('Could not reach the server. Check that it is running, then try again.');
    } finally {
      setSubmitting(false);
    }
  };

  return <main className="auth-shell">
    <section className="auth-card">
      <div className="brand"><span className="brand-mark"><Hand size={19} /></span><span>sign<span className="brand-accent">check</span></span></div>
      <div className="auth-heading"><p className="eyebrow">{isSignup ? 'Create your account' : 'Welcome back'}</p><h1>{isSignup ? 'Sign up to start practising' : 'Sign in to SignCheck'}</h1></div>
      <form className="auth-form" onSubmit={submit} noValidate>
        {isSignup && <div className="auth-field"><label htmlFor={`${fieldId}-name`}>Name</label><div className="auth-input"><input id={`${fieldId}-name`} value={form.name} onChange={update('name')} autoComplete="name" maxLength={40} /></div></div>}
        <div className="auth-field"><label htmlFor={`${fieldId}-username`}>Username</label><div className="auth-input"><input id={`${fieldId}-username`} value={form.username} onChange={update('username')} autoComplete="username" autoCapitalize="none" spellCheck={false} maxLength={20} /></div></div>
        {isSignup && <div className="auth-field"><label htmlFor={`${fieldId}-email`}>Email (optional)</label><div className="auth-input"><input id={`${fieldId}-email`} type="email" value={form.email} onChange={update('email')} autoComplete="email" maxLength={254} /></div><small className="field-hint">Needed if you ever have to reset a forgotten password.</small></div>}
        <div className="auth-field"><label htmlFor={`${fieldId}-password`}>Password</label><div className="auth-input"><input id={`${fieldId}-password`} type={showPassword ? 'text' : 'password'} value={form.password} onChange={update('password')} autoComplete={isSignup ? 'new-password' : 'current-password'} maxLength={128} /><button type="button" className="password-toggle" onClick={() => setShowPassword(!showPassword)} aria-label={showPassword ? 'Hide password' : 'Show password'}>{showPassword ? <EyeOff size={16} /> : <Eye size={16} />}</button></div>{isSignup ? <small className="field-hint">At least 8 characters, with a letter and a number.</small> : <button type="button" className="forgot-link" onClick={() => navigate('/forgot-password')}>Forgot password?</button>}</div>
        {isSignup && <div className="auth-field"><label htmlFor={`${fieldId}-confirm`}>Confirm password</label><div className="auth-input"><input id={`${fieldId}-confirm`} type={showPassword ? 'text' : 'password'} value={form.confirmPassword} onChange={update('confirmPassword')} autoComplete="new-password" maxLength={128} /></div></div>}
        {error && <p className="auth-error" role="alert">{error}</p>}
        <button className="primary-button" type="submit" disabled={submitting}>{submitting ? 'Please wait...' : isSignup ? 'Create account' : 'Sign in'} <ArrowRight size={17} /></button>
      </form>
      {/* Keep the page they originally asked for when switching between sign in and sign up */}
      <p className="auth-switch">{isSignup ? 'Already have an account?' : 'New to SignCheck?'} <button type="button" onClick={() => navigate(isSignup ? '/login' : '/signup', { replace: true, state: location.state })}>{isSignup ? 'Sign in' : 'Create an account'}</button></p>
    </section>
  </main>;
}

function HelpPanel({ onClose }) {
  // Let the Escape key close the panel too
  useEffect(() => {
    const closeOnEscape = (event) => { if (event.key === 'Escape') onClose(); };
    window.addEventListener('keydown', closeOnEscape);
    return () => window.removeEventListener('keydown', closeOnEscape);
  }, [onClose]);
  // Clicking the dark background closes it; clicks inside the panel don't
  return <div className="help-overlay" onClick={onClose}><section className="help-panel" role="dialog" aria-modal="true" aria-labelledby="help-title" onClick={(event) => event.stopPropagation()}>
    <div className="panel-header"><div><p className="eyebrow">How it works</p><h2 id="help-title">Practising a sign</h2></div><button className="icon-button" aria-label="Close help" onClick={onClose} autoFocus><X size={18} /></button></div>
    <ol className="help-steps">
      <li><strong>Choose a sign</strong><span>Pick one of the supported signs from the practice list or the sign library.</span></li>
      <li><strong>Watch the movement</strong><span>Use the reference guide, then perform the same sign with your hands and upper body visible.</span></li>
      <li><strong>Try it yourself</strong><span>Enable your camera and start a timed attempt. Perform the sign naturally, then hold the final position briefly.</span></li>
      <li><strong>Review your feedback</strong><span>See your hand position and movement scores, then try again or move to the next sign.</span></li>
    </ol>
    <div className="capture-guidance"><span>Frame: head to waist</span><span>Distance: about 1 metre</span><span>Face and hands visible</span><span>Natural sign speed</span></div>
  </section></div>;
}

function ProgressView({ signs, stats, attempts, onPractice }) {
  const average = attempts.length ? Math.round(attempts.reduce((total, attempt) => total + attempt.score, 0) / attempts.length) : 0;
  const best = attempts.length ? Math.max(...attempts.map((attempt) => attempt.score)) : 0;
  return <section className="dashboard-view"><div className="view-heading"><div><p className="eyebrow">Your learning journey</p><h2>My progress</h2><p>See how your practice is building over time.</p></div><button className="primary-button compact-button" onClick={onPractice}>Practice a sign <ArrowRight size={17} /></button></div><div className="stat-grid"><div className="stat-card"><span>Attempts</span><strong>{attempts.length}</strong><small>saved sessions</small></div><div className="stat-card"><span>Average score</span><strong>{average}%</strong><small>across your attempts</small></div><div className="stat-card"><span>Personal best</span><strong>{best}%</strong><small>highest accuracy</small></div></div><div className="progress-section"><div className="subheading"><h3>Sign confidence</h3><span>{signs.length} signs</span></div>{signs.map((sign) => <div className="progress-card" key={sign.id}><span className={`sign-glyph ${sign.color}`}><Hand size={20} /></span><div><strong>{sign.name}</strong><small>{sign.category}</small></div><div className="wide-progress"><span style={{ width: `${stats[sign.id].best}%` }} /></div><b className="progress-scores">Best {stats[sign.id].best}% · Avg {stats[sign.id].average}%</b></div>)}</div></section>;
}

function LibraryView({ signs, stats, search, setSearch, onSelect }) {
  const filtered = signs.filter((sign) => `${sign.name} ${sign.category}`.toLowerCase().includes(search.toLowerCase()));
  return <section className="dashboard-view"><div className="view-heading"><div><p className="eyebrow">Build your vocabulary</p><h2>Sign library</h2><p>Choose a sign to learn and practise at your own pace.</p></div><span className="count-pill">{filtered.length} available</span></div><div className="library-search"><Sparkles size={17} /><input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search signs or categories" aria-label="Search signs" /></div><div className="library-grid">{filtered.map((sign) => <button className="library-card" key={sign.id} onClick={() => onSelect(sign)}><span className={`sign-glyph ${sign.color}`}><Hand size={27} /></span><span><strong>{sign.name}</strong><small>{sign.category} · {sign.level}</small></span><span className="library-progress">{stats[sign.id].best}%<ArrowRight size={16} /></span></button>)}</div>{!filtered.length && <div className="empty-state"><Sparkles size={25} /><strong>No matching signs</strong><p>Try another word or category.</p></div>}</section>;
}

// Loads the sign's reference recording and shows it as a moving skeleton
function ReferenceCanvas({ sign, playing, onReady }) {
  const [frames, setFrames] = useState(null);
  useEffect(() => {
    let active = true;
    api(`/api/reference/${sign.id}`).then(({ ok, data }) => {
      // Only switch from the hand picture to the animation if there is something to draw
      if (!active || !ok || !data.sequence?.frames?.length || !landmarkBounds(data.sequence.frames)) return;
      setFrames(data.sequence.frames);
      onReady(true);
    }).catch(() => {});
    return () => { active = false; };
  }, [sign.id]);
  return frames ? <LandmarkCanvas frames={frames} playing={playing} className="reference-canvas" label={`${sign.name} landmark reference animation`} /> : null;
}

function ReferenceCard({ sign, onStart, onSelfTest, selfTest }) {
  const [playing, setPlaying] = useState(false);
  // Show the hand picture until the animation has loaded (and keep it if the animation can't load)
  const [animationReady, setAnimationReady] = useState(false);
  return <><div className="reference-stage">{!animationReady && <div className={`reference-hand ${sign.color} ${playing ? 'playing' : ''}`}><Hand size={92} strokeWidth={1.15} /></div>}<div className="reference-ring ring-one" /><div className="reference-ring ring-two" /><ReferenceCanvas sign={sign} playing={playing} onReady={setAnimationReady} /><span className="reference-label"><Play size={12} fill="currentColor" /> Reference guide</span></div><div className="instruction"><div><strong>{playing ? 'Reference is playing' : 'Watch the movement'}</strong><p>Use the reference guide, then perform the same sign with your hands and upper body visible.</p></div><button className="text-button" aria-label={playing ? 'Pause reference' : 'Play reference'} aria-pressed={playing} onClick={() => setPlaying(!playing)}>{playing ? <span className="pause-icon">||</span> : <Play size={17} fill="currentColor" />}</button></div><button className="primary-button" onClick={onStart}>Try it yourself <ArrowRight size={18} /></button><button className="self-test-button" onClick={onSelfTest}>Run known-good 100% test</button>{selfTest && <p className="self-test-result">System self-test: {selfTest.score}% {selfTest.score === 100 ? 'passed' : 'needs investigation'}.</p>}</>;
}

function CameraCard({ stream, cameraError, onEnable, onAnalyse }) {
  const videoRef = useRef(null);
  const sequenceRef = useRef([]);
  // True only during the 3-second attempt window
  const recordingRef = useRef(false);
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
        ({ handLandmarker, poseLandmarker } = await createLandmarkers());
        setLandmarkStatus('Landmark tracking active');
        const detect = () => {
          if (!active) return;
          if (video.readyState >= 2) {
            const timestamp = performance.now();
            const hands = handLandmarker.detectForVideo(video, timestamp);
            const pose = poseLandmarker.detectForVideo(video, timestamp);
            const frame = normalizeLiveFrame(hands, pose, sequenceRef.current.length);
            const validPoints = [...frame.left_handMask, ...frame.right_handMask, ...frame.poseMask].filter(Boolean).length;
            if (validPoints > 0) {
              // During the attempt keep every frame, so the whole sign is scored.
              // Before that, only keep the last 48 frames, which is enough to show tracking is working.
              if (recordingRef.current) {
                if (sequenceRef.current.length < MAX_ATTEMPT_FRAMES) sequenceRef.current.push(frame);
              } else {
                sequenceRef.current = [...sequenceRef.current.slice(-47), frame];
              }
              setLandmarkCount(sequenceRef.current.length);
            }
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
    return () => { active = false; recordingRef.current = false; cancelAnimationFrame(animationFrame); clearTimeout(captureTimerRef.current); clearInterval(progressTimerRef.current); handLandmarker?.close(); poseLandmarker?.close(); };
  }, [stream]);

  const finishCapture = () => {
    recordingRef.current = false;
    const frames = sequenceRef.current;
    clearInterval(progressTimerRef.current);
    setCaptureProgress(100);
    setCaptureState('analysing');
    stream?.getTracks().forEach((track) => track.stop());
    // Count the frames actually recorded, rather than a count saved before the attempt started
    onAnalyse({ landmarkCount: frames.length, sequence: { frameCount: frames.length, frames } });
  };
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
        // Start the attempt with an empty list, so only frames from the 3-second window are scored
        sequenceRef.current = [];
        recordingRef.current = true;
        setLandmarkCount(0);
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

createRoot(document.getElementById('root')).render(<Root />);
