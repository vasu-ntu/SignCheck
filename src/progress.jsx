import { useEffect, useState } from 'react';
import { ArrowRight, Award, Check, Hand, Medal, Star, Trash2, Trophy } from 'lucide-react';

// A sign counts as "mastered" once its best score reaches this
export const MASTERED_SCORE = 80;
// Attempts scored by an earlier version of the scoring are labelled, because their scores aren't directly comparable
const CURRENT_SCORING = 'landmark-trajectory-v6-dtw';
const HISTORY_PAGE = 10;

// Not started (no attempts yet), Mastered (best score 80% or more) or Practising (anything in between)
export function practiceStatus(stat) {
  if (!stat?.count) return 'Not started';
  return stat.best >= MASTERED_SCORE ? 'Mastered' : 'Practising';
}

const formatDay = (iso) => new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
const formatDateTime = (iso) => new Date(iso).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

export function ProgressView({ signs, stats, attempts, onPractice, onDeleteAttempt, request, onEditProfile }) {
  const average = attempts.length ? Math.round(attempts.reduce((total, attempt) => total + attempt.score, 0) / attempts.length) : 0;
  const best = attempts.length ? Math.max(...attempts.map((attempt) => attempt.score)) : 0;
  // Goals keyed by sign id, for example { hello: 70 }
  const [goals, setGoals] = useState({});
  const [leaderboard, setLeaderboard] = useState(null);

  useEffect(() => {
    request('/api/goals').then(({ ok, data }) => { if (ok) setGoals(Object.fromEntries(data.goals.map((goal) => [goal.signId, goal.targetScore]))); }).catch(() => {});
  }, []);
  // Reload the leaderboard whenever this learner's attempts change, since their best scores may have changed
  useEffect(() => {
    request('/api/leaderboard').then(({ ok, data }) => { if (ok) setLeaderboard(data); }).catch(() => {});
  }, [attempts.length]);

  return <section className="dashboard-view"><div className="view-heading"><div><p className="eyebrow">Your learning journey</p><h2>My progress</h2><p>See how your practice is building over time.</p></div><button className="primary-button compact-button" onClick={onPractice}>Practice a sign <ArrowRight size={17} /></button></div><div className="stat-grid"><div className="stat-card"><span>Attempts</span><strong>{attempts.length}</strong><small>saved sessions</small></div><div className="stat-card"><span>Average score</span><strong>{average}%</strong><small>across your attempts</small></div><div className="stat-card"><span>Personal best</span><strong>{best}%</strong><small>highest accuracy</small></div></div>
    <Badges signs={signs} stats={stats} attempts={attempts} />
    <div className="progress-section"><div className="subheading"><h3>Sign confidence</h3><span>{signs.length} signs</span></div>{signs.map((sign) => <div className="progress-card" key={sign.id}><span className={`sign-glyph ${sign.color}`}><Hand size={20} /></span><div><strong>{sign.name}</strong><small>{sign.category}</small></div><div className="wide-progress"><span style={{ width: `${stats[sign.id].best}%` }} />{goals[sign.id] && <i className="goal-marker" style={{ left: `${goals[sign.id]}%` }} title={`Goal ${goals[sign.id]}%`} />}</div><b className="progress-scores">Best {stats[sign.id].best}% · Avg {stats[sign.id].average}%</b></div>)}</div>
    <GoalsPanel signs={signs} stats={stats} goals={goals} onGoalsChanged={setGoals} request={request} />
    <ScoreTrend signs={signs} attempts={attempts} goals={goals} />
    <HistoryList signs={signs} attempts={attempts} onDelete={onDeleteAttempt} />
    <LeaderboardPanel signs={signs} data={leaderboard} onEditProfile={onEditProfile} />
  </section>;
}

