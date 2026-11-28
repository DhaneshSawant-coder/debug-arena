const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { runPiston } = require('./piston');

const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin123';
const SLOT_MS = (Number(process.env.SLOT_MINUTES) || 20) * 60 * 1000; // 20 minutes per code
const DB_FILE = process.env.DB_PATH || path.join(__dirname, 'data.json');

let db = { groups: [], participants: [], problems: [], solves: [], settings: { executionEngine: 'auto' } };
if (fs.existsSync(DB_FILE)) { try { db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); } catch (e) {} }
if (!db.settings) db.settings = { executionEngine: 'auto' };
if (!db.tournamentParticipants) db.tournamentParticipants = {};
const save = () => fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));
const uid = () => crypto.randomBytes(6).toString('hex');
const genCode = () => String(Math.floor(100000 + Math.random() * 900000));
const adminTokens = new Set();

// Ensure all groups have an access code and participants in groups inherit group code
let dirty = false;
db.groups.forEach(g => {
  if (!g.code) {
    const existing = db.participants.find(p => p.groupId === g.id && p.code);
    g.code = existing ? existing.code : genCode();
    dirty = true;
  }
});
db.participants.forEach(p => {
  if (p.groupId) {
    const g = db.groups.find(gr => gr.id === p.groupId);
    if (g && p.code !== g.code) {
      p.code = g.code;
      dirty = true;
    }
  }
});
if (dirty) save();

const app = express();
app.use(express.json({ limit: '200kb' }));
app.use(express.static(path.join(__dirname, 'public')));

// ---------- helpers ----------
function who(req) {
  const t = req.headers['x-token'];
  if (!t) return null;
  if (adminTokens.has(t)) return { role: 'admin' };
  const p = db.participants.find(p => p.token === t);
  return p ? { role: 'participant', p } : null;
}
const adminOnly = (req, res, next) => (who(req)?.role === 'admin' ? next() : res.status(403).json({ error: 'Admin only' }));
const partOnly = (req, res, next) => { const w = who(req); if (w?.role === 'participant') { req.p = w.p; next(); } else res.status(403).json({ error: 'Login required' }); };

function score(pid) {
  return db.solves.filter(s => s.pid === pid).reduce((a, s) => a + (db.problems.find(p => p.id === s.problemId)?.points || 0), 0);
}
function slotInfo(group) {
  if (!group || !group.startedAt) return { status: 'waiting' };
  const elapsed = Date.now() - group.startedAt;
  const idx = Math.floor(elapsed / SLOT_MS);
  if (idx >= db.problems.length) return { status: 'finished' };
  return { status: 'running', idx, msLeft: SLOT_MS - (elapsed % SLOT_MS) };
}
// ---------- Multi-language Code Runners ----------
const TEMP_RUN_DIR = path.join(__dirname, 'temp_runs');
if (!fs.existsSync(TEMP_RUN_DIR)) { try { fs.mkdirSync(TEMP_RUN_DIR, { recursive: true }); } catch (e) {} }

const CSC_PATH = fs.existsSync('C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe')
  ? 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe'
  : 'csc';

function runJS(code) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [path.join(__dirname, 'runner.js')], { stdio: ['pipe', 'pipe', 'ignore'] });
    let out = '', done = false;
    const finish = r => { if (!done) { done = true; clearTimeout(timer); resolve(r); } };
    const timer = setTimeout(() => { child.kill('SIGKILL'); finish({ ok: false, line: null, message: 'Execution timed out (4s)' }); }, 4000);
    child.stdout.on('data', d => { out += d; if (out.length > 20000) { child.kill('SIGKILL'); finish({ ok: false, line: null, message: 'Output limit exceeded' }); } });
    child.on('close', () => { try { finish(JSON.parse(out)); } catch (e) { finish({ ok: false, line: null, message: 'Execution failed' }); } });
    child.stdin.on('error', () => {});
    child.stdin.end(String(code || ''));
  });
}

function runPython(code) {
  return new Promise(resolve => {
    const filePath = path.join(TEMP_RUN_DIR, `run_${uid()}.py`);
    fs.writeFileSync(filePath, code);
    const cleanup = () => { try { if (fs.existsSync(filePath)) fs.unlinkSync(filePath); } catch (e) {} };

    const child = spawn('python', [filePath], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', done = false;
    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      cleanup();
      resolve(result);
    };

    const timer = setTimeout(() => { child.kill('SIGKILL'); finish({ ok: false, message: 'Execution timed out (4s limit)' }); }, 4000);
    child.stdout.on('data', d => { stdout += d; if (stdout.length > 20000) { child.kill('SIGKILL'); finish({ ok: false, message: 'Output limit exceeded' }); } });
    child.stderr.on('data', d => { stderr += d; });
    child.on('error', async err => {
      clearTimeout(timer);
      cleanup();
      try {
        const pRes = await runPiston(code, 'python');
        resolve(pRes);
      } catch (pistonErr) {
        finish({ ok: false, message: 'Python is not installed or not in PATH: ' + err.message });
      }
    });
    child.on('close', exitCode => {
      if (exitCode !== 0) {
        const lineMatch = stderr.match(/line (\d+)/i);
        const line = lineMatch ? Number(lineMatch[1]) : null;
        finish({ ok: false, line, message: stderr.trim() || 'Python execution error' });
      } else {
        finish({ ok: true, output: stdout.slice(0, 5000) });
      }
    });
  });
}

