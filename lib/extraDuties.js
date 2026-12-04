// Funciones adicionales: reemplazos que la empresa le pide a alguien del equipo en otro sector
// (ej. "Informativo de Radio 2, 13.30 a 17.30, del 11/1 al 19/2"). No reemplazan el turno de Redes:
// se suman, y a veces se hacen al mismo tiempo. (Copia idéntica en worker/lib/extraDuties.js)

export const DUTY_SECTORS = ['El Tres TV', 'Radio 2', 'FM Vida', 'Rosario3', 'Producción', 'Otro'];
export const WEEK_KEYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
export const WEEK_SHORT = { mon: 'Lun', tue: 'Mar', wed: 'Mié', thu: 'Jue', fri: 'Vie', sat: 'Sáb', sun: 'Dom' };

/** 'YYYY-MM-DD' → 'mon'…'sun' */
export const weekKeyOf = (iso) => WEEK_KEYS[(new Date(`${iso}T12:00:00`).getDay() + 6) % 7];

/** ¿Esa función adicional toca ese día? (dentro del rango y, si eligió días, uno de esos días) */
export const dutyOnDate = (d, date) => d.startDate <= date && d.endDate >= date && (!(d.days || []).length || d.days.includes(weekKeyOf(date)));

/** Aprobada por el jefe (las viejas sin estado cuentan como aprobadas). Solo esas van a Horarios y calendarios. */
export const dutyApproved = (d) => !d.status || d.status === 'approved';

/** Funciones adicionales aprobadas de una persona en una fecha. */
export const dutiesOn = (list, uid, date) => (list || []).filter((d) => d.userId === uid && dutyApproved(d) && dutyOnDate(d, date)).sort((a, b) => (a.start || '').localeCompare(b.start || ''));

const mins = (t) => {
  const [h, m] = (t || '0:0').split(':').map(Number);
  return h * 60 + m;
};
/** ¿Se superpone con el turno de Redes de ese día? (las hace al mismo tiempo) */
export function overlapsShift(d, cell) {
  if (!cell?.start || !cell?.end || !d.start || !d.end) return false;
  const a1 = mins(d.start);
  let a2 = mins(d.end);
  const b1 = mins(cell.start);
  let b2 = mins(cell.end);
  if (a2 <= a1) a2 += 1440;
  if (b2 <= b1) b2 += 1440;
  return a1 < b2 && b1 < a2;
}

/** "Lun a vie" / "Sáb" / "Todos los días" */
export function daysText(days) {
  const ds = days || [];
  if (!ds.length || ds.length === 7) return 'Todos los días';
  if (ds.length === 5 && ['mon', 'tue', 'wed', 'thu', 'fri'].every((k) => ds.includes(k))) return 'Lun a vie';
  return WEEK_KEYS.filter((k) => ds.includes(k)).map((k) => WEEK_SHORT[k]).join(', ');
}
