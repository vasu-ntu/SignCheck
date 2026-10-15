import { useEffect, useId, useRef, useState } from 'react';
import { Check, Hand, Pencil, Plus, RotateCcw, Trash2, Upload, X } from 'lucide-react';
import { api } from './api.js';
import { LandmarkCanvas, createLandmarkers, hasHand, normalizeLiveFrame } from './landmarks.jsx';

const LEVELS = ['Beginner', 'Intermediate', 'Advanced'];
const COLORS = ['coral', 'yellow', 'blue', 'pink'];
const VIDEO_TYPES = ['video/mp4', 'video/webm', 'video/quicktime'];
const MAX_VIDEO_SECONDS = 10;
const MAX_VIDEO_MB = 50;
const MIN_HAND_FRAMES = 10;
// How many frames per second to read from an uploaded video
const EXTRACT_FPS = 30;

// Short weekday name for a "YYYY-MM-DD" date, for example "Mon"
const dayLabel = (day) => new Date(`${day}T00:00:00`).toLocaleDateString('en-US', { weekday: 'short' });

// Where a sign's reference comes from, in plain words
function referenceStatus(sign) {
  if (sign.uploadedReference) return `Uploaded reference · ${sign.uploadedReference.frameCount} frames${sign.uploadedReference.hasVideo ? ' · with video' : ''}`;
  if (sign.datasetRecordings) return `Dataset reference · ${sign.datasetRecordings} recordings`;
  return 'No reference yet';
}

// Waits for a video element event, such as "seeked" after jumping to a new time
function waitFor(element, eventName) {
  return new Promise((resolve, reject) => {
    element.addEventListener(eventName, resolve, { once: true });
    element.addEventListener('error', () => reject(new Error('The video could not be read')), { once: true });
  });
}

// The quality checks an uploaded reference must pass before it can be saved
function referenceChecks(frames, duration) {
  const handFrames = frames.filter(hasHand).length;
  const shoulderShare = frames.length ? frames.filter((frame) => frame.poseMask[11] && frame.poseMask[12]).length / frames.length : 0;
  return [
    { label: `Video is ${MAX_VIDEO_SECONDS} seconds or shorter`, ok: Number.isFinite(duration) && duration <= MAX_VIDEO_SECONDS, detail: Number.isFinite(duration) ? `${duration.toFixed(1)} s` : 'length unknown' },
    { label: `A hand is visible in at least ${MIN_HAND_FRAMES} frames`, ok: handFrames >= MIN_HAND_FRAMES, detail: `${handFrames} frames` },
    // Both shoulders are needed, because every point is measured from them
    { label: 'Both shoulders are visible in most frames (80% or more)', ok: shoulderShare >= 0.8, detail: `${Math.round(shoulderShare * 100)}% of frames` },
  ];
}

