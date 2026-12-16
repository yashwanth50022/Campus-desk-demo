
import React, { useEffect, useMemo, useState } from 'react';
import { api } from '../lib/api.js';
import {
  Badge,
  Button,
  Card,
  Empty,
  SectionTitle,
  Stat,
  Table
} from '../components/Primitives.jsx';

const WEEKDAYS = [
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
  'Sunday'
];

const CAMPUS_TIME_ZONE = 'Asia/Kolkata';

function campusToday() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: CAMPUS_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date());
}

function isoWeekday(date) {
  return date.getDay() === 0 ? 7 : date.getDay();
}

function mostRecentDateFor(weekday) {
  const date = new Date();
  date.setHours(12, 0, 0, 0);

  for (let i = 0; i < 7; i += 1) {
    if (isoWeekday(date) === weekday) break;
    date.setDate(date.getDate() - 1);
  }

  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

export default function Attendance({ user, onToast }) {
  const [items, setItems] = useState([]);
  const [history, setHistory] = useState([]);
  const [classes, setClasses] = useState([]);
  const [selected, setSelected] = useState('');
  const [slotId, setSlotId] = useState('');
  const [date, setDate] = useState('');
  const [roster, setRoster] = useState([]);
  const [status, setStatus] = useState({});
  const [cutoff, setCutoff] = useState(75);
  const [classCutoff, setClassCutoff] = useState(75);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [loadingRoster, setLoadingRoster] = useState(false);

  const student = user.role === 'STUDENT';

  const activeClass = useMemo(
    () => classes.find(c => c.id === selected),
    [classes, selected]
  );

  const slots = activeClass?.timetable || [];
  const activeSlot = slots.find(s => s.id === slotId);

  async function load() {
    try {
      if (student) {
        const r = await api.get('/attendance/me');
        setItems(r.items);
        setHistory(r.history);
        setCutoff(r.cutoff || 75);
      } else {
        const r = await api.get('/attendance/classes');

        setClasses(r.items);

        setSelected(current =>
          r.items.some(c => c.id === current)
            ? current
            : (r.items[0]?.id || '')
        );
      }
    } catch (e) {
      setError(e.message);
    }
  }

  useEffect(() => {
    load();
  }, []);

  // Select the first available timetable slot when changing classes.
  useEffect(() => {
    if (!activeClass) {
      setSlotId('');
      setDate('');
      setRoster([]);
      setStatus({});
      return;
    }

    const nextSlot = activeClass.timetable?.[0];

    setRoster([]);
    setStatus({});
    setSlotId(nextSlot?.id || '');
    setDate(
      nextSlot
        ? mostRecentDateFor(nextSlot.weekday)
        : ''
    );
  }, [activeClass]);

  // Load attendance for the exact selected date and timetable slot.
  async function loadRoster(id, selectedDate, selectedSlot) {
    if (!id || !selectedDate || !selectedSlot) return;

    setLoadingRoster(true);
    setError('');

    try {
      const query = new URLSearchParams({
        date: selectedDate,
        slotId: selectedSlot
      });

      const r = await api.get(
        `/attendance/class/${id}?${query.toString()}`
      );

      setRoster(r.items);
      setClassCutoff(r.cutoff || 75);

      setStatus(
        Object.fromEntries(
          r.items.map(student => [
            student.id,
            student.status || 'PRESENT'
          ])
        )
      );
    } catch (e) {
      setError(e.message);
      setRoster([]);
      setStatus({});
    } finally {
      setLoadingRoster(false);
    }
  }

  // Reload whenever the subject, date or slot changes.
  useEffect(() => {
    if (student || !selected || !date || !slotId) return;

    // Avoid requesting a slot belonging to the previous subject.
    if (!slots.some(slot => slot.id === slotId)) return;

    loadRoster(selected, date, slotId);
  }, [student, selected, date, slotId, classes]);

  async function submit() {
    if (!activeSlot) {
      setError('Choose a timetable slot before marking attendance.');
      return;
    }

    if (!date) {
      setError('Choose an attendance date.');
      return;
    }

    if (!roster.length) {
      setError('No student records are available to save.');
      return;
    }

    if (date > campusToday()) {
      setError('Attendance cannot be marked for a future date.');
      return;
    }

    setBusy(true);
    setError('');

    try {
      const payload = {
        offeringId: selected,
        slotId: activeSlot.id,
        date: new Date(`${date}T00:00:00.000Z`).toISOString(),
        records: roster.map(r => ({
          studentId: r.id,
          status: status[r.id] || 'PRESENT'
        }))
      };

      if (date < campusToday()) {
        await api.postStepUp(
          '/attendance',
          payload,
          'ATTENDANCE_WRITE'
        );
      } else {
        await api.post('/attendance', payload);
      }

      onToast?.('Attendance saved for this subject and slot.');

      await loadRoster(selected, date, activeSlot.id);

      if (student) {
        await load();
      }
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }

  const shortage = items.filter(i => i.belowCutoff).length;

  const rosterShortage = roster.filter(
    r => r.total > 0 && r.percentage < classCutoff
  ).length;

  return (
    <div className="module-page">
      <div className="module-stats">
        {student ? (
          <>
            <Stat label="Subjects tracked" value={items.length} icon="◷" />
            <Stat
              label={`Subjects below ${cutoff}%`}
              value={shortage}
              delta={shortage ? 'Shortage warning' : 'All above threshold'}
              icon="◎"
            />
            <Stat label="Sessions recorded" value={history.length} icon="▦" />
          </>
        ) : (
          <>
            <Stat label="Class sections" value={classes.length} icon="◇" />
            <Stat
              label={`Students below ${classCutoff}%`}
              value={rosterShortage}
              delta="In the selected subject"
              icon="◎"
            />
            <Stat
              label="Selected slot"
              value={activeSlot ? `P${activeSlot.period}` : '—'}
              delta={
                activeSlot
                  ? `${WEEKDAYS[activeSlot.weekday - 1]} · ${activeSlot.room}`
                  : 'Choose a slot'
              }
              icon="▦"
            />
          </>
        )}
      </div>

      {error && <div className="form-error">{error}</div>}

      {student ? (
        <>
          <SectionTitle eyebrow="SUBJECT-WISE VIEW" title="Your attendance" />

          <div className="course-grid">
            {items.length ? (
              items.map(item => (
                <Card className="course-card" key={item.offeringId}>
                  <div className="course-card-top">
                    <span className="course-credit">
                      {item.classesAttended}/{item.classesHeld} CLASSES
                    </span>
                    <Badge tone={item.belowCutoff ? 'orange' : 'green'}>
                      {item.belowCutoff
                        ? `BELOW ${cutoff}%`
                        : 'ON TRACK'}
                    </Badge>
                  </div>

                  <h3>{item.subject}</h3>

                  <span className="course-code">
                    {item.code} · SEM {item.semester} · {item.section}
                  </span>

                  <div className="progress-cell">
                    <div className="mini-track">
                      <i
                        style={{
                          width: `${item.percentage}%`,
                          background: item.belowCutoff ? '#e69b62' : undefined
                        }}
                      />
                    </div>
                    <Badge tone={item.belowCutoff ? 'orange' : 'green'}>
                      {item.percentage}%
                    </Badge>
                  </div>

                  <div className="course-footer">
                    <span>Classes held</span>
                    <strong>{item.classesHeld}</strong>
                  </div>

                  {item.belowCutoff && (
                    <p className="form-intro" role="alert">
                      Shortage warning: attendance is below the {cutoff}% requirement.
                    </p>
                  )}
                </Card>
              ))
            ) : (
              <Card>
                <Empty>No subjects are enrolled for this semester.</Empty>
              </Card>
            )}
          </div>

          <SectionTitle eyebrow="RECENT ACTIVITY" title="Session history" />

          <Card className="table-card">
            <Table
              columns={[
                {
                  key: 'date',
                  label: 'Date',
                  render: v =>
                    new Date(v).toLocaleDateString('en', {
                      month: 'short',
                      day: 'numeric',
                      year: 'numeric'
                    })
                },
                {
                  key: 'subject',
                  label: 'Subject',
                  render: (v, row) =>
                    v ? `${row.code} · ${v}` : '—'
                },
                { key: 'period', label: 'Period' },
                {
                  key: 'status',
                  label: 'Status',
                  render: v => (
                    <Badge tone={v === 'ABSENT' ? 'orange' : 'green'}>
                      {v}
                    </Badge>
                  )
                }
              ]}
              rows={history}
            />
          </Card>
        </>
      ) : (
        <>
          <SectionTitle
            eyebrow="FACULTY WORKSPACE"
            title="Mark class attendance"
            action={
              <div className="class-select">
                <label htmlFor="class-select">SUBJECT</label>
                <select
                  id="class-select"
                  value={selected}
                  onChange={e => setSelected(e.target.value)}
                >
                  {classes.map(c => (
                    <option key={c.id} value={c.id}>
                      {c.course.code} · Sem {c.section.semester} {c.section.name}
                    </option>
                  ))}
                </select>
              </div>
            }
          />

          <Card className="attendance-mark-card">
            <div className="mark-toolbar">
              <div>
                <strong>
                  {activeClass
                    ? `${activeClass.course.name} · Section ${activeClass.section.name}`
                    : 'Quick mark'}
                </strong>
                <span>
                  Attendance is recorded per subject and timetable slot.
                </span>
              </div>

              <label className="period-select">
                SLOT
                <select
                  aria-label="Timetable slot"
                  value={slotId}
                  onChange={e => {
                    const next = slots.find(s => s.id === e.target.value);
                    setSlotId(e.target.value);

                    if (next) {
                      setDate(mostRecentDateFor(next.weekday));
                    }
                  }}
                >
                  {slots.length ? (
                    slots.map(s => (
                      <option key={s.id} value={s.id}>
                        {WEEKDAYS[s.weekday - 1]} · P{s.period} · {s.room}
                      </option>
                    ))
                  ) : (
                    <option value="">No slots scheduled</option>
                  )}
                </select>
              </label>

              <label className="period-select">
                DATE
                <input
                  type="date"
                  value={date}
                  max={campusToday()}
                  onChange={e => setDate(e.target.value)}
                />
              </label>

              <div className="mark-legend">
                <Badge tone="green">PRESENT</Badge>
                <Badge tone="orange">ABSENT</Badge>
                <Badge tone="neutral">LATE</Badge>
              </div>
            </div>

            {!slots.length && (
              <p className="form-intro">
                This subject has no timetable slot yet. Ask an administrator or HOD to schedule one before marking attendance.
              </p>
            )}

            {loadingRoster ? (
              <Empty>Loading attendance records...</Empty>
            ) : roster.length ? (
              <div className="roster">
                {roster.map((s, i) => (
                  <div className="roster-row" key={s.id}>
                    <span className="roster-number">
                      {String(i + 1).padStart(2, '0')}
                    </span>

                    <span className="avatar avatar-small">
                      {s.name.charAt(0)}
                    </span>

                    <div className="roster-name">
                      <strong>{s.name}</strong>
                      <small>{s.usn} · {s.percentage}%</small>
                    </div>

                    <div className="attendance-options">
                      {['PRESENT', 'ABSENT', 'LATE'].map(k => (
                        <button
                          key={k}
                          onClick={() =>
                            setStatus(prev => ({
                              ...prev,
                              [s.id]: k
                            }))
                          }
                          className={`attendance-option ${
                            status[s.id] === k
                              ? `option-${k.toLowerCase()}`
                              : ''
                          }`}
                          aria-label={`${s.name}: ${k}`}
                        >
                          {k === 'PRESENT' ? '✓' : k === 'ABSENT' ? '×' : '◷'}
                        </button>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <Empty>
                {classes.length
                  ? 'No enrolled students found for this section.'
                  : 'No classes assigned yet.'}
              </Empty>
            )}

            <div className="attendance-submit">
              <span>
                {roster.filter(s => status[s.id] === 'PRESENT').length} present
                {' · '}
                {roster.filter(s => status[s.id] === 'ABSENT').length} absent
              </span>

              <Button
                disabled={
                  busy ||
                  loadingRoster ||
                  !roster.length ||
                  !activeSlot ||
                  !date
                }
                onClick={submit}
              >
                {busy ? 'Saving…' : 'Save attendance'} <span>→</span>
              </Button>
            </div>
          </Card>
        </>
      )}
    </div>
  );
}
