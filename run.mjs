// Proceso automático de TVL Redes (corre en GitHub Actions cada pocos minutos, gratis).
// 1) Recordatorios: eventos, reemplazos, cierre de horas extras y cumpleaños → crea avisos en la app.
// 2) Push: envía al celular/compu los avisos nuevos de la app (Web Push).
// 3) Calendarios: genera el calendario personal (.ics) de cada integrante y lo publica en un Gist secreto.
// 4) Copia de seguridad: los domingos a la madrugada guarda todos los datos en un repositorio PRIVADO.
// 5) Limpieza: todos los días borra avisos, mensajes y alertas viejos (para no pasar el límite gratis).
// Los registros (logs) de este repo son públicos: acá solo se imprimen cantidades, nunca datos personales.
import admin from 'firebase-admin';
import webpush from 'web-push';
import { createHash, randomBytes } from 'node:crypto';
import { addDays, dayKeyOf, startOfWeek } from './lib/dates.js';
import { BASE_WEEK, COVERAGE_TYPES, DEFAULT_TIMES, SHIFTS, WORKING, resolveShift, scheduleDocId } from './lib/shifts.js';
import { MONTHS, daysUntil, nextBirthday } from './lib/birthdays.js';
import { periodLabel, periodOf, periodRange } from './lib/overtime.js';
import { findGaps, gapText } from './lib/gaps.js';
import { wantsPush } from './lib/notifPrefs.js';
import { uncoveredAccounts } from './lib/accountCoverage.js';
import { dutyApproved, dutyOnDate } from './lib/extraDuties.js';

const TZ = 'America/Argentina/Buenos_Aires';
const APP_URL = 'https://tvl-redes.web.app';
const env = (k) => {
  const v = process.env[k];
  if (!v) throw new Error(`Falta el secreto ${k}`);
  return v;
};

admin.initializeApp({ credential: admin.credential.cert(JSON.parse(env('FIREBASE_SERVICE_ACCOUNT'))) });
const db = admin.firestore();
webpush.setVapidDetails(APP_URL, env('VAPID_PUBLIC_KEY'), env('VAPID_PRIVATE_KEY'));
const GIST_TOKEN = process.env.GIST_TOKEN || '';
const FieldValue = admin.firestore.FieldValue;

// ---- Hora de Argentina ----
function nowAR() {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
      .formatToParts(new Date())
      .map((p) => [p.type, p.value])
  );
  return { date: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour), minute: Number(parts.minute), hhmm: `${parts.hour}:${parts.minute}` };
}
const NOW = nowAR();
const TODAY = NOW.date;
const TOMORROW = addDays(TODAY, 1);
const fmt = (iso, opts = { weekday: 'long', day: 'numeric', month: 'long' }) => new Date(`${iso}T12:00:00-03:00`).toLocaleDateString('es-AR', { timeZone: TZ, ...opts });

// Registro de tareas periódicas ya hechas (GitHub a veces demora horas entre pasadas).
const stateRef = db.collection('worker_state').doc('main');
const STATE = (await stateRef.get()).data() || {};
const markDone = (k, v) => stateRef.set({ [k]: v }, { merge: true });
const HOUR_KEY = `${TODAY}T${String(NOW.hour).padStart(2, '0')}`;

const stats = { backupDocs: 0, cleaned: 0, reminders: 0, pushes: 0, pushFail: 0, subsRemoved: 0, calendars: 0 };

// ---- Datos ----
const snap = async (q) => (await q.get()).docs.map((d) => ({ id: d.id, ...d.data() }));
const users = await snap(db.collection('users'));
const team = users.filter((u) => u.status === 'approved');
const admins = team.filter((u) => u.role === 'admin');
const byUid = Object.fromEntries(users.map((u) => [u.id, u]));
const name = (uid) => byUid[uid]?.displayName || 'un compañero';

/** Crea avisos en la app (una sola vez por clave). Después el paso de push los envía. */
async function remindOnce(key, to, title, body, link, category = null) {
  const ref = db.collection('reminders_sent').doc(key);
  if ((await ref.get()).exists) return;
  const targets = [...new Set(to.filter(Boolean))];
  if (!targets.length) return;
  const batch = db.batch();
  targets.forEach((userId) =>
    batch.set(db.collection('notifications').doc(), { userId, type: 'reminder', category, title, body, link, read: false, emailSent: false, createdAt: FieldValue.serverTimestamp() })
  );
  batch.set(ref, { at: FieldValue.serverTimestamp(), count: targets.length });
  await batch.commit();
  stats.reminders += targets.length;
}