export function AdminView({ onSignsChanged }) {
  const [analytics, setAnalytics] = useState(null);
  const [signs, setSigns] = useState([]);
  // Which sign is open in the editor: null (none), 'new', or a sign id
  const [editing, setEditing] = useState(null);
  const [error, setError] = useState('');

  const load = async () => {
    const [usage, list] = await Promise.all([api('/api/admin/analytics'), api('/api/admin/signs')]);
    if (!usage.ok || !list.ok) {
      setError(usage.data.error || list.data.error || 'Could not load the admin data.');
      return;
    }
    setAnalytics(usage.data);
    setSigns(list.data.signs);
    setError('');
  };
  useEffect(() => { load().catch(() => setError('Could not reach the server. Check that it is running.')); }, []);

  // After any change, reload the admin data and the sign list learners see
  const changed = async () => {
    await load().catch(() => {});
    onSignsChanged();
  };

  const setRemoved = async (sign, removed) => {
    if (removed && !window.confirm(`Remove "${sign.name}"? Learners will no longer see it, but their past attempts are kept and you can restore it later.`)) return;
    const { ok, data } = await api(`/api/admin/signs/${sign.id}/${removed ? 'remove' : 'restore'}`, { method: 'POST', body: {} }).catch(() => ({ ok: false, data: {} }));
    if (!ok) setError(data.error || 'Could not update the sign.');
    await changed();
  };

  const signName = (signId) => signs.find((sign) => sign.id === signId)?.name || signId;
  const maxPerDay = Math.max(1, ...(analytics?.attemptsPerDay || []).map((day) => day.total));
  const perSign = [...(analytics?.perSign || [])].sort((first, second) => second.attempts - first.attempts);

  return <section className="dashboard-view">
    <div className="view-heading"><div><p className="eyebrow">Manage SignCheck</p><h2>Admin</h2><p>Manage the sign library and reference recordings, and see how SignCheck is being used.</p></div></div>
    {error && <p className="auth-error admin-block" role="alert">{error}</p>}

    {analytics && <div className="admin-section">
      <div className="subheading"><h3>Usage</h3><span>Totals across all learners, no individual data</span></div>
      <div className="stat-grid"><div className="stat-card"><span>Learners</span><strong>{analytics.learners}</strong><small>accounts</small></div><div className="stat-card"><span>Attempts</span><strong>{analytics.attempts}</strong><small>saved by learners</small></div><div className="stat-card"><span>Average score</span><strong>{analytics.averageScore}%</strong><small>across all attempts</small></div></div>
      <div className="admin-panel">
        <div className="subheading"><h3>Attempts in the last 7 days</h3></div>
        <div className="day-bars">{analytics.attemptsPerDay.map((day) => <div className="day-bar" key={day.day}><b>{day.total}</b><span className="day-bar-track"><span style={{ height: `${(day.total / maxPerDay) * 100}%` }} /></span><small>{dayLabel(day.day)}</small></div>)}</div>
      </div>
      <div className="subheading"><h3>Practice by sign</h3><span>Average score per sign</span></div>
      {perSign.length ? perSign.map((row) => <div className="progress-card" key={row.signId}><span className="sign-glyph blue"><Hand size={20} /></span><div><strong>{signName(row.signId)}</strong><small>{row.attempts} attempts · {row.learners} learners</small></div><div className="wide-progress"><span style={{ width: `${row.averageScore}%` }} /></div><b>{row.averageScore}%</b></div>) : <div className="empty-state"><Hand size={25} /><strong>No attempts yet</strong><p>Practice results will appear here.</p></div>}
    </div>}

    <div className="admin-section">
      <div className="subheading"><h3>Signs</h3><button className="primary-button compact-button" onClick={() => setEditing('new')}><Plus size={16} /> Add sign</button></div>
      {/* Opening the editor again for a different sign starts it fresh */}
      {editing && <SignEditor key={editing} sign={editing === 'new' ? null : signs.find((sign) => sign.id === editing)} onSaved={async (sign) => { await changed(); setEditing(sign.id); }} onClose={() => setEditing(null)} onChanged={changed} />}
      {signs.map((sign) => <div className={`admin-sign-row ${sign.deleted ? 'removed' : ''}`} key={sign.id}>
        <span className={`sign-glyph ${sign.color}`}><Hand size={20} /></span>
        <div className="admin-sign-copy"><strong>{sign.name}{sign.deleted && <em className="status-pill">Removed</em>}</strong><small>{sign.level} · {sign.category} · {sign.language}</small></div>
        <small className="admin-reference-status">{referenceStatus(sign)}</small>
        <div className="admin-row-actions"><button className="small-button" onClick={() => setEditing(sign.id)}><Pencil size={14} /> Edit</button>{sign.deleted ? <button className="small-button" onClick={() => setRemoved(sign, false)}><RotateCcw size={14} /> Restore</button> : <button className="small-button danger" onClick={() => setRemoved(sign, true)}><Trash2 size={14} /> Remove</button>}</div>
      </div>)}
    </div>
  </section>;
}