function runJava(code) {
  return new Promise(resolve => {
    const dir = path.join(TEMP_RUN_DIR, `java_${uid()}`);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

    let className = 'Main';
    const match = code.match(/public\s+class\s+([A-Za-z0-9_]+)/);
    if (match) className = match[1];

    const srcFile = path.join(dir, `${className}.java`);
    fs.writeFileSync(srcFile, code);
    const cleanup = () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {} };

    const compile = spawn('javac', ['-d', dir, srcFile], { stdio: ['ignore', 'pipe', 'pipe'] });
    let cStderr = '';
    const cTimer = setTimeout(() => { compile.kill('SIGKILL'); cleanup(); resolve({ ok: false, message: 'Java compilation timed out' }); }, 6000);

    compile.stderr.on('data', d => cStderr += d);
    compile.on('error', async err => {
      clearTimeout(cTimer);
      cleanup();
      try {
        const pRes = await runPiston(code, 'java');
        resolve(pRes);
      } catch (pistonErr) {
        resolve({ ok: false, message: 'JDK (javac) not found in PATH: ' + err.message });
      }
    });
    compile.on('close', codeExit => {
      clearTimeout(cTimer);
      if (codeExit !== 0) {
        cleanup();
        const lineMatch = cStderr.match(/:(\d+):/);
        const line = lineMatch ? Number(lineMatch[1]) : null;
        return resolve({ ok: false, line, message: 'Java Compilation Error:\n' + cStderr.trim() });
      }

      const run = spawn('java', ['-cp', dir, className], { stdio: ['ignore', 'pipe', 'pipe'] });
      let rStdout = '', rStderr = '';
      const rTimer = setTimeout(() => { run.kill('SIGKILL'); cleanup(); resolve({ ok: false, message: 'Java execution timed out (4s)' }); }, 4000);

      run.stdout.on('data', d => { rStdout += d; if (rStdout.length > 20000) { run.kill('SIGKILL'); cleanup(); resolve({ ok: false, message: 'Output limit exceeded' }); } });
      run.stderr.on('data', d => rStderr += d);
      run.on('close', runExit => {
        clearTimeout(rTimer);
        cleanup();
        if (runExit !== 0) {
          resolve({ ok: false, message: 'Java Runtime Error:\n' + rStderr.trim() });
        } else {
          resolve({ ok: true, output: rStdout.slice(0, 5000) });
        }
      });
    });
  });
}

function runCSharp(code) {
  return new Promise(resolve => {
    const dir = path.join(TEMP_RUN_DIR, `cs_${uid()}`);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

    const srcFile = path.join(dir, 'Program.cs');
    const exeFile = path.join(dir, 'Program.exe');
    fs.writeFileSync(srcFile, code);
    const cleanup = () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {} };

    const compile = spawn(CSC_PATH, ['/nologo', `/out:${exeFile}`, srcFile], { stdio: ['ignore', 'pipe', 'pipe'] });
    let cStderr = '', cStdout = '';
    const cTimer = setTimeout(() => { compile.kill('SIGKILL'); cleanup(); resolve({ ok: false, message: 'C# compilation timed out' }); }, 6000);

    compile.stdout.on('data', d => cStdout += d);
    compile.stderr.on('data', d => cStderr += d);
    compile.on('error', async err => {
      clearTimeout(cTimer);
      cleanup();
      try {
        const pRes = await runPiston(code, 'csharp');
        resolve(pRes);
      } catch (pistonErr) {
        resolve({ ok: false, message: 'C# compiler (csc) not found: ' + err.message });
      }
    });
    compile.on('close', exitCode => {
      clearTimeout(cTimer);
      if (exitCode !== 0) {
        cleanup();
        const errText = (cStdout + '\n' + cStderr).trim();
        const lineMatch = errText.match(/\((\d+),\d+\):/);
        const line = lineMatch ? Number(lineMatch[1]) : null;
        return resolve({ ok: false, line, message: 'C# Compilation Error:\n' + errText });
      }

      const run = spawn(exeFile, [], { stdio: ['ignore', 'pipe', 'pipe'] });
      let rStdout = '', rStderr = '';
      const rTimer = setTimeout(() => { run.kill('SIGKILL'); cleanup(); resolve({ ok: false, message: 'C# execution timed out (4s)' }); }, 4000);

      run.stdout.on('data', d => { rStdout += d; if (rStdout.length > 20000) { run.kill('SIGKILL'); cleanup(); resolve({ ok: false, message: 'Output limit exceeded' }); } });
      run.stderr.on('data', d => rStderr += d);
      run.on('close', runExit => {
        clearTimeout(rTimer);
        cleanup();
        if (runExit !== 0) {
          resolve({ ok: false, message: 'C# Runtime Error:\n' + rStderr.trim() });
        } else {
          resolve({ ok: true, output: rStdout.slice(0, 5000) });
        }
      });
    });
  });
}