// ---------------- 1) Recordatorios ----------------
async function reminders() {
  // Eventos
  const events = await snap(db.collection('events').where('date', '>=', addDays(TODAY, -1)).where('date', '<=', TOMORROW));
  for (const e of events.filter((x) => x.status !== 'pending')) {
    const who = e.assigneeIds || [];
    const detail = `${e.start ? `${e.start}${e.end ? ` a ${e.end}` : ''} hs` : 'Horario a confirmar'}${e.location ? ` · ${e.location}` : ''}\nCuentas: ${(e.accounts || []).join(', ')}`;
    if (e.date === TOMORROW && NOW.hour >= 9) await remindOnce(`event_${e.id}_${e.date}_manana`, who, `Mañana: ${e.name}`, detail, '/eventos', 'eventos');
    if (e.date === TODAY) {
      if (e.start) {
        const [h, m] = e.start.split(':').map(Number);
        const minsTo = h * 60 + m - (NOW.hour * 60 + NOW.minute);
        if (minsTo <= 120 && minsTo > -30) await remindOnce(`event_${e.id}_${e.date}_pronto`, who, `Hoy a las ${e.start}: ${e.name}`, detail, '/eventos', 'eventos');
      } else if (NOW.hour >= 8) await remindOnce(`event_${e.id}_${e.date}_hoy`, who, `Hoy: ${e.name}`, detail, '/eventos', 'eventos');
    }
  }

  // Reemplazos que empiezan mañana (o hoy, si no se avisó)
  const reps = await snap(db.collection('replacements').where('startDate', '>=', TODAY).where('startDate', '<=', TOMORROW));
  for (const r of reps) {
    if (NOW.hour < 9) continue;
    const when = r.startDate === TODAY ? 'Hoy' : 'Mañana';
    await remindOnce(
      `rep_${r.id}_inicio`,
      [r.replacementUserId],
      `${when} empezás a reemplazar a ${name(r.absentUserId)}`,
      `Hasta el ${fmt(r.endDate)}.${(r.accounts || []).length ? `\nCuentas: ${r.accounts.join(', ')}` : ''}${r.note ? `\n${r.note}` : ''}`,
      '/vacaciones'
    );
  }

  // Cierre del período de horas extras (el 15 de cada mes)
  const day = Number(TODAY.slice(8));
  if ((day === 14 || day === 15) && NOW.hour >= 10) {
    const period = periodOf(TODAY);
    const r = periodRange(period);
    const label = periodLabel(period);
    const txt = `Período ${label}: del ${fmt(r.start, { day: 'numeric', month: 'numeric' })} al ${fmt(r.end, { day: 'numeric', month: 'numeric' })}. Revisá que tengas todas tus horas extras cargadas.`;
    await remindOnce(`ot_cierre_${period}_${day}`, team.map((u) => u.id), day === 14 ? 'Mañana cierra el período de horas extras' : 'Hoy cierra el período de horas extras', txt, '/horas-extras', 'horas');
  }

  // Cumpleaños: una semana antes y el mismo día, a quien cubre esas cuentas
  const birthdays = await snap(db.collection('birthdays'));
  for (const b of birthdays) {
    const days = daysUntil(b.day, b.month, TODAY);
    const year = nextBirthday(b.day, b.month, TODAY).slice(0, 4);
    const who = team.filter((u) => (u.assignedChannels || []).some((a) => (b.accounts || []).includes(a))).map((u) => u.id);
    const who2 = `${b.firstName} ${b.lastName}`;
    const where = (b.accounts || []).join(', ');
    if (days === 0 && NOW.hour >= 8) await remindOnce(`bday_${b.id}_${year}_dia`, who, `🎂 Hoy cumple ${who2}`, `Preparar el saludo para ${where}.`, '/cumpleanos', 'cumpleanos');
    if (days === 7 && NOW.hour >= 9) await remindOnce(`bday_${b.id}_${year}_semana`, who, `🎂 En una semana cumple ${who2}`, `${b.day} de ${MONTHS[b.month - 1]} · ${where}.`, '/cumpleanos', 'cumpleanos');
  }

  // Cumpleaños de integrantes del equipo: saludo a la persona y aviso al resto para que le deje un mensaje.
  if (NOW.hour >= 8) {
    for (const u of team) {
      if (!u.birthDay || !u.birthMonth || daysUntil(u.birthDay, u.birthMonth, TODAY) !== 0) continue;
      const year = TODAY.slice(0, 4);
      const nombre = u.firstName || (u.displayName || '').split(' ')[0];
      await remindOnce(`team_bday_${u.id}_${year}_saludo`, [u.id], `🎂 ¡Feliz cumple, ${nombre}!`, 'Todo el equipo de Redes te desea un día hermoso. Mirá tus mensajitos en el Inicio.', '/');
      await remindOnce(`team_bday_${u.id}_${year}_equipo`, team.filter((x) => x.id !== u.id).map((x) => x.id), `🎉 Hoy cumple ${u.displayName}`, `Dejale un mensajito de feliz cumple en el Inicio.`, '/', 'cumpleanos');
    }
  }
}

// ---------------- 1a) Documentos de proyectos: fecha de ejecución y de publicación ----------------
// Ejecución: 7, 3 y 1 día antes y el mismo día. Publicación: 1 día antes y el mismo día.
// Solo a los integrantes del proyecto.
const daysTo = (iso) => Math.round((Date.parse(`${iso}T12:00:00Z`) - Date.parse(`${TODAY}T12:00:00Z`)) / 86400000);
const WHEN = (n) => (n === 0 ? 'Hoy' : n === 1 ? 'Mañana' : `En ${n} días`);
async function projectDocReminders() {
  if (NOW.hour < 8) return;
  const projects = (await snap(db.collection('projects'))).filter((p) => p.status === 'approved');
  for (const p of projects) {
    const who = (p.memberIds || []).filter((id) => byUid[id]?.status === 'approved');
    if (!who.length) continue;
    const docs = await snap(db.collection('projects').doc(p.id).collection('items').where('type', '==', 'doc'));
    for (const d of docs) {
      const link = `/proyectos/${p.id}/documento/${d.id}`;
      if (d.executionDate) {
        const n = daysTo(d.executionDate);
        if ([7, 3, 1, 0].includes(n))
          await remindOnce(`pdoc_${p.id}_${d.id}_ej_${d.executionDate}_${n}`, who, `📝 ${WHEN(n)} hay que hacer: ${d.name}`, `Proyecto «${p.name}» · fecha de ejecución: ${fmt(d.executionDate)}.`, link, 'proyectos');
      }
      if (d.publishDate) {
        const n = daysTo(d.publishDate);
        if ([1, 0].includes(n))
          await remindOnce(`pdoc_${p.id}_${d.id}_pub_${d.publishDate}_${n}`, who, `🚀 ${WHEN(n)} se publica: ${d.name}`, `Proyecto «${p.name}» · fecha de publicación: ${fmt(d.publishDate)}.`, link, 'proyectos');
      }
    }
  }
}

