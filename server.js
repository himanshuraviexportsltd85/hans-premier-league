const express = require('express');
const { Pool } = require('pg');
const path = require('path');
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'hpl-admin-123';
const DATABASE_URL = process.env.DATABASE_URL;

if (!DATABASE_URL) {
  console.warn('Warning: DATABASE_URL is not set. Set DATABASE_URL to your Supabase PostgreSQL connection string.');
}

const pool = new Pool({
  connectionString: DATABASE_URL,
  ssl: DATABASE_URL ? { rejectUnauthorized: false } : false
});

async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS teams (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      captain TEXT DEFAULT '',
      created_at TEXT DEFAULT CURRENT_TIMESTAMP::text
    );

    CREATE TABLE IF NOT EXISTS players (
      id SERIAL PRIMARY KEY,
      team_id INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      role TEXT DEFAULT 'Player'
    );

    CREATE TABLE IF NOT EXISTS matches (
      id SERIAL PRIMARY KEY,
      team_a INTEGER NOT NULL REFERENCES teams(id),
      team_b INTEGER NOT NULL REFERENCES teams(id),
      match_date TEXT DEFAULT '',
      match_time TEXT DEFAULT '',
      venue TEXT DEFAULT '',
      overs INTEGER DEFAULT 20,
      status TEXT DEFAULT 'Upcoming',
      a_runs INTEGER DEFAULT 0,
      a_wickets INTEGER DEFAULT 0,
      a_overs TEXT DEFAULT '0.0',
      b_runs INTEGER DEFAULT 0,
      b_wickets INTEGER DEFAULT 0,
      b_overs TEXT DEFAULT '0.0',
      winner INTEGER,
      result TEXT DEFAULT '',
      stage TEXT DEFAULT 'League',
      innings1_done INTEGER DEFAULT 0,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP::text
    );

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT
    );

    CREATE TABLE IF NOT EXISTS ball_events (
      id SERIAL PRIMARY KEY,
      match_id INTEGER NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
      innings INTEGER NOT NULL,
      runs INTEGER NOT NULL DEFAULT 0,
      extras INTEGER NOT NULL DEFAULT 0,
      wicket INTEGER NOT NULL DEFAULT 0,
      legal_ball INTEGER NOT NULL DEFAULT 1,
      note TEXT DEFAULT '',
      created_at TEXT DEFAULT CURRENT_TIMESTAMP::text
    );
  `);

  await pool.query("ALTER TABLE matches ADD COLUMN IF NOT EXISTS stage TEXT DEFAULT 'League'");
  await pool.query("ALTER TABLE matches ADD COLUMN IF NOT EXISTS innings1_done INTEGER DEFAULT 0");

  await pool.query(`
    INSERT INTO settings (key, value) VALUES ('tournament_name', 'HANS PREMIER LEAGUE')
    ON CONFLICT (key) DO NOTHING
  `);
  await pool.query(`
    INSERT INTO settings (key, value) VALUES ('format', 'T20')
    ON CONFLICT (key) DO NOTHING
  `);
}

const sessions = new Set();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

function auth(req, res, next) {
  const token = (req.headers.authorization || '').replace(/^Bearer\s+/, '');
  if (!sessions.has(token)) return res.status(401).json({ error: 'Admin login required' });
  next();
}

app.post('/api/login', (req, res) => {
  if ((req.body.password || '') !== ADMIN_PASSWORD) {
    return res.status(401).json({ error: 'Incorrect password' });
  }
  const token = crypto.randomBytes(24).toString('hex');
  sessions.add(token);
  res.json({ token });
});

async function buildPoints() {
  const teamsRes = await pool.query('SELECT * FROM teams ORDER BY name');
  const doneRes = await pool.query("SELECT * FROM matches WHERE status = 'Completed' AND stage = 'League'");
  const teams = teamsRes.rows;
  const done = doneRes.rows;

  const rows = teams.map((t) => ({
    id: t.id,
    name: t.name,
    played: 0,
    won: 0,
    lost: 0,
    tied: 0,
    points: 0,
    forRuns: 0,
    againstRuns: 0,
    forBalls: 0,
    againstBalls: 0
  }));

  const ballsToCount = (overs, quota, allOut) => {
    if (allOut) return quota * 6;
    const z = String(overs || '0.0').split('.').map(Number);
    return (z[0] || 0) * 6 + Math.min(5, z[1] || 0);
  };

  for (const m of done) {
    const a = rows.find((x) => x.id === m.team_a);
    const b = rows.find((x) => x.id === m.team_b);
    if (!a || !b) continue;

    const quota = Number(m.overs) || 20;
    const ab = ballsToCount(m.a_overs, quota, Number(m.a_wickets) >= 10);
    const bb = ballsToCount(m.b_overs, quota, Number(m.b_wickets) >= 10);
    const aRuns = Number(m.a_runs) || 0;
    const bRuns = Number(m.b_runs) || 0;

    a.played++;
    b.played++;
    a.forRuns += aRuns;
    a.againstRuns += bRuns;
    b.forRuns += bRuns;
    b.againstRuns += aRuns;
    a.forBalls += ab;
    a.againstBalls += bb;
    b.forBalls += bb;
    b.againstBalls += ab;

    if (Number(m.winner) === Number(a.id)) {
      a.won++;
      a.points += 2;
      b.lost++;
    } else if (Number(m.winner) === Number(b.id)) {
      b.won++;
      b.points += 2;
      a.lost++;
    } else {
      a.tied++;
      b.tied++;
      a.points++;
      b.points++;
    }
  }

  rows.forEach((x) => {
    const rate1 = x.forBalls ? x.forRuns / (x.forBalls / 6) : 0;
    const rate2 = x.againstBalls ? x.againstRuns / (x.againstBalls / 6) : 0;
    x.nrr = (rate1 - rate2).toFixed(3);
  });

  return rows.sort((a, b) => b.points - a.points || Number(b.nrr) - Number(a.nrr));
}

app.get('/api/data', async (req, res) => {
  try {
    const [teamsRes, playersRes, matchesRes, settingsRes, ballsRes] = await Promise.all([
      pool.query('SELECT * FROM teams ORDER BY name'),
      pool.query('SELECT * FROM players ORDER BY name'),
      pool.query(`
        SELECT m.*, a.name AS team_a_name, b.name AS team_b_name
        FROM matches m
        JOIN teams a ON a.id = m.team_a
        JOIN teams b ON b.id = m.team_b
        ORDER BY m.match_date, m.match_time, m.id
      `),
      pool.query('SELECT key, value FROM settings'),
      pool.query('SELECT * FROM ball_events ORDER BY id')
    ]);

    const settings = Object.fromEntries(settingsRes.rows.map((x) => [x.key, x.value]));
    res.json({
      teams: teamsRes.rows,
      players: playersRes.rows,
      matches: matchesRes.rows,
      settings,
      balls: ballsRes.rows
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Database error loading data' });
  }
});

app.post('/api/settings', auth, async (req, res) => {
  try {
    for (const [k, v] of Object.entries(req.body || {})) {
      if (['tournament_name', 'format'].includes(k)) {
        await pool.query(
          `INSERT INTO settings (key, value) VALUES ($1, $2)
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
          [k, String(v)]
        );
      }
    }
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to update settings' });
  }
});