function SignEditor({ sign, onSaved, onClose, onChanged }) {
  const fieldId = useId();
  const [form, setForm] = useState({ name: sign?.name || '', category: sign?.category || 'Everyday', level: sign?.level || 'Beginner', language: sign?.language || 'ASL', color: sign?.color || 'coral', datasetLabel: sign?.datasetLabel || '' });
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const [saving, setSaving] = useState(false);
  const update = (field) => (event) => setForm({ ...form, [field]: event.target.value });

  const save = async (event) => {
    event.preventDefault();
    setError('');
    setSaved(false);
    setSaving(true);
    try {
      const { ok, data } = await api(sign ? `/api/admin/signs/${sign.id}` : '/api/admin/signs', { method: 'POST', body: form });
      if (!ok) {
        setError(data.error || 'Could not save the sign.');
        return;
      }
      setSaved(true);
      await onSaved(data.sign);
    } catch {
      setError('Could not reach the server. Check that it is running.');
    } finally {
      setSaving(false);
    }
  };

  // A small helper so every field is laid out the same way
  const field = (name, label, input, hint) => <div className="auth-field"><label htmlFor={`${fieldId}-${name}`}>{label}</label><div className="auth-input">{input}</div>{hint && <small className="field-hint">{hint}</small>}</div>;

  return <div className="admin-panel">
    <div className="panel-header"><div><p className="eyebrow">{sign ? 'Edit sign' : 'New sign'}</p><h2>{sign ? sign.name : 'Add a sign'}</h2></div><button className="icon-button" aria-label="Close editor" onClick={onClose}><X size={18} /></button></div>
    <form className="admin-form" onSubmit={save} noValidate>
      {field('name', 'Name', <input id={`${fieldId}-name`} value={form.name} onChange={update('name')} maxLength={40} />, sign ? null : 'The page address is made from the name and cannot change later.')}
      {field('category', 'Category', <input id={`${fieldId}-category`} value={form.category} onChange={update('category')} maxLength={30} />)}
      {field('level', 'Level', <select id={`${fieldId}-level`} value={form.level} onChange={update('level')}>{LEVELS.map((level) => <option key={level}>{level}</option>)}</select>)}
      {field('language', 'Language', <input id={`${fieldId}-language`} value={form.language} onChange={update('language')} maxLength={20} />)}
      {field('color', 'Colour', <select id={`${fieldId}-color`} value={form.color} onChange={update('color')}>{COLORS.map((color) => <option key={color}>{color}</option>)}</select>)}
      {field('datasetLabel', 'Dataset label', <input id={`${fieldId}-datasetLabel`} value={form.datasetLabel} onChange={update('datasetLabel')} maxLength={40} placeholder="Leave blank to use the name" />, 'The sign\'s name in the dataset file, if it has dataset recordings.')}
      {error && <p className="auth-error admin-form-wide" role="alert">{error}</p>}
      {saved && <p className="admin-success admin-form-wide">Sign saved.</p>}
      <div className="admin-actions admin-form-wide"><button type="button" className="secondary-button compact-button" onClick={onClose}>Close</button><button type="submit" className="primary-button compact-button" disabled={saving}>{saving ? 'Saving...' : 'Save sign'}</button></div>
    </form>
    {sign && !sign.deleted && <ReferenceManager sign={sign} onChanged={onChanged} />}
    {sign?.deleted && <p className="field-hint">Restore this sign to manage its reference recording.</p>}
  </div>;
}