// ---------------- 1c) Rendimiento: resumen mensual e inactividad (solo al jefe) ----------------
const fmtDur = (sec) => {
  const m = Math.round((sec || 0) / 60);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min`;
};
const INACTIVE_DAYS = 3;
async function performance() {
  const ownerUid = (await db.collection('settings').doc('owner').get()).data()?.uid;
  if (!ownerUid) return;
  const staff = team.filter((u) => u.id !== ownerUid); // el jefe se mide pero no entra en el ranking

  // Resumen del mes anterior: el 1° de cada mes (o la primera pasada del mes), desde las 9.
  if (NOW.hour >= 9) {
    const [y, m] = TODAY.split('-').map(Number);
    const prev = m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
    const [py, pm] = prev.split('-').map(Number);
    const prev2 = pm === 1 ? `${py - 1}-12` : `${py}-${String(pm - 1).padStart(2, '0')}`;
    const key = `perf_month_${prev}`;
    // Se mide desde noviembre de 2026: no hay resumen de meses sin datos.
    if (prev >= '2026-11' && !(await db.collection('reminders_sent').doc(key).get()).exists) {
      const rows = await snap(db.collection('app_time').where('date', '>=', `${prev2}-01`).where('date', '<', `${TODAY.slice(0, 7)}-01`));
      const sum = (month) => {
        const by = Object.fromEntries(staff.map((u) => [u.id, 0]));
        rows.filter((r) => r.date.startsWith(month) && r.uid in by).forEach((r) => (by[r.uid] += r.seconds || 0));
        return by;
      };
      const cur = sum(prev);
      const before = sum(prev2);
      const ranking = staff.map((u) => ({ u, s: cur[u.id], d: cur[u.id] - before[u.id] })).sort((a, b) => b.s - a.s);
      const used = ranking.filter((r) => r.s > 0);
      const medal = ['🥇', '🥈', '🥉'];
      const top = used.slice(0, 5).map((r, i) => `${medal[i] || `${i + 1}.`} ${r.u.displayName}: ${fmtDur(r.s)}`).join('\n');
      const up = [...used].sort((a, b) => b.d - a.d)[0];
      const down = [...ranking].sort((a, b) => a.d - b.d)[0];
      const zero = ranking.filter((r) => !r.s).map((r) => r.u.firstName || r.u.displayName);
      const monthName = new Date(`${prev}-15T12:00:00`).toLocaleDateString('es-AR', { month: 'long', year: 'numeric' });
      const body = [
        used.length ? `Más tiempo activo en la app:\n${top}` : 'Nadie usó la app este mes.',
        up && up.d > 0 ? `📈 El que más creció: ${up.u.displayName} (+${fmtDur(up.d)} que el mes anterior)` : '',
        down && down.d < 0 ? `📉 El que más bajó: ${down.u.displayName} (${fmtDur(-down.d)} menos)` : '',
        zero.length ? `😴 No entraron: ${zero.join(', ')}` : '',
      ]
        .filter(Boolean)
        .join('\n\n');
      await remindOnce(key, [ownerUid], `📊 Rendimiento de ${monthName}`, body, '/admin/rendimiento');
    }
  }

  // Aviso si alguien pasa más de 3 días sin abrir la app (salvo que esté de vacaciones o con el día pedido).
  if (NOW.hour >= 10) {
    const presence = Object.fromEntries((await snap(db.collection('presence'))).map((p) => [p.id, p.at?.toDate?.()]));
    const vac = (await snap(db.collection('vacations').where('endDate', '>=', TODAY))).filter((v) => v.status === 'approved');
    const off = await snap(db.collection('day_requests').where('date', '==', TODAY));
    const fresh = []; // un solo aviso con todas las personas nuevas en la lista
    for (const u of staff) {
      const seen = presence[u.id];
      if (!seen) continue; // nunca entró: eso se ve en el panel de uso
      const seenDay = seen.toLocaleDateString('en-CA', { timeZone: TZ });
      const days = Math.round((Date.parse(`${TODAY}T12:00:00Z`) - Date.parse(`${seenDay}T12:00:00Z`)) / 86400000);
      if (days < INACTIVE_DAYS) continue;
      if (vac.some((v) => v.userId === u.id && v.startDate <= TODAY)) continue;
      if (off.some((d) => d.userId === u.id && d.status === 'approved' && d.kind !== 'home')) continue;
      const key = `inactive_${u.id}_${seenDay}`;
      if ((await db.collection('reminders_sent').doc(key).get()).exists) continue;
      fresh.push({ key, u, days, seenDay });
    }
    if (fresh.length) {
      const title = fresh.length === 1 ? `😴 ${fresh[0].u.displayName} no entra a la app hace ${fresh[0].days} días` : `😴 ${fresh.length} personas no entran a la app hace ${INACTIVE_DAYS} días o más`;
      const body = fresh.map((x) => `${x.u.displayName}: última vez el ${fmt(x.seenDay, { weekday: 'long', day: 'numeric', month: 'numeric' })}`).join('\n');
      await remindOnce(`inactive_batch_${TODAY}_${fresh.map((x) => x.u.id).join('').slice(0, 60)}`, [ownerUid], title, body, '/admin/rendimiento');
      const b = db.batch();
      fresh.forEach((x) => b.set(db.collection('reminders_sent').doc(x.key), { at: FieldValue.serverTimestamp(), count: 1 }));
      await b.commit();
    }
  }
}

// ---------------- 1d) Horas extras sugeridas: aviso apenas termina la cobertura ----------------
async function overtimeSuggestions() {
  const list = await snap(db.collection('overtime_suggestions').where('status', '==', 'pending'));
  for (const x of list) {
    if (x.notified || !x.date || !x.end) continue;
    const endDay = x.end <= x.start ? addDays(x.date, 1) : x.date;
    const ready = endDay < TODAY || (endDay === TODAY && NOW.hhmm >= x.end);
    if (!ready) continue;
    await remindOnce(`otsug_${x.id}`, [x.userId], '¿Cargamos estas horas extras?', `${x.reason} · ${fmt(x.date, { weekday: 'long', day: 'numeric', month: 'numeric' })} de ${x.start} a ${x.end}. Confirmalas con un toque.`, '/horas-extras', 'horas');
    await db.collection('overtime_suggestions').doc(x.id).update({ notified: true });
  }
}

// ---------------- 1e) Cuentas sin cubrir (aviso al jefe, próximos 3 días) ----------------
async function accountCoverage() {
  if (NOW.hour < 9) return;
  const ownerUid = (await db.collection('settings').doc('owner').get()).data()?.uid;
  if (!ownerUid) return;
  const dates = [0, 1, 2, 3].map((n) => addDays(TODAY, n));
  const { reps, shiftOf } = await loadScheduleData(TODAY, dates[3]);
  const list = uncoveredAccounts({ dates, team, shiftOf, replacements: reps });
  const fresh = [];
  for (const g of list) {
    const key = `uncovered_${g.date}_${g.account.replace(/[^a-z0-9]/gi, '')}`;
    if ((await db.collection('reminders_sent').doc(key).get()).exists) continue;
    fresh.push({ ...g, key });
  }
  if (!fresh.length) return;
  const when = (d) => (d === TODAY ? 'hoy' : d === addDays(TODAY, 1) ? 'mañana' : fmt(d, { weekday: 'long', day: 'numeric' }));
  const body = fresh.map((g) => `${g.account} ${when(g.date)}: ${g.absent.map((a) => `${name(a.uid)} (${SHIFTS[a.shift]?.label.toLowerCase()})`).join(', ')}`).join('\n');
  const title = fresh.length === 1 ? `⚠️ ${fresh[0].account} queda sin cubrir ${when(fresh[0].date)}` : `⚠️ ${fresh.length} cuentas quedan sin cubrir`;
  await remindOnce(`uncovered_batch_${TODAY}_${NOW.hour}_${fresh.length}`, [ownerUid], title, `${body}\nAsigná un reemplazo desde Vacaciones u Horarios.`, '/vacaciones');
  const b = db.batch();
  fresh.forEach((g) => b.set(db.collection('reminders_sent').doc(g.key), { at: FieldValue.serverTimestamp(), count: 1 }));
  await b.commit();
}

// ---------------- 1f) Proyectos: cápsulas de los cronogramas y documentos con fecha ----------------
const STAGE_LABEL = { producir: 'Producir', grabar: 'Grabar', editar: 'Editar', publicar: 'Publicar' };
let projectWorkCache = null;
async function loadProjectWork() {
  if (projectWorkCache) return projectWorkCache;
  const capsules = [];
  const docs = [];
  const projects = (await snap(db.collection('projects'))).filter((p) => p.status === 'approved');
  for (const p of projects) {
    const ref = db.collection('projects').doc(p.id);
    const items = await snap(ref.collection('items'));
    const names = Object.fromEntries(items.map((i) => [i.id, i.name]));
    items.filter((i) => i.type === 'doc').forEach((d) => docs.push({ ...d, pid: p.id, projectName: p.name, memberIds: p.memberIds || [] }));
    for (const b of await snap(ref.collection('boards'))) {
      if (!names[b.id]) continue;
      Object.entries(b.rows || {}).forEach(([rowId, r]) => {
        if (r.date && (r.desc || r.c1 || r.c2 || r.c3)) capsules.push({ ...r, rowId, bid: b.id, pid: p.id, boardName: names[b.id], projectName: p.name });
      });
    }
  }
  projectWorkCache = { capsules, docs };
  return projectWorkCache;
}
const stagesOf = (c) => [c.c1, c.c2, c.c3].filter(Boolean).map((k) => STAGE_LABEL[k]).filter(Boolean);

// Avisos de cápsulas: a los participantes, el día anterior (desde las 9) y el mismo día (desde las 8).
async function capsuleReminders() {
  if (NOW.hour < 8) return;
  const { capsules } = await loadProjectWork();
  for (const c of capsules) {
    if (c.status === 'cancelado' || c.status === 'conseguido') continue;
    const who = [c.p1, c.p2].filter((uid) => uid && byUid[uid]?.status === 'approved');
    if (!who.length) continue;
    const when = c.date === TODAY ? 'hoy' : c.date === TOMORROW && NOW.hour >= 9 ? 'manana' : null;
    if (!when) continue;
    const st = stagesOf(c);
    const what = `${st.length ? st.join(' · ') : 'Cápsula'}${c.desc ? `: ${c.desc.slice(0, 80)}` : ''}`;
    await remindOnce(
      `caps_${c.bid}_${c.rowId}_${c.date}_${when}`,
      who,
      `💊 ${when === 'hoy' ? 'Hoy' : 'Mañana'} te toca ${what}`,
      `${c.boardName} · proyecto «${c.projectName}»${c.p1 && c.p2 ? `\nCon ${name(c.p1)} y ${name(c.p2)}` : ''}`,
      `/proyectos/${c.pid}/cronograma/${c.bid}?mes=${c.date.slice(0, 7)}`,
      'proyectos'
    );
  }
}

// ---------------- 1b) Resumen de la semana (lunes) ----------------
const DAY_SHORT = { mon: 'Lun', tue: 'Mar', wed: 'Mié', thu: 'Jue', fri: 'Vie', sat: 'Sáb', sun: 'Dom' };
async function loadScheduleData(from, to) {
  const [schedules, weekendCfg, holidays, vacations, events, reps, settings, assignments, duties] = await Promise.all([
    snap(db.collection('schedules')),
    snap(db.collection('weekend_config')),
    snap(db.collection('holidays').where('date', '>=', from)),
    snap(db.collection('vacations').where('status', '==', 'approved')),
    snap(db.collection('events').where('date', '>=', addDays(from, -7))),
    snap(db.collection('replacements').where('endDate', '>=', from)),
    db.collection('settings').doc('shifts').get(),
    snap(db.collection('assignments').where('endDate', '>=', from)),
    snap(db.collection('extra_duties').where('endDate', '>=', from)),
  ]);
  const scheduleById = Object.fromEntries(schedules.map((x) => [x.id, x]));
  const weekendBy = Object.fromEntries(weekendCfg.map((w) => [w.id, w]));
  const holidayBy = Object.fromEntries(holidays.map((h) => [h.date, h]));
  const defaults = { ...DEFAULT_TIMES, ...(settings.exists ? settings.data().times || {} : {}) };
  const shiftOf = (uid, d) =>
    resolveShift({
      userId: uid,
      date: d,
      baseSchedule: scheduleById[scheduleDocId(uid, BASE_WEEK)],
      weekSchedule: scheduleById[scheduleDocId(uid, startOfWeek(d))],
      weekendConfig: weekendBy[uid],
      holiday: holidayBy[d],
      vacations,
      assignments,
      defaults,
    });
  return { duties: duties.filter(dutyApproved), vacations, events: events.filter((e) => e.status !== 'pending' && (e.endDate || e.date) >= from && e.date <= to), reps, holidayBy, shiftOf };
}

async function weeklySummary() {
  const weekStart = startOfWeek(TODAY);
  if (TODAY !== weekStart || NOW.hour < 8) return;
  const weekEnd = addDays(weekStart, 6);
  const data = await loadScheduleData(weekStart, weekEnd);
  const pw = await loadProjectWork();
  for (const u of team) {
    const lines = [];
    let anything = false;
    for (let d = weekStart; d <= weekEnd; d = addDays(d, 1)) {
      const sh = data.shiftOf(u.id, d);
      const label = `${DAY_SHORT[['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'][new Date(`${d}T12:00:00-03:00`).getUTCDay()]]} ${Number(d.slice(8))}`;
      let txt;
      if (WORKING.has(sh.shift)) txt = `${SHIFTS[sh.shift].label} ${sh.start} a ${sh.end}`;
      else if (sh.shift === 'vacation') txt = 'Vacaciones';
      else if (sh.shift === 'holiday_off') txt = `Feriado${data.holidayBy[d] ? ` (${data.holidayBy[d].name})` : ''}`;
      else if (sh.shift === 'off') txt = 'Franco';
      else txt = 'Sin asignar';
      if (sh.shift !== 'none') anything = true;
      if (sh.coverage?.start) txt += ` + ${COVERAGE_TYPES[sh.coverage.type]?.short || 'Cobertura'} ${sh.coverage.start} a ${sh.coverage.end}`;
      data.duties.filter((x) => x.userId === u.id && dutyOnDate(x, d)).forEach((x) => {
        txt += ` + 💼 ${x.role} (${x.sector}) ${x.start} a ${x.end}`;
        anything = true;
      });
      lines.push(`${label}: ${txt}`);
    }
    const ev = data.events.filter((e) => (e.assigneeIds || []).includes(u.id));
    ev.forEach((e) => lines.push(`⭐ ${Number(e.date.slice(8))}/${Number(e.date.slice(5, 7))}: ${e.name}${e.start ? ` ${e.start}` : ''}`));
    data.reps
      .filter((r) => r.replacementUserId === u.id && r.startDate <= weekEnd)
      .forEach((r) => lines.push(`Reemplazás a ${name(r.absentUserId)} hasta el ${Number(r.endDate.slice(8))}/${Number(r.endDate.slice(5, 7))}`));
    // Cápsulas y documentos de la semana en sus proyectos.
    const dm = (d) => `${Number(d.slice(8))}/${Number(d.slice(5, 7))}`;
    const work = [];
    work.push(...pw.capsules.filter((c) => (c.p1 === u.id || c.p2 === u.id) && c.date >= weekStart && c.date <= weekEnd && c.status !== 'cancelado').map((c) => [c.date, `💊 ${dm(c.date)}: ${stagesOf(c).join(' · ') || 'Cápsula'}${c.desc ? ` · ${c.desc.slice(0, 60)}` : ''}`]));
    pw.docs
      .filter((d) => d.memberIds.includes(u.id))
      .forEach((d) => {
        if (d.executionDate >= weekStart && d.executionDate <= weekEnd) work.push([d.executionDate, `📝 ${dm(d.executionDate)}: hacer «${d.name}»`]);
        if (d.publishDate >= weekStart && d.publishDate <= weekEnd) work.push([d.publishDate, `🚀 ${dm(d.publishDate)}: publicar «${d.name}»`]);
      });
    work.sort((a, b) => a[0].localeCompare(b[0])).forEach(([, t]) => lines.push(t));
    if (!anything && !ev.length && !work.length) continue;
    await remindOnce(`semana_${weekStart}_${u.id}`, [u.id], 'Tu semana', lines.join('\n'), '/grilla', 'resumen');
  }
}

// ---------------- 2) Push ----------------
const subsCache = {};
async function subsOf(uid) {
  if (!subsCache[uid]) subsCache[uid] = await snap(db.collection('users').doc(uid).collection('pushSubs'));
  return subsCache[uid];
}
async function pushPending() {
  const since = admin.firestore.Timestamp.fromMillis(Date.now() - 3 * 3600e3);
  const recent = await snap(db.collection('notifications').where('createdAt', '>=', since));
  const pending = recent.filter((n) => !n.pushSent);
  for (const n of pending) {
    const targets = n.userId === 'role:admin' ? admins.map((a) => a.id) : [n.userId];
    for (const uid of targets) {
      if (!wantsPush(byUid[uid], n)) continue; // la persona eligió no recibir este tipo en el celular
      for (const s of await subsOf(uid)) {
        try {
          const urgent = n.type === 'urgent_alert';
          await webpush.sendNotification({ endpoint: s.endpoint, keys: s.keys }, JSON.stringify({ title: n.title, body: n.body, link: n.link || '/', tag: n.alertId ? `alert-${n.alertId}` : n.id, urgent }), { TTL: urgent ? 3600 : 12 * 3600, urgency: urgent ? 'high' : 'normal' });
          stats.pushes++;
        } catch (e) {
          if (e.statusCode === 404 || e.statusCode === 410) {
            await db.collection('users').doc(uid).collection('pushSubs').doc(s.id).delete();
            subsCache[uid] = subsCache[uid].filter((x) => x.id !== s.id);
            await db.collection('users').doc(uid).update({ pushDevices: subsCache[uid].length }).catch(() => {});
            stats.subsRemoved++;
          } else stats.pushFail++;
        }
      }
    }
    await db.collection('notifications').doc(n.id).update({ pushSent: true });
  }
}

// ---------------- 3) Calendarios (.ics) ----------------
const icsEsc = (s) => String(s || '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\n/g, '\\n');
const utc = (date, hhmm) => {
  // Argentina es UTC-3 todo el año.
  const d = new Date(`${date}T${hhmm}:00-03:00`);
  return d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
};
const dayVal = (date) => date.replace(/-/g, '');
function vevent({ uid, summary, description = '', date, start, end, endDate }) {
  const lines = ['BEGIN:VEVENT', `UID:${uid}@tvl-redes`, `DTSTAMP:${utc(TODAY, '00:00')}`, `SUMMARY:${icsEsc(summary)}`];
  if (description) lines.push(`DESCRIPTION:${icsEsc(description)}`);
  if (start) {
    const endDay = end && end <= start ? addDays(date, 1) : date; // cruza la medianoche
    lines.push(`DTSTART:${utc(date, start)}`, `DTEND:${utc(endDay, end || start)}`);
  } else lines.push(`DTSTART;VALUE=DATE:${dayVal(date)}`, `DTEND;VALUE=DATE:${dayVal(addDays(endDate || date, 1))}`);
  lines.push('END:VEVENT');
  return lines.join('\r\n');
}

async function gistApi(method, path, body) {
  const res = await fetch(`https://api.github.com${path}`, {
    method,
    headers: { Authorization: `Bearer ${GIST_TOKEN}`, Accept: 'application/vnd.github+json', 'User-Agent': 'tvl-redes-automatico' },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`GitHub ${res.status}`);
  return res.json();
}

