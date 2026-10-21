import { useEffect, useId, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Navigate, Route, Routes, useLocation, useMatch, useNavigate } from 'react-router';
import { ArrowLeft, ArrowRight, Check, ChevronDown, CircleHelp, Eye, EyeOff, Flame, Gauge, Hand, LockKeyhole, LogOut, Menu, Pause, Play, RotateCcw, ShieldCheck, Sparkles, Square, Target, UserRound, Video, X } from 'lucide-react';
import { api } from './api.js';
import { LandmarkCanvas, createLandmarkers, landmarkBounds, normalizeLiveFrame } from './landmarks.jsx';
import { AdminView } from './admin.jsx';
import { ForgotPasswordPage, ProfileView, ResetPasswordPage, emailProblem, passwordProblem } from './account.jsx';
import { ProgressView, practiceStatus } from './progress.jsx';
import './styles.css';

const CAPTURE_DURATION_MS = 3000;
// Safety limit on how many frames one attempt can keep, in case detection runs unusually fast
const MAX_ATTEMPT_FRAMES = 600;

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
  if (!scores.length) return { best: 0, average: 0, count: 0 };
  return { best: Math.max(...scores), average: Math.round(scores.reduce((total, value) => total + value, 0) / scores.length), count: scores.length };
}

function Root() {
  // undefined = still checking for a saved session, null = signed out
  const [user, setUser] = useState(undefined);
  // True when the session ended on its own (expired or signed out elsewhere), so the sign-in page can say why
  const [sessionEnded, setSessionEnded] = useState(false);
  const userRef = useRef(user);
  userRef.current = user;
  useEffect(() => {
    api('/api/auth/me').then(({ ok, data }) => setUser(ok ? data.user : null)).catch(() => setUser(null));
  }, []);
  const signIn = (signedInUser) => {
    setSessionEnded(false);
    setUser(signedInUser);
  };
  // Only counts as "ended" if someone was signed in, so a late reply after a normal log out doesn't show the message
  const signedOut = (expired = false) => {
    if (userRef.current) setSessionEnded(Boolean(expired));
    setUser(null);
  };
  if (user === undefined) return null;
  return <BrowserRouter>
    <Routes>
      <Route path="/login" element={user ? <SignedInRedirect /> : <AuthPage key="login" mode="login" onSignedIn={signIn} notice={sessionEnded ? 'Your session has ended. Please sign in again.' : ''} />} />
      <Route path="/signup" element={user ? <SignedInRedirect /> : <AuthPage key="signup" mode="signup" onSignedIn={signIn} />} />
      {/* Every other page needs a signed-in user */}
      {/* Password reset pages work whether or not someone is signed in */}
      <Route path="/forgot-password" element={<ForgotPasswordPage />} />
      <Route path="/reset-password" element={<ResetPasswordPage onPasswordReset={() => signedOut(false)} />} />
      <Route path="*" element={user ? <App user={user} onSignedOut={signedOut} onUserChanged={setUser} /> : <RedirectToLogin />} />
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
  // null while the sign list is loading; an empty list means there are no signs yet
  const [signs, setSigns] = useState(null);
  const [signsError, setSignsError] = useState(false);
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
  // On narrow (phone-sized) screens the sidebar becomes a menu that opens from the top bar
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const profileAreaRef = useRef(null);
  // Reference animation speed: 1 = normal, 0.5 = half speed (shared by the reference and the attempt replay)
  const [referenceSpeed, setReferenceSpeed] = useState(1);
  // The hand and body points from the last attempt, replayed next to the reference after scoring
  const [attemptFrames, setAttemptFrames] = useState(null);
  const [savedAttemptId, setSavedAttemptId] = useState(null);
  // none → discarding → discarded (or failed)
  const [discardStatus, setDiscardStatus] = useState('none');
  // idle → saving → saved, or failed (the receipt is kept so the learner can try saving again) or expired
  const [saveStatus, setSaveStatus] = useState('idle');
  const [pendingReceipt, setPendingReceipt] = useState(null);
  // Counts camera requests. A permission answer for an old request (because the learner left the session or
  // asked again) is ignored and that camera is switched straight off.
  const cameraRequestRef = useRef(0);

  // Which page to show comes from the address bar, so refreshing keeps you on the same page
  const view = location.pathname.startsWith('/progress') ? 'progress' : location.pathname.startsWith('/library') ? 'library' : location.pathname.startsWith('/admin') ? 'admin' : location.pathname.startsWith('/profile') ? 'profile' : 'practice';
  const isAdmin = user.role === 'admin';
  // The chosen sign is in the address too (/practice/hello). Outside Practice, remember the last one picked.
  const signId = practiceMatch?.params.signId;
  useEffect(() => { if (signId) setLastSignId(signId); }, [signId]);
  const signList = signs || [];
  const signsState = signs === null ? (signsError ? 'error' : 'loading') : 'empty';
  const selected = signList.find((sign) => sign.id === (signId || lastSignId)) || signList[0];

  // Wraps api() so that a "please sign in" reply (for example an expired session) sends the user back to sign in
  const authed = async (path, options) => {
    const result = await api(path, options);
    if (result.status === 401) onSignedOut(true);
    return result;
  };

  // Load the sign list; the admin page calls this again after signs are added, edited or removed
  const loadSigns = () => {
    authed('/api/signs').then(({ ok, data }) => {
      if (ok) {
        setSigns(data.signs || []);
        setSignsError(false);
      } else setSignsError(true);
    }).catch(() => setSignsError(true));
  };
  useEffect(loadSigns, []);

  // Reload this learner's attempts whenever the practice stage changes or they open another page
  useEffect(() => {
    authed('/api/attempts').then(({ ok, data }) => { if (ok) setAttempts(data.attempts || []); }).catch(() => {});
  }, [stage, location.pathname]);

  // When the camera stream is replaced, or this screen closes on sign out, switch the old stream off
  useEffect(() => () => cameraStream?.getTracks().forEach((track) => track.stop()), [cameraStream]);
  // If this screen closes (for example on sign out) while the browser is still asking for the camera, ignore the answer
  useEffect(() => () => { cameraRequestRef.current += 1; }, []);

  // The phone menu closes whenever the page changes...
  useEffect(() => { setMobileMenuOpen(false); }, [location.pathname]);
  // ...and when Escape is pressed
  useEffect(() => {
    if (!mobileMenuOpen) return undefined;
    const closeOnEscape = (event) => { if (event.key === 'Escape') setMobileMenuOpen(false); };
    window.addEventListener('keydown', closeOnEscape);
    return () => window.removeEventListener('keydown', closeOnEscape);
  }, [mobileMenuOpen]);

  // Goes to a page from the sidebar, closing the phone menu first
  const go = (path) => {
    setMobileMenuOpen(false);
    navigate(path);
  };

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
    // Keep the attempt's points in the browser only, so it can be replayed next to the reference
    setAttemptFrames(capture.sequence.frames);
    setSavedAttemptId(null);
    setDiscardStatus('none');
    setSaveStatus('idle');
    setPendingReceipt(null);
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
    await saveResult(result.receiptId);
  };

  // Saves a scored attempt with the receipt the analysis gave back; the server fills in the score and feedback
  // from its own record. If saving fails, the learner is told and can try again.
  const saveResult = async (receiptId, retrying = false) => {
    setSaveStatus(retrying ? 'retrying' : 'saving');
    const saved = await authed('/api/attempts', { method: 'POST', body: { receiptId } }).catch(() => null);
    if (saved?.ok) {
      // Add the new attempt straight away so My progress is up to date without waiting for a reload
      setAttempts((current) => [...current, saved.data.attempt]);
      setSavedAttemptId(saved.data.attempt.id);
      setSaveStatus('saved');
      setPendingReceipt(null);
      return;
    }
    // A finished session is handled by the sign-in page
    if (saved?.status === 401) return;
    // A receipt that was already used or has expired can't be tried again
    const expired = saved?.status === 409;
    setPendingReceipt(expired ? null : receiptId);
    setSaveStatus(expired ? 'expired' : 'failed');
  };

  const startPractice = async () => {
    const request = cameraRequestRef.current + 1;
    cameraRequestRef.current = request;
    setCameraError('');
    setStage('camera');
    if (!navigator.mediaDevices?.getUserMedia) {
      setCameraError('Camera access is unavailable in this browser or page context. Open the app on localhost or HTTPS.');
      return;
    }
    try {
      setCameraError('Requesting camera access...');
      const stream = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false });
      // The learner left the session (or asked again) while the browser was asking: switch this camera straight off
      if (request !== cameraRequestRef.current) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      setCameraStream(stream);
      setStage('camera');
    } catch (error) {
      if (request !== cameraRequestRef.current) return;
      const message = error.name === 'NotAllowedError' ? 'Camera permission was denied. Click the camera icon in the address bar and choose Allow (on a Mac you may also need System Settings → Privacy & Security → Camera), then choose Enable camera.' : error.name === 'NotFoundError' ? 'No camera was found. Connect a webcam and try again.' : 'The camera could not be started. Check browser permissions and try again.';
      setCameraError(message);
      setStage('camera');
    }
  };

  const runSelfTest = async () => {
    const { data } = await authed(`/api/self-test/${selected.id}`);
    setSelfTest(data);
  };

  const stopCamera = () => {
    cameraStream?.getTracks().forEach((track) => track.stop());
    setCameraStream(null);
  };

  // Leaving a practice session always turns the camera off
  const endSession = () => {
    // Any camera permission answer still on its way now belongs to a finished session and is ignored
    cameraRequestRef.current += 1;
    stopCamera();
    setStage('reference');
  };

  // Going to another page also ends the session, so the camera never stays on in the background
  useEffect(() => {
    if (view !== 'practice' && stage !== 'reference') endSession();
  }, [view]);

  // Discard removes the attempt from the learner's saved progress
  // Deletes one of the learner's attempts from the practice history; returns whether it worked
  const deleteAttempt = async (attemptId) => {
    const result = await authed(`/api/attempts/${attemptId}/delete`, { method: 'POST', body: {} }).catch(() => null);
    if (result?.ok) setAttempts((current) => current.filter((attempt) => attempt.id !== attemptId));
    return Boolean(result?.ok);
  };

  const discardAttempt = async () => {
    if (!savedAttemptId) return;
    setDiscardStatus('discarding');
    const result = await authed(`/api/attempts/${savedAttemptId}/delete`, { method: 'POST', body: {} }).catch(() => null);
    if (!result?.ok) {
      setDiscardStatus('failed');
      return;
    }
    setAttempts((current) => current.filter((attempt) => attempt.id !== savedAttemptId));
    setDiscardStatus('discarded');
  };

  // Picking a sign changes the address, which is what selects it. Switching signs within Practice replaces
  // the history entry, so the back button goes to the previous page instead of through every sign clicked.
  const selectSign = (sign) => { navigate(`/practice/${sign.id}`, { replace: view === 'practice' }); endSession(); };

  const signOut = async () => {
    setMenuOpen(false);
    await api('/api/auth/logout', { method: 'POST', body: {} }).catch(() => {});
    onSignedOut();
    navigate('/login', { replace: true });
  };

  // Real numbers for this learner, worked out from their own saved attempts
  const stats = Object.fromEntries(signList.map((sign) => [sign.id, signStats(attempts, sign.id)]));
  const streak = currentStreak(attempts);
  const now = new Date();
  const greeting = now.getHours() < 12 ? 'Good morning' : now.getHours() < 18 ? 'Good afternoon' : 'Good evening';
  const today = now.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });
  const firstName = user.name.split(' ')[0];
  const initials = user.name.split(' ').map((word) => word[0]).join('').slice(0, 2).toUpperCase();

  const practiceView = selected && <div className="content-grid">
    <section className="practice-column"><div className="section-heading"><div><p className="eyebrow">Today’s practice</p><h2>Choose a sign to practise</h2></div><span className="count-pill">{signList.length} supported signs</span></div><div className="sign-list">{signList.map((sign) => <button key={sign.name} className={`sign-row ${selected.name === sign.name ? 'selected' : ''}`} onClick={() => selectSign(sign)}><span className={`sign-glyph ${sign.color}`}><Hand size={23} /></span><span className="sign-copy"><strong>{sign.name}</strong><span>{sign.category} <i>·</i> {sign.level}</span></span><span className="progress-mini"><span style={{ width: `${stats[sign.id].best}%` }} /></span><span className="percent">{stats[sign.id].best}%</span><ChevronDown className="row-arrow" size={17} /></button>)}</div><button className="library-link" onClick={() => navigate('/library')}>Browse full sign library <ArrowRight size={16} /></button><div className="session-note"><div className="note-icon"><Sparkles size={18} /></div><div><strong>Small steps add up</strong><p>Practising one sign well is better than rushing through ten.</p></div></div></section>
    <section className="practice-panel" aria-live="polite"><div className="panel-header"><div><p className="eyebrow">Practice sign</p><h2>{selected.name}</h2></div><span className="difficulty">{selected.level}</span></div><ReferenceCard key={selected.id} sign={selected} speed={referenceSpeed} onSpeedChange={setReferenceSpeed} onStart={() => setStage('explain')} onSelfTest={runSelfTest} selfTest={selfTest} /></section>
  </div>;

  // During a practice session the sign list is hidden so the reference, camera, score and feedback all fit on screen together
  const sessionView = selected && <SessionView sign={selected} stage={stage} speed={referenceSpeed} onSpeedChange={setReferenceSpeed} cameraStream={cameraStream} cameraError={cameraError} onEnableCamera={startPractice} onAnalyse={analyse} score={score} analysis={analysis} analysisError={analysisError} attemptFrames={attemptFrames} savedAttemptId={savedAttemptId} discardStatus={discardStatus} onDiscard={discardAttempt} saveStatus={saveStatus} onRetrySave={() => saveResult(pendingReceipt, true)} onRetry={startPractice} onNext={endSession} onEnd={endSession} onHelp={() => setHelpOpen(true)} />;

  return <main className="app-shell">
    <aside className={`sidebar ${mobileMenuOpen ? 'menu-open' : ''}`}>
      <div className="brand"><span className="brand-mark"><Hand size={19} /></span><span>sign<span className="brand-accent">check</span></span></div>
      {/* Only shown on phone-sized screens, where it opens the menu below */}
      <button className="mobile-menu-button" aria-label={mobileMenuOpen ? 'Close menu' : 'Open menu'} aria-expanded={mobileMenuOpen} aria-controls="app-menu" onClick={() => setMobileMenuOpen(!mobileMenuOpen)}>{mobileMenuOpen ? <X size={19} /> : <Menu size={19} />}</button>
      {/* On wide screens this wrapper doesn't affect the layout; on phones it becomes the drop-down menu */}
      <div className="sidebar-menu" id="app-menu">
        <nav className="nav-list" aria-label="Main navigation"><button className={`nav-item ${view === 'practice' ? 'active' : ''}`} onClick={() => go(selected ? `/practice/${selected.id}` : '/practice')}><Target size={18} /> Practice</button><button className={`nav-item ${view === 'progress' ? 'active' : ''}`} onClick={() => go('/progress')}><Gauge size={18} /> My progress</button><button className={`nav-item ${view === 'library' ? 'active' : ''}`} onClick={() => go('/library')}><Sparkles size={18} /> Sign library</button>{isAdmin && <button className={`nav-item ${view === 'admin' ? 'active' : ''}`} onClick={() => go('/admin')}><ShieldCheck size={18} /> Admin</button>}</nav>
        <div className="sidebar-bottom">
          <button className="streak-card" onClick={() => go('/progress')}><div className="streak-icon"><Flame size={20} /></div><div><strong>{streak} day streak</strong><span>{streak > 0 ? 'Keep it going!' : 'Practise today to start one'}</span></div><ArrowRight size={16} /></button>
          <a className="nav-item quiet" href="#help" onClick={(event) => { event.preventDefault(); setMobileMenuOpen(false); setHelpOpen(true); }}><CircleHelp size={18} /> How it works</a>
          <div className="profile-area" ref={profileAreaRef}>
            {menuOpen && <div className="profile-menu" role="menu"><button role="menuitem" onClick={() => { setMenuOpen(false); go('/profile'); }}><UserRound size={16} /> Edit profile</button><button role="menuitem" onClick={signOut}><LogOut size={16} /> Log out</button></div>}
            <button className="profile" aria-haspopup="menu" aria-expanded={menuOpen} onClick={() => setMenuOpen(!menuOpen)}><div className="avatar">{initials}</div><div><strong>{user.name}</strong><span>@{user.username}</span></div><ChevronDown size={16} /></button>
          </div>
        </div>
      </div>
    </aside>
    <section className="workspace" id="practice">
      <header className="topbar"><div><p className="eyebrow">{today}</p><h1>{greeting}, {firstName}.</h1></div><button className="icon-button" aria-label="Help" onClick={() => setHelpOpen(true)}><CircleHelp size={20} /></button></header>
      <Routes>
        <Route path="practice/:signId?" element={!selected ? <NoSigns state={signsState} /> : stage === 'reference' ? practiceView : sessionView} />
        <Route path="progress" element={<ProgressView signs={signList} stats={stats} attempts={attempts} onPractice={() => navigate(selected ? `/practice/${selected.id}` : '/practice')} onDeleteAttempt={deleteAttempt} request={authed} onEditProfile={() => navigate('/profile')} />} />
        <Route path="library" element={<LibraryView signs={signList} signsState={signsState} stats={stats} search={search} setSearch={setSearch} onSelect={selectSign} />} />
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

