import { useId, useState } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { ArrowRight, Eye, EyeOff, Hand } from 'lucide-react';
import { api } from './api.js';

// The same password and email rules the server checks, so people see problems before the form is sent
export function passwordProblem(password) {
  if (password.length < 8 || password.length > 128 || !/[A-Za-z]/.test(password) || !/\d/.test(password)) return 'Use 8–128 characters with at least one letter and one number.';
  return '';
}
export function emailProblem(email) {
  const value = email.trim();
  if (value && (value.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value))) return 'Enter a valid email address, or leave it blank.';
  return '';
}

// The SignCheck logo used on the pages shown before signing in
const Brand = () => <div className="brand"><span className="brand-mark"><Hand size={19} /></span><span>sign<span className="brand-accent">check</span></span></div>;

// A labelled text box laid out like the sign-in page's fields
function Field({ id, label, hint, children }) {
  return <div className="auth-field"><label htmlFor={id}>{label}</label><div className="auth-input">{children}</div>{hint && <small className="field-hint">{hint}</small>}</div>;
}

// The eye button that shows or hides what's typed in a password box
const ShowPasswordButton = ({ shown, onToggle }) => <button type="button" className="password-toggle" onClick={onToggle} aria-label={shown ? 'Hide password' : 'Show password'}>{shown ? <EyeOff size={16} /> : <Eye size={16} />}</button>;

export function ForgotPasswordPage() {
  const navigate = useNavigate();
  const fieldId = useId();
  const [identifier, setIdentifier] = useState('');
  const [sent, setSent] = useState(false);
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const submit = async (event) => {
    event.preventDefault();
    setError('');
    if (!identifier.trim()) {
      setError('Enter your username or email.');
      return;
    }
    setSubmitting(true);
    try {
      const { ok, data } = await api('/api/auth/forgot', { method: 'POST', body: { identifier } });
      if (!ok) {
        setError(data.error || 'Something went wrong. Please try again.');
        return;
      }
      setSent(true);
    } catch {
      setError('Could not reach the server. Check that it is running, then try again.');
    } finally {
      setSubmitting(false);
    }
  };

  return <main className="auth-shell">
    <section className="auth-card">
      <Brand />
      <div className="auth-heading"><p className="eyebrow">Forgot password</p><h1>Reset your password</h1></div>
      {sent ? <>
        {/* The same message is shown whether or not an account matched, so this page can't reveal who has an account */}
        <p className="admin-success">If that username or email belongs to an account with an email address, a reset link is on its way. It works for 30 minutes.</p>
        <p className="field-hint">This local demo doesn't send real email: the link appears in the server's Terminal window.</p>
      </> : <form className="auth-form" onSubmit={submit} noValidate>
        <Field id={`${fieldId}-identifier`} label="Username or email" hint="Password resets need an email address on your account. You can add one in Edit profile."><input id={`${fieldId}-identifier`} value={identifier} onChange={(event) => setIdentifier(event.target.value)} autoComplete="username" autoCapitalize="none" spellCheck={false} maxLength={254} /></Field>
        {error && <p className="auth-error" role="alert">{error}</p>}
        <button className="primary-button" type="submit" disabled={submitting}>{submitting ? 'Please wait...' : 'Send reset link'} <ArrowRight size={17} /></button>
      </form>}
      <p className="auth-switch">Remembered it? <button type="button" onClick={() => navigate('/login', { replace: true })}>Back to sign in</button></p>
    </section>
  </main>;
}

