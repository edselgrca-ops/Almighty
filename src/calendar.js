// Church calendar helpers: liturgical season and notable feasts for a given date.
// Follows the Roman (Catholic) general calendar in simplified form; seasons are shared
// with most Western Christian traditions.

function easterSunday(year) {
  // Anonymous Gregorian algorithm
  const a = year % 19, b = Math.floor(year / 100), c = year % 100;
  const d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return utc(year, month, day);
}

const DAY = 86400000;
const utc = (y, m, d) => Date.UTC(y, m - 1, d);
const addDays = (t, n) => t + n * DAY;
const sameDay = (a, b) => a === b;

function firstSundayOfAdvent(year) {
  const christmas = utc(year, 12, 25);
  const dow = new Date(christmas).getUTCDay(); // 0 = Sunday
  const sundayBefore = addDays(christmas, -(dow === 0 ? 7 : dow));
  return addDays(sundayBefore, -21);
}

function baptismOfTheLord(year) {
  // Sunday after 6 January
  const epiphany = utc(year, 1, 6);
  const dow = new Date(epiphany).getUTCDay();
  return addDays(epiphany, 7 - dow);
}

const FIXED_FEASTS = {
  '01-01': 'the Solemnity of Mary, Mother of God',
  '01-06': 'the Epiphany of the Lord',
  '02-02': 'the Presentation of the Lord',
  '02-11': 'Our Lady of Lourdes',
  '03-19': 'Saint Joseph',
  '03-25': 'the Annunciation of the Lord',
  '06-24': 'the Nativity of Saint John the Baptist',
  '06-29': 'Saints Peter and Paul',
  '08-06': 'the Transfiguration of the Lord',
  '08-15': 'the Assumption of the Blessed Virgin Mary',
  '09-08': 'the Nativity of the Blessed Virgin Mary',
  '09-14': 'the Exaltation of the Holy Cross',
  '10-04': 'Saint Francis of Assisi',
  '11-01': 'All Saints',
  '11-02': 'All Souls',
  '12-08': 'the Immaculate Conception',
  '12-12': 'Our Lady of Guadalupe',
  '12-24': 'Christmas Eve',
  '12-25': 'Christmas, the Nativity of the Lord',
  '12-26': 'Saint Stephen',
};

/**
 * @param {string} isoDate YYYY-MM-DD (the visitor's local date)
 * @returns {{ season: string, feast: string|null, weekday: string, label: string }}
 */
export function churchDay(isoDate) {
  const [y, m, d] = isoDate.split('-').map(Number);
  const t = utc(y, m, d);
  const weekday = new Date(t).toLocaleDateString('en-GB', { weekday: 'long', timeZone: 'UTC' });

  const easter = easterSunday(y);
  const ashWed = addDays(easter, -46);
  const palmSun = addDays(easter, -7);
  const pentecost = addDays(easter, 49);
  const advent = firstSundayOfAdvent(y);
  const christKing = addDays(advent, -7);

  const movable = [
    [ashWed, 'Ash Wednesday'],
    [palmSun, 'Palm Sunday'],
    [addDays(easter, -3), 'Holy Thursday'],
    [addDays(easter, -2), 'Good Friday'],
    [addDays(easter, -1), 'Holy Saturday'],
    [easter, 'Easter Sunday, the Resurrection of the Lord'],
    [addDays(easter, 7), 'Divine Mercy Sunday'],
    [addDays(easter, 39), 'the Ascension of the Lord'],
    [pentecost, 'Pentecost'],
    [addDays(easter, 56), 'the Most Holy Trinity'],
    [addDays(easter, 60), 'the Most Holy Body and Blood of Christ'],
    [addDays(easter, 68), 'the Most Sacred Heart of Jesus'],
    [christKing, 'Christ the King'],
    [baptismOfTheLord(y), 'the Baptism of the Lord'],
  ];
  let feast = null;
  for (const [day, name] of movable) if (sameDay(day, t)) { feast = name; break; }
  if (!feast) feast = FIXED_FEASTS[`${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`] || null;

  let season;
  if (t >= advent && t < utc(y, 12, 25)) season = 'Advent';
  else if (t >= utc(y, 12, 25) || t <= baptismOfTheLord(y)) season = 'Christmas';
  else if (t >= ashWed && t < palmSun) season = 'Lent';
  else if (t >= palmSun && t < easter) season = 'Holy Week';
  else if (t >= easter && t <= pentecost) season = 'Easter';
  else season = 'Ordinary Time';

  return { season, feast, weekday, label: feast ? `${weekday}, ${feast}` : `${weekday} in ${seasonPhrase(season)}` };
}

export function seasonPhrase(season) {
  return {
    Advent: 'Advent',
    Christmas: 'the Christmas season',
    Lent: 'Lent',
    'Holy Week': 'Holy Week',
    Easter: 'the Easter season',
    'Ordinary Time': 'Ordinary Time',
  }[season] || season;
}

export function partOfDay(hour) {
  if (hour >= 5 && hour < 12) return 'morning';
  if (hour >= 12 && hour < 17) return 'afternoon';
  if (hour >= 17 && hour < 21) return 'evening';
  return 'night';
}