function AuthPage({ mode, onSignedIn, notice = '' }) {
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
      {/* Shown when the app sent them here because their session ran out */}
      {notice && <p className="auth-notice" role="status">{notice}</p>}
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
    <div className="capture-guidance">{CAPTURE_TIPS.map((tip) => <span key={tip}>{tip}</span>)}</div>
  </section></div>;
}

function LibraryView({ signs, signsState, stats, search, setSearch, onSelect }) {
  // Each filter starts at "All"; the choices come from the signs themselves
  const noFilters = { level: 'All', category: 'All', language: 'All', status: 'All' };
  const [filters, setFilters] = useState(noFilters);
  const choices = (values) => ['All', ...new Set(values.filter(Boolean))];
  const filtered = signs.filter((sign) => `${sign.name} ${sign.category}`.toLowerCase().includes(search.toLowerCase())
    && (filters.level === 'All' || sign.level === filters.level)
    && (filters.category === 'All' || sign.category === filters.category)
    && (filters.language === 'All' || (sign.language || 'ASL') === filters.language)
    && (filters.status === 'All' || practiceStatus(stats[sign.id]) === filters.status));
  const filterSelect = (key, label, values) => <label className="filter-select"><span>{label}</span><select value={filters[key]} onChange={(event) => setFilters({ ...filters, [key]: event.target.value })}>{values.map((value) => <option key={value}>{value}</option>)}</select></label>;
  const filtering = Object.values(filters).some((value) => value !== 'All');
  return <section className="dashboard-view"><div className="view-heading"><div><p className="eyebrow">Build your vocabulary</p><h2>Sign library</h2><p>Choose a sign to learn and practise at your own pace.</p></div><span className="count-pill">{filtered.length} available</span></div><div className="library-search"><Sparkles size={17} /><input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search signs or categories" aria-label="Search signs" /></div>
    <div className="library-filters">{filterSelect('level', 'Difficulty', choices(signs.map((sign) => sign.level)))}{filterSelect('category', 'Category', choices(signs.map((sign) => sign.category)))}{filterSelect('language', 'Language', choices(signs.map((sign) => sign.language || 'ASL')))}{filterSelect('status', 'Practice status', ['All', 'Not started', 'Practising', 'Mastered'])}{filtering && <button className="inline-link" onClick={() => setFilters(noFilters)}>Clear filters</button>}</div>
    <div className="library-grid">{filtered.map((sign) => <button className="library-card" key={sign.id} onClick={() => onSelect(sign)}><span className={`sign-glyph ${sign.color}`}><Hand size={27} /></span><span><strong>{sign.name}</strong><small>{sign.category} · {sign.level} · {practiceStatus(stats[sign.id])}</small></span><span className="library-progress">{stats[sign.id].best}%<ArrowRight size={16} /></span></button>)}</div>{!signs.length ? <NoSigns state={signsState} /> : !filtered.length && <div className="empty-state"><Sparkles size={25} /><strong>No matching signs</strong><p>Try another word or change the filters.</p></div>}</section>;
}

