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
    name: 'Student Management',
    file: 'round_01_student_mgmt.py',
    sample: `# Student Management System

print("WELCOME TO STUDENT MANAGEMENT SYSTEM")

students = []

def add_student()
    name = input("Enter student name: ")
    age = input("Enter student age: ")
    roll = input("Enter roll number: ")

    age = str(age)

    student = {
        "name": name,
        "age": age,
        "roll": roll
    }

    student.append(student)
    print("Student added successfully"

def display_students()
    print("\\nSTUDENT RECORDS")

    if len(students) == 0
        print("No students found")
    else:
        for student in students:
            print("Name:", student["Name"])
            print("Age:", student["age"])
            print("Roll:", student["roll"])

def search_student()
    search = input("Enter roll number: ")

    found = False

    for student in students:
        if student["roll"] == search
            print("Student Found")
            print("Name:", student["name"])
            print("Age:", student["age"])
            found = True

    if found = False:
        print("Student not found")

def calculate_average()
    marks = [80, 75, 90, 85, 70]

    total = sum(mark)
    average = total / 4

    print("Total Marks:", total)
    print("Average:", average)

def main():
    while True
        print("\\n1. Add Student")
        print("2. Display Students")
        print("3. Search Student")
        print("4. Calculate Average")
        print("5. Exit")

        choice = input("Enter choice: ")

        if choice == "1":
            add_student()

        elif choice == "2":
            display_students()

        elif choice == "3"
            search_student()

        elif choice == "4":
            calculate_average()

        elif choice == "5":
            print("Thank you")
            break

        else:
            print("Invalid choice")

main()
`,
    checks: [
      c => /def add_student\(\):/.test(c),
      c => /age\s*=\s*int\(age\)/.test(c),
      c => /students\.append\(student\)/.test(c),
      c => /print\("Student added successfully"\)/.test(c),
      c => /def display_students\(\):/.test(c),
      c => /if len\(students\) == 0:/.test(c),
      c => /student\["name"\]/.test(c) && !/student\["Name"\]/.test(c),
      c => /def search_student\(\):/.test(c),
      c => /if student\["roll"\] == search:/.test(c),
      c => /if\s+(?:found\s*==\s*False|not\s+found)\s*:/.test(c),
      c => /def calculate_average\(\):/.test(c),
      c => /total\s*=\s*sum\(marks\)/.test(c),
      c => /average\s*=\s*total\s*\/\s*(?:5|len\(marks\))/.test(c),
      c => /while True:/.test(c),
      c => /elif choice == "3":/.test(c)
    ]
  },
  {
    name: 'Bank Account',
    file: 'round_02_bank_account.py',
    sample: `# Bank Account Management System

print("WELCOME TO PYTHON BANK"

account_holder = input("Enter account holder name: ")

balance = 5000

def check_balance()
    print("Account Holder:", account_holders)
    print("Current Balance:", balance)

def deposit_money():
    global balance

    amount = input("Enter deposit amount: ")
    amount = int(amount)

    if amount > 0
        balance = balance - amount
        print("Money deposited successfully")
    else:
        print("Invalid deposit amount")

def withdraw_money():
    global blance

    amount = input("Enter withdrawal amount: ")
    amount = int(amounts)

    if amount > balance:
        print("Insufficient balance")

    elif amount <= 0:
        print("Invalid amount")

    else:
        balance = balance + amount
        print("Withdrawal successful")

def show_menu()
    print("\\nBANK MENU")
    print("1. Check Balance")
    print("2. Deposit Money")
    print("3. Withdraw Money")
    print("4. Account Information")
    print("5. Exit")

def account_information():
    print("Holder:", account_holder)
    print("Balance:", balances)

def main():
    while True
        show_menu()

        choice = input("Enter your choice: ")

        if choice == "1":
            check_balance()

        elif choice == "2"
            deposit_money()

        elif choice == "3":
            withdraw_money()

        elif choice == "4":
            account_information()

        elif choice == "5":
            print("Thank you for using Python Bank")
            break

        else:
            print("Wrong choice")

main()

print("PROGRAM TERMINATED")
`,
    checks: [
      c => /print\("WELCOME TO PYTHON BANK"\)/.test(c),
      c => /def check_balance\(\):/.test(c),
      c => /print\("Account Holder:",\s*account_holder\)/.test(c),
      c => !/account_holders/.test(c),
      c => /if amount > 0:/.test(c),
      c => /balance\s*=\s*balance\s*\+\s*amount/.test(c) && /deposit_money/.test(c),
      c => /global balance/.test(c) && !/global blance/.test(c),
      c => /int\(amount\)/.test(c) && !/int\(amounts\)/.test(c),
      c => /balance\s*=\s*balance\s*-\s*amount/.test(c) && /withdraw_money/.test(c),
      c => /def show_menu\(\):/.test(c),
      c => /print\("Balance:",\s*balance\)/.test(c) && !/balances/.test(c),
      c => /while True:/.test(c),
      c => /elif choice == "2":/.test(c),
      c => /balance\s*=\s*balance\s*\+\s*amount[\s\S]*?balance\s*=\s*balance\s*-\s*amount|balance\s*=\s*balance\s*-\s*amount[\s\S]*?balance\s*=\s*balance\s*\+\s*amount/.test(c),
      c => /def check_balance\(\):[\s\S]*?def deposit_money\(\):[\s\S]*?def withdraw_money\(\):/.test(c)
    ]
  },
  {
    name: 'Library System',
    file: 'round_03_library_system.py',
    sample: `# Library Management System

print("WELCOME TO CITY LIBRARY"

books = [
    "Python Programming",
    "Data Science",
    "Artificial Intelligence",
    "Web Development"
]

borrowed_books = []

def display_books()
    print("\\nAVAILABLE BOOKS")

    for book in book:
        print(book)

def add_book():
    new_book = input("Enter new book name: ")

    books.append(new_books)

    print("Book added successfully"

def borrow_book()
    book_name = input("Enter book name to borrow: ")

    if book_name in books
        books.remove(book_name)
        borrowed_books.append(book_names)
        print("Book borrowed successfully")

    else:
        print("Book not available")

def return_book():
    book_name = input("Enter book name to return: ")

    if book_name in borrowed_books
        borrowed_books.remove(book_name)
        books.remove(book_name)
        print("Book returned successfully")

    else:
        print("This book was not borrowed")

def show_borrowed()
    print("\\nBORROWED BOOKS")

    if len(borrowed_books) = 0:
        print("No borrowed books")
    else:
        for book in borrowed_books:
            print(book)

def main():
    while True
        print("\\nLIBRARY MENU")
        print("1. Display Books")
        print("2. Add Book")
        print("3. Borrow Book")
        print("4. Return Book")
        print("5. Show Borrowed Books")
        print("6. Exit")

        choice = input("Enter choice: ")

        if choice == "1":
            display_books()

        elif choice == "2":
            add_book()

        elif choice == "3":
            borrow_book()

        elif choice == "4":
            return_book()

        elif choice == "5":
            show_borrowed()

        elif choice == "6"
            print("Thank you for visiting")
            break

        else:
            print("Invalid option")

main()

print("LIBRARY SYSTEM CLOSED"
`,
    checks: [
      c => /print\("WELCOME TO CITY LIBRARY"\)/.test(c),
      c => /def display_books\(\):/.test(c),
      c => /for book in books:/.test(c),
      c => /books\.append\(new_book\)/.test(c) && !/new_books/.test(c),
      c => /print\("Book added successfully"\)/.test(c),
      c => /def borrow_book\(\):/.test(c),
      c => /if book_name in books:/.test(c),
      c => /borrowed_books\.append\(book_name\)/.test(c) && !/book_names/.test(c),
      c => /if book_name in borrowed_books:/.test(c),
      c => /def return_book[\s\S]*?books\.append\(book_name\)/.test(c),
      c => /def show_borrowed\(\):/.test(c),
      c => /if len\(borrowed_books\) == 0:/.test(c),
      c => /while True:/.test(c),
      c => /elif choice == "6":/.test(c),
      c => /print\("LIBRARY SYSTEM CLOSED"\)/.test(c)
    ]
  }
];