// Badges are worked out from the learner's saved attempts only
function Badges({ signs, stats, attempts }) {
  const mastered = signs.filter((sign) => stats[sign.id]?.best >= MASTERED_SCORE).length;
  const topScore = attempts.length ? Math.max(...attempts.map((attempt) => attempt.score)) : 0;
  const badges = [
    { name: 'First attempt', detail: 'Complete your first practice attempt.', earned: attempts.length >= 1, progress: '0 of 1 attempts', Icon: Star },
    { name: '10 attempts', detail: 'Complete 10 practice attempts.', earned: attempts.length >= 10, progress: `${Math.min(attempts.length, 10)} of 10 attempts`, Icon: Medal },
    { name: `First ${MASTERED_SCORE}%`, detail: `Score ${MASTERED_SCORE}% or more on any sign.`, earned: topScore >= MASTERED_SCORE, progress: `Best so far ${topScore}%`, Icon: Award },
    { name: 'All signs mastered', detail: `Reach ${MASTERED_SCORE}% on every sign.`, earned: signs.length > 0 && mastered === signs.length, progress: `${mastered} of ${signs.length} signs`, Icon: Trophy },
  ];
  return <div className="progress-section"><div className="subheading"><h3>Badges</h3><span>{badges.filter((badge) => badge.earned).length} of {badges.length} earned</span></div><div className="badge-grid">{badges.map(({ name, detail, earned, progress, Icon }) => <div className={`badge-card ${earned ? 'earned' : 'locked'}`} key={name}><span className="badge-icon"><Icon size={20} /></span><div><strong>{name}</strong><small>{earned ? 'Earned' : progress}</small><p>{detail}</p></div></div>)}</div></div>;
}

function GoalsPanel({ signs, stats, goals, onGoalsChanged, request }) {
  // What's typed in each box before saving, keyed by sign id
  const [drafts, setDrafts] = useState({});
  const [message, setMessage] = useState(null);

  const save = async (signId, value) => {
    setMessage(null);
    const targetScore = value === '' ? null : Number(value);
    if (targetScore !== null && !(Number.isInteger(targetScore) && targetScore >= 1 && targetScore <= 100)) {
      setMessage({ error: true, text: 'Choose a whole number from 1 to 100.' });
      return;
    }
    const { ok, data } = await request('/api/goals', { method: 'POST', body: { signId, targetScore } }).catch(() => ({ ok: false, data: {} }));
    if (!ok) {
      setMessage({ error: true, text: data.error || 'Could not save the goal.' });
      return;
    }
    onGoalsChanged(Object.fromEntries(data.goals.map((goal) => [goal.signId, goal.targetScore])));
    setDrafts((current) => {
      const next = { ...current };
      delete next[signId];
      return next;
    });
    setMessage({ error: false, text: targetScore === null ? 'Goal removed.' : 'Goal saved.' });
  };

  return <div className="progress-section"><div className="subheading"><h3>Goals</h3><span>A target score for each sign</span></div>
    {signs.map((sign) => {
      const goal = goals[sign.id];
      const stat = stats[sign.id];
      const draft = drafts[sign.id] ?? (goal ? String(goal) : '');
      const reached = Boolean(goal) && stat.best >= goal;
      return <div className="goal-row" key={sign.id}>
        <span className={`sign-glyph ${sign.color}`}><Hand size={18} /></span>
        <div className="goal-copy"><strong>{sign.name}</strong><small>{goal ? (reached ? `Goal reached · best ${stat.best}%` : `Best ${stat.best}% · ${goal - stat.best}% to go`) : 'No goal set'}</small></div>
        {reached && <span className="goal-reached" aria-label="Goal reached"><Check size={14} /></span>}
        <span className="goal-input"><input type="number" min="1" max="100" inputMode="numeric" value={draft} placeholder="–" aria-label={`Target score for ${sign.name}`} onChange={(event) => setDrafts({ ...drafts, [sign.id]: event.target.value })} />%</span>
        <button className="small-button" onClick={() => save(sign.id, draft.trim())}>Save</button>
        {goal && <button className="small-button" onClick={() => save(sign.id, '')}>Clear</button>}
      </div>;
    })}
    {message && <p className={message.error ? 'auth-error' : 'admin-success'} role={message.error ? 'alert' : 'status'}>{message.text}</p>}
  </div>;
}