app.post('/api/teams', auth, async (req, res) => {
  const name = String(req.body.name || '').trim();
  if (!name) return res.status(400).json({ error: 'Team name is required' });
  try {
    const r = await pool.query(
      'INSERT INTO teams (name, captain) VALUES ($1, $2) RETURNING id',
      [name, String(req.body.captain || '')]
    );
    res.json({ id: r.rows[0].id });
  } catch (e) {
    res.status(400).json({ error: 'Team name already exists or is invalid' });
  }
});

app.delete('/api/teams/:id', auth, async (req, res) => {
  const id = Number(req.params.id);
  try {
    await pool.query('DELETE FROM players WHERE team_id = $1', [id]);
    const linkedRes = await pool.query(
      'SELECT COUNT(*)::int AS n FROM matches WHERE team_a = $1 OR team_b = $1',
      [id]
    );
    if (linkedRes.rows[0].n > 0) {
      return res.status(400).json({ error: 'This team is used in fixtures. Delete its matches first.' });
    }
    await pool.query('DELETE FROM teams WHERE id = $1', [id]);
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to delete team' });
  }
});

app.post('/api/players', auth, async (req, res) => {
  const name = String(req.body.name || '').trim();
  const team = Number(req.body.team_id);
  if (!name || !team) {
    return res.status(400).json({ error: 'Select a team and enter player name' });
  }
  try {
    const teamCheck = await pool.query('SELECT id FROM teams WHERE id = $1', [team]);
    if (!teamCheck.rows.length) {
      return res.status(400).json({ error: 'Select a team and enter player name' });
    }
    const r = await pool.query(
      'INSERT INTO players (team_id, name, role) VALUES ($1, $2, $3) RETURNING id',
      [team, name, String(req.body.role || 'Player')]
    );
    res.json({ id: r.rows[0].id });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to add player' });
  }
});

app.delete('/api/players/:id', auth, async (req, res) => {
  try {
    await pool.query('DELETE FROM players WHERE id = $1', [Number(req.params.id)]);
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to delete player' });
  }
});