// Shown instead of the sign list while it loads, if it can't be loaded, or if there are no signs yet
function NoSigns({ state }) {
  const text = {
    loading: ['Loading signs...', ''],
    error: ['Could not load the sign list', 'Check that the server is running, then refresh the page.'],
    empty: ['No signs are available yet', 'An admin needs to add a sign before you can practise.'],
  }[state] || [];
  return <div className="empty-state" role="status"><Sparkles size={25} /><strong>{text[0]}</strong>{text[1] && <p>{text[1]}</p>}</div>;
}

// Loads the sign's reference recording and shows it as a moving skeleton
function ReferenceCanvas({ sign, playing, speed, onReady }) {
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
  return frames ? <LandmarkCanvas frames={frames} playing={playing} speed={speed} className="reference-canvas" label={`${sign.name} landmark reference animation`} /> : null;
}

// Tips shown before and during capture: framing, distance, lighting and camera angle
const CAPTURE_TIPS = ['Frame: head to waist', 'Distance: about 1 metre', 'Light: face a window or lamp', 'Camera: chest height, facing you', 'Face and hands visible', 'Natural sign speed'];
const COUNTDOWN_MS = 2100; // "3, 2, 1" at 0.7 seconds each

// Switches the reference between normal and half speed
const SpeedButton = ({ speed, onChange }) => <button className="speed-button" onClick={() => onChange(speed === 1 ? 0.5 : 1)} aria-label={`Reference speed: ${speed === 1 ? 'normal' : 'half'}. Click to switch.`} title="Reference speed">{speed === 1 ? '1×' : '0.5×'}</button>;