export function ResetPasswordPage({ onPasswordReset }) {
  const navigate = useNavigate();
  const location = useLocation();
  const fieldId = useId();
  // The secret part of the link from the email
  const token = new URLSearchParams(location.search).get('token') || '';
  const [form, setForm] = useState({ password: '', confirmPassword: '' });
  const [showPassword, setShowPassword] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const update = (field) => (event) => setForm({ ...form, [field]: event.target.value });

  const submit = async (event) => {
    event.preventDefault();
    setError('');
    const problem = passwordProblem(form.password) || (form.password !== form.confirmPassword ? 'The two passwords do not match.' : '');
    if (problem) {
      setError(problem);
      return;
    }
    setSubmitting(true);
    try {
      const { ok, data } = await api('/api/auth/reset', { method: 'POST', body: { token, ...form } });
      if (!ok) {
        setError(data.error || 'Something went wrong. Please try again.');
        return;
      }
      setDone(true);
      // Resetting signs the account out everywhere, including this browser
      onPasswordReset();
    } catch {
      setError('Could not reach the server. Check that it is running, then try again.');
    } finally {
      setSubmitting(false);
    }
  };

  return <main className="auth-shell">
    <section className="auth-card">
      <Brand />
      <div className="auth-heading"><p className="eyebrow">Reset password</p><h1>Choose a new password</h1></div>
      {!token ? <p className="auth-error">This reset link is incomplete. Open the full link from the email, or ask for a new one.</p>
        : done ? <p className="admin-success">Your password has been changed and you've been signed out everywhere. Sign in with your new password.</p>
          : <form className="auth-form" onSubmit={submit} noValidate>
            <Field id={`${fieldId}-password`} label="New password" hint="At least 8 characters, with a letter and a number."><input id={`${fieldId}-password`} type={showPassword ? 'text' : 'password'} value={form.password} onChange={update('password')} autoComplete="new-password" maxLength={128} /><ShowPasswordButton shown={showPassword} onToggle={() => setShowPassword(!showPassword)} /></Field>
            <Field id={`${fieldId}-confirm`} label="Confirm new password"><input id={`${fieldId}-confirm`} type={showPassword ? 'text' : 'password'} value={form.confirmPassword} onChange={update('confirmPassword')} autoComplete="new-password" maxLength={128} /></Field>
            {error && <p className="auth-error" role="alert">{error}</p>}
            <button className="primary-button" type="submit" disabled={submitting}>{submitting ? 'Please wait...' : 'Save new password'} <ArrowRight size={17} /></button>
          </form>}
      <p className="auth-switch">{done ? 'Ready?' : 'Need a new link?'} <button type="button" onClick={() => navigate(done ? '/login' : '/forgot-password', { replace: true })}>{done ? 'Go to sign in' : 'Request another reset link'}</button></p>
    </section>
  </main>;
}