// A line chart of one sign's scores, oldest to newest, with the goal (if set) as a reference line
function ScoreTrend({ signs, attempts, goals }) {
  const practised = signs.filter((sign) => attempts.some((attempt) => attempt.signId === sign.id));
  const [chosen, setChosen] = useState(null);
  const [hovered, setHovered] = useState(null);
  const sign = practised.find((item) => item.id === chosen) || practised[0];
  if (!sign) return <div className="progress-section"><div className="subheading"><h3>Score trend</h3></div><div className="empty-state"><Hand size={25} /><strong>No attempts yet</strong><p>Practise a sign to see how your scores change over time.</p></div></div>;

  const points = attempts.filter((attempt) => attempt.signId === sign.id).sort((first, second) => first.createdAt.localeCompare(second.createdAt));
  const goal = goals[sign.id];
  const olderShown = points.some((point) => point.modelVersion !== CURRENT_SCORING);
  // Chart layout in SVG units; the chart scales to the width of the page
  const width = 640;
  const height = 220;
  const plot = { left: 38, right: 54, top: 16, bottom: 30 };
  const plotWidth = width - plot.left - plot.right;
  const plotHeight = height - plot.top - plot.bottom;
  const x = (index) => plot.left + (points.length === 1 ? plotWidth / 2 : (index * plotWidth) / (points.length - 1));
  const y = (score) => plot.top + ((100 - score) / 100) * plotHeight;
  const line = points.map((point, index) => `${index ? 'L' : 'M'}${x(index).toFixed(1)} ${y(point.score).toFixed(1)}`).join(' ');
  const last = points.at(-1);
  const hoveredPoint = hovered !== null ? points[hovered] : null;

  return <div className="progress-section"><div className="subheading"><h3>Score trend · {sign.name}</h3><span>{points.length} {points.length === 1 ? 'attempt' : 'attempts'}</span></div>
    <div className="trend-tabs" role="tablist" aria-label="Choose a sign">{practised.map((item) => <button key={item.id} role="tab" aria-selected={item.id === sign.id} className={`trend-tab ${item.id === sign.id ? 'active' : ''}`} onClick={() => { setChosen(item.id); setHovered(null); }}>{item.name}</button>)}</div>
    <div className="trend-chart">
      <svg viewBox={`0 0 ${width} ${height}`} role="img" aria-label={`${sign.name} scores over time, from ${points[0].score}% to ${last.score}%`}>
        {/* Faint gridlines at 0, 50 and 100 */}
        {[0, 50, 100].map((score) => <g key={score}><line x1={plot.left} x2={width - plot.right} y1={y(score)} y2={y(score)} className="trend-grid" /><text x={plot.left - 8} y={y(score) + 4} textAnchor="end" className="trend-axis">{score}</text></g>)}
        {goal && <g><line x1={plot.left} x2={width - plot.right} y1={y(goal)} y2={y(goal)} className="trend-goal" /><text x={width - plot.right + 6} y={y(goal) + 4} className="trend-goal-label">Goal {goal}</text></g>}
        {points.length > 1 && <path d={line} className="trend-line" />}
        {points.map((point, index) => <circle key={point.id} cx={x(index)} cy={y(point.score)} r="4" className={point.modelVersion === CURRENT_SCORING ? 'trend-point' : 'trend-point older'} />)}
        {/* Only the latest score gets a label; the tooltip shows the rest */}
        <text x={x(points.length - 1) + 9} y={y(last.score) - 8} className="trend-value">{last.score}%</text>
        <text x={plot.left} y={height - 8} className="trend-axis">{formatDay(points[0].createdAt)}</text>
        {points.length > 1 && <text x={width - plot.right} y={height - 8} textAnchor="end" className="trend-axis">{formatDay(last.createdAt)}</text>}
        {/* Larger invisible circles make each point easy to hover or tab to */}
        {points.map((point, index) => <circle key={`hit-${point.id}`} cx={x(index)} cy={y(point.score)} r="13" className="trend-hit" tabIndex={0} aria-label={`${formatDateTime(point.createdAt)}: ${point.score}%`} onMouseEnter={() => setHovered(index)} onMouseLeave={() => setHovered(null)} onFocus={() => setHovered(index)} onBlur={() => setHovered(null)} />)}
      </svg>
      {hoveredPoint && <div className="trend-tooltip" style={{ left: `${(x(hovered) / width) * 100}%`, top: `${(y(hoveredPoint.score) / height) * 100}%` }}><strong>{hoveredPoint.score}%</strong><span>{formatDateTime(hoveredPoint.createdAt)}</span>{hoveredPoint.modelVersion !== CURRENT_SCORING && <span>Older scoring version</span>}</div>}
    </div>
    <p className="field-hint">{points.length === 1 ? 'Do another attempt on this sign to see a trend line. ' : ''}{olderShown ? 'Hollow points were scored with the older scoring version, so they are not directly comparable. ' : ''}Every attempt is also listed in your practice history below.</p>
  </div>;
}