// The reference area: the hand picture until the animation loads (or if it can't), then the moving skeleton
function ReferenceStage({ sign, playing, speed }) {
  const [animationReady, setAnimationReady] = useState(false);
  return <div className="reference-stage">{!animationReady && <div className={`reference-hand ${sign.color} ${playing ? 'playing' : ''}`}><Hand size={92} strokeWidth={1.15} /></div>}<div className="reference-ring ring-one" /><div className="reference-ring ring-two" /><ReferenceCanvas sign={sign} playing={playing} speed={speed} onReady={setAnimationReady} /><span className="reference-label"><Play size={12} fill="currentColor" /> Reference guide</span></div>;
}

function ReferenceCard({ sign, speed, onSpeedChange, onStart, onSelfTest, selfTest }) {
  const [playing, setPlaying] = useState(false);
  return <><ReferenceStage sign={sign} playing={playing} speed={speed} /><div className="instruction"><div><strong>{playing ? 'Reference is playing' : 'Watch the movement'}</strong><p>Use the reference guide, then perform the same sign with your hands and upper body visible.</p></div><div className="instruction-controls"><SpeedButton speed={speed} onChange={onSpeedChange} /><button className="text-button" aria-label={playing ? 'Pause reference' : 'Play reference'} aria-pressed={playing} onClick={() => setPlaying(!playing)}>{playing ? <span className="pause-icon">||</span> : <Play size={17} fill="currentColor" />}</button></div></div><button className="primary-button" onClick={onStart}>Try it yourself <ArrowRight size={18} /></button><button className="self-test-button" onClick={onSelfTest}>Run known-good 100% test</button>{selfTest && <p className="self-test-result">System self-test: {selfTest.score}% {selfTest.score === 100 ? 'passed' : 'needs investigation'}.</p>}</>;
}