async function calendars() {
  if (!GIST_TOKEN) return;
  const from = addDays(TODAY, -14);
  const to = addDays(TODAY, 75);
  const data = await loadScheduleData(from, to);
  const { vacations, events, reps, holidayBy } = data;
  const me = await gistApi('GET', '/user');

  for (const u of team) {
    const ev = [];
    for (let d = from; d <= to; d = addDays(d, 1)) {
      const s = data.shiftOf(u.id, d);
      if (WORKING.has(s.shift) && s.start) ev.push(vevent({ uid: `turno-${u.id}-${d}`, summary: `Turno ${SHIFTS[s.shift].label}`, description: s.note, date: d, start: s.start, end: s.end }));
      if (s.shift === 'holiday_off') ev.push(vevent({ uid: `feriado-${u.id}-${d}`, summary: `Feriado: ${holidayBy[d]?.name || ''}`, date: d }));
      data.duties
        .filter((x) => x.userId === u.id && dutyOnDate(x, d))
        .forEach((x) => ev.push(vevent({ uid: `funcion-${x.id}-${d}`, summary: `💼 ${x.role} (${x.sector})`, description: x.note || 'Función adicional', date: d, start: x.start, end: x.end })));
      if (s.coverage?.start) ev.push(vevent({ uid: `cobertura-${u.id}-${d}`, summary: `${COVERAGE_TYPES[s.coverage.type]?.label || 'Cobertura'}${s.coverage.note ? `: ${s.coverage.note}` : ''}`, date: d, start: s.coverage.start, end: s.coverage.end }));
    }
    vacations
      .filter((v) => v.userId === u.id && v.endDate >= from)
      .forEach((v) => ev.push(vevent({ uid: `vacaciones-${v.id}`, summary: '🌴 Vacaciones', date: v.startDate, endDate: v.endDate })));
    events
      .filter((e) => (e.assigneeIds || []).includes(u.id))
      .forEach((e) =>
        ev.push(vevent({ uid: `evento-${e.id}`, summary: `⭐ ${e.name}`, description: `${(e.accounts || []).join(', ')}${e.location ? `\n${e.location}` : ''}${e.notes ? `\n${e.notes}` : ''}`, date: e.date, start: e.endDate ? '' : e.start, end: e.end, endDate: e.endDate }))
      );
    reps
      .filter((r) => r.replacementUserId === u.id)
      .forEach((r) => ev.push(vevent({ uid: `reemplazo-${r.id}`, summary: `Reemplazo de ${name(r.absentUserId)}`, description: (r.accounts || []).join(', '), date: r.startDate, endDate: r.endDate })));

    const ics = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//TVL Redes//ES', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH', `X-WR-CALNAME:TVL Redes · ${u.firstName || u.displayName}`, 'X-WR-TIMEZONE:America/Argentina/Buenos_Aires', 'REFRESH-INTERVAL;VALUE=DURATION:PT1H', ...ev, 'END:VCALENDAR'].join('\r\n');
    const hash = createHash('sha256').update(ics).digest('hex').slice(0, 16);

    const ref = db.collection('users').doc(u.id).collection('private').doc('calendar');
    const cur = (await ref.get()).data();
    if (cur?.hash === hash) continue;
    if (cur?.gistId) {
      await gistApi('PATCH', `/gists/${cur.gistId}`, { files: { [cur.file]: { content: ics } } });
      await ref.update({ hash, updatedAt: FieldValue.serverTimestamp() });
    } else {
      const file = `tvl-redes-${randomBytes(8).toString('hex')}.ics`;
      const g = await gistApi('POST', '/gists', { public: false, description: 'Calendario TVL Redes', files: { [file]: { content: ics } } });
      await ref.set({ gistId: g.id, file, url: `https://gist.githubusercontent.com/${me.login}/${g.id}/raw/${file}`, hash, updatedAt: FieldValue.serverTimestamp() });
    }
    stats.calendars++;
  }
}