function runNative(code, isCpp = false) {
  return new Promise(resolve => {
    const dir = path.join(TEMP_RUN_DIR, `${isCpp ? 'cpp' : 'c'}_${uid()}`);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

    const srcFile = path.join(dir, `main.${isCpp ? 'cpp' : 'c'}`);
    const exeFile = path.join(dir, process.platform === 'win32' ? 'main.exe' : 'main.out');
    fs.writeFileSync(srcFile, code);
    const compiler = isCpp ? 'g++' : 'gcc';
    const cleanup = () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {} };

    const compile = spawn(compiler, ['-o', exeFile, srcFile], { stdio: ['ignore', 'pipe', 'pipe'] });
    let cStderr = '';
    const cTimer = setTimeout(() => { compile.kill('SIGKILL'); cleanup(); resolve({ ok: false, message: `${compiler.toUpperCase()} compilation timed out` }); }, 6000);

    compile.stderr.on('data', d => cStderr += d);
    compile.on('error', async err => {
      clearTimeout(cTimer);
      cleanup();
      try {
        const pRes = await runPiston(code, isCpp ? 'cpp' : 'c');
        resolve(pRes);
      } catch (pistonErr) {
        resolve({
          ok: false,
          message: `${compiler.toUpperCase()} is not installed on this server and Piston fallback failed: ${pistonErr.message}`
        });
      }
    });
    compile.on('close', exitCode => {
      clearTimeout(cTimer);
      if (exitCode !== 0) {
        cleanup();
        const lineMatch = cStderr.match(/:(\d+):/);
        const line = lineMatch ? Number(lineMatch[1]) : null;
        return resolve({ ok: false, line, message: `${compiler.toUpperCase()} Compilation Error:\n` + cStderr.trim() });
      }

      const run = spawn(exeFile, [], { stdio: ['ignore', 'pipe', 'pipe'] });
      let rStdout = '', rStderr = '';
      const rTimer = setTimeout(() => { run.kill('SIGKILL'); cleanup(); resolve({ ok: false, message: 'Execution timed out (4s)' }); }, 4000);

      run.stdout.on('data', d => { rStdout += d; if (rStdout.length > 20000) { run.kill('SIGKILL'); cleanup(); resolve({ ok: false, message: 'Output limit exceeded' }); } });
      run.stderr.on('data', d => rStderr += d);
      run.on('close', runExit => {
        clearTimeout(rTimer);
        cleanup();
        if (runExit !== 0) {
          resolve({ ok: false, message: `${compiler.toUpperCase()} Runtime Error:\n` + rStderr.trim() });
        } else {
          resolve({ ok: true, output: rStdout.slice(0, 5000) });
        }
      });
    });
  });
}

async function runCode(code, language = 'javascript') {
  const engine = db.settings?.executionEngine || 'auto';
  const lang = String(language || 'javascript').toLowerCase().trim();

  // If cloud-only Piston engine is chosen
  if (engine === 'piston') {
    return await runPiston(code, lang);
  }

  switch (lang) {
    case 'python':
    case 'py':
      return await runPython(code);
    case 'java':
      return await runJava(code);
    case 'csharp':
    case 'c#':
    case 'cs':
      return await runCSharp(code);
    case 'c':
      return await runNative(code, false);
    case 'cpp':
    case 'c++':
      return await runNative(code, true);
    case 'javascript':
    case 'js':
    default:
      return await runJS(code);
  }
}
const norm = s => String(s || '').replace(/\r/g, '').split('\n').map(l => l.trimEnd()).join('\n').trim();

// ---------- Secure Server-Side Arena Rounds & Validation ----------
const ROUND_SECONDS = 10 * 60;
const ARENA_ROUNDS = [
  {
    name: 'Initialize',
    file: 'round_01_initialize.py',
    sample: `# ROUND 01 // INITIALIZE
# Fix all 10 beginner-level errors.

def calculate_total(price, quantity)
subtotal = price + quantity
tax = subtotal * 18
total = subtotal - tax
return total

items = ["keyboard", "mouse", "monitor"]
for item in items
    print("Item:", item

print("Total:", calculate_total(500, 2)
`,
    checks: [
      c => /def calculate_total\(price,\s*quantity\):/.test(c),
      c => /subtotal\s*=\s*price\s*\*\s*quantity/.test(c),
      c => /tax\s*=\s*subtotal\s*\*\s*0\.18/.test(c),
      c => /total\s*=\s*subtotal\s*\+\s*tax/.test(c),
      c => /for item in items:/.test(c),
      c => /print\("Item:",\s*item\)/.test(c),
      c => /print\("Total:",\s*calculate_total\(500,\s*2\)\)/.test(c),
      c => /^ {4}return total$/m.test(c),
      c => /^ {4}subtotal =/m.test(c),
      c => /^ {4}tax =/m.test(c)
    ]
  },
  {
    name: 'Deep Debug',
    file: 'round_02_deep_debug.py',
    sample: `# ROUND 02 // DEEP DEBUG
# Fix all 10 beginner-level errors.

def find_even_numbers(numbers)
    result = []
    for number in numbers
        if number % 2 = 0:
            result.append(number)
    return result

scores = [12, 17, 20, 23, 28]
average = sum(scores) / len(score)
print("Even values:", find_even_numbers(scores)
print("Average:", average)
`,
    checks: [
      c => /def find_even_numbers\(numbers\):/.test(c),
      c => /for number in numbers:/.test(c),
      c => /if number % 2 == 0:/.test(c),
      c => /^ {12}result\.append\(number\)$/m.test(c),
      c => /^ {4}return result$/m.test(c),
      c => /len\(scores\)/.test(c),
      c => !/len\(score\)/.test(c),
      c => /print\("Even values:",\s*find_even_numbers\(scores\)\)/.test(c),
      c => /print\("Average:",\s*average\)/.test(c),
      c => /average\s*=\s*sum\(scores\)\s*\/\s*len\(scores\)/.test(c)
    ]
  },
  {
    name: 'Final Fix',
    file: 'round_03_final_fix.py',
    sample: `# ROUND 03 // FINAL FIX
# Fix all 10 beginner-level errors.

def get_discount(total)
    if total > 1000
        return total * 10
    else
        return 0

orders = [450, 1200, 800, 1500]
discounts = []
for order in orders
    discounts.append(get_discount(order)

print("Discounts:", discounts
print("Largest discount:", max(discount))
`,
    checks: [
      c => /def get_discount\(total\):/.test(c),
      c => /if total > 1000:/.test(c),
      c => /return total \* 0\.10/.test(c),
      c => /^ {4}else:$/m.test(c),
      c => /^ {8}return 0$/m.test(c),
      c => /for order in orders:/.test(c),
      c => /discounts\.append\(get_discount\(order\)\)/.test(c),
      c => /print\("Discounts:",\s*discounts\)/.test(c),
      c => /max\(discounts\)/.test(c),
      c => /print\("Largest discount:",\s*max\(discounts\)\)/.test(c)
    ]
  }
];

const arenaRoundsMeta = () => ARENA_ROUNDS.map(r => ({ name: r.name, file: r.file, sample: r.sample }));