// A practice session: reference on the left, the camera (or your attempt replay after scoring) on the right,
// and the score and feedback underneath, so everything is visible at the same time
function SessionView({ sign, stage, speed, onSpeedChange, cameraStream, cameraError, onEnableCamera, onAnalyse, score, analysis, analysisError, attemptFrames, savedAttemptId, discardStatus, onDiscard, saveStatus, onRetrySave, onRetry, onNext, onEnd, onHelp }) {
  // One play button drives both the reference and the attempt replay, so they can be watched side by side
  const [playing, setPlaying] = useState(true);
  return <section className="practice-panel session-panel" aria-live="polite">
    <div className="panel-header"><div><p className="eyebrow">Practice session</p><h2>{sign.name}</h2></div><div className="session-tools"><span className="difficulty">{sign.level}</span><button className="small-button" onClick={onHelp}><CircleHelp size={14} /> Replay instructions</button><button className="small-button" onClick={onEnd}><ArrowLeft size={14} /> Back to signs</button></div></div>
    <div className="session-grid">
      <div className="session-pane">
        <p className="pane-label">Reference</p>
        <ReferenceStage key={sign.id} sign={sign} playing={playing} speed={speed} />
        <div className="pane-controls"><button className="small-button" onClick={() => setPlaying(!playing)}>{playing ? <><Pause size={14} /> Pause</> : <><Play size={14} /> Play</>}{stage === 'feedback' ? ' both' : ''}</button><SpeedButton speed={speed} onChange={onSpeedChange} /></div>
      </div>
      <div className="session-pane">
        <p className="pane-label">{stage === 'feedback' ? 'Your attempt' : 'Your camera'}</p>
        {stage === 'explain' && <CameraExplain onEnable={onEnableCamera} />}
        {stage === 'camera' && <CameraCard stream={cameraStream} cameraError={cameraError} onEnable={onEnableCamera} onAnalyse={onAnalyse} />}
        {stage === 'feedback' && <AttemptReplay frames={attemptFrames} playing={playing} speed={speed} highlights={analysis?.details?.highlights} />}
        {stage === 'analysis-error' && <AnalysisError message={analysisError} onRetry={onRetry} />}
      </div>
    </div>
    {stage === 'feedback' && <FeedbackCard score={score} analysis={analysis} onRetry={onRetry} onNext={onNext} savedAttemptId={savedAttemptId} discardStatus={discardStatus} onDiscard={onDiscard} saveStatus={saveStatus} onRetrySave={onRetrySave} />}
  </section>;
}