function HistoryList({ signs, attempts, onDelete }) {
  const [shown, setShown] = useState(HISTORY_PAGE);
  const [busyId, setBusyId] = useState(null);
  const [error, setError] = useState('');
  const newestFirst = [...attempts].sort((first, second) => second.createdAt.localeCompare(first.createdAt));
  const signName = (signId) => signs.find((sign) => sign.id === signId)?.name || `${signId} (removed sign)`;

  const remove = async (attempt) => {
    if (!window.confirm(`Delete your ${signName(attempt.signId)} attempt from ${formatDateTime(attempt.createdAt)}? This can't be undone.`)) return;
    setBusyId(attempt.id);
    setError('');
    const ok = await onDelete(attempt.id);
    setBusyId(null);
    if (!ok) setError('Could not delete the attempt. Please try again.');
  };

  return <div className="progress-section"><div className="subheading"><h3>Practice history</h3><span>{attempts.length} {attempts.length === 1 ? 'attempt' : 'attempts'}, newest first</span></div>
    {!attempts.length ? <div className="empty-state"><Hand size={25} /><strong>No attempts yet</strong><p>Your saved attempts will be listed here.</p></div>
      : <ul className="history-list">{newestFirst.slice(0, shown).map((attempt) => <li className="history-row" key={attempt.id}>
        <div className="history-main"><strong>{signName(attempt.signId)}</strong><small>{formatDateTime(attempt.createdAt)}{attempt.modelVersion !== CURRENT_SCORING ? ' · older scoring' : ''}</small></div>
        <b className="history-score">{attempt.score}%</b>
        <button className="small-button danger" onClick={() => remove(attempt)} disabled={busyId === attempt.id} aria-label={`Delete ${signName(attempt.signId)} attempt from ${formatDateTime(attempt.createdAt)}`}><Trash2 size={14} /> Delete</button>
        {(attempt.feedback?.handShape || attempt.feedback?.movement) && <p className="history-feedback">{[attempt.feedback.handShape, attempt.feedback.movement].filter(Boolean).join(' ')}</p>}
      </li>)}</ul>}
    {shown < attempts.length && <button className="library-link" onClick={() => setShown(shown + HISTORY_PAGE)}>Show more <ArrowRight size={16} /></button>}
    {error && <p className="auth-error" role="alert">{error}</p>}
  </div>;
}

// Only learners who opted in appear, with just their name and best scores
function LeaderboardPanel({ signs, data, onEditProfile }) {
  return <div className="progress-section"><div className="subheading"><h3>Leaderboard</h3><span>Learners who chose to join</span></div>
    {data && !data.optedIn && <p className="field-hint">You're not on the leaderboard. <button className="inline-link" onClick={onEditProfile}>Join it in Edit profile</button> to show your name and best scores here.</p>}
    {!data ? <p className="field-hint">Loading...</p>
      : !data.entries.length ? <div className="empty-state"><Trophy size={25} /><strong>Nobody has joined yet</strong><p>Learners can choose to appear here in Edit profile.</p></div>
        : <div className="table-scroll"><table className="leaderboard-table"><thead><tr><th>#</th><th>Name</th><th>Overall</th>{signs.map((sign) => <th key={sign.id}>{sign.name}</th>)}</tr></thead><tbody>{data.entries.map((entry, index) => <tr key={`${index}-${entry.name}`} className={entry.isYou ? 'you' : ''}><td>{index + 1}</td><td>{entry.name}{entry.isYou && <em className="you-tag">You</em>}</td><td><b>{entry.overall}%</b></td>{signs.map((sign) => <td key={sign.id}>{entry.bestScores[sign.id] !== undefined ? `${entry.bestScores[sign.id]}%` : '–'}</td>)}</tr>)}</tbody></table></div>}
    <p className="field-hint">Overall is the average of each person's best score across all signs, with signs not yet tried counting as 0.</p>
  </div>;
}