function ReferenceManager({ sign, onChanged }) {
  // undefined while loading, null if the sign has no reference yet
  const [current, setCurrent] = useState(undefined);
  const [playing, setPlaying] = useState(true);
  const [uploading, setUploading] = useState(false);
  const [message, setMessage] = useState('');
  // Bumped after a change, to load the reference again
  const [version, setVersion] = useState(0);
  const uploaded = sign.uploadedReference;

  useEffect(() => {
    let active = true;
    api(`/api/reference/${sign.id}`).then(({ ok, data }) => { if (active) setCurrent(ok ? data : null); }).catch(() => { if (active) setCurrent(null); });
    return () => { active = false; };
  }, [sign.id, version]);

  const removeUpload = async () => {
    if (!window.confirm(`Remove the uploaded reference for "${sign.name}"? It will go back to the dataset recordings${sign.datasetRecordings ? '' : ', and it has none, so learners won\'t be able to practise it until you upload a new one'}.`)) return;
    const { ok, data } = await api(`/api/admin/signs/${sign.id}/reference/remove`, { method: 'POST', body: {} }).catch(() => ({ ok: false, data: {} }));
    setMessage(ok ? 'Uploaded reference removed.' : data.error || 'Could not remove the reference.');
    setVersion((value) => value + 1);
    await onChanged();
  };

  const finishUpload = async (warning) => {
    setUploading(false);
    setMessage(warning || 'Reference saved. Learners now watch and are scored against this recording.');
    setVersion((value) => value + 1);
    await onChanged();
  };

  return <div className="admin-reference">
    <div className="subheading"><h3>Reference recording</h3><span>{referenceStatus(sign)}</span></div>
    <div className="reference-preview">
      <div className="preview-stage">{current?.sequence ? <LandmarkCanvas frames={current.sequence.frames} playing={playing} className="preview-canvas" label={`${sign.name} reference preview`} /> : <p>{current === undefined ? 'Loading...' : 'No reference yet. Upload a video below.'}</p>}{current?.sequence && <span className="reference-label">{current.source === 'admin-upload' ? 'Uploaded reference' : 'Dataset reference'}</span>}</div>
      {/* The uploaded video, for the admin only. Learners still see the animation. */}
      {uploaded?.hasVideo ? <video className="preview-video" src={`/api/admin/signs/${sign.id}/reference/video?v=${encodeURIComponent(uploaded.uploadedAt)}`} controls muted playsInline /> : <div className="preview-stage"><p>{uploaded ? 'This reference has no video.' : 'Dataset references have no video.'}</p></div>}
    </div>
    <div className="admin-actions">
      {current?.sequence && <button className="secondary-button compact-button" onClick={() => setPlaying(!playing)}>{playing ? 'Pause' : 'Play'} preview</button>}
      {uploaded && <button className="secondary-button compact-button danger" onClick={removeUpload}><Trash2 size={15} /> Remove uploaded reference</button>}
      <button className="primary-button compact-button" onClick={() => setUploading(true)} disabled={uploading}><Upload size={15} /> {uploaded ? 'Replace with a new video' : 'Upload a reference video'}</button>
    </div>
    {message && <p className="admin-success">{message}</p>}
    {uploading && <ReferenceUploader sign={sign} onCancel={() => setUploading(false)} onSaved={finishUpload} />}
  </div>;
}