// Explains why the camera is needed before the browser asks for permission
function CameraExplain({ onEnable }) {
  return <><div className="explain-stage"><Video size={30} /><h3>Before your camera turns on</h3><ul><li>SignCheck uses your camera to follow your hands and upper body while you sign.</li><li>The video stays on this device. Only hand and body points are sent to score your attempt, and no video is saved.</li><li>Your browser will ask for permission next. The camera turns off when scoring starts or when you go back to the signs.</li></ul></div><div className="capture-guidance">{CAPTURE_TIPS.map((tip) => <span key={tip}>{tip}</span>)}</div><button className="primary-button camera-explain-button" onClick={onEnable}><Video size={17} /> Enable camera</button></>;
}

// Replays the learner's last attempt as a skeleton, from the points captured in the browser (no video)
function AttemptReplay({ frames, playing, speed, highlights }) {
  const drawable = frames?.length && landmarkBounds(frames);
  const marked = ['left_hand', 'right_hand', 'pose'].some((type) => highlights?.[type]?.length);
  return <><div className="reference-stage attempt-stage">{drawable ? <LandmarkCanvas frames={frames} playing={playing} speed={speed} highlights={highlights} className="reference-canvas" label="Replay of your attempt" /> : <p className="attempt-empty">There is nothing to replay for this attempt.</p>}<span className="reference-label">Your attempt</span></div><p className="pane-note">{marked ? 'Red dots mark the joints that were furthest from the reference. ' : ''}Replayed from the hand and body points of your attempt. No video is kept.</p></>;
}