export function ProfileView({ user, onUserChanged }) {
  const fieldId = useId();
  const [details, setDetails] = useState({ name: user.name, email: user.email || '' });
  const [detailsMessage, setDetailsMessage] = useState(null);
  const [savingDetails, setSavingDetails] = useState(false);
  const [passwords, setPasswords] = useState({ currentPassword: '', newPassword: '', confirmPassword: '' });
  const [passwordMessage, setPasswordMessage] = useState(null);
  const [savingPassword, setSavingPassword] = useState(false);
  const [showPasswords, setShowPasswords] = useState(false);
  const [leaderboardMessage, setLeaderboardMessage] = useState(null);
  const [savingLeaderboard, setSavingLeaderboard] = useState(false);

  // Joining or leaving the leaderboard saves straight away
  const toggleLeaderboard = async (event) => {
    const optIn = event.target.checked;
    setLeaderboardMessage(null);
    setSavingLeaderboard(true);
    try {
      const { ok, data } = await api('/api/account/leaderboard', { method: 'POST', body: { optIn } });
      if (!ok) {
        setLeaderboardMessage({ error: true, text: data.error || 'Could not update your leaderboard choice.' });
        return;
      }
      onUserChanged(data.user);
      setLeaderboardMessage({ error: false, text: optIn ? 'You are now on the leaderboard.' : 'You have left the leaderboard.' });
    } catch {
      setLeaderboardMessage({ error: true, text: 'Could not reach the server. Check that it is running.' });
    } finally {
      setSavingLeaderboard(false);
    }
  };

  const saveDetails = async (event) => {
    event.preventDefault();
    setDetailsMessage(null);
    const problem = !details.name.trim() || details.name.trim().length > 40 ? 'Enter your name (up to 40 characters).' : emailProblem(details.email);
    if (problem) {
      setDetailsMessage({ error: true, text: problem });
      return;
    }
    setSavingDetails(true);
    try {
      const { ok, data } = await api('/api/account/profile', { method: 'POST', body: details });
      if (!ok) {
        setDetailsMessage({ error: true, text: data.error || 'Could not save your details.' });
        return;
      }
      // Update the name shown in the sidebar and greeting straight away
      onUserChanged(data.user);
      setDetails({ name: data.user.name, email: data.user.email });
      setDetailsMessage({ error: false, text: 'Your details have been saved.' });
    } catch {
      setDetailsMessage({ error: true, text: 'Could not reach the server. Check that it is running.' });
    } finally {
      setSavingDetails(false);
    }
  };

  const savePassword = async (event) => {
    event.preventDefault();
    setPasswordMessage(null);
    const problem = !passwords.currentPassword ? 'Enter your current password.' : passwordProblem(passwords.newPassword) || (passwords.newPassword !== passwords.confirmPassword ? 'The two new passwords do not match.' : '');
    if (problem) {
      setPasswordMessage({ error: true, text: problem });
      return;
    }
    setSavingPassword(true);
    try {
      const { ok, data } = await api('/api/account/password', { method: 'POST', body: passwords });
      if (!ok) {
        setPasswordMessage({ error: true, text: data.error || 'Could not change your password.' });
        return;
      }
      setPasswords({ currentPassword: '', newPassword: '', confirmPassword: '' });
      setPasswordMessage({ error: false, text: 'Your password has been changed. You have been signed out on your other devices.' });
    } catch {
      setPasswordMessage({ error: true, text: 'Could not reach the server. Check that it is running.' });
    } finally {
      setSavingPassword(false);
    }
  };

  const message = (value) => value && <p className={`${value.error ? 'auth-error' : 'admin-success'} admin-form-wide`} role={value.error ? 'alert' : 'status'}>{value.text}</p>;
  const passwordType = showPasswords ? 'text' : 'password';

  return <section className="dashboard-view">
    <div className="view-heading"><div><p className="eyebrow">Your account</p><h2>Edit profile</h2><p>Update your details and change your password.</p></div></div>
    <div className="admin-panel account-panel">
      <div className="subheading"><h3>Your details</h3></div>
      <form className="admin-form" onSubmit={saveDetails} noValidate>
        <Field id={`${fieldId}-name`} label="Name"><input id={`${fieldId}-name`} value={details.name} onChange={(event) => setDetails({ ...details, name: event.target.value })} autoComplete="name" maxLength={40} /></Field>
        <Field id={`${fieldId}-username`} label="Username" hint="Usernames can't be changed."><input id={`${fieldId}-username`} value={user.username} disabled /></Field>
        <Field id={`${fieldId}-email`} label="Email (optional)" hint="Needed if you ever have to reset a forgotten password."><input id={`${fieldId}-email`} type="email" value={details.email} onChange={(event) => setDetails({ ...details, email: event.target.value })} autoComplete="email" maxLength={254} /></Field>
        {message(detailsMessage)}
        <div className="admin-actions admin-form-wide"><button type="submit" className="primary-button compact-button" disabled={savingDetails}>{savingDetails ? 'Saving...' : 'Save details'}</button></div>
      </form>
    </div>
    <div className="admin-panel account-panel">
      <div className="subheading"><h3>Change password</h3><span>Signs you out on your other devices</span></div>
      <form className="admin-form" onSubmit={savePassword} noValidate>
        <Field id={`${fieldId}-current`} label="Current password"><input id={`${fieldId}-current`} type={passwordType} value={passwords.currentPassword} onChange={(event) => setPasswords({ ...passwords, currentPassword: event.target.value })} autoComplete="current-password" maxLength={128} /><ShowPasswordButton shown={showPasswords} onToggle={() => setShowPasswords(!showPasswords)} /></Field>
        <div />
        <Field id={`${fieldId}-new`} label="New password" hint="At least 8 characters, with a letter and a number."><input id={`${fieldId}-new`} type={passwordType} value={passwords.newPassword} onChange={(event) => setPasswords({ ...passwords, newPassword: event.target.value })} autoComplete="new-password" maxLength={128} /></Field>
        <Field id={`${fieldId}-confirm`} label="Confirm new password"><input id={`${fieldId}-confirm`} type={passwordType} value={passwords.confirmPassword} onChange={(event) => setPasswords({ ...passwords, confirmPassword: event.target.value })} autoComplete="new-password" maxLength={128} /></Field>
        {message(passwordMessage)}
        <div className="admin-actions admin-form-wide"><button type="submit" className="primary-button compact-button" disabled={savingPassword}>{savingPassword ? 'Saving...' : 'Change password'}</button></div>
      </form>
    </div>
    <div className="admin-panel account-panel">
      <div className="subheading"><h3>Leaderboard</h3><span>Off unless you turn it on</span></div>
      <label className="toggle-row"><input type="checkbox" checked={Boolean(user.leaderboardOptIn)} onChange={toggleLeaderboard} disabled={savingLeaderboard} /><span><strong>Show me on the leaderboard</strong><small>Other learners will see your name and your best score for each sign. Nothing else is shared, and you can leave at any time.</small></span></label>
      {message(leaderboardMessage)}
    </div>
  </section>;
}