app.post('/api/matches', auth, async (req, res) => {
  const a = Number(req.body.team_a);
  const b = Number(req.body.team_b);
  const overs = Math.max(1, Math.min(50, Number(req.body.overs) || 20));
  if (!a || !b || a === b) {
    return res.status(400).json({ error: 'Choose two different valid teams' });
  }
  try {
    const check = await pool.query('SELECT id FROM teams WHERE id = ANY($1::int[])', [[a, b]]);
    if (check.rows.length < 2) {
      return res.status(400).json({ error: 'Choose two different valid teams' });
    }
    const r = await pool.query(
      `INSERT INTO matches (team_a, team_b, match_date, match_time, venue, overs)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [a, b, req.body.match_date || '', req.body.match_time || '', String(req.body.venue || ''), overs]
    );
    res.json({ id: r.rows[0].id });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to create match' });
  }
});

app.delete('/api/matches/:id', auth, async (req, res) => {
  try {
    await pool.query('DELETE FROM matches WHERE id = $1', [Number(req.params.id)]);
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to delete match' });
  }
});

app.patch('/api/matches/:id', auth, async (req, res) => {
  try {
    const mRes = await pool.query('SELECT * FROM matches WHERE id = $1', [Number(req.params.id)]);
    const m = mRes.rows[0];
    if (!m) return res.status(404).json({ error: 'Match not found' });

    const allowed = ['a_runs', 'a_wickets', 'a_overs', 'b_runs', 'b_wickets', 'b_overs', 'status', 'winner', 'result'];
    const vals = allowed.map((k) => (req.body[k] === undefined ? m[k] : req.body[k]));
    const setClause = allowed.map((k, idx) => `${k} = $${idx + 1}`).join(', ');

    await pool.query(`UPDATE matches SET ${setClause} WHERE id = $${allowed.length + 1}`, [...vals, m.id]);

    if (m.stage === 'Semi Final' && req.body.status === 'Completed' && req.body.winner) {
      const remRes = await pool.query("SELECT COUNT(*)::int AS n FROM matches WHERE stage = 'Semi Final' AND status != 'Completed'");
      const finRes = await pool.query("SELECT COUNT(*)::int AS n FROM matches WHERE stage = 'Final'");
      if (remRes.rows[0].n === 0 && finRes.rows[0].n === 0) {
        const winnersRes = await pool.query("SELECT winner FROM matches WHERE stage = 'Semi Final' ORDER BY id");
        const winners = winnersRes.rows.map((x) => x.winner);
        if (winners.length === 2 && winners[0] && winners[1]) {
          await pool.query(
            `INSERT INTO matches (team_a, team_b, match_date, match_time, venue, overs, stage)
             VALUES ($1, $2, CURRENT_DATE::text, '18:00', '', $3, 'Final')`,
            [winners[0], winners[1], m.overs]
          );
        }
      }
    }

    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to update match' });
  }
});

app.post('/api/fixtures/round-robin', auth, async (req, res) => {
  try {
    const teamsRes = await pool.query('SELECT id FROM teams ORDER BY id');
    const teams = teamsRes.rows.map((x) => x.id);
    if (teams.length < 2) return res.status(400).json({ error: 'Add at least two teams first' });

    if (req.body.clear) {
      await pool.query("DELETE FROM matches WHERE status = 'Upcoming'");
    }

    const rounds = teams.length % 2 ? teams.concat([null]) : teams.slice();
    const n = rounds.length;
    const start = req.body.start_date || new Date().toISOString().slice(0, 10);
    const overs = Number(req.body.overs) || 20;

    for (let r = 0; r < n - 1; r++) {
      for (let i = 0; i < n / 2; i++) {
        const a = rounds[i];
        const b = rounds[n - 1 - i];
        if (a && b) {
          const d = new Date(start + 'T12:00:00');
          d.setDate(d.getDate() + r);
          await pool.query(
            `INSERT INTO matches (team_a, team_b, match_date, match_time, venue, overs)
             VALUES ($1, $2, $3, $4, '', $5)`,
            [a, b, d.toISOString().slice(0, 10), req.body.match_time || '10:00', overs]
          );
        }
      }
      rounds.splice(1, 0, rounds.pop());
    }

    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to generate round-robin fixtures' });
  }
});

app.get('/api/matches/:id/balls', async (req, res) => {
  try {
    const r = await pool.query('SELECT * FROM ball_events WHERE match_id = $1 ORDER BY id', [Number(req.params.id)]);
    res.json(r.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch ball events' });
  }
});

app.post('/api/matches/:id/balls', auth, async (req, res) => {
  const id = Number(req.params.id);
  try {
    const mRes = await pool.query('SELECT * FROM matches WHERE id = $1', [id]);
    if (!mRes.rows.length) return res.status(404).json({ error: 'Match not found' });

    const innings = Number(req.body.innings);
    if (![1, 2].includes(innings)) return res.status(400).json({ error: 'Select innings 1 or 2' });

    const runs = Math.max(0, Math.min(6, Number(req.body.runs) || 0));
    const extras = Math.max(0, Math.min(7, Number(req.body.extras) || 0));
    const wicket = req.body.wicket ? 1 : 0;
    const legal = req.body.legal_ball === false ? 0 : 1;

    await pool.query(
      `INSERT INTO ball_events (match_id, innings, runs, extras, wicket, legal_ball, note)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [id, innings, runs, extras, wicket, legal, String(req.body.note || '')]
    );

    const evRes = await pool.query(
      'SELECT * FROM ball_events WHERE match_id = $1 AND innings = $2 ORDER BY id',
      [id, innings]
    );
    const events = evRes.rows;
    const total = events.reduce((a, x) => a + Number(x.runs) + Number(x.extras), 0);
    const wkts = events.reduce((a, x) => a + Number(x.wicket), 0);
    const balls = events.reduce((a, x) => a + Number(x.legal_ball), 0);
    const ov = Math.floor(balls / 6) + '.' + (balls % 6);
    const prefix = innings === 1 ? 'a' : 'b';

    await pool.query(
      `UPDATE matches SET ${prefix}_runs = $1, ${prefix}_wickets = $2, ${prefix}_overs = $3, status = 'Live' WHERE id = $4`,
      [total, wkts, ov, id]
    );

    res.json({ ok: true, score: { runs: total, wickets: wkts, overs: ov, balls } });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to record delivery' });
  }
});