function ReferenceUploader({ sign, onCancel, onSaved }) {
  const [file, setFile] = useState(null);
  const [videoUrl, setVideoUrl] = useState('');
  const [duration, setDuration] = useState(null);
  // choose → ready → extracting → checked → saving
  const [status, setStatus] = useState('choose');
  const [progress, setProgress] = useState(0);
  const [frames, setFrames] = useState(null);
  const [error, setError] = useState('');
  // Stops the landmark reading early if the uploader is closed part-way through
  const closedRef = useRef(false);
  useEffect(() => () => { closedRef.current = true; }, []);
  // Free the browser's copy of the previous video when a new one is picked or the uploader closes
  useEffect(() => () => { if (videoUrl) URL.revokeObjectURL(videoUrl); }, [videoUrl]);

  const busy = status === 'extracting' || status === 'saving';
  const checks = frames ? referenceChecks(frames, duration) : null;
  const allPassed = Boolean(checks?.every((check) => check.ok));
  const handShare = frames?.length ? frames.filter(hasHand).length / frames.length : 0;

  const choose = (event) => {
    const picked = event.target.files?.[0];
    setError('');
    setFrames(null);
    setProgress(0);
    if (!picked) return;
    if (!VIDEO_TYPES.includes(picked.type)) { setError('Choose an MP4, WebM or MOV video.'); return; }
    if (picked.size > MAX_VIDEO_MB * 1024 * 1024) { setError(`The video must be ${MAX_VIDEO_MB} MB or smaller.`); return; }
    setFile(picked);
    setVideoUrl(URL.createObjectURL(picked));
    setDuration(null);
    setStatus('ready');
  };

  // Steps through the video 30 times a second and runs the same hand and body tracking used for practice,
  // so the reference is in exactly the same format as a learner's attempt. Nothing is sent to the server yet.
  const extract = async () => {
    setError('');
    setStatus('extracting');
    setProgress(0);
    let landmarkers;
    try {
      const video = document.createElement('video');
      video.muted = true;
      video.playsInline = true;
      video.preload = 'auto';
      video.src = videoUrl;
      await waitFor(video, 'loadeddata');
      setDuration(video.duration);
      // Too long (or length unknown): show the failed check without reading every frame
      if (!Number.isFinite(video.duration) || video.duration > MAX_VIDEO_SECONDS) {
        setFrames([]);
        setStatus('checked');
        return;
      }
      landmarkers = await createLandmarkers();
      const collected = [];
      const step = 1 / EXTRACT_FPS;
      for (let time = step / 2; time < video.duration; time += step) {
        if (closedRef.current) return;
        video.currentTime = time;
        await waitFor(video, 'seeked');
        const timestamp = Math.round(time * 1000);
        const frame = normalizeLiveFrame(landmarkers.handLandmarker.detectForVideo(video, timestamp), landmarkers.poseLandmarker.detectForVideo(video, timestamp), collected.length);
        // Keep frames where anything was found, the same rule as a live attempt
        if ([...frame.left_handMask, ...frame.right_handMask, ...frame.poseMask].some(Boolean)) collected.push(frame);
        setProgress(Math.min(100, Math.round((time / video.duration) * 100)));
      }
      setFrames(collected);
      setStatus('checked');
    } catch (problem) {
      console.error(problem);
      setError('Could not read landmarks from this video. Check your internet connection (the tracking models download the first time) or try another video.');
      setStatus('ready');
    } finally {
      landmarkers?.handLandmarker.close();
      landmarkers?.poseLandmarker.close();
    }
  };

  // Saves the landmarks first (that's what learners use), then uploads the video for the admin's preview
  const save = async () => {
    setError('');
    setStatus('saving');
    try {
      const saved = await api(`/api/admin/signs/${sign.id}/reference`, { method: 'POST', body: { frames } });
      if (!saved.ok) {
        setError(saved.data.error || 'Could not save the reference.');
        setStatus('checked');
        return;
      }
      const upload = await fetch(`/api/admin/signs/${sign.id}/reference/video`, { method: 'PUT', credentials: 'same-origin', headers: { 'Content-Type': file.type }, body: file });
      if (!upload.ok) {
        const data = await upload.json().catch(() => ({}));
        await onSaved(`The reference was saved, but the video could not be uploaded (${data.error || 'unknown error'}). Learners can still use the reference.`);
        return;
      }
      await onSaved(null);
    } catch {
      setError('Could not reach the server. Check that it is running.');
      setStatus('checked');
    }
  };

  return <div className="admin-panel admin-uploader">
    <div className="panel-header"><div><p className="eyebrow">{sign.uploadedReference ? 'Replace reference' : 'New reference'}</p><h3>Upload a reference video for {sign.name}</h3></div><button className="icon-button" aria-label="Cancel upload" onClick={onCancel} disabled={status === 'saving'}><X size={16} /></button></div>
    <p className="field-hint">Record one person signing {sign.name} once, facing the camera, framed from head to waist, in good light. Up to {MAX_VIDEO_SECONDS} seconds; MP4, WebM or MOV; {MAX_VIDEO_MB} MB maximum.</p>
    <input className="file-input" type="file" accept="video/mp4,video/webm,video/quicktime" onChange={choose} disabled={busy} />
    {videoUrl && <div className="reference-preview">
      <video className="preview-video" src={videoUrl} controls muted playsInline />
      <div className="preview-stage">{frames?.length ? <LandmarkCanvas frames={frames} playing className="preview-canvas" label="Landmarks read from the video" /> : <p>{status === 'extracting' ? `Reading landmarks... ${progress}%` : 'The landmark preview appears here after checking.'}</p>}</div>
    </div>}
    {status === 'extracting' && <div className="upload-progress"><span style={{ width: `${progress}%` }} /></div>}
    {checks && <ul className="check-list">{checks.map((check) => <li key={check.label} className={check.ok ? 'ok' : 'fail'}>{check.ok ? <Check size={14} /> : <X size={14} />}<span>{check.label}</span><small>{check.detail}</small></li>)}</ul>}
    {checks && allPassed && handShare < 0.5 && <p className="field-hint">Tip: a hand was only found in {Math.round(handShare * 100)}% of frames. A clearer video may give learners a better reference.</p>}
    {error && <p className="auth-error" role="alert">{error}</p>}
    <div className="admin-actions">
      {status === 'ready' && <button className="primary-button compact-button" onClick={extract}>Check video and read landmarks</button>}
      {(status === 'checked' || status === 'saving') && <button className="primary-button compact-button" onClick={save} disabled={!allPassed || status === 'saving'}>{status === 'saving' ? 'Saving...' : 'Save as reference'}</button>}
    </div>
  </div>;
}