function freshArenaRound(idx) {
  return {
    remaining: ROUND_SECONDS,
    running: false,
    startedAt: null,
    started: false,
    submitted: false,
    expired: false,
    code: ARENA_ROUNDS[idx]?.sample || '',
    checks: Array(10).fill(false),
    lastResult: '',
    submittedAt: ''
  };
}

function ensureArenaRounds(p) {
  if (!Array.isArray(p.rounds)) p.rounds = [];
  for (let i = 0; i < 3; i++) {
    if (!p.rounds[i] || typeof p.rounds[i] !== 'object') {
      p.rounds[i] = freshArenaRound(i);
    } else {
      if (!Array.isArray(p.rounds[i].checks) || p.rounds[i].checks.length !== 10) {
        p.rounds[i].checks = Array(10).fill(false);
      }
      if (typeof p.rounds[i].remaining !== 'number') p.rounds[i].remaining = ROUND_SECONDS;
    }
  }
}

function computeRemaining(r) {
  if (!r.running || !r.startedAt) return Math.max(0, r.remaining);
  const elapsed = Math.floor((Date.now() - r.startedAt) / 1000);
  return Math.max(0, r.remaining - elapsed);
}

function syncParticipantTimers(p) {
  ensureArenaRounds(p);
  let changed = false;
  p.rounds.forEach(r => {
    if (r.running && r.startedAt) {
      const left = computeRemaining(r);
      if (left <= 0) {
        r.remaining = 0;
        r.running = false;
        r.startedAt = null;
        r.expired = true;
        changed = true;
      }
    }
  });
  return changed;
}

function sanitizeParticipant(p) {
  ensureArenaRounds(p);
  return {
    id: p.id,
    name: p.name,
    team: p.team || '',
    createdAt: p.createdAt,
    lastActive: p.lastActive,
    rounds: p.rounds.map(r => ({
      remaining: computeRemaining(r),
      running: !!r.running,
      started: !!r.started,
      submitted: !!r.submitted,
      expired: !!r.expired,
      code: r.code || '',
      checks: r.checks,
      lastResult: r.lastResult || '',
      submittedAt: r.submittedAt || ''
    }))
  };
}

function arenaAuth(req, res, next) {
  const token = req.headers['x-arena-token'] || req.headers['x-token'];
  if (!token) return res.status(401).json({ error: 'Registration required' });
  const p = Object.values(db.tournamentParticipants || {}).find(pt => pt.token === token);
  if (!p) return res.status(401).json({ error: 'Invalid participant session' });
  if (syncParticipantTimers(p)) save();
  req.arenaP = p;
  next();
}

function arenaStamp() {
  return new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) + ' ' + new Date().toLocaleDateString();
}

app.get('/api/arena/rounds', (req, res) => {
  res.json({ ok: true, roundsMeta: arenaRoundsMeta() });
});

app.post('/api/arena/register', (req, res) => {
  const name = String(req.body?.name || '').trim().slice(0, 60);
  const team = String(req.body?.team || '').trim().slice(0, 60);
  const existingToken = String(req.headers['x-arena-token'] || req.body?.token || '').trim();
  if (!name) return res.status(400).json({ error: 'Participant name is required' });

  let p = existingToken
    ? Object.values(db.tournamentParticipants || {}).find(pt => pt.token === existingToken)
    : null;

  if (p) {
    p.name = name;
    p.team = team;
    p.lastActive = arenaStamp();
    p.lastHeartbeat = Date.now();
    syncParticipantTimers(p);
  } else {
    const id = 'p_' + uid() + Date.now().toString(36);
    const token = uid() + uid();
    p = {
      id,
      token,
      name,
      team,
      createdAt: arenaStamp(),
      lastActive: arenaStamp(),
      lastHeartbeat: Date.now(),
      rounds: [freshArenaRound(0), freshArenaRound(1), freshArenaRound(2)]
    };
    db.tournamentParticipants[id] = p;
  }

  save();
  res.json({ ok: true, token: p.token, participant: sanitizeParticipant(p), roundsMeta: arenaRoundsMeta() });
});

app.get('/api/arena/state', arenaAuth, (req, res) => {
  req.arenaP.lastHeartbeat = Date.now();
  res.json({ ok: true, participant: sanitizeParticipant(req.arenaP), roundsMeta: arenaRoundsMeta() });
});

app.post('/api/arena/start', arenaAuth, (req, res) => {
  const idx = Number(req.body?.roundIndex);
  if (!Number.isInteger(idx) || idx < 0 || idx > 2) return res.status(400).json({ error: 'Invalid round' });
  const p = req.arenaP;
  if (idx > 0 && !p.rounds[idx - 1].submitted) {
    return res.status(403).json({ error: 'Previous round must be submitted first' });
  }
  const r = p.rounds[idx];
  if (r.submitted || r.expired) return res.status(400).json({ error: 'This round is locked' });

  if (!r.running) {
    r.started = true;
    r.running = true;
    r.startedAt = Date.now();
  }
  p.lastActive = arenaStamp();
  p.lastHeartbeat = Date.now();
  save();
  res.json({ ok: true, participant: sanitizeParticipant(p) });
});

app.post('/api/arena/pause', arenaAuth, (req, res) => {
  const idx = Number(req.body?.roundIndex);
  if (!Number.isInteger(idx) || idx < 0 || idx > 2) return res.status(400).json({ error: 'Invalid round' });
  const p = req.arenaP;
  const r = p.rounds[idx];
  if (r.running) {
    r.remaining = computeRemaining(r);
    r.running = false;
    r.startedAt = null;
    if (r.remaining === 0) r.expired = true;
  }
  if (typeof req.body?.code === 'string' && !r.submitted && !r.expired) {
    r.code = req.body.code.slice(0, 50000);
  }
  p.lastActive = arenaStamp();
  save();
  res.json({ ok: true, participant: sanitizeParticipant(p) });
});