// ---------------- Calendario del equipo para el jefe (lo sincroniza un script en su Google Calendar «Turnos Redes») ----------------
const EXT_LABEL = { external_tv: 'TV', external_radio: 'Radio', external_redaccion: 'Redacción' };
async function teamCalendar() {
  if (!GIST_TOKEN) return;
  const ownerUid = (await db.collection('settings').doc('owner').get()).data()?.uid;
  if (!ownerUid) return;
  const from = addDays(TODAY, -14);
  const to = addDays(TODAY, 75);
  const data = await loadScheduleData(from, to);
  const evs = [];
  const first = (u) => u.firstName || (u.displayName || '').split(' ')[0];
  const seenHoliday = new Set();
  for (const u of team) {
    const who = u.displayName || first(u);
    for (let d = from; d <= to; d = addDays(d, 1)) {
      const sh = data.shiftOf(u.id, d);
      if (WORKING.has(sh.shift) && sh.start && sh.end)
        evs.push({ id: `t-${u.id}-${d}`, title: `${sh.home ? '🏠 ' : ''}${who} · ${SHIFTS[sh.shift].label}`, date: d, start: sh.start, end: sh.end, description: [sh.home ? 'Home office' : '', sh.note || ''].filter(Boolean).join('\n') });
      else if (sh.shift === 'dayoff') evs.push({ id: `dp-${u.id}-${d}`, title: `${who} · Día pedido`, date: d });
      else if (EXT_LABEL[sh.shift]) evs.push({ id: `ext-${u.id}-${d}`, title: `${who} · En ${EXT_LABEL[sh.shift]}`, date: d, description: sh.note || '' });
      data.duties
        .filter((x) => x.userId === u.id && dutyOnDate(x, d))
        .forEach((x) => evs.push({ id: `fa-${x.id}-${d}`, title: `💼 ${who} · ${x.role} (${x.sector})`, date: d, start: x.start, end: x.end, description: `Función adicional${x.note ? `\n${x.note}` : ''}` }));
      if (sh.coverage?.start && sh.coverage?.end)
        evs.push({ id: `c-${u.id}-${d}`, title: `${who} · ${COVERAGE_TYPES[sh.coverage.type]?.label || 'Cobertura'}${sh.coverage.note ? `: ${sh.coverage.note}` : ''}`, date: d, start: sh.coverage.start, end: sh.coverage.end });
      if (sh.shift === 'holiday_off' && data.holidayBy[d] && !seenHoliday.has(d)) {
        seenHoliday.add(d);
        evs.push({ id: `fer-${d}`, title: `🇦🇷 Feriado: ${data.holidayBy[d].name}`, date: d });
      }
    }
  }
  data.vacations
    .filter((v) => v.endDate >= from && v.startDate <= to && byUid[v.userId]?.status === 'approved')
    .forEach((v) => evs.push({ id: `v-${v.id}`, title: `🌴 ${name(v.userId)} · Vacaciones`, date: v.startDate, endDate: v.endDate }));
  const json = JSON.stringify({ generado: new Date().toISOString(), desde: from, hasta: to, eventos: evs });
  const hash = createHash('sha256').update(JSON.stringify(evs)).digest('hex').slice(0, 16);
  const ref = db.collection('users').doc(ownerUid).collection('private').doc('teamCalendar');
  const cur = (await ref.get()).data();
  if (cur?.hash === hash) return;
  if (cur?.gistId) {
    await gistApi('PATCH', `/gists/${cur.gistId}`, { files: { [cur.file]: { content: json } } });
    await ref.update({ hash, updatedAt: FieldValue.serverTimestamp() });
  } else {
    const me = await gistApi('GET', '/user');
    const file = `tvl-equipo-${randomBytes(10).toString('hex')}.json`;
    const g = await gistApi('POST', '/gists', { public: false, description: 'Horarios del equipo TVL Redes', files: { [file]: { content: json } } });
    await ref.set({ gistId: g.id, file, url: `https://gist.githubusercontent.com/${me.login}/${g.id}/raw/${file}`, hash, updatedAt: FieldValue.serverTimestamp() });
  }
  stats.calendars++;
}