const arenaRoundsMeta = () => ARENA_ROUNDS.map(r => ({
  name: r.name,
  file: r.file,
  sample: r.sample,
  totalErrors: r.checks.length
}));

function freshArenaRound(idx) {
  const total = ARENA_ROUNDS[idx]?.checks.length || 10;
  return {
    remaining: ROUND_SECONDS,
    running: false,
    startedAt: null,
    started: false,
    submitted: false,
    expired: false,
    code: ARENA_ROUNDS[idx]?.sample || '',
    checks: Array(total).fill(false),
    lastResult: '',
    submittedAt: ''
  };
}

function ensureArenaRounds(p) {
  if (!Array.isArray(p.rounds)) p.rounds = [];
  for (let i = 0; i < 3; i++) {
    const total = ARENA_ROUNDS[i]?.checks.length || 10;
    if (!p.rounds[i] || typeof p.rounds[i] !== 'object') {
      p.rounds[i] = freshArenaRound(i);
    } else {
      if (!Array.isArray(p.rounds[i].checks) || p.rounds[i].checks.length !== total) {
        p.rounds[i].checks = Array(total).fill(false);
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
  r.checks = Array(ARENA_ROUNDS[idx].checks.length).fill(false);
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

  const total = ARENA_ROUNDS[idx].checks.length;
  const maxPts = total * 10;
  const count = r.checks.filter(Boolean).length;
  const points = count * 10;

  if (count === total) {
    r.lastResult = `★ ALL ${total} TARGET FIXES VALIDATED!\nPoints Gained: +${maxPts} PTS (${total}/${total} bugs fixed)\nStatus: 100% Cleared\nAll errors have been resolved. You can now click "Submit round" to lock in your score${idx < 2 ? ` and unlock Round 0${idx + 2}` : ''}.`;
  } else {
    r.lastResult = `VALIDATION RESULT: ${count}/${total} fixes detected.\nPoints Gained: +${points} / ${maxPts} PTS\nStatus: ${total - count} bug(s) remaining.\n\n(Competition mode: specific bug hints are hidden. Inspect your code carefully.)`;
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

  const total = ARENA_ROUNDS[idx].checks.length;
  const maxPts = total * 10;
  const count = r.checks.filter(Boolean).length;
  const points = count * 10;
  r.submitted = true;
  r.running = false;
  r.startedAt = null;
  r.submittedAt = arenaStamp();
  r.lastResult = `ROUND SUBMITTED // Points Gained: +${points} / ${maxPts} PTS (${count}/${total} fixes locked in at ${r.submittedAt}).`;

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
    { id: 1, title: 'add_student Colon', desc: 'Missing colon `:` after `def add_student()`', expected: 'def add_student():' },
    { id: 2, title: 'Age Type Conversion', desc: 'Used `str(age)` instead of `int(age)`', expected: 'age = int(age)' },
    { id: 3, title: 'List Append Target', desc: 'Called `student.append(student)` instead of `students.append(student)`', expected: 'students.append(student)' },
    { id: 4, title: 'Print Closing Parenthesis', desc: 'Unclosed parenthesis in `print("Student added successfully"`', expected: 'print("Student added successfully")' },
    { id: 5, title: 'display_students Colon', desc: 'Missing colon `:` after `def display_students()`', expected: 'def display_students():' },
    { id: 6, title: 'If Length Colon', desc: 'Missing colon `:` after `if len(students) == 0`', expected: 'if len(students) == 0:' },
    { id: 7, title: 'Dictionary Key Case', desc: 'Used `student["Name"]` instead of lowercase `student["name"]`', expected: 'print("Name:", student["name"])' },
    { id: 8, title: 'search_student Colon', desc: 'Missing colon `:` after `def search_student()`', expected: 'def search_student():' },
    { id: 9, title: 'Search If Colon', desc: 'Missing colon `:` after `if student["roll"] == search`', expected: 'if student["roll"] == search:' },
    { id: 10, title: 'Equality Comparison', desc: 'Used assignment `=` instead of `==` in `if found = False:`', expected: 'if found == False:' },
    { id: 11, title: 'calculate_average Colon', desc: 'Missing colon `:` after `def calculate_average()`', expected: 'def calculate_average():' },
    { id: 12, title: 'Marks Variable Typo', desc: 'Used `sum(mark)` instead of `sum(marks)`', expected: 'total = sum(marks)' },
    { id: 13, title: 'Average Divisor', desc: 'Divided by `4` instead of `5` (5 items in marks)', expected: 'average = total / 5' },
    { id: 14, title: 'While Loop Colon', desc: 'Missing colon `:` after `while True`', expected: 'while True:' },
    { id: 15, title: 'Elif Choice 3 Colon', desc: 'Missing colon `:` after `elif choice == "3"`', expected: 'elif choice == "3":' }
  ],
  [
    { id: 1, title: 'Welcome Print Parenthesis', desc: 'Unclosed parenthesis in `print("WELCOME TO PYTHON BANK"`', expected: 'print("WELCOME TO PYTHON BANK")' },
    { id: 2, title: 'check_balance Colon', desc: 'Missing colon `:` after `def check_balance()`', expected: 'def check_balance():' },
    { id: 3, title: 'account_holder Typo', desc: 'Used `account_holders` (plural) instead of `account_holder`', expected: 'print("Account Holder:", account_holder)' },
    { id: 4, title: 'Remove account_holders', desc: 'All uses of `account_holders` must be replaced with `account_holder`', expected: 'No reference to account_holders anywhere' },
    { id: 5, title: 'Deposit If Colon', desc: 'Missing colon `:` after `if amount > 0` in deposit_money', expected: 'if amount > 0:' },
    { id: 6, title: 'Deposit Logic Error', desc: 'Deposit subtracts balance instead of adding: `balance - amount` → `balance + amount`', expected: 'balance = balance + amount' },
    { id: 7, title: 'global blance Typo', desc: 'Typo in withdraw_money: `global blance` should be `global balance`', expected: 'global balance' },
    { id: 8, title: 'int(amounts) Typo', desc: 'Used `int(amounts)` instead of `int(amount)` in withdraw_money', expected: 'amount = int(amount)' },
    { id: 9, title: 'Withdraw Logic Error', desc: 'Withdraw adds balance instead of subtracting: `balance + amount` → `balance - amount`', expected: 'balance = balance - amount' },
    { id: 10, title: 'show_menu Colon', desc: 'Missing colon `:` after `def show_menu()`', expected: 'def show_menu():' },
    { id: 11, title: 'balances Typo', desc: 'Used `balances` instead of `balance` in account_information', expected: 'print("Balance:", balance)' },
    { id: 12, title: 'while True Colon', desc: 'Missing colon `:` after `while True` in main', expected: 'while True:' },
    { id: 13, title: 'elif choice 2 Colon', desc: 'Missing colon `:` after `elif choice == "2"`', expected: 'elif choice == "2":' },
    { id: 14, title: 'Deposit adds Balance', desc: 'Confirm deposit correctly adds: balance = balance + amount in deposit_money', expected: 'balance = balance + amount inside deposit_money' },
    { id: 15, title: 'All def colons present', desc: 'All function definitions must have colons: check_balance, deposit_money, withdraw_money, show_menu', expected: 'def check_balance(): / def deposit_money(): / def withdraw_money(): / def show_menu():' }
  ],
  [
    { id: 1, title: 'Welcome Print Parenthesis', desc: 'Unclosed parenthesis in `print("WELCOME TO CITY LIBRARY"`', expected: 'print("WELCOME TO CITY LIBRARY")' },
    { id: 2, title: 'display_books Colon', desc: 'Missing colon `:` after `def display_books()`', expected: 'def display_books():' },
    { id: 3, title: 'For Loop Variable Typo', desc: 'Used `book` instead of `books` in `for book in book:`', expected: 'for book in books:' },
    { id: 4, title: 'new_books Variable Typo', desc: 'Used `new_books` instead of `new_book` in `books.append(...)`', expected: 'books.append(new_book)' },
    { id: 5, title: 'Book Added Print Parenthesis', desc: 'Unclosed parenthesis in `print("Book added successfully"`', expected: 'print("Book added successfully")' },
    { id: 6, title: 'borrow_book Colon', desc: 'Missing colon `:` after `def borrow_book()`', expected: 'def borrow_book():' },
    { id: 7, title: 'Borrow If Colon', desc: 'Missing colon `:` after `if book_name in books`', expected: 'if book_name in books:' },
    { id: 8, title: 'book_names Variable Typo', desc: 'Used `book_names` instead of `book_name` in `borrowed_books.append(...)`', expected: 'borrowed_books.append(book_name)' },
    { id: 9, title: 'Return If Colon', desc: 'Missing colon `:` after `if book_name in borrowed_books`', expected: 'if book_name in borrowed_books:' },
    { id: 10, title: 'Return Logic Error', desc: 'Used `books.remove(book_name)` instead of `books.append(book_name)` in `return_book`', expected: 'books.append(book_name)' },
    { id: 11, title: 'show_borrowed Colon', desc: 'Missing colon `:` after `def show_borrowed()`', expected: 'def show_borrowed():' },
    { id: 12, title: 'Equality Comparison Operator', desc: 'Used assignment `=` instead of `==` in `if len(borrowed_books) = 0:`', expected: 'if len(borrowed_books) == 0:' },
    { id: 13, title: 'while True Colon', desc: 'Missing colon `:` after `while True` in `main()`', expected: 'while True:' },
    { id: 14, title: 'elif choice 6 Colon', desc: 'Missing colon `:` after `elif choice == "6"`', expected: 'elif choice == "6":' },
    { id: 15, title: 'Closed Print Parenthesis', desc: 'Unclosed parenthesis in `print("LIBRARY SYSTEM CLOSED"`', expected: 'print("LIBRARY SYSTEM CLOSED")' }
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