app.post('/api/arena/save-code', arenaAuth, (req, res) => {
  const idx = Number(req.body?.roundIndex);
  if (!Number.isInteger(idx) || idx < 0 || idx > 2) return res.status(400).json({ error: 'Invalid round' });
  const r = req.arenaP.rounds[idx];
  if (!r.submitted && !r.expired && typeof req.body?.code === 'string') {
    r.code = req.body.code.slice(0, 50000);
    req.arenaP.lastActive = arenaStamp();
    req.arenaP.lastHeartbeat = Date.now();
    save();
  }
  res.json({ ok: true });
});

app.post('/api/arena/reset', arenaAuth, (req, res) => {
  const idx = Number(req.body?.roundIndex);
  if (!Number.isInteger(idx) || idx < 0 || idx > 2) return res.status(400).json({ error: 'Invalid round' });
  const p = req.arenaP;
  const r = p.rounds[idx];
  if (r.submitted || r.expired) return res.status(400).json({ error: 'This round is locked' });

  r.code = ARENA_ROUNDS[idx].sample;
  r.checks = Array(10).fill(false);
  r.lastResult = 'Starter code restored. Fixes reset for this round.';
  p.lastActive = arenaStamp();
  save();
  res.json({ ok: true, participant: sanitizeParticipant(p) });
});

app.post('/api/arena/check', arenaAuth, (req, res) => {
  const idx = Number(req.body?.roundIndex);
  if (!Number.isInteger(idx) || idx < 0 || idx > 2) return res.status(400).json({ error: 'Invalid round' });
  const p = req.arenaP;
  if (idx > 0 && !p.rounds[idx - 1].submitted) {
    return res.status(403).json({ error: 'Round is locked' });
  }
  const r = p.rounds[idx];
  if (!r.started) return res.status(400).json({ error: 'Please start the round timer before checking fixes.' });
  if (r.expired || r.submitted) return res.status(400).json({ error: 'This round is locked.' });

  const code = String(req.body?.code ?? r.code ?? '').slice(0, 50000);
  r.code = code;
  r.checks = ARENA_ROUNDS[idx].checks.map(fn => {
    try { return !!fn(code); } catch (e) { return false; }
  });

  const count = r.checks.filter(Boolean).length;
  const points = count * 10;

  if (count === 10) {
    r.lastResult = `★ ALL 10 TARGET FIXES VALIDATED!\nPoints Gained: +100 PTS (10/10 bugs fixed)\nStatus: 100% Cleared\nAll errors have been resolved. You can now click "Submit round" to lock in your score${idx < 2 ? ` and unlock Round 0${idx + 2}` : ''}.`;
  } else {
    r.lastResult = `VALIDATION RESULT: ${count}/10 fixes detected.\nPoints Gained: +${points} / 100 PTS\nStatus: ${10 - count} bug(s) remaining.\n\n(Competition mode: specific bug hints are hidden. Inspect your code carefully.)`;
  }

  p.lastActive = arenaStamp();
  p.lastHeartbeat = Date.now();
  save();
  res.json({ ok: true, count, points, participant: sanitizeParticipant(p) });
});

app.post('/api/arena/submit', arenaAuth, (req, res) => {
  const idx = Number(req.body?.roundIndex);
  if (!Number.isInteger(idx) || idx < 0 || idx > 2) return res.status(400).json({ error: 'Invalid round' });
  const p = req.arenaP;
  if (idx > 0 && !p.rounds[idx - 1].submitted) {
    return res.status(403).json({ error: 'Previous round must be submitted first' });
  }
  const r = p.rounds[idx];
  if (r.submitted) return res.status(400).json({ error: 'This round has already been submitted.' });
  if (!r.started && !r.expired) return res.status(400).json({ error: 'Start the round before submitting.' });

  if (r.running) {
    r.remaining = computeRemaining(r);
    r.running = false;
    r.startedAt = null;
  }

  if (!r.expired) {
    const code = String(req.body?.code ?? r.code ?? '').slice(0, 50000);
    r.code = code;
    r.checks = ARENA_ROUNDS[idx].checks.map(fn => {
      try { return !!fn(code); } catch (e) { return false; }
    });
  }

  const count = r.checks.filter(Boolean).length;
  const points = count * 10;
  r.submitted = true;
  r.running = false;
  r.startedAt = null;
  r.submittedAt = arenaStamp();
  r.lastResult = `ROUND SUBMITTED // Points Gained: +${points} / 100 PTS (${count}/10 fixes locked in at ${r.submittedAt}).`;

  p.lastActive = arenaStamp();
  p.lastHeartbeat = Date.now();
  save();
  res.json({ ok: true, count, points, participant: sanitizeParticipant(p) });
});

app.post('/api/arena/run', arenaAuth, async (req, res) => {
  const code = String(req.body?.code || '').slice(0, 50000);
  if (!code.trim()) return res.status(400).json({ ok: false, message: 'Code is empty' });
  try {
    const r = await runCode(code, 'python');
    res.json(r);
  } catch (err) {
    res.status(500).json({ ok: false, message: err.message });
  }
});