// ---------------- 1b1) Aviso la tarde anterior a un feriado que la persona trabaja ----------------
async function holidayEve() {
  if (NOW.hour < 18) return;
  const hs = await snap(db.collection('holidays').where('date', '==', TOMORROW));
  if (!hs.length) return;
  const data = await loadScheduleData(TOMORROW, TOMORROW);
  for (const h of hs) {
    const slots = [
      [h.morningUserId, 'Turno Mañana'],
      [h.afternoonUserId, 'Turno Tarde'],
      [h.reinforcementEnabled && h.reinforcementUserId, h.reinforcementSlot === 'midday' ? 'Refuerzo Mediodía' : 'Refuerzo'],
    ].filter(([u]) => u);
    for (const [uid, slot] of slots) {
      const s = data.shiftOf(uid, TOMORROW);
      if (s.shift === 'vacation') continue;
      const hours = s.start ? `, de ${s.start} a ${s.end}` : '';
      await remindOnce(`holiday_eve_${h.date}_${uid}`, [uid], `Mañana trabajás el feriado: ${h.name}`, `${slot}${hours}.`, '/feriados');
    }
  }
}

// ---------------- 1b2) Huecos en la grilla (aviso a los administradores, una vez por día con hueco) ----------------
async function gapAlerts() {
  if (NOW.hour < 9 || !admins.length) return;
  const data = await loadScheduleData(TODAY, addDays(TODAY, 7));
  const ignoredDoc = await db.collection('settings').doc('gaps').get();
  const ignored = ignoredDoc.exists ? ignoredDoc.data().ignored || [] : [];
  const gaps = findGaps({ teamIds: team.map((u) => u.id), shiftOf: data.shiftOf, from: TODAY, days: 7 }).filter((g) => !ignored.includes(g.date));
  for (const g of gaps)
    await remindOnce(`gap_${g.date}`, admins.map((a) => a.id), `⚠️ Hueco en la grilla: ${fmt(g.date)}`, `Ese día ${gapText(g)}.`, '/grilla');
}

