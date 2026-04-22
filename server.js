const express = require('express');
const multer = require('multer');
const axios = require('axios');
const path = require('path');

const app = express();
const upload = multer({ storage: multer.memoryStorage() });
const PORT = process.env.PORT || 3007;

const ORG_ID = 782286;
const ADMIN_USER_ID = 17297734;
const TZ_OFFSET = '-04:00'; // EDT; will shift to -05:00 in winter but games are spring/fall

// CSV field name → { locId, posId, durationMin }
const FIELD_MAP = {
  'Parkview Field 1':  { locId: 29549644, posId: 17297739, duration: 75 },
  'Parkview Field 2':  { locId: 29549652, posId: 17297740, duration: 75 },
  'Parkview Field 3':  { locId: 29549658, posId: 17297738, duration: 75 },
  'Parkview Field 4':  { locId: 29549663, posId: 17297741, duration: 90 },
  'Twin Fields':                        { locId: 17297885, posId: 17297741, duration: 90 },
  'Mayfield High School Twin Fields':   { locId: 17297885, posId: 17297741, duration: 90 },
  'Innovation Field':                   { locId: 18383678, posId: 17297738, duration: 75 },
  'Innovation Fields':                  { locId: 18430419, posId: 17297738, duration: 75 },
  'Mayfield High School Innovation Field': { locId: 18383678, posId: 17297738, duration: 75 },
};

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// ── Helpers ──────────────────────────────────────────────────────────────────

function slingHeaders(token) {
  return {
    Authorization: token,
    Accept: 'application/json, text/plain, */*',
    'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  };
}

function parseGameTime(dateStr, timeStr) {
  // "4/25/2026", "8:00 AM" → "2026-04-25T08:00:00-04:00"
  const [month, day, year] = dateStr.split('/');
  const [timePart, meridiem] = timeStr.split(' ');
  let [hours, minutes] = timePart.split(':').map(Number);
  if (meridiem === 'PM' && hours !== 12) hours += 12;
  if (meridiem === 'AM' && hours === 12) hours = 0;
  const pad = n => String(n).padStart(2, '0');
  return `${year}-${pad(month)}-${pad(day)}T${pad(hours)}:${pad(minutes)}:00${TZ_OFFSET}`;
}

function addMinutes(isoStr, minutes) {
  // Use UTC arithmetic to avoid server timezone affecting the result
  const offsetMatch = isoStr.match(/([-+]\d{2}:\d{2})$/);
  const offsetStr = offsetMatch ? offsetMatch[1] : TZ_OFFSET;
  const sign = offsetStr[0] === '-' ? -1 : 1;
  const offsetMs = sign * (parseInt(offsetStr.slice(1, 3)) * 60 + parseInt(offsetStr.slice(4))) * 60000;

  const utcMs = new Date(isoStr).getTime() + minutes * 60000;
  const localMs = utcMs + offsetMs;
  const d = new Date(localMs);
  const pad = n => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth()+1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:00${offsetStr}`;
}

function parseCSV(text) {
  const lines = text.trim().split(/\r?\n/);
  const headers = lines[0].split(',').map(h => h.trim());
  return lines.slice(1).map(line => {
    // Handle commas within quoted fields
    const values = [];
    let cur = '', inQuote = false;
    for (const ch of line) {
      if (ch === '"') { inQuote = !inQuote; }
      else if (ch === ',' && !inQuote) { values.push(cur.trim()); cur = ''; }
      else { cur += ch; }
    }
    values.push(cur.trim());
    return Object.fromEntries(headers.map((h, i) => [h, values[i] ?? '']));
  });
}

function parseGames(csvText) {
  const rows = parseCSV(csvText);
  const games = [], skipped = [];

  for (const row of rows) {
    const status = (row['Game Status'] || '').trim().toLowerCase();
    const field = (row['Field'] || '').trim();

    if (status === 'canceled') {
      skipped.push({ reason: 'canceled', field, date: row['Date'], time: row['Time'], home: row['Home'], away: row['Away'] });
      continue;
    }
    if (!FIELD_MAP[field]) {
      skipped.push({ reason: 'away', field, date: row['Date'], time: row['Time'], home: row['Home'], away: row['Away'] });
      continue;
    }

    const { locId, posId, duration } = FIELD_MAP[field];
    const dtstart = parseGameTime(row['Date'], row['Time']);
    const dtend = addMinutes(dtstart, duration);

    games.push({
      gameId: row['id'],
      home: row['Home'].trim(),
      away: row['Away'].trim(),
      field,
      date: row['Date'],
      time: row['Time'],
      dtstart,
      dtend,
      locId,
      posId,
    });
  }

  return { games, skipped };
}

function isCovered(game, shifts) {
  for (const s of shifts) {
    if (s.location?.id !== game.locId) continue;
    if (!['published', 'planning'].includes(s.status)) continue;
    if (s.dtstart <= game.dtstart && s.dtstart < game.dtend && s.dtend > game.dtstart) {
      if (new Date(s.dtstart) <= new Date(game.dtstart) && new Date(s.dtend) > new Date(game.dtstart)) {
        return true;
      }
    }
  }
  return false;
}

async function fetchShifts(token, dates) {
  const sorted = [...dates].sort();
  const range = sorted.length === 1 ? sorted[0] : `${sorted[0]}/${sorted[sorted.length - 1]}`;
  const url = `https://api.getsling.com/calendar/${ORG_ID}/users/${ADMIN_USER_ID}?dates=${range}`;
  const { data } = await axios.get(url, { headers: slingHeaders(token) });
  return data;
}

// ── Routes ────────────────────────────────────────────────────────────────────

app.post('/api/check', upload.single('csv'), async (req, res) => {
  try {
    const token = req.body.token || '';
    if (!token) return res.status(400).json({ error: 'API token required' });
    if (!req.file) return res.status(400).json({ error: 'CSV file required' });

    const csvText = req.file.buffer.toString('utf-8');
    const { games, skipped } = parseGames(csvText);

    if (!games.length) return res.json({ games: [], skipped, shifts: [] });

    // Unique YYYY-MM-DD dates
    const dates = [...new Set(games.map(g => g.dtstart.slice(0, 10)))];
    const shifts = await fetchShifts(token, dates);

    const results = games
      .sort((a, b) => a.dtstart.localeCompare(b.dtstart) || a.field.localeCompare(b.field))
      .map(g => ({ ...g, covered: isCovered(g, shifts) }));

    res.json({ games: results, skipped });
  } catch (err) {
    const msg = err.response?.data?.message || err.message;
    res.status(500).json({ error: msg });
  }
});

app.post('/api/create-shift', async (req, res) => {
  try {
    const { token, game } = req.body;
    if (!token || !game) return res.status(400).json({ error: 'token and game required' });

    const payload = [{
      dtstart: game.dtstart,
      dtend: game.dtend,
      location: { id: game.locId },
      position: { id: game.posId },
    }];

    const { data } = await axios.post(
      'https://api.getsling.com/shifts/bulk',
      payload,
      { headers: { ...slingHeaders(token), 'Content-Type': 'application/json' } }
    );

    const shiftId = data[0]?.id;
    res.json({ success: true, shiftId });
  } catch (err) {
    const msg = err.response?.data?.message || err.message;
    res.status(500).json({ error: msg });
  }
});

app.listen(PORT, () => console.log(`sling-coverage running on port ${PORT}`));