const ARENA_BUG_DEFINITIONS = [
  [
    { id: 1, title: 'Function Declaration Colon', desc: 'Missing colon `:` after `def calculate_total(price, quantity)`', expected: 'def calculate_total(price, quantity):' },
    { id: 2, title: 'Subtotal Math Operator', desc: 'Used addition `+` instead of multiplication `*` (`price * quantity`)', expected: 'subtotal = price * quantity' },
    { id: 3, title: 'Tax Multiplier Rate', desc: 'Used `* 18` instead of `* 0.18` (18% tax rate calculation)', expected: 'tax = subtotal * 0.18' },
    { id: 4, title: 'Total Calculation Logic', desc: 'Subtracted tax `- tax` instead of adding `+ tax`', expected: 'total = subtotal + tax' },
    { id: 5, title: 'For Loop Colon', desc: 'Missing colon `:` after `for item in items`', expected: 'for item in items:' },
    { id: 6, title: 'Print Parenthesis (Loop)', desc: 'Unclosed parenthesis in loop print: `print("Item:", item`', expected: 'print("Item:", item)' },
    { id: 7, title: 'Print Parenthesis (Call)', desc: 'Unclosed parenthesis in calculation print: `print("Total:", calculate_total(...)`', expected: 'print("Total:", calculate_total(500, 2))' },
    { id: 8, title: 'Return Statement Indentation', desc: '`return total` is not indented 4 spaces inside function body', expected: '    return total' },
    { id: 9, title: 'Subtotal Line Indentation', desc: '`subtotal = ...` is not indented 4 spaces inside function body', expected: '    subtotal = price * quantity' },
    { id: 10, title: 'Tax Line Indentation', desc: '`tax = ...` is not indented 4 spaces inside function body', expected: '    tax = subtotal * 0.18' }
  ],
  [
    { id: 1, title: 'Function Colon Syntax', desc: 'Missing colon `:` after `def find_even_numbers(numbers)`', expected: 'def find_even_numbers(numbers):' },
    { id: 2, title: 'For Loop Colon Syntax', desc: 'Missing colon `:` after `for number in numbers`', expected: 'for number in numbers:' },
    { id: 3, title: 'Equality Comparison Operator', desc: 'Used assignment `=` instead of comparison `==` in if statement', expected: 'if number % 2 == 0:' },
    { id: 4, title: 'Result Append Indentation', desc: '`result.append(number)` not indented within `if` block (12 spaces)', expected: '            result.append(number)' },
    { id: 5, title: 'Return Indentation', desc: '`return result` not indented under function scope (4 spaces)', expected: '    return result' },
    { id: 6, title: 'Typo in len() Argument', desc: 'Used singular `score` instead of plural `scores` in `len(scores)`', expected: 'len(scores)' },
    { id: 7, title: 'Residual Typo Fix', desc: 'Lingering `len(score)` reference present in script', expected: 'No references to singular score' },
    { id: 8, title: 'Print Call Parenthesis', desc: 'Unclosed parenthesis in `print("Even values:", find_even_numbers(...)`', expected: 'print("Even values:", find_even_numbers(scores))' },
    { id: 9, title: 'Average Print Parenthesis', desc: 'Unclosed parenthesis in `print("Average:", average`', expected: 'print("Average:", average)' },
    { id: 10, title: 'Average Math Formula', desc: 'Average formula incorrect: must be `sum(scores) / len(scores)`', expected: 'average = sum(scores) / len(scores)' }
  ],
  [
    { id: 1, title: 'Function Colon Syntax', desc: 'Missing colon `:` after `def get_discount(total)`', expected: 'def get_discount(total):' },
    { id: 2, title: 'If Condition Colon', desc: 'Missing colon `:` after `if total > 1000`', expected: 'if total > 1000:' },
    { id: 3, title: 'Discount Percentage Rate', desc: 'Used `* 10` instead of `* 0.10` (10% discount rate calculation)', expected: 'return total * 0.10' },
    { id: 4, title: 'Else Clause Colon', desc: 'Missing colon `:` after `else` keyword', expected: '    else:' },
    { id: 5, title: 'Else Return Indentation', desc: '`return 0` must be indented under `else` branch (8 spaces)', expected: '        return 0' },
    { id: 6, title: 'For Loop Colon Syntax', desc: 'Missing colon `:` after `for order in orders`', expected: 'for order in orders:' },
    { id: 7, title: 'Append Call Parenthesis', desc: 'Unclosed parenthesis in `discounts.append(get_discount(order)`', expected: 'discounts.append(get_discount(order))' },
    { id: 8, title: 'Print Discounts Parenthesis', desc: 'Unclosed parenthesis in `print("Discounts:", discounts`', expected: 'print("Discounts:", discounts)' },
    { id: 9, title: 'Typo in max() Argument', desc: 'Used singular `discount` instead of plural `discounts` in `max(discounts)`', expected: 'max(discounts)' },
    { id: 10, title: 'Max Print Parenthesis', desc: 'Unclosed parenthesis in `print("Largest discount:", max(discounts)`', expected: 'print("Largest discount:", max(discounts))' }
  ]
];

app.get('/api/admin/arena-data', adminOnly, (req, res) => {
  const now = Date.now();
  const list = Object.values(db.tournamentParticipants || {}).map(p => {
    syncParticipantTimers(p);
    return {
      ...sanitizeParticipant(p),
      isOnline: (now - (p.lastHeartbeat || 0)) < 15000
    };
  });
  res.json({
    ok: true,
    tournamentParticipants: list,
    bugDefinitions: ARENA_BUG_DEFINITIONS,
    settings: { executionEngine: db.settings?.executionEngine || 'auto' }
  });
});

app.post('/api/admin/clear-tournament', adminOnly, (req, res) => {
  db.tournamentParticipants = {};
  save();
  res.json({ ok: true });
});

app.post('/api/admin/arena-clear', adminOnly, (req, res) => {
  db.tournamentParticipants = {};
  save();
  res.json({ ok: true });
});

// ---------- Secure Participant Heartbeat ----------
app.post('/api/participant/heartbeat', arenaAuth, (req, res) => {
  req.arenaP.lastHeartbeat = Date.now();
  res.json({ ok: true });
});