app.delete('/api/matches/:id/balls/last', auth, async (req, res) => {
  const id = Number(req.params.id);
  const innings = Number(req.query.innings);
  try {
    const lastRes = await pool.query(
      'SELECT id FROM ball_events WHERE match_id = $1 AND innings = $2 ORDER BY id DESC LIMIT 1',
      [id, innings]
    );
    if (!lastRes.rows.length) return res.status(404).json({ error: 'No delivery to undo' });

    await pool.query('DELETE FROM ball_events WHERE id = $1', [lastRes.rows[0].id]);

    const evRes = await pool.query(
      'SELECT * FROM ball_events WHERE match_id = $1 AND innings = $2 ORDER BY id',
      [id, innings]
    );
    const ev = evRes.rows;
    const total = ev.reduce((a, x) => a + Number(x.runs) + Number(x.extras), 0);
    const wkts = ev.reduce((a, x) => a + Number(x.wicket), 0);
    const balls = ev.reduce((a, x) => a + Number(x.legal_ball), 0);
    const ov = Math.floor(balls / 6) + '.' + (balls % 6);
    const p = innings === 1 ? 'a' : 'b';

    await pool.query(
      `UPDATE matches SET ${p}_runs = $1, ${p}_wickets = $2, ${p}_overs = $3 WHERE id = $4`,
      [total, wkts, ov, id]
    );

    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to undo delivery' });
  }
});

app.post('/api/fixtures/playoffs', auth, async (req, res) => {
  try {
    const rows = await buildPoints();
    if (rows.length < 4) return res.status(400).json({ error: 'At least four teams are required' });

    const existsRes = await pool.query("SELECT COUNT(*)::int AS n FROM matches WHERE stage IN ('Semi Final', 'Final')");
    if (existsRes.rows[0].n > 0) {
      return res.status(400).json({ error: 'Playoff fixtures already exist. Delete them before generating again.' });
    }

    const top = rows.slice(0, 4);
    const date = req.body.start_date || new Date().toISOString().slice(0, 10);
    const overs = Number(req.body.overs) || 20;
    const venue = String(req.body.venue || '');

    const s1Res = await pool.query(
      `INSERT INTO matches (team_a, team_b, match_date, match_time, venue, overs, stage)
       VALUES ($1, $2, $3, '10:00', $4, $5, 'Semi Final') RETURNING id`,
      [top[0].id, top[3].id, date, venue, overs]
    );
    const s2Res = await pool.query(
      `INSERT INTO matches (team_a, team_b, match_date, match_time, venue, overs, stage)
       VALUES ($1, $2, $3, '14:00', $4, $5, 'Semi Final') RETURNING id`,
      [top[1].id, top[2].id, date, venue, overs]
    );

    res.json({
      ok: true,
      semi_finals: [s1Res.rows[0].id, s2Res.rows[0].id],
      qualified: top.map((x) => x.name),
      note: 'Final fixture is created after both semi-finals are completed.'
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to create playoff fixtures' });
  }
});

app.get('/api/points', async (req, res) => {
  try {
    res.json(await buildPoints());
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to calculate points table' });
  }
});

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

initDb()
  .then(() => {
    app.listen(PORT, () => console.log(`HANS PREMIER LEAGUE running on port ${PORT}`));
  })
  .catch((err) => {
    console.error('Failed to initialize database:', err);
    process.exit(1);
  });