// ---------------- 1c) Pase de tareas en vacaciones ----------------
// Mientras alguien está de vacaciones, sus tareas abiertas pasan a quien lo reemplaza; al volver, se le devuelven.
const fmtShort = (iso) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;
const note = (userId, title, body, link) =>
  db.collection('notifications').doc().set({ userId, type: 'tasks_handover', title, body, link, read: false, emailSent: false, createdAt: FieldValue.serverTimestamp() });

async function taskHandover() {
  const reps = await snap(db.collection('replacements').where('endDate', '>=', addDays(TODAY, -90)));
  const repById = Object.fromEntries(reps.map((r) => [r.id, r]));
  const isActive = (r) => r && r.startDate <= TODAY && r.endDate >= TODAY;

  // Devolver: el reemplazo terminó o se borró.
  const covered = await snap(db.collection('tasks').where('coverReplacementId', '>', ''));
  const back = covered.filter((t) => !isActive(repById[t.coverReplacementId]));
  const returned = {};
  for (const t of back) {
    const giveBack = t.status !== 'done' && t.assigneeId === t.coverBy;
    await db.collection('tasks').doc(t.id).update({
      ...(giveBack ? { assigneeId: t.coveredFrom } : {}),
      coveredFrom: FieldValue.delete(),
      coverBy: FieldValue.delete(),
      coverReplacementId: FieldValue.delete(),
      coverUntil: FieldValue.delete(),
    });
    if (giveBack) (returned[t.coveredFrom] ||= []).push(t.title);
  }
  for (const [uid, titles] of Object.entries(returned))
    await note(uid, `👋 ¡Bienvenido/a! Te devolvimos ${titles.length} tarea(s)`, titles.slice(0, 6).map((x) => `• ${x}`).join('\n'), '/tareas');

  // Pasar: reemplazos vigentes hoy.
  for (const r of reps.filter(isActive)) {
    const open = (await snap(db.collection('tasks').where('assigneeId', '==', r.absentUserId))).filter((t) => t.status !== 'done');
    if (!open.length) continue;
    const batch = db.batch();
    open.forEach((t) => batch.update(db.collection('tasks').doc(t.id), { assigneeId: r.replacementUserId, coveredFrom: r.absentUserId, coverBy: r.replacementUserId, coverReplacementId: r.id, coverUntil: r.endDate }));
    await batch.commit();
    await note(
      r.replacementUserId,
      `📋 Te pasaron ${open.length} tarea(s) de ${name(r.absentUserId)}`,
      `Mientras está de vacaciones (hasta el ${fmtShort(r.endDate)}):\n${open.slice(0, 6).map((t) => `• ${t.title}`).join('\n')}${open.length > 6 ? `\n…y ${open.length - 6} más` : ''}`,
      '/tareas'
    );
  }
}

// ---------------- 1d) Post-its con recordatorio ----------------
async function postitReminders() {
  const list = await snap(db.collection('postits').where('active', '==', true));
  const nowMin = NOW.hour * 60 + NOW.minute;
  const dk = dayKeyOf(TODAY);
  for (const p of list) {
    if (!p.time || p.lastFired === TODAY) continue;
    const [h, m] = p.time.split(':').map(Number);
    const diff = nowMin - (h * 60 + m);
    if (diff < 0) continue; // todavía no es la hora (si el proceso se demoró, avisa igual ese mismo día)
    const late = diff > 20;
    const rep = p.repeat || 'once';
    if (rep === 'once' && p.date !== TODAY) continue;
    if (rep === 'weekdays' && (dk === 'sat' || dk === 'sun')) continue;
    if (rep === 'weekly' && !(p.days || []).includes(dk)) continue;
    const text = String(p.text || '');
    await db.collection('notifications').doc().set({ userId: p.ownerId, type: 'postit', title: `📌 ${text.length > 70 ? `${text.slice(0, 67)}…` : text}`, body: `${text.length > 70 ? text : 'Tu recordatorio'}${late ? ` (era para las ${p.time})` : ''}`, link: '/', read: false, emailSent: false, createdAt: FieldValue.serverTimestamp() });
    await db.collection('postits').doc(p.id).update({ lastFired: TODAY });
    stats.reminders++;
  }
}

/** Mantiene actualizado en cada perfil cuántos dispositivos tienen avisos activados (lo ve el admin). */
async function syncDevices() {
  for (const u of team) {
    const n = (await subsOf(u.id)).length;
    if (u.pushDevices !== n) await db.collection('users').doc(u.id).update({ pushDevices: n });
  }
}

// ---------------- Copia de seguridad semanal ----------------
// Se guarda en un repositorio privado (nunca en este, que es público). Cada colección queda en un archivo
// "ultimo/<coleccion>.json"; el historial de Git conserva las copias de todas las semanas anteriores.
const BACKUP_REPO = 'julianpintook/tvl-redes-respaldos';
const serialize = (v) => {
  if (v === null || v === undefined) return v ?? null;
  if (v instanceof admin.firestore.Timestamp) return { __ts: v.toDate().toISOString() };
  if (v instanceof admin.firestore.GeoPoint) return { __geo: [v.latitude, v.longitude] };
  if (v instanceof admin.firestore.DocumentReference) return { __ref: v.path };
  if (Buffer.isBuffer(v) || v instanceof Uint8Array) return { __bytes: Buffer.from(v).toString('base64') };
  if (Array.isArray(v)) return v.map(serialize);
  if (typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, serialize(x)]));
  return v;
};
async function dumpCollection(ref) {
  const out = {};
  for (const d of (await ref.get()).docs) {
    const sub = {};
    for (const c of await d.ref.listCollections()) sub[c.id] = await dumpCollection(c);
    out[d.id] = { data: serialize(d.data()), ...(Object.keys(sub).length ? { sub } : {}) };
    stats.backupDocs++;
  }
  // Documentos "vacíos" que solo tienen subcolecciones
  for (const d of await ref.listDocuments()) {
    if (out[d.id]) continue;
    const sub = {};
    for (const c of await d.listCollections()) sub[c.id] = await dumpCollection(c);
    if (Object.keys(sub).length) out[d.id] = { data: null, sub };
  }
  return out;
}
async function backup() {
  // Una vez por semana (la primera pasada pasados 7 días de la última copia), o si se fuerza.
  const due = !STATE.lastBackup || STATE.lastBackup <= addDays(TODAY, -7) || process.env.FORCE_BACKUP;
  if (!GIST_TOKEN || !due) return;
  const files = {};
  for (const c of await db.listCollections()) files[`ultimo/${c.id}.json`] = JSON.stringify(await dumpCollection(c));
  files['ultimo/_info.json'] = JSON.stringify({ fecha: new Date().toISOString(), colecciones: Object.keys(files).length, documentos: stats.backupDocs }, null, 2);
  // Un solo commit con todos los archivos (API de Git de GitHub)
  const ref = await gistApi('GET', `/repos/${BACKUP_REPO}/git/ref/heads/main`);
  const parent = await gistApi('GET', `/repos/${BACKUP_REPO}/git/commits/${ref.object.sha}`);
  const tree = [];
  for (const [path, content] of Object.entries(files)) {
    const blob = await gistApi('POST', `/repos/${BACKUP_REPO}/git/blobs`, { content: Buffer.from(content).toString('base64'), encoding: 'base64' });
    tree.push({ path, mode: '100644', type: 'blob', sha: blob.sha });
  }
  const newTree = await gistApi('POST', `/repos/${BACKUP_REPO}/git/trees`, { base_tree: parent.tree.sha, tree });
  const commit = await gistApi('POST', `/repos/${BACKUP_REPO}/git/commits`, { message: `Copia de seguridad ${TODAY}`, tree: newTree.sha, parents: [parent.sha] });
  await gistApi('PATCH', `/repos/${BACKUP_REPO}/git/refs/heads/main`, { sha: commit.sha });
  await markDone('lastBackup', TODAY);
}