app.get('/api/leaderboard', adminOnly, (req, res) => {
  const now = Date.now();
  const list = Object.values(db.tournamentParticipants || {}).map(p => {
    syncParticipantTimers(p);
    const sp = sanitizeParticipant(p);
    const totalFixes = sp.rounds.reduce((sum, r) => sum + (r.checks || []).filter(Boolean).length, 0);
    const clearedRounds = sp.rounds.filter(r => r.submitted && (r.checks || []).filter(Boolean).length === 10).length;
    const totalPoints = totalFixes * 10;
    const isOnline = (now - (p.lastHeartbeat || 0)) < 15000;

    return {
      id: sp.id,
      name: sp.name,
      team: sp.team || '',
      isOnline,
      lastActive: sp.lastActive || '',
      rounds: sp.rounds,
      totalFixes,
      clearedRounds,
      totalPoints
    };
  });

  list.sort((a, b) => {
    if (b.totalPoints !== a.totalPoints) return b.totalPoints - a.totalPoints;
    if (b.clearedRounds !== a.clearedRounds) return b.clearedRounds - a.clearedRounds;
    return (b.lastActive || '').localeCompare(a.lastActive || '');
  });

  res.json({ ok: true, leaderboard: list, total: list.length });
});

// ---------- login ----------
app.post('/api/login', (req, res) => {
  const { password, name, code } = req.body || {};
  if (password !== undefined) {
    if (password !== ADMIN_PASSWORD) return res.status(401).json({ error: 'Wrong password' });
    const token = uid() + uid(); adminTokens.add(token);
    return res.json({ role: 'admin', token });
  }

  const trimmedName = String(name || '').trim();
  const trimmedCode = String(code || '').trim();
  if (!trimmedName || !trimmedCode) return res.status(400).json({ error: 'Name and access code required' });

  // 1. Check if the access code belongs to a group
  const group = db.groups.find(g => g.code === trimmedCode);
  if (group) {
    let p = db.participants.find(p => p.groupId === group.id && p.name.toLowerCase() === trimmedName.toLowerCase());
    if (!p) {
      // Auto-register participant into this group
      p = { id: uid(), name: trimmedName, code: group.code, groupId: group.id, token: uid() + uid() };
      db.participants.push(p);
    } else {
      if (!p.token) p.token = uid() + uid();
      p.code = group.code;
    }
    save();
    return res.json({ role: 'participant', token: p.token, name: p.name });
  }

  // 2. Individual participant code match
  const p = db.participants.find(p => p.name.toLowerCase() === trimmedName.toLowerCase() && p.code === trimmedCode);
  if (!p) return res.status(401).json({ error: 'Invalid name or access code' });
  if (!p.token) { p.token = uid() + uid(); save(); }
  res.json({ role: 'participant', token: p.token, name: p.name });
});

// ---------- participant ----------
app.get('/api/state', partOnly, (req, res) => {
  const p = req.p;
  const group = db.groups.find(g => g.id === p.groupId);
  if (!group) return res.json({ name: p.name, status: 'nogroup' });
  const info = slotInfo(group);

  const groupLeaderboard = db.participants
    .filter(pt => pt.groupId === group.id)
    .map(pt => ({
      name: pt.name,
      score: score(pt.id),
      solved: db.solves.filter(s => s.pid === pt.id).length,
      lastSolve: Math.max(0, ...db.solves.filter(s => s.pid === pt.id).map(s => s.at)),
      isCurrent: pt.id === p.id
    }))
    .sort((a, b) => b.score - a.score || a.lastSolve - b.lastSolve);

  if (info.status !== 'running') {
    return res.json({
      name: p.name,
      group: group.name,
      status: info.status,
      groupLeaderboard
    });
  }

  const prob = db.problems[info.idx];
  res.json({
    name: p.name,
    group: group.name,
    status: 'running',
    msLeft: info.msLeft,
    index: info.idx + 1,
    total: db.problems.length,
    problem: {
      id: prob.id,
      title: prob.title,
      language: prob.language || 'javascript',
      description: prob.description,
      code: prob.code
    },
    solved: db.solves.some(s => s.pid === p.id && s.problemId === prob.id),
    groupLeaderboard
  });
});

function currentProblemFor(p) {
  const info = slotInfo(db.groups.find(g => g.id === p.groupId));
  return info.status === 'running' ? db.problems[info.idx] : null;
}
const errMsg = line => ({ ok: false, message: 'There is an error in the code.' + (line ? ` (Check around line ${line})` : '') });

app.post('/api/run', partOnly, async (req, res) => {
  const prob = currentProblemFor(req.p);
  if (!prob) return res.status(400).json({ error: 'No active problem' });
  const r = await runCode(req.body.code, prob.language);
  if (!r.ok) return res.json(r.message ? { ok: false, message: r.message } : errMsg(r.line));
  res.json({ ok: true, output: r.output });
});

app.post('/api/submit', partOnly, async (req, res) => {
  const prob = currentProblemFor(req.p);
  if (!prob) return res.status(400).json({ error: 'No active problem' });
  const r = await runCode(req.body.code, prob.language);
  if (!r.ok) return res.json(r.message ? { ok: false, message: r.message } : errMsg(r.line));

  const correct = norm(r.output) === norm(prob.expected);
  if (correct && !db.solves.some(s => s.pid === req.p.id && s.problemId === prob.id)) {
    db.solves.push({ pid: req.p.id, problemId: prob.id, at: Date.now() });
    save();
  }
  res.json({
    ok: true,
    correct,
    output: r.output
  });
});