function CameraCard({ stream, cameraError, onEnable, onAnalyse }) {
  const videoRef = useRef(null);
  // Frames from the 3-second attempt window only
  const attemptRef = useRef([]);
  // The last few frames before an attempt, just to show tracking is working
  const previewRef = useRef([]);
  // True only while the attempt window is running and not paused
  const recordingRef = useRef(false);
  // The countdown or recording in progress: { name, remaining (ms), last (time) }, or null when idle
  const phaseRef = useRef(null);
  const pausedRef = useRef(false);
  const timerRef = useRef(null);
  const [landmarkStatus, setLandmarkStatus] = useState('Loading hand and pose models...');
  const [landmarkCount, setLandmarkCount] = useState(0);
  const [captureState, setCaptureState] = useState('ready');
  const [paused, setPaused] = useState(false);
  const [countdown, setCountdown] = useState(null);
  const [captureProgress, setCaptureProgress] = useState(0);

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
        // If the camera was closed while the models were loading, free them straight away
        if (!active) {
          handLandmarker.close();
          poseLandmarker.close();
          return;
        }
        setLandmarkStatus('Landmark tracking active');
        const detect = () => {
          if (!active) return;
          if (video.readyState >= 2) {
            const timestamp = performance.now();
            const hands = handLandmarker.detectForVideo(video, timestamp);
            const pose = poseLandmarker.detectForVideo(video, timestamp);
            const recording = recordingRef.current;
            const frame = normalizeLiveFrame(hands, pose, recording ? attemptRef.current.length : previewRef.current.length);
            const validPoints = [...frame.left_handMask, ...frame.right_handMask, ...frame.poseMask].filter(Boolean).length;
            if (validPoints > 0) {
              if (recording) {
                // During the attempt keep every frame, so the whole sign is scored
                if (attemptRef.current.length < MAX_ATTEMPT_FRAMES) attemptRef.current.push(frame);
                setLandmarkCount(attemptRef.current.length);
              } else if (!phaseRef.current) {
                // Before an attempt, only keep the last 48 frames, which is enough to show tracking is working
                previewRef.current = [...previewRef.current.slice(-47), frame];
                setLandmarkCount(previewRef.current.length);
              }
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
    return () => { active = false; recordingRef.current = false; phaseRef.current = null; cancelAnimationFrame(animationFrame); clearInterval(timerRef.current); handLandmarker?.close(); poseLandmarker?.close(); };
  }, [stream]);

  const finishCapture = () => {
    clearInterval(timerRef.current);
    recordingRef.current = false;
    phaseRef.current = null;
    const frames = attemptRef.current;
    setCaptureProgress(100);
    setCaptureState('analysing');
    // The camera switches off as soon as scoring starts
    stream?.getTracks().forEach((track) => track.stop());
    onAnalyse({ landmarkCount: frames.length, sequence: { frameCount: frames.length, frames } });
  };

  // One timer runs both the countdown and the recording. While paused it simply stops counting down.
  const tick = () => {
    const phase = phaseRef.current;
    if (!phase) return;
    const now = performance.now();
    const elapsed = now - phase.last;
    phase.last = now;
    if (pausedRef.current) return;
    phase.remaining -= elapsed;
    if (phase.name === 'countdown') {
      if (phase.remaining > 0) {
        setCountdown(Math.ceil(phase.remaining / 700));
        return;
      }
      // Countdown over: start the attempt window with an empty list, so only these frames are scored
      setCountdown(null);
      setCaptureState('capturing');
      setCaptureProgress(0);
      attemptRef.current = [];
      recordingRef.current = true;
      setLandmarkCount(0);
      phaseRef.current = { name: 'capturing', remaining: CAPTURE_DURATION_MS, last: now };
      return;
    }
    setCaptureProgress(Math.min(100, ((CAPTURE_DURATION_MS - phase.remaining) / CAPTURE_DURATION_MS) * 100));
    if (phase.remaining <= 0) finishCapture();
  };

  const startCapture = () => {
    if (captureState !== 'ready' || landmarkCount < 8) return;
    pausedRef.current = false;
    setPaused(false);
    setCaptureState('countdown');
    setCountdown(3);
    phaseRef.current = { name: 'countdown', remaining: COUNTDOWN_MS, last: performance.now() };
    timerRef.current = setInterval(tick, 100);
  };

  // Pause freezes the timer and stops collecting frames; Resume carries on from the same point
  const togglePause = () => {
    const next = !pausedRef.current;
    pausedRef.current = next;
    setPaused(next);
    if (phaseRef.current?.name === 'capturing') recordingRef.current = !next;
  };

  // Stop cancels the attempt: nothing is scored or saved, and the camera stays on for another go
  const stopCapture = () => {
    clearInterval(timerRef.current);
    phaseRef.current = null;
    recordingRef.current = false;
    pausedRef.current = false;
    attemptRef.current = [];
    previewRef.current = [];
    setPaused(false);
    setCountdown(null);
    setCaptureProgress(0);
    setLandmarkCount(0);
    setCaptureState('ready');
  };

  const inAttempt = captureState === 'countdown' || captureState === 'capturing';
  const secondsLeft = Math.max(0, (CAPTURE_DURATION_MS / 1000) - Math.ceil((captureProgress / 100) * (CAPTURE_DURATION_MS / 1000)));
  return <><div className="camera-stage">{stream ? <><video ref={videoRef} autoPlay muted playsInline className="camera-video" /><div className="landmark-status">{landmarkStatus} · {landmarkCount} frames</div>{countdown && <div className="countdown-overlay"><span>{countdown}</span><small>{paused ? 'Paused' : 'Get ready'}</small></div>}{captureState === 'capturing' && <div className="capture-overlay"><span className="capture-dot" /><span>{paused ? 'Paused' : `Attempt window · ${secondsLeft}s left`}</span><span className="capture-progress"><span style={{ width: `${captureProgress}%` }} /></span></div>}{paused && captureState === 'capturing' && <div className="paused-overlay">Paused</div>}</> : <><Video className="camera-icon" size={34} /><p>{cameraError || 'Camera preview'}</p><span>{cameraError ? 'Your camera is required for practice.' : 'Camera access starts when you choose to enable it.'}</span></>}<div className="camera-status"><span className={`status-dot ${stream ? '' : 'off'}`} /> {stream ? 'Camera ready' : 'Camera not connected'}</div></div><div className="capture-guidance">{CAPTURE_TIPS.map((tip) => <span key={tip}>{tip}</span>)}</div><div className="instruction"><div><strong>{paused ? 'Paused' : captureState === 'capturing' ? 'Perform once, then hold' : 'Ready when you are'}</strong><p>{paused ? 'Press Resume to carry on with this attempt, or Stop to cancel it. Nothing is saved unless the attempt finishes.' : captureState === 'capturing' ? 'Perform the sign at your natural speed, then hold the final position briefly.' : 'Position yourself about 1 metre from the camera. Perform the sign naturally, then hold the final position briefly.'}</p></div><LockKeyhole size={18} className="muted-icon" /></div>{!stream && <button className="secondary-button camera-button" onClick={onEnable}><Video size={17} /> Enable camera</button>}{stream && !inAttempt && <button className="primary-button" onClick={startCapture} disabled={captureState !== 'ready' || landmarkCount < 8}>{captureState === 'analysing' ? 'Analysing...' : 'Start timed attempt'} <Sparkles size={18} /></button>}{stream && inAttempt && <div className="button-row"><button className="secondary-button" onClick={togglePause}>{paused ? <><Play size={16} /> Resume</> : <><Pause size={16} /> Pause</>}</button><button className="secondary-button" onClick={stopCapture}><Square size={15} /> Stop</button></div>}</>;
}

function FeedbackCard({ score, analysis, onRetry, onNext, savedAttemptId, discardStatus, onDiscard, saveStatus, onRetrySave }) {
  const feedback = analysis?.feedback || {};
  const windowNote = analysis?.attemptActiveFrameCount ? `Active signing interval scored: ${analysis.attemptActiveFrameCount} frames.` : '';
  const hasConfidence = Number.isFinite(analysis?.confidence);
  return <div className="session-feedback">
    <div className="score-stage"><div className="score-ring"><span>{score}</span><small>/100</small></div><div><p className="eyebrow">Your accuracy</p><h3>{score >= 80 ? 'Nice work!' : 'Keep practising'}</h3><p className="score-summary">{windowNote || 'Landmark distance comparison complete.'}</p>{hasConfidence && <p className="confidence-pill">Confidence {analysis.confidence}%</p>}</div></div>
    <div className="feedback-list"><div className="feedback-item good"><span><Check size={16} /></span><div><strong>Hand position · {analysis?.handScore ?? score}%</strong><p>{feedback.handShape || 'Hand comparison complete.'}</p></div></div><div className="feedback-item improve"><span><ArrowRight size={16} /></span><div><strong>Movement · {analysis?.movementScore === null ? 'not measured' : `${analysis?.movementScore ?? score}%`}</strong><p>{feedback.movement || 'Movement comparison complete.'}</p></div></div></div>
    {/* Tracking problems the scoring noticed, such as missing hand points */}
    {/* The specific things to fix, most important first, each with a suggested correction */}
    {analysis?.details?.issues?.length > 0 && <div className="fix-list"><p className="eyebrow">What to fix</p><ol>{analysis.details.issues.map((issue) => <li key={issue.title} className={`fix-${issue.area}`}><strong>{issue.title}</strong><span>{issue.tip}</span></li>)}</ol></div>}
    {analysis?.details?.usedOtherHand && <p className="demo-note">You signed with your other hand, so your attempt was compared as a mirror image. That's fine.</p>}
    {feedback.quality && <p className="quality-note">{feedback.quality}</p>}
    <p className="demo-note">Live hand and body points compared with the reference for this sign.{hasConfidence && ` Confidence shows how sure SignCheck is about this score: it combines how clearly your hands were tracked (${analysis.trackingConfidence}%) and how much of them could be compared (${analysis.comparisonConfidence}%).`}</p>
    {/* If saving failed, the score is still shown and the learner can try saving it again */}
    {(saveStatus === 'failed' || saveStatus === 'retrying') && <div className="save-note" role="alert"><p>Your attempt couldn't be saved, so it won't show in My progress yet. Check that the server is running, then try again.</p><button className="secondary-button" onClick={onRetrySave} disabled={saveStatus === 'retrying'}>{saveStatus === 'retrying' ? 'Saving...' : 'Try saving again'}</button></div>}
    {saveStatus === 'expired' && <div className="save-note" role="alert"><p>This result has already been saved or is no longer available. Please try the sign again.</p></div>}
    <div className="button-row"><button className="secondary-button" onClick={onRetry}><RotateCcw size={17} /> Try again</button><button className="primary-button" onClick={onNext}>Next sign <ArrowRight size={18} /></button></div>
    {savedAttemptId && (discardStatus === 'discarded' ? <p className="self-test-result">Attempt discarded. It won't count in your progress.</p> : <button className="self-test-button" onClick={onDiscard} disabled={discardStatus === 'discarding'}>{discardStatus === 'discarding' ? 'Discarding...' : discardStatus === 'failed' ? 'Could not discard the attempt. Try again' : 'Discard this attempt'}</button>)}
  </div>;
}
function AnalysisError({ message, onRetry }) { return <><div className="error-stage"><CircleHelp size={32} /><h3>Unable to analyse this sign</h3><p>{message}</p></div><button className="primary-button" onClick={onRetry}>Try again <RotateCcw size={17} /></button></>; }

export default App;

createRoot(document.getElementById('root')).render(<Root />);