// ---------------- Limpieza diaria ----------------
// Solo cosas de paso: avisos, mensajes del chat, alertas, correos ya enviados y marcas de recordatorios.
// Nunca toca grilla, eventos, vacaciones, horas extras, comprobantes ni nada de gestión.
async function cleanup() {
  // Una vez por día (la primera pasada del día), o si se fuerza.
  if (STATE.lastCleanup === TODAY && !process.env.FORCE_CLEANUP) return;
  const ago = (days) => admin.firestore.Timestamp.fromDate(new Date(Date.now() - days * 864e5));
  const rules = [
    ['notifications', 'createdAt', 90], // avisos de más de 3 meses
    ['chat', 'createdAt', 180], // mensajes del chat de más de 6 meses
    ['alerts', 'createdAt', 60], // alertas de último momento de más de 2 meses
    ['mail', 'createdAt', 30], // correos ya despachados
    ['reminders_sent', 'at', 180], // marcas internas de recordatorios
    ['client_errors', 'at', 60], // errores de pantalla ya viejos
  ];
  for (const [col, field, days] of rules) {
    for (let round = 0; round < 5; round++) {
      const docs = (await db.collection(col).where(field, '<', ago(days)).limit(400).get()).docs;
      if (!docs.length) break;
      const b = db.batch();
      docs.forEach((d) => b.delete(d.ref));
      await b.commit();
      stats.cleaned += docs.length;
    }
  }
  await markDone('lastCleanup', TODAY);
}

// ---------------- Comunicados programados ----------------
// La coordinación deja un comunicado (o encuesta) listo en "scheduled_announcements" con fecha y hora;
// a partir de ese momento se publica en Novedades y se avisa a todo el equipo. Se publica una sola vez.
async function scheduledAnnouncements() {
  const due = (await snap(db.collection('scheduled_announcements').where('published', '==', false))).filter(
    (a) => a.publishDate < TODAY || (a.publishDate === TODAY && (a.publishTime || '00:00') <= NOW.hhmm)
  );
  for (const a of due) {
    const data = { title: a.title, body: a.body || '', pinned: Boolean(a.pinned), createdBy: a.createdBy, createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp() };
    if (a.pollOptions?.length >= 2) data.poll = { options: a.pollOptions, closed: false };
    const ref = await db.collection('announcements').add(data);
    const batch = db.batch();
    for (const u of team)
      batch.set(db.collection('notifications').doc(), {
        userId: u.id,
        type: 'announcement',
        title: data.poll ? `📊 Encuesta: ${a.title}` : `📣 ${a.title}`,
        body: (a.body || '').length > 280 ? `${a.body.slice(0, 277)}…` : a.body || '',
        link: '/novedades',
        read: false,
        createdAt: FieldValue.serverTimestamp(),
      });
    batch.update(db.collection('scheduled_announcements').doc(a.id), { published: true, publishedAt: FieldValue.serverTimestamp(), announcementId: ref.id });
    await batch.commit();
    stats.reminders += team.length;
  }
}

// ---------------- Mantener vivo el proceso ----------------
// GitHub pausa los procesos programados de repos públicos sin actividad en 60 días:
// el día 1 de cada mes se deja registrada la última ejecución en este mismo repositorio.
async function keepAlive() {
  const repo = process.env.GITHUB_REPOSITORY;
  // Una vez por mes.
  if (!GIST_TOKEN || !repo || STATE.lastKeepAlive === TODAY.slice(0, 7)) return;
  const path = `/repos/${repo}/contents/ultima-actividad.txt`;
  let sha;
  try {
    sha = (await gistApi('GET', path)).sha;
  } catch {
    /* todavía no existe */
  }
  await gistApi('PUT', path, { message: `Actividad ${TODAY}`, content: Buffer.from(`Última actividad: ${TODAY}\n`).toString('base64'), sha });
  await markDone('lastKeepAlive', TODAY.slice(0, 7));
}

const steps = { teamCalendar, reminders, projectDocReminders, capsuleReminders, performance, overtimeSuggestions, accountCoverage, holidayEve, gapAlerts, taskHandover, postitReminders, weeklySummary, pushPending, calendars, syncDevices, backup, cleanup, keepAlive, scheduledAnnouncements };
let failed = false;
for (const [k, fn] of Object.entries(steps)) {
  // Calendarios y dispositivos: una vez por hora como máximo (la primera pasada de cada hora) o si se fuerza.
  if ((k === 'calendars' || k === 'syncDevices' || k === 'teamCalendar') && STATE.calendarsHour === HOUR_KEY && !process.env.FORCE_CALENDARS) continue;
  try {
    await fn();
  } catch (e) {
    failed = true;
    console.error(`Error en ${k}: ${e.message}`);
  }
}
if (STATE.calendarsHour !== HOUR_KEY) await markDone('calendarsHour', HOUR_KEY);
console.log(`Hora AR ${TODAY} ${NOW.hhmm} · recordatorios ${stats.reminders} · push ${stats.pushes} (fallidos ${stats.pushFail}, bajas ${stats.subsRemoved}) · calendarios ${stats.calendars} · respaldo ${stats.backupDocs} docs · limpieza ${stats.cleaned}`);
await Promise.all(admin.apps.map((a) => a.delete()));
if (failed) process.exit(1);