// ---------- admin ----------
app.get('/api/admin/data', adminOnly, (req, res) => {
  const participants = db.participants.map(p => ({
    id: p.id, name: p.name, code: p.code, groupId: p.groupId || null,
    score: score(p.id), solved: db.solves.filter(s => s.pid === p.id).length,
    lastSolve: Math.max(0, ...db.solves.filter(s => s.pid === p.id).map(s => s.at)),
  }));
  const groups = db.groups.map(g => ({ ...g, slot: slotInfo(g) }));
  const now = Date.now();
  const tournamentParticipants = Object.values(db.tournamentParticipants || {}).map(p => ({
    ...p,
    isOnline: (now - (p.lastHeartbeat || 0)) < 15000
  }));
  res.json({
    slotMinutes: SLOT_MS / 60000,
    groups,
    participants,
    tournamentParticipants,
    problems: db.problems,
    settings: {
      executionEngine: db.settings?.executionEngine || 'auto'
    }
  });
});

app.post('/api/admin/clear-tournament', adminOnly, (req, res) => {
  db.tournamentParticipants = {};
  save();
  res.json({ ok: true });
});

app.post('/api/admin/groups', adminOnly, (req, res) => {
  const name = String(req.body.name || '').trim();
  if (!name) return res.status(400).json({ error: 'Name required' });
  let code = String(req.body.code || '').trim();
  if (!code) {
    do { code = genCode(); } while (db.groups.some(g => g.code === code));
  }
  const group = { id: uid(), name, code, startedAt: null };
  db.groups.push(group);
  save();
  res.json({ ok: true, group });
});
app.post('/api/admin/groups/:id/regenerate-code', adminOnly, (req, res) => {
  const g = db.groups.find(g => g.id === req.params.id);
  if (!g) return res.status(404).end();
  let code;
  do { code = genCode(); } while (db.groups.some(gr => gr.code === code));
  g.code = code;
  db.participants.forEach(p => {
    if (p.groupId === g.id) p.code = g.code;
  });
  save();
  res.json({ ok: true, code: g.code });
});
app.delete('/api/admin/groups/:id', adminOnly, (req, res) => {
  db.groups = db.groups.filter(g => g.id !== req.params.id);
  db.participants.forEach(p => { if (p.groupId === req.params.id) p.groupId = null; });
  save(); res.json({ ok: true });
});
app.post('/api/admin/groups/:id/start', adminOnly, (req, res) => {
  const g = db.groups.find(g => g.id === req.params.id); if (!g) return res.status(404).end();
  g.startedAt = Date.now(); save(); res.json({ ok: true });
});
app.post('/api/admin/groups/:id/stop', adminOnly, (req, res) => {
  const g = db.groups.find(g => g.id === req.params.id); if (!g) return res.status(404).end();
  g.startedAt = null; save(); res.json({ ok: true });
});

app.post('/api/admin/participants', adminOnly, (req, res) => {
  const names = String(req.body.names || '').split('\n').map(s => s.trim()).filter(Boolean);
  const groupId = req.body.groupId || null;
  const targetGroup = groupId ? db.groups.find(g => g.id === groupId) : null;
  names.forEach(name => {
    const code = targetGroup?.code || genCode();
    db.participants.push({ id: uid(), name, code, groupId, token: null });
  });
  save(); res.json({ ok: true, added: names.length });
});
app.put('/api/admin/participants/:id', adminOnly, (req, res) => {
  const p = db.participants.find(p => p.id === req.params.id); if (!p) return res.status(404).end();
  p.groupId = req.body.groupId || null;
  const targetGroup = p.groupId ? db.groups.find(g => g.id === p.groupId) : null;
  if (targetGroup?.code) p.code = targetGroup.code;
  save(); res.json({ ok: true });
});
app.delete('/api/admin/participants/:id', adminOnly, (req, res) => {
  db.participants = db.participants.filter(p => p.id !== req.params.id);
  db.solves = db.solves.filter(s => s.pid !== req.params.id);
  save(); res.json({ ok: true });
});

app.post('/api/admin/problems', adminOnly, (req, res) => {
  const { title, language, description, code, expected, points } = req.body;
  if (!title || !code) return res.status(400).json({ error: 'Title and code required' });
  db.problems.push({
    id: uid(),
    title,
    language: String(language || 'javascript').toLowerCase(),
    description: description || '',
    code,
    expected: expected || '',
    points: Number(points) || 10
  });
  save(); res.json({ ok: true });
});
app.delete('/api/admin/problems/:id', adminOnly, (req, res) => {
  db.problems = db.problems.filter(p => p.id !== req.params.id);
  db.solves = db.solves.filter(s => s.problemId !== req.params.id);
  save(); res.json({ ok: true });
});
app.post('/api/admin/problems/:id/move', adminOnly, (req, res) => {
  const i = db.problems.findIndex(p => p.id === req.params.id), j = i + (req.body.dir === 'up' ? -1 : 1);
  if (i < 0 || j < 0 || j >= db.problems.length) return res.json({ ok: true });
  [db.problems[i], db.problems[j]] = [db.problems[j], db.problems[i]];
  save(); res.json({ ok: true });
});
app.post('/api/admin/run-test', adminOnly, async (req, res) => {
  const { code, language } = req.body || {};
  if (!code) return res.status(400).json({ error: 'Code is required' });
  try {
    const r = await runCode(code, language || 'javascript');
    res.json(r);
  } catch (err) {
    res.status(500).json({ ok: false, message: err.message });
  }
});

app.post('/api/admin/reset-scores', adminOnly, (req, res) => { db.solves = []; save(); res.json({ ok: true }); });

// ---------- Settings Endpoints ----------
app.post('/api/admin/settings', adminOnly, (req, res) => {
  if (!db.settings) db.settings = {};
  if (req.body.executionEngine !== undefined) {
    db.settings.executionEngine = String(req.body.executionEngine || 'auto').trim();
  }
  save();
  res.json({ ok: true, settings: db.settings });
});

app.listen(PORT, () => {
  console.log(`Hackathon site running on http://localhost:${PORT}`);
  if (!process.env.ADMIN_PASSWORD) console.log('WARNING: using default admin password "admin123". Set ADMIN_PASSWORD before going live.');
});
