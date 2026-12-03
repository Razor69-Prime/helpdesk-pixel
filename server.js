const express  = require('express');
const multer   = require('multer');
const fs       = require('fs');
const path     = require('path');
const crypto   = require('crypto');
const fetch    = require('node-fetch');
const ExcelJS  = require('exceljs');
const JSZip    = require('jszip');
const archiver = require('archiver');
const cfg      = require('./config');
const db       = require('./db');
const reportSvc = require('./report-service');
const cloudBackupCenter = require('./ops/backup/cloudinary-retention-lib');
const { assertVpsOnlyDatabase } = require('./pxl-urg-0107d-vps-guard');
const { ATTACH_EXPIRE_DAYS, isExpiredLocalAttachment } = require('./pxl-urg-0107f1-attachment-cleanup');
const { assessMaterialRequestStock } = require('./pxl-urg-0108-mr-stock-policy');
const { DEFAULT_PROJECT_GANTT_STAGES, buildSequentialGanttPlan } = require('./project-vnext-3a');
const { normalizeProjectMrItems } = require('./project-vnext-3b');
const { summarizeProjectMaterialLedger, normalizeProjectMaterialOverrideInput, checkProjectMaterialUsage } = require('./project-vnext-3c');
const { normalizePhotoIds, validateProjectPhotoEvidence, isProjectPhotoUploadRole, isProjectPhotoDeleteRole, safeProjectPhotoFilename, projectPhotoDownloadFilename, projectPhotoZipFilename, projectPhotoZipEntryName } = require('./project-vnext-3d');
const { normalizeInternalPoDraft } = require('./project-internal-po');
const os       = require('os');
const { execFileSync } = require('child_process');

// PXL-STG-0001 — staging safety guard.
// Guard hanya aktif bila APP_ENV=staging, sehingga source tetap aman saat nanti di-merge ke production.
const APP_ENV = String(process.env.APP_ENV || '').trim().toLowerCase();
const IS_STAGING = APP_ENV === 'staging';
const STAGING_SUPABASE_PROJECT_REF = String(process.env.STAGING_SUPABASE_PROJECT_REF || '').trim();
const PRODUCTION_SUPABASE_PROJECT_REF = 'chgcictuycjeqdxfrnej';

// PXL-URG-0107D — production Full-VPS guard: block accidental Supabase Cloud fallback.
assertVpsOnlyDatabase(cfg.POSTGREST_URL, APP_ENV);

if (IS_STAGING) {
  const configuredSupabaseUrl = String(cfg.SUPABASE_URL || '').trim();
  if (!STAGING_SUPABASE_PROJECT_REF) {
    throw new Error('PXL-STG-0001: STAGING_SUPABASE_PROJECT_REF wajib diisi pada Vercel staging.');
  }
  if (!configuredSupabaseUrl || !configuredSupabaseUrl.includes(STAGING_SUPABASE_PROJECT_REF)) {
    throw new Error('PXL-STG-0001: Supabase URL staging tidak cocok dengan project reference yang diizinkan.');
  }
  if (configuredSupabaseUrl.includes(PRODUCTION_SUPABASE_PROJECT_REF)) {
    throw new Error('PXL-STG-0001: Staging dilarang terhubung ke Supabase production.');
  }
}

const app  = express();
const PORT = cfg.PORT;
const UPLOADS_DIR  = path.join(__dirname, 'data', 'uploads');
const USERS_FILE   = path.join(__dirname, 'data', 'users.json');
const TICKETS_FILE = path.join(__dirname, 'data', 'tickets.json');

// PXL-SYS-0002 — lightweight slow-request monitor (runtime only, no DB writes).
const PXL_SLOW_REQUEST_THRESHOLD_MS = 5000;
const PXL_SLOW_REQUEST_LOG = process.env.PXL_SLOW_REQUEST_LOG || '/var/tmp/pixelapps-slow-requests.jsonl';
const PXL_SLOW_REQUEST_MAX_BYTES = 512 * 1024;
async function pxlRecordSlowRequest(row) {
  try {
    const st=await fs.promises.stat(PXL_SLOW_REQUEST_LOG).catch(()=>null);
    if(st&&st.size>PXL_SLOW_REQUEST_MAX_BYTES){
      const rotated=PXL_SLOW_REQUEST_LOG+'.1';
      await fs.promises.unlink(rotated).catch(()=>{});
      await fs.promises.rename(PXL_SLOW_REQUEST_LOG,rotated).catch(()=>{});
    }
    await fs.promises.appendFile(PXL_SLOW_REQUEST_LOG,JSON.stringify(row)+'\n',{encoding:'utf8',mode:0o600});
  } catch(_) { /* monitoring must never break application flow */ }
}

// PXL-REV-0052 — Cloudinary signed upload helpers
const CLOUDINARY_CLOUD_NAME = process.env.CLOUDINARY_CLOUD_NAME || '';
const CLOUDINARY_API_KEY = process.env.CLOUDINARY_API_KEY || '';
const CLOUDINARY_API_SECRET = process.env.CLOUDINARY_API_SECRET || '';
function cloudinaryReady(){ return !!(CLOUDINARY_CLOUD_NAME && CLOUDINARY_API_KEY && CLOUDINARY_API_SECRET); }
function safeDocPart(value){ return String(value||'WO').normalize('NFKD').replace(/[^a-zA-Z0-9_-]+/g,'-').replace(/^-+|-+$/g,'').slice(0,80)||'WO'; }
function cloudinarySignature(params){
  const raw=Object.keys(params).sort().map(k=>`${k}=${params[k]}`).join('&')+CLOUDINARY_API_SECRET;
  return crypto.createHash('sha1').update(raw).digest('hex');
}
async function destroyCloudinaryImage(publicId){
  if(!cloudinaryReady()||!publicId)return false;
  const timestamp=Math.floor(Date.now()/1000);
  const params={public_id:String(publicId),timestamp};
  const body=new URLSearchParams({public_id:String(publicId),timestamp:String(timestamp),api_key:CLOUDINARY_API_KEY,signature:cloudinarySignature(params)});
  const r=await fetch(`https://api.cloudinary.com/v1_1/${encodeURIComponent(CLOUDINARY_CLOUD_NAME)}/image/destroy`,{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:body.toString(),timeout:30000});
  if(!r.ok)throw new Error('Cloudinary cleanup HTTP '+r.status);
  const data=await r.json();
  return ['ok','not found'].includes(String(data.result||'').toLowerCase());
}


// PXL-URG-0084 — VPS local uploads must always exist, including local PostgREST mode.
[path.join(__dirname,'data'), UPLOADS_DIR].forEach(d => {
  if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
});
if (!db.USE_POSTGREST) {
  if (!fs.existsSync(TICKETS_FILE)) fs.writeFileSync(TICKETS_FILE, '[]');
  if (!fs.existsSync(USERS_FILE)) {
    fs.writeFileSync(USERS_FILE, JSON.stringify([
      { id:'u1', username:'admin',    password:'admin888', name:'Admin',    role:'admin'      },
      { id:'u2', username:'akunting', password:'akun2024', name:'Akunting', role:'accounting' }
    ], null, 2));
  }
}

// ── User helpers ──
function readUsers() {
  if (db.USE_POSTGREST) return []; // Supabase: gunakan async getUsers()
  return JSON.parse(fs.readFileSync(USERS_FILE, 'utf8'));
}
function writeUsers(data) {
  if (db.USE_POSTGREST) return; // Supabase: gunakan async updateUser()
  fs.writeFileSync(USERS_FILE, JSON.stringify(data, null, 2));
}

// ── Multer — memory storage untuk Supabase, disk untuk lokal ──
const storage = db.USE_POSTGREST
  ? multer.memoryStorage()
  : multer.diskStorage({
      destination: (_,__,cb) => cb(null, UPLOADS_DIR),
      filename:    (_,file,cb) => cb(null, crypto.randomBytes(10).toString('hex') + path.extname(file.originalname).toLowerCase())
    });
const upload = multer({
  storage,
  limits: { fileSize: 10*1024*1024 },
  fileFilter: (_,file,cb) => {
    ['.jpg','.jpeg','.png','.pdf'].includes(path.extname(file.originalname).toLowerCase())
      ? cb(null,true) : cb(new Error('Format tidak didukung.'));
  }
});

function saveVpsUpload(file, prefix='invoice') {
  if (!file) return null;
  const ext = path.extname(file.originalname || '').toLowerCase();
  const filename = prefix + '-' + crypto.randomBytes(10).toString('hex') + ext;
  const filepath = path.join(UPLOADS_DIR, filename);
  if (file.buffer) fs.writeFileSync(filepath, file.buffer);
  else if (file.path) {
    if (path.resolve(file.path) !== path.resolve(filepath)) fs.copyFileSync(file.path, filepath);
  } else {
    throw new Error('Berkas upload tidak memiliki buffer/path yang dapat disimpan.');
  }
  return '/uploads/' + filename;
}


// PXL-REV-0050 — upload khusus workbook Inventory.
// ExcelJS membaca .xlsx; file lama .xls perlu disimpan ulang sebagai .xlsx.
const inventoryExcelUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024 },
  fileFilter: (_, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (ext === '.xlsx') return cb(null, true);
    cb(new Error('File Inventory harus berformat .xlsx. Untuk file .xls, buka lalu Save As menjadi .xlsx.'));
  }
});

const jwt = require('jsonwebtoken');
const JWT_SECRET = cfg.SESSION_SECRET;

// ── JWT Session Middleware ──
// Token dikirim via Authorization header dari frontend (localStorage)
// Bekerja sempurna di Vercel serverless tanpa cookie issue
app.use(express.json({ limit: '5mb' }));
app.use(express.urlencoded({ extended: true, limit: '5mb' }));
app.use((req,res,next)=>{
  const started=Date.now();
  res.on('finish',()=>{
    const duration_ms=Date.now()-started;
    if(duration_ms<PXL_SLOW_REQUEST_THRESHOLD_MS)return;
    void pxlRecordSlowRequest({
      ts:new Date().toISOString(),method:req.method,path:String(req.originalUrl||req.url||'').split('?')[0].slice(0,240),
      status:Number(res.statusCode||0),duration_ms
    });
  });
  next();
});

// Header dan endpoint identitas environment dipakai UI untuk menampilkan penanda STAGING.
app.use((req, res, next) => {
  res.setHeader('X-PXL-Environment', IS_STAGING ? 'staging' : 'production');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  if (req.path.startsWith('/api/')) {res.setHeader('Cache-Control', 'no-store, max-age=0');res.setHeader('Pragma', 'no-cache');}
  next();
});
app.get('/api/environment', (req, res) => {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  res.json({
    environment: IS_STAGING ? 'staging' : 'production',
    staging: IS_STAGING,
    project_ref: IS_STAGING ? STAGING_SUPABASE_PROJECT_REF : null
  });
});

// PXL-STG-0002 — marker data sampling hanya boleh digunakan di staging.
const STAGING_DEMO_MARKER = 'STG-DEMO';
function containsStagingDemoMarker(value) {
  if (value == null) return false;
  if (typeof value === 'string') return value.toUpperCase().includes(STAGING_DEMO_MARKER);
  try { return JSON.stringify(value).toUpperCase().includes(STAGING_DEMO_MARKER); }
  catch (_) { return false; }
}
function blockStagingDemoOnProduction(req, res, next) {
  if (!IS_STAGING && containsStagingDemoMarker(req.body)) {
    return res.status(403).json({ error: 'Data STG-DEMO dilarang dibuat pada server production.' });
  }
  next();
}

app.use((req, res, next) => {
  req.session = { user: null };
  req.session.destroy = (cb) => {
    req.session.user = null;
    if (cb) cb();
  };
  req.session._setUser = (user) => {
    req.session.user = user;
  };

  // Baca token dari Authorization header atau query param
  const authHeader = req.headers['authorization'] || '';
  const token = authHeader.startsWith('Bearer ')
    ? authHeader.slice(7)
    : req.headers['x-auth-token'] || '';

  if (token) {
    try {
      const decoded = jwt.verify(token, JWT_SECRET);
      req.session.user = decoded.user;
    } catch(e) {
      // token invalid/expired — biarkan null
    }
  }
  next();
});
app.use(express.static(path.join(__dirname, 'public')));
app.use('/uploads', express.static(UPLOADS_DIR));

// Pastikan manifest.json di-serve dengan Content-Type yang benar (penting untuk PWA install Android)
app.get('/manifest.json', (req, res) => {
  res.setHeader('Content-Type', 'application/manifest+json');
  res.sendFile(path.join(__dirname, 'public', 'manifest.json'));
});

// Pastikan icon PNG di-serve dengan Content-Type yang benar
app.get('/icons/:file', (req, res) => {
  res.setHeader('Content-Type', 'image/png');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.sendFile(path.join(__dirname, 'public', 'icons', req.params.file));
});

// ── Auth middleware ──
function requireAuth(req, res, next) {
  if (!req.session.user) return res.status(401).json({ error: 'Unauthorized' });
  next();
}
function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.session.user) return res.status(401).json({ error: 'Unauthorized' });
    // superadmin selalu lolos semua role check
    if (req.session.user.role === 'superadmin') return next();
    if (!roles.includes(req.session.user.role)) return res.status(403).json({ error: 'Akses ditolak.' });
    next();
  };
}

// PXL-REV-0048: proteksi backend untuk modul sensitif per divisi.
function denyRole(...roles) {
  return (req, res, next) => {
    if (!req.session.user) return res.status(401).json({ error: 'Unauthorized' });
    if (req.session.user.role === 'superadmin') return next();
    if (roles.includes(req.session.user.role)) return res.status(403).json({ error: 'Akses modul tidak tersedia untuk divisi Anda.' });
    next();
  };
}
const CRM_READ_ROLES=['sales','admin','manager','accounting','superadmin'];
const SO_READ_ROLES=['sales','admin','manager','accounting','superadmin'];
const INVOICE_READ_ROLES=['accounting','admin','manager','superadmin'];

function trackExpiry(t) { return new Date(new Date(t.created_at).getTime() + cfg.TRACK_DAYS * 864e5); }
function isExpired(t)   { return new Date() > trackExpiry(t); }

function buildSessionUser(u){
  const role=String(u.role||'').toLowerCase();
  return {
    id:u.id, username:u.username, name:u.name, role:u.role,
    custom_menus:Array.isArray(u.custom_menus)?u.custom_menus:[],
    custom_menus_override:u.custom_menus_override===true,
    pr_roles:Array.isArray(u.pr_roles)?u.pr_roles:[],
    // PXL-URG-0080: Superadmin bypass seluruh akses dan tidak diklasifikasikan sebagai Sales/Teknisi.
    extra_roles:role==='superadmin'?[]:(Array.isArray(u.extra_roles)?u.extra_roles:[]),
    allow_invoice_no_wo:u.allow_invoice_no_wo===true
  };
}
function normalizeServiceCenterMenus(role,menus){
  const list=Array.isArray(menus)?[...new Set(menus)]:[];
  const hasServicePermission=list.some(x=>String(x||'').startsWith('service_'));
  if(String(role||'').toLowerCase()==='technician'||hasServicePermission){
    if(!list.includes('service_center')) list.push('service_center');
  }
  return list;
}

// ══════════════════════════════════════════
//  AUTH
// ══════════════════════════════════════════
app.post('/api/login', async (req, res) => {
  try {
    let u;
    if (db.USE_POSTGREST) {
      const users = await db.getUsersWithPassword();
      u = users.find(u => u.username === req.body.username && u.password === req.body.password);
    } else {
      const users = readUsers();
      u = users.find(u => u.username === req.body.username && u.password === req.body.password);
    }
    if (!u) return res.status(401).json({ error: 'Username atau password salah.' });
    if (u.is_active === false) return res.status(403).json({ error: 'Akun Anda telah dinonaktifkan. Hubungi admin untuk informasi lebih lanjut.' });
    const userData = buildSessionUser({...u,custom_menus:normalizeServiceCenterMenus(u.role,u.custom_menus)});
    req.session._setUser(userData);
    logActivity(req, 'auth', 'LOGIN', `${userData.name} (${userData.role}) login berhasil`);
    const token = jwt.sign({ user: userData }, JWT_SECRET, { expiresIn: '8h' });
    // Kirim signature_url terpisah di response (tidak masuk JWT)
    res.json({ ok: true, user: { ...userData, signature_url: u.signature_url||null }, token });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/logout', (req, res) => {
  logActivity(req, 'auth', 'LOGOUT', req.session?.user?.name ? `${req.session.user.name} logout` : '');
  req.session.destroy();
  res.json({ ok: true });
});
app.get('/api/me', async (req, res) => {
  res.setHeader('Cache-Control','no-store, no-cache, must-revalidate, private');
  if (!req.session.user) return res.status(401).json({ error: 'Unauthorized' });
  try{
    const users=db.USE_POSTGREST?await db.getUsersWithPassword():readUsers();
    const fresh=users.find(u=>String(u.id)===String(req.session.user.id));
    if(!fresh||fresh.is_active===false) return res.status(401).json({error:'Unauthorized'});
    const normalizedMenus=normalizeServiceCenterMenus(fresh.role,fresh.custom_menus);
    const user=buildSessionUser({...fresh,custom_menus:normalizedMenus});
    req.session._setUser(user);
    const token=jwt.sign({user},JWT_SECRET,{expiresIn:'8h'});
    res.json({user,token});
  }catch(e){res.status(500).json({error:e.message});}
});

// ══════════════════════════════════════════
//  USER MANAGEMENT
// ══════════════════════════════════════════

app.get('/api/users', requireRole('superadmin'), async (req, res) => {
  try {
    if (db.USE_POSTGREST) {
      const users = await db.getUsers();
      // Exclude signature_url dari list (besar, tidak perlu di list)
      return res.json(users.map(({ signature_url: _, ...u }) => u));
    }
    res.json(readUsers().map(({ password: _, ...u }) => u));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Endpoint khusus ambil signature satu user (untuk PDF export)
app.get('/api/users/:id/signature', requireAuth, async (req, res) => {
  try {
    const users = await db.getUsers();
    const u = users.find(u => u.id === req.params.id || u.name === req.params.id);
    res.json({ signature_url: u?.signature_url || null });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/users', requireRole('superadmin'), async (req, res) => {
  try {
    const { username, password, name, role, custom_menus } = req.body;
    if (!username || !password || !name || !role)
      return res.status(400).json({ error: 'Semua field wajib diisi.' });
    if (db.USE_POSTGREST) {
      const existing = await db.getUsersWithPassword();
      if (existing.find(u => u.username === username))
        return res.status(409).json({ error: 'Username sudah digunakan.' });
      const saved = await db.insertUser({ username, password, name, role, custom_menus: custom_menus||[], is_active: true });
      return res.status(201).json(saved);
    }
    const users = readUsers();
    if (users.find(u => u.username === username))
      return res.status(409).json({ error: 'Username sudah digunakan.' });
    const newUser = { id: crypto.randomUUID(), username, password, name, role, custom_menus: custom_menus||[], is_active: true };
    users.push(newUser);
    writeUsers(users);
    const { password: _, ...safe } = newUser;
    logActivity(req, 'users', 'TAMBAH USER', `Username: ${username} · Role: ${role}`);
    res.status(201).json(safe);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.patch('/api/users/:id', requireRole('superadmin'), async (req, res) => {
  try {
    const callerRole = req.session.user.role;
    let targetUser;
    if (db.USE_POSTGREST) {
      const all = await db.getUsersWithPassword();
      targetUser = all.find(u => u.id === req.params.id);
    } else {
      targetUser = readUsers().find(u => u.id === req.params.id);
    }
    if (!targetUser) return res.status(404).json({ error: 'User tidak ditemukan.' });
    if (targetUser.role === 'superadmin' && callerRole !== 'superadmin')
      return res.status(403).json({ error: 'Hanya Super Admin yang bisa mengubah akun Super Admin.' });
    if (req.body.role === 'superadmin' && callerRole !== 'superadmin')
      return res.status(403).json({ error: 'Hanya Super Admin yang bisa assign role Super Admin.' });
    if (req.session.user.id === req.params.id && req.body.role && req.body.role !== callerRole)
      return res.status(400).json({ error: 'Tidak bisa mengubah role akun Anda sendiri.' });
    if (req.session.user.id === req.params.id && req.body.is_active === false)
      return res.status(400).json({ error: 'Tidak bisa menonaktifkan akun Anda sendiri.' });

    // Validasi & cek duplikat username jika diubah
    if (req.body.username && req.body.username !== targetUser.username) {
      const allUsersList = db.USE_POSTGREST ? await db.getUsersWithPassword() : readUsers();
      const clash = allUsersList.find(u => u.username === req.body.username && u.id !== req.params.id);
      if (clash) return res.status(409).json({ error: 'Username sudah digunakan oleh akun lain.' });
    }

    const { username, name, password, role, custom_menus, custom_menus_override, signature_url, pr_roles, extra_roles, allow_invoice_no_wo, is_active } = req.body;
    const patch = {};
    if (username)                     patch.username      = username;
    if (name)                         patch.name          = name;
    if (password)                     patch.password      = password;
    if (role)                         patch.role          = role;
    if (custom_menus !== undefined) {
      const effectiveRole=role||targetUser.role;
      patch.custom_menus=normalizeServiceCenterMenus(effectiveRole,custom_menus);
    }
    if (custom_menus_override !== undefined) patch.custom_menus_override = custom_menus_override === true;
    if (signature_url !== undefined)  patch.signature_url = signature_url;
    if (pr_roles !== undefined)       patch.pr_roles      = pr_roles;
    if (extra_roles !== undefined)    patch.extra_roles   = extra_roles;
    if (allow_invoice_no_wo !== undefined) patch.allow_invoice_no_wo = allow_invoice_no_wo;
    if (is_active !== undefined)      patch.is_active     = is_active;

    if (db.USE_POSTGREST) {
      const updated = await db.updateUser(req.params.id, patch);
      return res.json(updated);
    }
    const users = readUsers();
    const idx = users.findIndex(u => u.id === req.params.id);
    Object.assign(users[idx], patch);
    writeUsers(users);
    const { password: _, ...safe } = users[idx];
    res.json(safe);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/users/:id', requireRole('superadmin'), async (req, res) => {
  try {
    if (req.session.user.id === req.params.id)
      return res.status(400).json({ error: 'Tidak bisa menghapus akun Anda sendiri.' });
    let target;
    if (db.USE_POSTGREST) {
      const all = await db.getUsersWithPassword();
      target = all.find(u => u.id === req.params.id);
    } else {
      target = readUsers().find(u => u.id === req.params.id);
    }
    if (!target) return res.status(404).json({ error: 'User tidak ditemukan.' });
    if (target.role === 'superadmin' && req.session.user.role !== 'superadmin')
      return res.status(403).json({ error: 'Hanya Super Admin yang bisa menghapus akun Super Admin.' });
    if (db.USE_POSTGREST) {
      await db.deleteUser(req.params.id);
    } else {
      writeUsers(readUsers().filter(u => u.id !== req.params.id));
    }
    logActivity(req, 'users', 'HAPUS USER', `User ID: ${req.params.id} · Nama: ${target.name}`);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── GET daftar Sales PIC ──
app.get('/api/sales-pics', requireAuth, async (req, res) => {
  try {
    let users;
    if (db.USE_POSTGREST) users = await db.getUsersWithPassword();
    else users = readUsers();
    const sales = users.filter(u =>
      String(u.role||'').toLowerCase()!=='superadmin'
      && (u.role === 'sales' || (Array.isArray(u.extra_roles) && u.extra_roles.includes('sales')))
      && u.is_active !== false
    ).map(({ password: _, ...u }) => u);
    res.json(sales);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Endpoint publik daftar teknisi aktif — dipakai untuk dropdown assign teknisi
// oleh role yang tidak punya akses penuh ke /api/users (mis. operator)
app.get('/api/technician-pics', requireAuth, async (req, res) => {
  try {
    let users;
    if (db.USE_POSTGREST) users = await db.getUsersWithPassword();
    else users = readUsers();
    const techs = users.filter(u =>
      String(u.role||'').toLowerCase()!=='superadmin'
      && (u.role === 'technician' || (Array.isArray(u.extra_roles) && u.extra_roles.includes('technician')))
      && u.is_active !== false
    ).map(({ password: _, ...u }) => u);
    res.json(techs);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── GET dashboard data (manager + admin) ──
app.get('/api/dashboard', requireRole('manager','admin'), async (req, res) => {
  try {
    // Gabungkan aktif + arsip agar semua data masuk ke report/dashboard
    const [active, archived] = await Promise.all([
      db.getTickets(null, false),
      db.getArchivedTickets()
    ]);
    const all = [...active, ...archived];
    const enriched = await Promise.all(all.map(async t => {
      const invoices = await db.getInvoicesByTicket(t.id);
      return { ...t, invoices: invoices || [] };
    }));
    res.json(enriched);
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// ══════════════════════════════════════════
//  SALES TARGETS (admin only)
// ══════════════════════════════════════════

// GET semua targets
app.get('/api/sales-targets', requireRole('admin','manager','superadmin'), async (req, res) => {
  try {
    res.json(await db.getSalesTargets());
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// PXL-SALES-UI-0009 — bootstrap Sales Performance
app.get('/api/sales-performance/bootstrap', requireRole('manager','superadmin','admin'), async (req, res) => {
  try {
    const [targets, users] = await Promise.all([db.getSalesTargets(), db.getUsers()]);
    const sales_pics = (users || []).filter(u =>
      u.is_active !== false &&
      String(u.role || '').toLowerCase() !== 'superadmin' &&
      (u.role === 'sales' || (Array.isArray(u.extra_roles) && u.extra_roles.includes('sales')))
    ).map(u => ({ id:u.id, name:u.name, role:u.role }));
    res.setHeader('Cache-Control','no-store, no-cache,must-revalidate,private');
    res.json({ targets:Array.isArray(targets)?targets:[], sales_pics });
  } catch(e) { res.status(500).json({ error:e.message }); }
});

// POST tambah/update target — { sales_pic, year_month (YYYY-MM), target_amount }
app.post('/api/sales-targets', requireRole('admin','superadmin','manager'), async (req, res) => {
  try {
    const { sales_pic, year_month, target_amount } = req.body;
    if (!sales_pic || !year_month || target_amount == null) {
      return res.status(400).json({ error: 'sales_pic, year_month, dan target_amount wajib diisi.' });
    }
    const entry = await db.upsertSalesTarget({
      sales_pic, year_month, target_amount,
      updated_by: req.session.user.name
    });
    res.status(201).json(entry);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// DELETE target
app.delete('/api/sales-targets/:id', requireRole('admin','superadmin','manager'), async (req, res) => {
  try {
    await db.deleteSalesTarget(req.params.id);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ══════════════════════════════════════════
//  TICKETS
// ══════════════════════════════════════════
// PXL-VNEXT-2C4 — list payload tidak membawa blob tanda tangan.
// TTD tetap tersedia lewat endpoint tracking/detail saat PDF/BAST dibutuhkan.
function compactTicketForList(ticket){
  const row={...(ticket||{})};
  delete row.tech_signature;
  delete row.customer_signature;
  return row;
}
app.get('/api/tickets', requireAuth, async (req, res) => {
  const startedAt = Date.now();
  try {
    const role   = req.session.user.role;
    // teknisi hanya lihat tiket yang di-assign ke dirinya
    const filter = role === 'technician' ? req.session.user.name : null; // superadmin: null (lihat semua)
    const tickets = await db.getTickets(filter);
    const relations = await db.getTicketRelationsBatch(tickets.map(t => t.id));
    const enriched = tickets.map(t => {
      const id = String(t.id);
      return {
        ...compactTicketForList(t),
        invoices: relations.invoices[id] || [],
        status_history: relations.status_history[id] || [],
        job_stages: relations.job_stages[id] || []
      };
    });
    res.set('Server-Timing', `tickets;dur=${Date.now()-startedAt}`);
    res.json(enriched);
  } catch(e) {
    console.error(`[PXL-REV-0056] GET /api/tickets gagal setelah ${Date.now()-startedAt}ms`, e);
    res.status(500).json({ error: e.message });
  }
});

// PXL-STG-0009A10 — validasi cuti approved juga berlaku untuk assign dari halaman Laporan/WO.
const leaveDateOnly = value => {
  if (!value) return null;
  const raw = String(value);
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Makassar', year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(date);
  const get = type => parts.find(part => part.type === type)?.value;
  return `${get('year')}-${get('month')}-${get('day')}`;
};
const leaveKey = value => String(value ?? '').trim().toLowerCase();
const leaveTechniciansFromBody = body => {
  const source = body || {};
  const values = [];
  const add = value => {
    if (Array.isArray(value)) value.forEach(add);
    else if (value && typeof value === 'object') values.push(value.id || value.user_id || value.technician_id || value.name || value.username);
    else if (value != null && String(value).trim()) values.push(value);
  };
  add(source.technicians);
  add(source.technician);
  add(source.assigned_to);
  add(source.assigned_to2);
  add(source.technician_1);
  add(source.technician_2);
  return [...new Map(values.filter(Boolean).map(value => [leaveKey(value), value])).values()].slice(0, 2);
};
const leaveDayBefore = value => {
  const date = leaveDateOnly(value); if (!date) return null;
  const parsed = new Date(`${date}T00:00:00Z`); parsed.setUTCDate(parsed.getUTCDate() - 1);
  return parsed.toISOString().slice(0, 10);
};
const leaveEffectiveEnd = row => {
  const end = leaveDateOnly(row?.end_date), beforeReturn = leaveDayBefore(row?.return_date);
  return beforeReturn && (!end || beforeReturn > end) ? beforeReturn : end;
};
async function approvedLeaveConflicts(technicians, workDate) {
  if (!workDate || !Array.isArray(technicians) || !technicians.length || typeof db.getLeaveRequests !== 'function') return [];
  const keys = new Set(technicians.flatMap(value => value && typeof value === 'object'
    ? [value.id, value.user_id, value.technician_id, value.name, value.full_name, value.username]
    : [value]).map(leaveKey).filter(Boolean));
  if (typeof db.getUsers === 'function') {
    const allUsers = await db.getUsers();
    for (const account of Array.isArray(allUsers) ? allUsers : []) {
      const aliases = [account.id, account.user_id, account.name, account.full_name, account.username].map(leaveKey).filter(Boolean);
      if (aliases.some(alias => keys.has(alias))) aliases.forEach(alias => keys.add(alias));
    }
  }
  const requests = await db.getLeaveRequests();
  return (Array.isArray(requests) ? requests : []).filter(row => {
    const start = leaveDateOnly(row.start_date), end = leaveEffectiveEnd(row);
    return leaveKey(row.status) === 'approved' && start && end && workDate >= start && workDate <= end &&
      [row.applicant_user_id, row.applicant_name, row.created_by_id, row.created_by].map(leaveKey).some(key => keys.has(key));
  });
}
function sendLeaveAssignmentConflict(res, conflicts, workDate, canForce) {
  const rows = [...new Map(conflicts.map(row => [String(row.id), row])).values()];
  const names = [...new Set(rows.map(row => row.applicant_name).filter(Boolean))];
  return res.status(409).json({
    error: `Teknisi ${names.join(', ')} sedang cuti pada ${workDate}. Assignment diblokir.`,
    code: 'TECHNICIAN_ON_APPROVED_LEAVE', can_force: Boolean(canForce), scheduled_date: workDate,
    conflicts: rows.map(row => ({
      request_id: row.id, request_number: row.request_number || null,
      user_id: row.applicant_user_id || null, technician: row.applicant_name || null,
      start_date: leaveDateOnly(row.start_date), end_date: leaveEffectiveEnd(row),
      requested_end_date: leaveDateOnly(row.end_date), return_date: leaveDateOnly(row.return_date), leave_type: row.leave_type || null
    }))
  });
}

const WORK_ORDER_TYPES=['Survey','Project','Operasional','Unclassified'];
const MANUAL_WORK_ORDER_TYPES=['Survey','Operasional','Project'];
const WORK_ORDER_TYPE_OVERRIDE_ROLES=['manager','admin','superadmin'];
function classifyWorkOrderType(input, crmCustomers=[]){
  const row=input||{};
  const text=[row.wo_number,row.project_name,row.description].filter(Boolean).join(' ').toLowerCase();
  if(/(^|[^a-z0-9])survey([^a-z0-9]|$)/i.test(text)) return 'Survey';
  const customerName=String(row.customer_name||'').trim().toLowerCase();
  const exactCrm=(crmCustomers||[]).find(c=>String(c.name||'').trim().toLowerCase()===customerName);
  if(exactCrm&&/(kantor\s+desa|(^|[^a-z0-9])desa([^a-z0-9]|$)|(^|[^a-z0-9])bpn([^a-z0-9]|$))/i.test(String(exactCrm.name||''))) return 'Project';
  if(/(^|[^a-z0-9])(instalasi|maintenance)([^a-z0-9]|$)/i.test(text)) return 'Operasional';
  return 'Unclassified';
}

function validHttpUrl(value){
  if(!value) return true;
  try{const u=new URL(String(value));return ['http:','https:'].includes(u.protocol)}catch(_){return false}
}
function sanitizeSurveyLines(lines, kind='material'){
  const rows=Array.isArray(lines)?lines:[];
  return rows.map((row,index)=>{
    const name=String(row?.name||row?.item_name||'').trim();
    const qty=Number(row?.qty||0);
    const unit=String(row?.unit||'pcs').trim()||'pcs';
    if(!name) throw new Error(`${kind==='service'?'Nama jasa':'Nama material'} baris ${index+1} wajib diisi.`);
    if(!(qty>0)) throw new Error(`Qty ${name} harus lebih dari 0.`);
    return {
      name, qty, unit,
      notes:String(row?.notes||'').trim()||null,
      ...(kind==='material'?{
        inventory_item_id:row?.inventory_item_id||null,
        source_type:row?.inventory_item_id?'inventory':'manual'
      }:{item_type:'service'})
    };
  });
}

app.post('/api/tickets', requireRole('technician','admin','superadmin','manager','operator','sales'), blockStagingDemoOnProduction, async (req, res) => {
  try {
    const now   = new Date().toISOString();
    const token = crypto.randomBytes(14).toString('hex');
    const role  = req.session.user.role;

    // Build technicians array (max 2)
    let technicians = [];
    if (['admin','superadmin','manager','operator','sales'].includes(role)) {
      // admin/superadmin/manager/operator assign: ambil dari assigned_to
      const raw = req.body.assigned_to;
      if (Array.isArray(raw)) {
        technicians = raw.filter(Boolean).slice(0, 2);
      } else if (raw) {
        technicians = [raw];
      }
      if (req.body.assigned_to2 && technicians.length < 2) {
        technicians.push(req.body.assigned_to2);
      }
    } else {
      // teknisi assign ke diri sendiri
      technicians = [req.session.user.name];
    }
    if (!technicians.length) technicians = [req.session.user.name];
    const workDate = leaveDateOnly(req.body.worked_at || req.body.scheduled_date);
    const leaveConflicts = await approvedLeaveConflicts(technicians, workDate);
    const canForceLeave = ['manager','admin','superadmin'].includes(leaveKey(role));
    if (leaveConflicts.length && (req.body.force_leave_assignment !== true || !canForceLeave)) {
      return sendLeaveAssignmentConflict(res, leaveConflicts, workDate, canForceLeave);
    }

    const crmCustomers = await db.getCrmCustomers();
    const sourceType = String(req.body.source_type||'manual').trim().toLowerCase()||'manual';
    const requestedWorkOrderType = String(req.body.work_order_type||'').trim();
    if(sourceType==='manual' && requestedWorkOrderType && !MANUAL_WORK_ORDER_TYPES.includes(requestedWorkOrderType)){
      return res.status(400).json({error:'Tipe WO manual harus Survey, Operasional, atau Project.'});
    }
    const mayOverrideWorkOrderType = WORK_ORDER_TYPE_OVERRIDE_ROLES.includes(String(role||'').toLowerCase());
    const workOrderType = sourceType==='manual' && MANUAL_WORK_ORDER_TYPES.includes(requestedWorkOrderType)
      ? requestedWorkOrderType
      : (mayOverrideWorkOrderType && WORK_ORDER_TYPES.includes(requestedWorkOrderType)
        ? requestedWorkOrderType
        : classifyWorkOrderType(req.body, crmCustomers));
    const googleMapsUrl=String(req.body.google_maps_url||'').trim()||null;
    if(!validHttpUrl(googleMapsUrl)) return res.status(400).json({error:'Google Maps Link harus berupa URL http/https yang valid.'});
    const existingTickets=await db.getTickets(null,true);
    if(existingTickets.some(row=>String(row.wo_number||'').trim().toLowerCase()===String(req.body.wo_number||'').trim().toLowerCase())){
      return res.status(409).json({error:'Nomor WO sudah pernah digunakan dan tidak boleh dipakai ulang.'});
    }
    const ticket = await db.insertTicket({
      wo_number:      req.body.wo_number,
      work_order_type:workOrderType,
      google_maps_url:googleMapsUrl,
      ...(workOrderType === 'Survey' ? {
        survey_location:req.body.survey_location||null,
        survey_pic_name:req.body.survey_pic_name||null,
        survey_pic_phone:req.body.survey_pic_phone||null,
        survey_notes:req.body.survey_notes||null,
        survey_result:req.body.survey_result||null
      } : {}),
      project_name:   req.body.project_name  || null,
      customer_name:  req.body.customer_name || null,
      customer_phone: req.body.customer_phone|| null,
      technicians:    technicians,               // array
      technician:     technicians[0],            // backward compat display
      created_by:     req.session.user.name,
      status:         'assigned',
      worked_at:      req.body.worked_at,
      description:    req.body.description   || null,
      rating:         req.body.rating        || 0,
      tracking_token: token,
      last_lat:       req.body.lat           || null,
      last_lng:       req.body.lng           || null,
      last_gps_at:    req.body.lat ? now : null,
      // PXL-STG-0002 — relasi integrasi bersifat opsional; WO manual tetap valid.
      source_type:    sourceType,
      sales_order_id: req.body.sales_order_id || null,
      so_number:      req.body.so_number      || null,
      crm_customer_id:req.body.crm_customer_id|| null,
      integration_key:req.body.integration_key|| null,
      integration_meta:req.body.integration_meta||{},
    });
    await db.insertStatusHistory({
      ticket_id: ticket.id, status: 'assigned', timestamp: now,
      technician: req.session.user.name,
      lat: req.body.lat || null, lng: req.body.lng || null
    });
    logActivity(req, 'ticket', 'BUAT TIKET', `WO: ${ticket.wo_number} → Teknisi: ${technicians.join(', ')}`);
    createNotification({
      type: 'tiket',
      text: `<b>Tiket baru</b> ${ticket.wo_number} dibuat oleh ${req.session.user.name}`,
      target_role: 'superadmin',
      ref_id: ticket.id,
      created_by: req.session.user.name,
    });
    createNotification({
      type: 'tiket',
      text: `<b>Tiket baru</b> ${ticket.wo_number} dibuat oleh ${req.session.user.name}`,
      target_role: 'manager',
      ref_id: ticket.id,
      created_by: req.session.user.name,
    });
    res.status(201).json({
      ...ticket,
      invoices:       [],
      status_history: [{ status: 'assigned', timestamp: now, technician: req.session.user.name }],
      job_stages:     []
    });
  } catch(e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// PXL-VNEXT-2C — hasil survey hanya untuk WO Manual bertipe Survey.
app.post('/api/tickets/:id/survey-report', requireRole('technician'), async (req,res)=>{
  try{
    const ticket=(await db.getTickets(null,true)).find(x=>String(x.id)===String(req.params.id));
    if(!ticket)return res.status(404).json({error:'Work Order tidak ditemukan.'});
    if(String(ticket.source_type||'manual').toLowerCase()!=='manual'||ticket.sales_order_id||ticket.so_number)return res.status(400).json({error:'Laporan Survey hanya berlaku untuk WO Manual.'});
    if(String(ticket.work_order_type||'')!=='Survey')return res.status(400).json({error:'WO ini bukan tipe Survey.'});
    if(String(ticket.status||'').toLowerCase()==='cancelled')return res.status(409).json({error:'WO Cancelled tidak dapat diisi laporan Survey.'});
    const role=String(req.session.user.role||'').toLowerCase();
    const techs=Array.isArray(ticket.technicians)?ticket.technicians:[ticket.technician].filter(Boolean);
    if(role!=='superadmin'&&!techs.some(n=>String(n||'').trim().toLowerCase()===String(req.session.user.name||'').trim().toLowerCase()))return res.status(403).json({error:'WO Survey ini tidak ditugaskan kepada Anda.'});
    if(ticket.survey_sales_order_id)return res.status(409).json({error:'Hasil Survey sudah menjadi Sales Order dan tidak dapat diubah.'});
    const materials=sanitizeSurveyLines(req.body.materials,'material');
    const services=sanitizeSurveyLines(req.body.services,'service');
    if(!materials.length&&!services.length)return res.status(400).json({error:'Minimal isi 1 Material atau Jasa hasil Survey.'});
    const now=new Date().toISOString();
    const updated=await db.updateTicket(ticket.id,{
      survey_status:'ready_for_so',
      // PXL-VNEXT-2D1 — field naratif lama tidak ditimpa agar history Survey existing tetap aman.
      survey_technical_notes:String(req.body.technical_notes||'').trim()||null,
      survey_constraints:String(req.body.constraints||'').trim()||null,
      survey_materials:materials,
      survey_services:services,
      survey_completed_at:now,
      survey_completed_by:req.session.user.name
    });
    logActivity(req,'ticket','SUBMIT HASIL SURVEY',`${ticket.wo_number} · ${materials.length} material · ${services.length} jasa`);
    res.json({ok:true,ticket:updated,survey_status:'ready_for_so'});
  }catch(e){res.status(400).json({error:e.message})}
});

// PXL-VNEXT-2C — Cancel tidak menghapus record/nomor WO.
app.post('/api/tickets/:id/cancel', requireRole('manager','admin','superadmin'), async (req,res)=>{
  try{
    const reason=String(req.body.reason||'').trim();
    if(!reason)return res.status(400).json({error:'Alasan pembatalan wajib diisi.'});
    const ticket=(await db.getTickets(null,true)).find(x=>String(x.id)===String(req.params.id));
    if(!ticket)return res.status(404).json({error:'Work Order tidak ditemukan.'});
    if(String(ticket.status||'').toLowerCase()==='cancelled')return res.status(409).json({error:'Work Order sudah Cancelled.'});
    if(String(ticket.status||'').toLowerCase()==='done')return res.status(409).json({error:'Work Order yang sudah selesai tidak dapat dibatalkan.'});
    const now=new Date().toISOString();
    const updated=await db.updateTicket(ticket.id,{status:'cancelled',cancelled_at:now,cancelled_by:req.session.user.name,cancel_reason:reason});
    await db.insertStatusHistory({ticket_id:ticket.id,status:'cancelled',timestamp:now,technician:req.session.user.name,lat:null,lng:null});
    logActivity(req,'ticket','CANCEL WORK ORDER',`${ticket.wo_number} · ${reason}`);
    res.json({ok:true,ticket:updated});
  }catch(e){res.status(400).json({error:e.message})}
});

// PXL-VNEXT-2C — sumber prefill SO dari hasil Survey. Permission memakai permission existing Buat WO.
app.get('/api/tickets/:id/survey-sales-order-draft', requireSalesOrderPermission('sales_order_create_wo'), async (req,res)=>{
  try{
    const ticket=(await db.getTickets(null,true)).find(x=>String(x.id)===String(req.params.id));
    if(!ticket)return res.status(404).json({error:'Work Order Survey tidak ditemukan.'});
    if(String(ticket.source_type||'manual').toLowerCase()!=='manual'||String(ticket.work_order_type||'')!=='Survey')return res.status(400).json({error:'Sumber Sales Order harus WO Manual bertipe Survey.'});
    if(String(ticket.status||'').toLowerCase()!=='done')return res.status(409).json({error:'WO Survey harus selesai terlebih dahulu.'});
    if(!['ready_for_so','so_created'].includes(String(ticket.survey_status||'')))return res.status(409).json({error:'Hasil Survey belum siap dibuat Sales Order.'});
    const crmCustomers=await db.getCrmCustomers();
    const customer=(crmCustomers||[]).find(c=>String(c.id||'')===String(ticket.crm_customer_id||''))||(crmCustomers||[]).find(c=>String(c.name||'').trim().toLowerCase()===String(ticket.customer_name||'').trim().toLowerCase())||null;
    res.json({
      source_ticket_id:ticket.id,source_wo_number:ticket.wo_number,
      existing_sales_order_id:ticket.survey_sales_order_id||null,existing_so_number:ticket.survey_so_number||null,
      customer_name:ticket.customer_name||'',customer_phone:ticket.customer_phone||'',project_name:ticket.project_name||'',address:customer?.address||'',google_maps_url:ticket.google_maps_url||'',
      market_segment:customer?.market_segment||'',sector:customer?.sector||'',customer_id:customer?.id||ticket.crm_customer_id||null,
      materials:Array.isArray(ticket.survey_materials)?ticket.survey_materials:[],services:Array.isArray(ticket.survey_services)?ticket.survey_services:[],
      notes:[ticket.survey_customer_needs,ticket.survey_technical_notes,ticket.survey_recommendation,ticket.survey_constraints].filter(Boolean).join('\n')
    });
  }catch(e){res.status(400).json({error:e.message})}
});

// PATCH — teknisi hanya bisa update status tiket milik sendiri
app.patch('/api/tickets/:id', requireAuth, async (req, res) => {
  try {
    const role = req.session.user.role;
    const { status, lat, lng } = req.body;
    const now = new Date().toISOString();
    const currentTicket=(await db.getTickets(null,true)).find(t=>String(t.id)===String(req.params.id));
    if(!currentTicket)return res.status(404).json({error:'Work Order tidak ditemukan.'});
    if(String(currentTicket.status||'').toLowerCase()==='cancelled')return res.status(409).json({error:'WO Cancelled tidak dapat diaktifkan atau diubah kembali.'});

    // Validasi kepemilikan untuk teknisi
    if (role === 'technician') {
      const tickets = await db.getTickets(req.session.user.name);
      const t = tickets.find(t => t.id === req.params.id);
      if (!t) return res.status(403).json({ error: 'Akses ditolak.' });
      // Teknisi hanya boleh update status
      if (Object.keys(req.body).some(k => !['status','lat','lng'].includes(k))) {
        return res.status(403).json({ error: 'Teknisi hanya bisa update status.' });
      }
    }

    // Hanya role tertentu yang boleh mengubah status tiket secara manual.
    // Operator, sales, accounting hanya boleh melihat — tidak boleh ubah status/assign.
    const STATUS_EDIT_ROLES = ['admin','superadmin','technician','operator'];
    if (status && !STATUS_EDIT_ROLES.includes(role)) {
      return res.status(403).json({ error: 'Anda tidak memiliki izin untuk mengubah status tiket.' });
    }

    const patch = {};
    if (status) patch.status = status;
    if (lat && lng){ patch.last_lat = lat; patch.last_lng = lng; patch.last_gps_at = now; }

    // Manager ke atas bisa update teknisi
    const canAssign = ['admin','superadmin','manager','operator'].includes(role);
    const hasTechnicianEdit = ['technicians','technician','assigned_to','assigned_to2','technician_1','technician_2']
      .some(key => Object.prototype.hasOwnProperty.call(req.body || {}, key));
    const requestedTechnicians = leaveTechniciansFromBody(req.body);
    if (canAssign && hasTechnicianEdit && requestedTechnicians.length) {
      const existing = (await db.getTickets(null, true)).find(ticket => String(ticket.id) === String(req.params.id));
      if (!existing) return res.status(404).json({ error: 'Work Order tidak ditemukan.' });
      const workDate = leaveDateOnly(req.body.worked_at || req.body.scheduled_date || existing.worked_at || existing.scheduled_date);
      const leaveConflicts = await approvedLeaveConflicts(requestedTechnicians, workDate);
      const canForceLeave = ['manager','admin','superadmin'].includes(leaveKey(role));
      if (leaveConflicts.length && (req.body.force_leave_assignment !== true || !canForceLeave)) {
        return sendLeaveAssignmentConflict(res, leaveConflicts, workDate, canForceLeave);
      }
      patch.technicians = requestedTechnicians;
      patch.technician  = requestedTechnicians[0];
      logActivity(req, 'ticket', req.body.force_leave_assignment === true ? 'PAKSA ASSIGN TEKNISI CUTI' : 'REASSIGN TEKNISI', `Ticket: ${req.params.id} → ${requestedTechnicians.join(', ')}`);
    } else if (!canAssign && hasTechnicianEdit) {
      return res.status(403).json({ error: 'Anda tidak memiliki izin untuk mengubah teknisi yang ditugaskan.' });
    }

    const updated = await db.updateTicket(req.params.id, patch);
    if (status) {
      await db.insertStatusHistory({
        ticket_id: req.params.id, status, timestamp: now,
        technician: req.session.user.name, lat: lat||null, lng: lng||null
      });
    }
    res.json(updated);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// PXL-VNEXT-2C — Nomor WO adalah audit trail dan tidak boleh dihapus dari flow operasional.
// Gunakan Cancel WO agar nomor tetap tersimpan. Cleanup staging memakai endpoint staging khusus.
app.delete('/api/tickets/:id', requireRole('admin'), async (req, res) => {
  res.status(405).json({ error: 'Work Order tidak dapat dihapus. Gunakan Cancel WO agar nomor WO tetap tercatat.' });
});

// ── ARSIP ──────────────────────────────────
// GET semua tiket arsip (admin, manager, accounting)
app.get('/api/archive', requireRole('admin','manager','accounting'), async (req, res) => {
  try {
    const tickets = await db.getArchivedTickets();
    const enriched = await Promise.all(tickets.map(async t => {
      const [invoices, status_history, job_stages] = await Promise.all([
        db.getInvoicesByTicket(t.id),
        db.getStatusHistory(t.id),
        db.getJobStages(t.id)
      ]);
      return { ...t, invoices: invoices||[], status_history: status_history||[], job_stages: job_stages||[] };
    }));
    res.json(enriched);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// POST arsipkan tiket (admin only)
app.post('/api/tickets/:id/archive', requireRole('admin'), async (req, res) => {
  try {
    const updated = await db.updateTicket(req.params.id, {
      archived:    true,
      archived_at: new Date().toISOString(),
      archived_by: req.session.user.name
    });
    logActivity(req, 'archive', 'ARSIPKAN TIKET', `Ticket ID: ${req.params.id}`);
    res.json(updated);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// POST restore tiket dari arsip (admin only)
app.post('/api/tickets/:id/unarchive', requireRole('admin'), async (req, res) => {
  try {
    const updated = await db.updateTicket(req.params.id, {
      archived:    false,
      archived_at: null,
      archived_by: null
    });
    logActivity(req, 'archive', 'RESTORE TIKET', `Ticket ID: ${req.params.id}`);
    res.json(updated);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ══════════════════════════════════════════
//  INVOICE
// ══════════════════════════════════════════
app.post('/api/tickets/:id/invoice',
  requireRole('accounting','admin','superadmin'),
  upload.single('file'),
  async (req, res) => {
    try {
      // Draft invoice belum memiliki berkas. Simpan NULL agar file_url hanya
      // terisi setelah file benar-benar berhasil diunggah/disimpan.
      let file_url      = null;
      let original_name = null;
      let mime_type     = null;

      if (req.file) {
        file_url = saveVpsUpload(req.file, 'invoice');
        original_name = req.file.originalname;
        mime_type     = req.file.mimetype;
      }

      const inv = await db.insertInvoice({
        ticket_id:     req.params.id,
        file_url,
        original_name,
        mime_type,
        uploaded_by:   req.session.user.name,
        note:          req.body.note         || null,
        total_amount:  req.body.total_amount ? Number(req.body.total_amount) : null,
        sales_pic:     req.body.sales_pic    || null,
      });
      logActivity(req, 'invoice', 'UPLOAD INVOICE', `WO: ${req.params.id} · File: ${original_name||'(tanpa file)'}`);
      createNotification({
        type: 'invoice',
        text: `<b>Invoice baru</b> diupload oleh ${req.session.user.name}${inv.total_amount?` — Rp ${Number(inv.total_amount).toLocaleString('id-ID')}`:''}`,
        target_role: 'superadmin',
        ref_id: inv.id,
        created_by: req.session.user.name,
      });
      res.status(201).json(inv);
    } catch(e) {
      console.error('Invoice upload error:', e.message);
      res.status(500).json({ error: e.message });
    }
  }
);

app.delete('/api/tickets/:id/invoice/:invId', requireRole('accounting','admin'), async (req, res) => {
  try { await db.deleteInvoice(req.params.invId, req.params.id); res.json({ ok: true }); }
  catch(e) { res.status(500).json({ error: e.message }); }
});

// ══════════════════════════════════════════
//  INVOICE TANPA WO (STANDALONE)
//  Hanya untuk akun yang di-checklist admin: allow_invoice_no_wo = true
// ══════════════════════════════════════════
app.get('/api/invoices/standalone', requireRole(...INVOICE_READ_ROLES), async (req, res) => {
  try { res.json(await db.getStandaloneInvoices()); }
  catch(e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/invoices/standalone', requireRole('accounting','admin','manager','superadmin'), upload.single('file'), async (req, res) => {
  try {
    if (req.session.user.allow_invoice_no_wo !== true) {
      return res.status(403).json({ error: 'Anda tidak memiliki izin upload invoice tanpa WO.' });
    }

    // Draft invoice belum memiliki berkas. Simpan NULL agar file_url hanya
    // terisi setelah file benar-benar berhasil diunggah/disimpan.
    let file_url      = null;
    let original_name = null;
    let mime_type     = null;

    if (req.file) {
      file_url = saveVpsUpload(req.file, 'invoice-standalone');
      original_name = req.file.originalname;
      mime_type     = req.file.mimetype;
    }

    const inv = await db.insertStandaloneInvoice({
      file_url,
      original_name,
      mime_type,
      uploaded_by:   req.session.user.name,
      note:          req.body.note         || null,
      total_amount:  req.body.total_amount ? Number(req.body.total_amount) : null,
      sales_pic:     req.body.sales_pic    || null,
    });
    logActivity(req, 'invoice', 'UPLOAD INVOICE TANPA WO', `File: ${original_name||'(tanpa file)'} · Nominal: ${req.body.total_amount||'-'}`);
    createNotification({
      type: 'invoice',
      text: `<b>Invoice baru</b> (tanpa WO) diupload oleh ${req.session.user.name}${inv.total_amount?` — Rp ${Number(inv.total_amount).toLocaleString('id-ID')}`:''}`,
      target_role: 'superadmin',
      ref_id: inv.id,
      created_by: req.session.user.name,
    });
    res.status(201).json(inv);
  } catch(e) {
    console.error('Standalone invoice upload error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

app.delete('/api/invoices/standalone/:invId', requireRole('accounting','admin','superadmin'), async (req, res) => {
  try { await db.deleteStandaloneInvoice(req.params.invId); res.json({ ok: true }); }
  catch(e) { res.status(500).json({ error: e.message }); }
});

// ══════════════════════════════════════════
//  MASTER SUPPLIER
// ══════════════════════════════════════════
const SUPPLIER_ROLES=['superadmin','manager','accounting'];

app.get('/api/suppliers', requireAuth, async (req,res)=>{
  try{ res.json(await db.getSuppliers()); }
  catch(e){ res.status(500).json({error:e.message}); }
});

app.post('/api/suppliers', requireRole(...SUPPLIER_ROLES), async (req,res)=>{
  try{
    const entry=await db.insertSupplier(req.body);
    res.status(201).json(entry);
  }catch(e){ res.status(500).json({error:e.message}); }
});

app.patch('/api/suppliers/:id', requireRole(...SUPPLIER_ROLES), async (req,res)=>{
  try{
    const entry=await db.updateSupplier(req.params.id, req.body);
    res.json(entry);
  }catch(e){ res.status(500).json({error:e.message}); }
});

app.delete('/api/suppliers/:id', requireRole(...SUPPLIER_ROLES), async (req,res)=>{
  try{
    await db.deleteSupplier(req.params.id);
    res.json({ok:true});
  }catch(e){ res.status(500).json({error:e.message}); }
});

// PXL-SALES-BILL-0001 — separate manual-note reminder (no WO/Invoice mutation).
require('./pxl-sales-bill-0001-api')(app,{db,requireAuth});

// ══════════════════════════════════════════
//  PURCHASE REQUEST
// ══════════════════════════════════════════
const PR_ROLES = ['superadmin','manager','accounting','admin'];

app.get('/api/purchase-requests', requireRole(...PR_ROLES), async (req,res)=>{
  try{ res.json(await db.getPurchaseRequests()); }
  catch(e){ res.status(500).json({error:e.message}); }
});

app.post('/api/purchase-requests', requireRole(...PR_ROLES), async (req,res)=>{
  try{
    const {pr_number,pr_date,outlet,requester,requester_title,department,reason,items,status}=req.body;
    if(!pr_number||!outlet||!items?.length) return res.status(400).json({error:'Field wajib kurang.'});
    const entry=await db.insertPurchaseRequest({pr_number,pr_date,outlet,requester,requester_title,department,reason,items,status:'pending'});
    logActivity(req,'pr','BUAT PR',`${pr_number} - ${outlet}`);
    createNotification({
      type: 'pr',
      text: `<b>Purchase Request baru</b> ${pr_number} diajukan oleh ${requester||req.session.user.name}`,
      target_role: 'superadmin',
      ref_id: entry.id,
      created_by: req.session.user.name,
    });
    createNotification({
      type: 'pr',
      text: `<b>Purchase Request baru</b> ${pr_number} menunggu approval Anda`,
      target_role: 'manager',
      ref_id: entry.id,
      created_by: req.session.user.name,
    });
    res.status(201).json(entry);
  }catch(e){ res.status(500).json({error:e.message}); }
});

app.patch('/api/purchase-requests/:id', requireRole(...PR_ROLES), async (req,res)=>{
  try{
    const entry=await db.updatePurchaseRequest(req.params.id, req.body);
    if(req.body.status==='approved') logActivity(req,'pr','APPROVE PR',req.params.id);
    if(req.body.status==='rejected') logActivity(req,'pr','REJECT PR',req.params.id);
    res.json(entry);
  }catch(e){ res.status(500).json({error:e.message}); }
});

app.delete('/api/purchase-requests/:id', requireRole('superadmin'), async (req,res)=>{
  try{
    await db.deletePurchaseRequest(req.params.id);
    logActivity(req,'pr','HAPUS PR',req.params.id);
    res.json({ok:true});
  }catch(e){ res.status(500).json({error:e.message}); }
});

// ══════════════════════════════════════════
//  PROJECT TRACKER
// ══════════════════════════════════════════
const PROJECT_ROLES = ['superadmin','manager','admin','sales'];

function hasProjectTrackerRead(req){
  const user=req.session?.user||{};
  const role=String(user.role||'').toLowerCase().replace(/[ _-]/g,'');
  if(PROJECT_ROLES.includes(role)) return true;
  const custom=Array.isArray(user.custom_menus)?user.custom_menus:[];
  return custom.includes('projects');
}
function requireProjectTrackerRead(req,res,next){
  if(!req.session?.user) return res.status(401).json({error:'Unauthorized'});
  if(!hasProjectTrackerRead(req)) return res.status(403).json({error:'Akses Project Tracker ditolak.'});
  next();
}

// PXL-STG-0012 — pemisahan akses Project Report (teknisi) dan Input BOQ (manager/permission khusus)
function hasProjectBoqAccess(req) {
  const user=req.session?.user||{};
  const role=String(user.role||'').toLowerCase().replace(/[ _-]/g,'');
  const custom=Array.isArray(user.custom_menus)?user.custom_menus:[];
  if(user.custom_menus_override===true) return custom.includes('project_boq_manage');
  if(role==='superadmin'||role==='manager') return true;
  return custom.includes('project_boq_manage');
}
function requireProjectBoqAccess(req,res,next){
  if(!req.session?.user) return res.status(401).json({error:'Unauthorized'});
  if(!hasProjectBoqAccess(req)) return res.status(403).json({error:'Anda tidak memiliki izin Input Total BOQ Project.'});
  next();
}
function canReadProjectReport(req){
  const user=req.session?.user||{};
  const role=String(user.role||'').toLowerCase().replace(/[ _-]/g,'');
  return ['technician','manager','admin','superadmin'].includes(role)||hasProjectBoqAccess(req);
}
function canReadProjectPhotos(req){
  const role=String(req.session?.user?.role||'').toLowerCase().replace(/[ _-]/g,'');
  return ['technician','manager','admin','superadmin','sales'].includes(role)||hasProjectBoqAccess(req);
}
function requireProjectPhotoRead(req,res,next){
  if(!req.session?.user)return res.status(401).json({error:'Unauthorized'});
  if(!canReadProjectPhotos(req))return res.status(403).json({error:'Akses foto Project ditolak.'});
  next();
}

function requireProjectReportRead(req,res,next){
  if(!req.session?.user) return res.status(401).json({error:'Unauthorized'});
  if(!canReadProjectReport(req)) return res.status(403).json({error:'Project Report hanya untuk Teknisi atau akun pengelola BOQ.'});
  next();
}
function requireProjectAchievementInput(req,res,next){
  if(!req.session?.user) return res.status(401).json({error:'Unauthorized'});
  const role=String(req.session.user.role||'').toLowerCase().replace(/[ _-]/g,'');
  if(!['technician','superadmin'].includes(role)) return res.status(403).json({error:'Today Achievement hanya dapat diinput oleh Teknisi.'});
  next();
}
function requireProjectPhotoUpload(req,res,next){
  if(!req.session?.user)return res.status(401).json({error:'Unauthorized'});
  if(!isProjectPhotoUploadRole(req.session.user.role))return res.status(403).json({error:'Anda tidak memiliki izin upload foto Project.'});
  next();
}



// PXL-VNEXT-IPO1 — Internal PO monitoring permissions and Project-scoped API.
function hasProjectInternalPoManage(req){
  const user=req.session?.user||{};
  const role=String(user.role||'').toLowerCase().replace(/[ _-]/g,'');
  if(role==='superadmin') return true;
  const custom=Array.isArray(user.custom_menus)?user.custom_menus:[];
  if(user.custom_menus_override===true) return custom.includes('project_internal_po_manage');
  if(['manager','admin','accounting'].includes(role)) return true;
  return custom.includes('project_internal_po_manage');
}
function requireProjectInternalPoManage(req,res,next){
  if(!req.session?.user) return res.status(401).json({error:'Unauthorized'});
  if(!hasProjectInternalPoManage(req)) return res.status(403).json({error:'Anda tidak memiliki izin Kelola Internal PO Project.'});
  next();
}
async function getInternalPoProject(projectId){
  const rows=await db.getProjects();
  return (rows||[]).find(p=>String(p.id)===String(projectId))||null;
}
function internalPoProjectSummary(project){
  return {id:project.id,project_number:project.project_number||null,nama_project:project.nama_project||null,status:project.status||null};
}

app.get('/api/projects/:projectId/internal-po', requireProjectTrackerRead, async (req,res)=>{
  try{
    const project=await getInternalPoProject(req.params.projectId);
    if(!project)return res.status(404).json({error:'Project tidak ditemukan.'});
    const data=await db.getProjectInternalPo(req.params.projectId);
    res.json({...data,project:internalPoProjectSummary(project),can_manage:hasProjectInternalPoManage(req)});
  }catch(e){res.status(500).json({error:e.message});}
});
app.get('/api/projects/:projectId/internal-po/history', requireProjectTrackerRead, async (req,res)=>{
  try{
    const project=await getInternalPoProject(req.params.projectId);
    if(!project)return res.status(404).json({error:'Project tidak ditemukan.'});
    res.json(await db.getProjectInternalPoHistory(req.params.projectId));
  }catch(e){res.status(500).json({error:e.message});}
});
app.get('/api/projects/:projectId/internal-po/purchase-requests', requireProjectTrackerRead, requireProjectInternalPoManage, async (req,res)=>{
  try{
    const project=await getInternalPoProject(req.params.projectId);
    if(!project)return res.status(404).json({error:'Project tidak ditemukan.'});
    res.json(await db.searchProjectInternalPoPurchaseRequests(req.query.q||'',req.query.limit||20));
  }catch(e){res.status(500).json({error:e.message});}
});
app.get('/api/projects/:projectId/internal-po/boq-options', requireProjectTrackerRead, requireProjectInternalPoManage, async (req,res)=>{
  try{
    const project=await getInternalPoProject(req.params.projectId);
    if(!project)return res.status(404).json({error:'Project tidak ditemukan.'});
    const rows=await db.getProjectInternalPoBoqOptions(req.params.projectId,req.query.q||'',req.query.limit||20);
    res.json((rows||[]).filter(row=>String(row.project_id)===String(req.params.projectId)&&String(row.category||'').toLowerCase()==='material'));
  }catch(e){res.status(500).json({error:e.message});}
});
app.put('/api/projects/:projectId/internal-po', requireProjectTrackerRead, requireProjectInternalPoManage, async (req,res)=>{
  const projectId=req.params.projectId;
  try{
    const project=await getInternalPoProject(projectId);
    if(!project)return res.status(404).json({error:'Project tidak ditemukan.'});
    let draft;
    try{draft=normalizeInternalPoDraft({general_issue:req.body?.general_issue,items:req.body?.items});}
    catch(e){return res.status(400).json({error:e.message});}
    const boqRows=await db.getProjectReportItems(projectId);
    const validBoqIds=new Set((boqRows||[]).filter(row=>String(row.category||'').toLowerCase()==='material').map(row=>String(row.id)));
    for(const row of draft.items){
      if(row.source_type==='boq'&&!row.id&&(!row.source_boq_item_id||!validBoqIds.has(String(row.source_boq_item_id)))){
        return res.status(400).json({error:'Item BOQ harus Material dari Project yang sama.'});
      }
    }
    const saved=await db.saveProjectInternalPo(projectId,draft.general_issue,draft.items,req.session.user.id,req.session.user.name);
    logActivity(req,'project','SIMPAN INTERNAL PO',`${project.project_number||project.id} · ${project.nama_project||'Project'} · ${draft.items.length} item`);
    res.json({...saved,project:internalPoProjectSummary(project),can_manage:hasProjectInternalPoManage(req)});
  }catch(e){res.status(500).json({error:e.message});}
});

// PXL-VNEXT-3A — new Project management permissions default OFF for non-Superadmin.
function hasProjectVnextPermission(req, permission){
  const user=req.session?.user||{};
  const role=String(user.role||'').toLowerCase().replace(/[ _-]/g,'');
  if(role==='superadmin') return true;
  const custom=Array.isArray(user.custom_menus)?user.custom_menus:[];
  return custom.includes(permission);
}
function requireProjectVnextPermission(permission){
  return (req,res,next)=>{
    if(!req.session?.user) return res.status(401).json({error:'Unauthorized'});
    if(!hasProjectVnextPermission(req,permission)) return res.status(403).json({error:'Anda tidak memiliki izin untuk aksi Project ini.'});
    next();
  };
}

const PROJECT_MR_READ_ROLES=[...new Set([...PROJECT_ROLES,'technician'])];
function projectMrRole(req){return String(req.session?.user?.role||'').toLowerCase().replace(/[ _-]/g,'');}
function projectMrCustomMenus(req){return Array.isArray(req.session?.user?.custom_menus)?req.session.user.custom_menus:[];}
function hasProjectMrPermission(req,permission){return projectMrCustomMenus(req).includes(permission);}
function hasProjectMrLegacyPermission(req,permission){
  const role=projectMrRole(req),custom=projectMrCustomMenus(req);
  if(role==='superadmin') return true;
  const defaults={
    material_request_view:['technician','warehouse'],
    material_request_edit:['technician','warehouse'],
    material_request_issue:['warehouse']
  };
  return (defaults[permission]||[]).includes(role)||custom.includes(permission);
}
function requireProjectMrRead(req,res,next){
  if(!req.session?.user)return res.status(401).json({error:'Unauthorized'});
  const delegated=hasProjectMrPermission(req,'project_mr_create')||hasProjectMrPermission(req,'project_mr_approve');
  if(!PROJECT_MR_READ_ROLES.includes(projectMrRole(req))&&!hasProjectMrLegacyPermission(req,'material_request_view')&&!delegated)return res.status(403).json({error:'Akses MR Project ditolak.'});
  next();
}
function requireProjectMrCreate(req,res,next){
  if(!req.session?.user)return res.status(401).json({error:'Unauthorized'});
  if(!['technician','superadmin'].includes(projectMrRole(req))&&!hasProjectMrPermission(req,'project_mr_create'))return res.status(403).json({error:'Anda tidak memiliki permission Buat/Input MR Project.'});
  next();
}
function requireProjectMrApproval(req,res,next){
  if(!req.session?.user)return res.status(401).json({error:'Unauthorized'});
  if(!['superadmin','manager','admin'].includes(projectMrRole(req))&&!hasProjectMrPermission(req,'project_mr_approve'))return res.status(403).json({error:'Anda tidak memiliki permission Approve/Reject MR Project.'});
  next();
}
function rejectProjectMrMutationPayload(req,res,next){
  const forbidden=['items','qty','qty_requested','qty_taken','qty_returned','qty_used','inventory_item_id','project_boq_item_id'];
  if(forbidden.some(k=>Object.prototype.hasOwnProperty.call(req.body||{},k)))return res.status(400).json({error:'Approval hanya boleh Approve/Reject tanpa mengubah item atau qty.'});
  next();
}
async function getFreshProjectMaterialUsageState(item){
  const [materialRequests,overrides,achievements]=await Promise.all([
    db.getProjectMaterialRequests(item.project_id),
    db.getProjectMaterialOverrides({itemId:item.id}),
    db.getProjectReportItemAchievements(item.id)
  ]);
  const mrItems=await db.getProjectMaterialRequestItemsByRequestIds((materialRequests||[]).map(mr=>mr.id));
  const byRequest=new Map();
  (mrItems||[]).forEach(row=>{
    const key=String(row.project_material_request_id||'');
    if(!byRequest.has(key))byRequest.set(key,[]);
    byRequest.get(key).push(row);
  });
  const hydrated=(materialRequests||[]).map(mr=>({...mr,items:byRequest.get(String(mr.id))||[]}));
  const totalDone=(achievements||[]).reduce((sum,row)=>sum+Number(row.achievement||0),0);
  const ledger=summarizeProjectMaterialLedger({boqItemId:item.id,materialRequests:hydrated,overrides,totalDone});
  return {...ledger,total_done:totalDone,achievements:achievements||[]};
}
async function validateProjectMrBoqItems(projectId,items){
  const boqRows=await db.getProjectReportItems(projectId);
  const validIds=new Set((boqRows||[]).filter(row=>String(row.category||'').toLowerCase()==='material').map(row=>String(row.id)));
  for(const item of (items||[])){
    const source=String(item?.source_type||'').toLowerCase();
    if(source==='manual'){
      if(!String(item?.item_name||'').trim())throw new Error('Nama material manual wajib diisi.');
      continue;
    }
    const boqId=String(item?.project_boq_item_id||'');
    if(source!=='boq'||!boqId||!validIds.has(boqId)){
      throw new Error('Item BOQ Project harus Material dan berasal dari project yang sama.');
    }
  }
  return true;
}
async function requireProjectMrOwner(req,res,next){
  try{
    const mr=await db.getProjectMaterialRequest(req.params.id);
    if(!mr)return res.status(404).json({error:'MR Project tidak ditemukan.'});
    if(String(mr.created_by_user_id||'')!==String(req.session?.user?.id||''))return res.status(403).json({error:'MR Project hanya dapat diubah oleh pembuatnya.'});
    req.projectMr=mr;next();
  }catch(e){res.status(500).json({error:e.message});}
}
function notifyProjectMrRoles(mr,text,actor){
  for(const target_role of ['manager','admin','superadmin']) createNotification({type:'project_mr',text,target_role,ref_id:mr.id,created_by:actor});
}
function projectMrLabel(project,mr){return `${project?.project_number||'PRJ'} · ${project?.nama_project||'Project'} · ${mr?.mr_number||'MRP'}`;}

app.get('/api/projects', requireProjectTrackerRead, async (req,res)=>{
  try{ res.json(await db.getProjects()); }
  catch(e){ res.status(500).json({error:e.message}); }
});

// POST bulk import project dari Excel — SUPERADMIN ONLY
app.post('/api/projects/import', requireRole('superadmin'), async (req,res)=>{
  try{
    const { rows } = req.body;
    if (!Array.isArray(rows) || !rows.length) {
      return res.status(400).json({ error: 'Data import kosong atau format salah.' });
    }
    const results = { success: 0, failed: 0, errors: [] };
    const allUsers=await db.getUsers();
    const activeSales=(allUsers||[]).filter(u=>
      (u.role==='sales'||(Array.isArray(u.extra_roles)&&u.extra_roles.includes('sales')))
      && u.is_active!==false
    );
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      try {
        if (!r.nama_project) {
          results.failed++;
          results.errors.push(`Baris ${i+2}: nama_project wajib diisi.`);
          continue;
        }
        const history = (r.issue || r.action_plan) ? [{
          date: new Date().toISOString(),
          issue: r.issue || null,
          action_plan: r.action_plan || null,
          by: req.session.user.name,
        }] : [];
        await db.insertProject({
          prioritas:      r.prioritas || 'P2',
          nama_project:   r.nama_project,
          pic:            r.pic || null,
          harga_pokok:    r.harga_pokok ? Number(r.harga_pokok) : null,
          omset:          r.omset ? Number(r.omset) : null,
          issue:          r.issue || null,
          action_plan:    r.action_plan || null,
          status:         r.status || 'On Plan',
          pic_desa:       r.pic_desa || null,
          pic_desa_phone: r.pic_desa_phone || null,
          target_week:    r.target_week || null,
          history,
          created_by:     req.session.user.name,
        });
        results.success++;
      } catch (rowErr) {
        results.failed++;
        results.errors.push(`Baris ${i+2}: ${rowErr.message}`);
      }
    }
    logActivity(req, 'project', 'IMPORT EXCEL', `${results.success} berhasil, ${results.failed} gagal`);
    res.json(results);
  }catch(e){ res.status(500).json({error:e.message}); }
});

app.post('/api/projects', requireRole(...PROJECT_ROLES), async (req,res)=>{
  try{
    const {prioritas,nama_project,pic,harga_pokok,omset,issue,action_plan,status,
           pic_desa,pic_desa_phone,target_week} = req.body;
    if(!nama_project) return res.status(400).json({error:'Nama project wajib diisi.'});
    const now=new Date().toISOString();
    const history = issue||action_plan ? [{
      date: now,
      issue: issue||null,
      action_plan: action_plan||null,
      by: req.session.user.name,
    }] : [];
    const entry=await db.insertProject({
      prioritas:      prioritas||'P2',
      nama_project,
      pic:            pic||null,
      harga_pokok:    harga_pokok?Number(harga_pokok):null,
      omset:          omset?Number(omset):null,
      issue:          issue||null,
      action_plan:    action_plan||null,
      status:         status||'On Plan',
      pic_desa:       pic_desa||null,
      pic_desa_phone: pic_desa_phone||null,
      target_week:    target_week||null,
      history,
      created_by:     req.session.user.name,
    });
    logActivity(req,'project','BUAT PROJECT',nama_project);
    createNotification({
      type: 'project',
      text: `<b>Project baru</b> "${nama_project}" ditambahkan oleh ${req.session.user.name}`,
      target_role: 'superadmin',
      ref_id: entry.id,
      created_by: req.session.user.name,
    });
    createNotification({
      type: 'project',
      text: `<b>Project baru</b> "${nama_project}" ditambahkan`,
      target_role: 'manager',
      ref_id: entry.id,
      created_by: req.session.user.name,
    });
    res.status(201).json(entry);
  }catch(e){ res.status(500).json({error:e.message}); }
});

app.patch('/api/projects/:id', requireRole(...PROJECT_ROLES), async (req,res)=>{
  try{
    const projects = await db.getProjects();
    const existing = projects.find(p=>p.id===req.params.id);
    const patch = {...req.body};

    // Jika ada issue/action_plan baru → tambahkan ke history, jangan overwrite
    if((req.body.issue || req.body.action_plan) && existing){
      const newEntry = {
        date: new Date().toISOString(),
        issue: req.body.issue ?? existing.issue ?? null,
        action_plan: req.body.action_plan ?? existing.action_plan ?? null,
        by: req.session.user.name,
      };
      patch.history = [...(existing.history||[]), newEntry];
    }

    const entry=await db.updateProject(req.params.id, patch);
    logActivity(req,'project','UPDATE PROJECT',req.params.id);
    res.json(entry);
  }catch(e){ res.status(500).json({error:e.message}); }
});

app.delete('/api/projects/:id', requireRole('superadmin','admin'), async (req,res)=>{
  try{
    await db.deleteProject(req.params.id);
    logActivity(req,'project','HAPUS PROJECT',req.params.id);
    res.json({ok:true});
  }catch(e){ res.status(500).json({error:e.message}); }
});


// ══════════════════════════════════════════
//  PXL-STG-0011 — PROJECT REPORT + DETAIL MATERIAL/JASA
// ══════════════════════════════════════════
async function buildProjectReportRows(){
  const [projects,reports,legacyAchievements,items,itemAchievements,projectMaterialRequests,projectMaterialOverrides]=await Promise.all([
    db.getProjects(), db.getProjectReports(), db.getProjectReportAchievements(),
    db.getProjectReportItems(), db.getProjectReportItemAchievements(),
    db.getProjectMaterialRequests(), db.getProjectMaterialOverrides()
  ]);
  const projectMrItems=await db.getProjectMaterialRequestItemsByRequestIds((projectMaterialRequests||[]).map(mr=>mr.id));
  const mrItemsByRequest=new Map();
  (projectMrItems||[]).forEach(item=>{
    const k=String(item.project_material_request_id||'');
    if(!mrItemsByRequest.has(k)) mrItemsByRequest.set(k,[]);
    mrItemsByRequest.get(k).push(item);
  });
  const projectMrsByProject=new Map();
  (projectMaterialRequests||[]).forEach(mr=>{
    const k=String(mr.project_id||'');
    if(!projectMrsByProject.has(k)) projectMrsByProject.set(k,[]);
    projectMrsByProject.get(k).push({...mr,items:mrItemsByRequest.get(String(mr.id))||[]});
  });
  const overridesByProject=new Map();
  (projectMaterialOverrides||[]).forEach(row=>{
    const k=String(row.project_id||'');
    if(!overridesByProject.has(k)) overridesByProject.set(k,[]);
    overridesByProject.get(k).push(row);
  });
  const reportByProject=new Map(reports.map(r=>[String(r.project_id),r]));
  const legacyByProject=new Map();
  legacyAchievements.forEach(a=>{
    const k=String(a.project_id);
    if(!legacyByProject.has(k)) legacyByProject.set(k,[]);
    legacyByProject.get(k).push(a);
  });
  const itemAchByItem=new Map();
  itemAchievements.forEach(a=>{
    const k=String(a.item_id);
    if(!itemAchByItem.has(k)) itemAchByItem.set(k,[]);
    itemAchByItem.get(k).push(a);
  });
  const itemsByProject=new Map();
  items.forEach(i=>{
    const k=String(i.project_id);
    if(!itemsByProject.has(k)) itemsByProject.set(k,[]);
    const hist=itemAchByItem.get(String(i.id))||[];
    const boq=Number(i.boq_qty)||0;
    const done=hist.reduce((n,a)=>n+(Number(a.achievement)||0),0);
    const remain=Math.max(boq-done,0);
    const progress=boq>0?Math.min(100,Math.round(done/boq*10000)/100):0;
    let status=String(i.status_override||'').trim();
    if(!status) status=done<=0?'Not Started':remain<=0?'Done':'On Progress';
    if(String(i.category||'').toLowerCase()==='material'){
      const ledger=summarizeProjectMaterialLedger({
        boqItemId:i.id,
        materialRequests:projectMrsByProject.get(k)||[],
        overrides:overridesByProject.get(k)||[],
        totalDone:done
      });
      itemsByProject.get(k).push({...i,boq_qty:boq,total_done:done,remain,progress,status,achievements:hist,
        mr_approved_qty:ledger.mr_approved_qty,override_qty:ledger.override_qty,usage_limit:ledger.usage_limit,available_for_use:ledger.available_for_use});
    }else{
      itemsByProject.get(k).push({...i,boq_qty:boq,total_done:done,remain,progress,status,achievements:hist});
    }
  });
  const today=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Makassar',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
  return projects.map(p=>{
    const report=reportByProject.get(String(p.id))||null;
    const legacyHist=legacyByProject.get(String(p.id))||[];
    const detailItems=itemsByProject.get(String(p.id))||[];
    const hasDetail=detailItems.length>0;
    const calcCategory=cat=>{
      const list=detailItems.filter(i=>String(i.category).toLowerCase()===cat);
      const boq=list.reduce((n,i)=>n+Number(i.boq_qty||0),0);
      const done=list.reduce((n,i)=>n+Number(i.total_done||0),0);
      const todayDone=list.reduce((n,i)=>n+(i.achievements||[]).filter(a=>String(a.achievement_date).slice(0,10)===today).reduce((x,a)=>x+Number(a.achievement||0),0),0);
      return {count:list.length,boq,total_done:done,today_achievement:todayDone,remain:Math.max(boq-done,0),progress:boq>0?Math.min(100,Math.round(done/boq*10000)/100):0};
    };
    const material=calcCategory('material'), jasa=calcCategory('jasa');
    let totalBoq,totalDone,todayAchievement;
    if(hasDetail){
      totalBoq=material.boq+jasa.boq;
      totalDone=material.total_done+jasa.total_done;
      todayAchievement=material.today_achievement+jasa.today_achievement;
    }else{
      totalBoq=Number(report?.total_boq)||0;
      totalDone=legacyHist.reduce((n,a)=>n+(Number(a.achievement)||0),0);
      todayAchievement=legacyHist.filter(a=>String(a.achievement_date).slice(0,10)===today).reduce((n,a)=>n+(Number(a.achievement)||0),0);
    }
    const remain=Math.max(totalBoq-totalDone,0);
    const progress=totalBoq>0?Math.min(100,Math.round((totalDone/totalBoq)*10000)/100):0;
    return {...p,report_id:report?.id||null,total_boq:totalBoq,today_achievement:todayAchievement,total_done:totalDone,remain,progress,
      material_summary:material,jasa_summary:jasa,items:detailItems,has_detail_boq:hasDetail,achievements:legacyHist};
  });
}

// PXL-VNEXT-3A — Project Detail aggregation + Primary WO + Gantt Plan
app.get('/api/projects/:id/detail', requireProjectTrackerRead, async (req,res)=>{
  try{
    const projects=await db.getProjects();
    const project=projects.find(p=>String(p.id)===String(req.params.id));
    if(!project) return res.status(404).json({error:'Project tidak ditemukan.'});
    const [reportRows,relation,relatedRelations,ganttPlan]=await Promise.all([
      buildProjectReportRows(),
      db.getProjectPrimaryWorkOrder(req.params.id),
      db.getProjectRelatedWorkOrders(req.params.id),
      db.getProjectGanttPlan(req.params.id)
    ]);
    const report=reportRows.find(r=>String(r.id)===String(req.params.id))||null;
    let primaryWorkOrder=null;
    if(relation?.ticket_id){
      const linked=await db.getTicketById(relation.ticket_id);
      primaryWorkOrder=linked?{...linked,ticket_id:relation.ticket_id}:{unavailable:true,ticket_id:relation.ticket_id};
    }
    const relatedWorkOrders=await Promise.all(relatedRelations.map(async related=>{
      const linked=await db.getTicketById(related.ticket_id);
      return linked
        ?{...linked,ticket_id:related.ticket_id,relation_id:related.id}
        :{unavailable:true,ticket_id:related.ticket_id,relation_id:related.id};
    }));
    res.json({project,report,primary_work_order:primaryWorkOrder,related_work_orders:relatedWorkOrders,gantt_plan:ganttPlan});
  }catch(e){ res.status(500).json({error:e.message}); }
});

app.get('/api/projects/:id/work-order-options', requireRole(...PROJECT_ROLES), async (req,res)=>{
  try{
    const projects=await db.getProjects();
    if(!projects.some(p=>String(p.id)===String(req.params.id))) return res.status(404).json({error:'Project tidak ditemukan.'});
    res.json(await db.searchTicketsCompact(req.query.q||'',20));
  }catch(e){ res.status(500).json({error:e.message}); }
});

app.put('/api/projects/:id/primary-work-order', requireRole(...PROJECT_ROLES), requireProjectVnextPermission('project_primary_wo_manage'), async (req,res)=>{
  try{
    const projects=await db.getProjects();
    const project=projects.find(p=>String(p.id)===String(req.params.id));
    if(!project) return res.status(404).json({error:'Project tidak ditemukan.'});
    const ticketId=String(req.body.ticket_id||'').trim();
    if(!ticketId) return res.status(400).json({error:'Work Order wajib dipilih.'});
    const ticket=await db.getTicketById(ticketId);
    if(!ticket) return res.status(404).json({error:'Work Order tidak ditemukan.'});

    const owner=await db.getProjectWorkOrderOwner(ticketId);
    const isSamePrimary=owner&&owner.kind==='primary'&&String(owner.project_id)===String(req.params.id);
    if(owner&&!isSamePrimary){
      const ownerProject=projects.find(p=>String(p.id)===String(owner.project_id));
      return res.status(409).json({error:`Work Order sudah terhubung ke project ${ownerProject?.nama_project||owner.project_id} sebagai ${owner.kind==='primary'?'Primary WO':'Related WO'}.`});
    }

    const relation=await db.upsertProjectPrimaryWorkOrder(req.params.id,ticketId,req.session.user.name);
    logActivity(req,'project','LINK PRIMARY WO',`${project.nama_project}: ${ticket.wo_number||ticket.id}`);
    res.json({relation,work_order:ticket});
  }catch(e){
    const message=String(e.message||e);
    if(/23505|unique|duplicate|project_primary_work_orders_ticket_unique|project_related_work_orders_ticket_unique|sudah terhubung/i.test(message)) return res.status(409).json({error:'Work Order sudah terhubung ke project lain.'});
    res.status(500).json({error:message});
  }
});


app.post('/api/projects/:id/related-work-orders', requireRole(...PROJECT_ROLES), requireProjectVnextPermission('project_primary_wo_manage'), async (req,res)=>{
  try{
    const projects=await db.getProjects();
    const project=projects.find(p=>String(p.id)===String(req.params.id));
    if(!project) return res.status(404).json({error:'Project tidak ditemukan.'});
    const ticketId=String(req.body.ticket_id||'').trim();
    if(!ticketId) return res.status(400).json({error:'Work Order wajib dipilih.'});
    const ticket=await db.getTicketById(ticketId);
    if(!ticket) return res.status(404).json({error:'Work Order tidak ditemukan.'});
    const owner=await db.getProjectWorkOrderOwner(ticketId);
    if(owner) return res.status(409).json({error:`Work Order sudah terhubung ke project lain sebagai ${owner.kind==='primary'?'Primary WO':'Related WO'}.`});
    const relation=await db.linkProjectRelatedWorkOrder(req.params.id,ticketId,req.session.user.name);
    logActivity(req,'project','LINK RELATED WO',`${project.nama_project}: ${ticket.wo_number||ticket.id}`);
    res.status(201).json({relation,work_order:ticket});
  }catch(e){
    const message=String(e.message||e);
    if(/23505|unique|duplicate|project_primary_work_orders_ticket_unique|project_related_work_orders_ticket_unique|sudah terhubung/i.test(message)) return res.status(409).json({error:'Work Order sudah terhubung ke project lain.'});
    res.status(500).json({error:message});
  }
});

app.delete('/api/projects/:id/related-work-orders/:ticketId', requireRole(...PROJECT_ROLES), requireProjectVnextPermission('project_primary_wo_manage'), async (req,res)=>{
  try{
    const projects=await db.getProjects();
    const project=projects.find(p=>String(p.id)===String(req.params.id));
    if(!project) return res.status(404).json({error:'Project tidak ditemukan.'});
    const related=await db.getProjectRelatedWorkOrders(req.params.id);
    const relation=related.find(r=>String(r.ticket_id)===String(req.params.ticketId));
    if(!relation) return res.status(404).json({error:'Related WO tidak ditemukan pada project ini.'});
    await db.unlinkProjectRelatedWorkOrder(req.params.id,req.params.ticketId);
    logActivity(req,'project','UNLINK RELATED WO',`${project.nama_project}: ${req.params.ticketId}`);
    res.json({ok:true});
  }catch(e){ res.status(500).json({error:e.message}); }
});

app.delete('/api/projects/:id/primary-work-order', requireRole(...PROJECT_ROLES), requireProjectVnextPermission('project_primary_wo_manage'), async (req,res)=>{
  try{
    const projects=await db.getProjects();
    const project=projects.find(p=>String(p.id)===String(req.params.id));
    if(!project) return res.status(404).json({error:'Project tidak ditemukan.'});
    const relation=await db.getProjectPrimaryWorkOrder(req.params.id);
    if(relation) await db.upsertProjectPrimaryWorkOrder(req.params.id,null,req.session.user.name);
    logActivity(req,'project','UNLINK PRIMARY WO',project.nama_project||req.params.id);
    res.json({ok:true});
  }catch(e){ res.status(500).json({error:e.message}); }
});

app.get('/api/project-gantt-templates', requireRole(...PROJECT_ROLES), async (req,res)=>{
  try{ res.json(await db.getProjectGanttTemplates()); }
  catch(e){ res.status(500).json({error:e.message}); }
});

app.post('/api/project-gantt-templates', requireRole(...PROJECT_ROLES), requireProjectVnextPermission('project_gantt_manage'), async (req,res)=>{
  try{
    const name=String(req.body?.name||'').trim();
    const stages=Array.isArray(req.body?.stages)?req.body.stages:[];
    if(!name||name.length>120) return res.status(400).json({error:'Nama template wajib 1 sampai 120 karakter.'});
    const calculated=buildSequentialGanttPlan('2000-01-01',stages);
    const templateStages=calculated.map((stage,index)=>({
      name:stage.name,
      duration_days:stage.duration_days,
      sort_order:index
    }));
    const template=await db.createProjectGanttTemplate(name,templateStages,req.session.user.name);
    logActivity(req,'project','CREATE GANTT TEMPLATE',name);
    res.status(201).json(template);
  }catch(e){
    const message=String(e.message||e);
    const status=/tanggal|tahap|durasi|100|template/i.test(message)?400:500;
    res.status(status).json({error:message});
  }
});

app.get('/api/projects/:id/gantt-plan', requireRole(...PROJECT_ROLES), async (req,res)=>{
  try{
    const projects=await db.getProjects();
    if(!projects.some(p=>String(p.id)===String(req.params.id))) return res.status(404).json({error:'Project tidak ditemukan.'});
    const plan=await db.getProjectGanttPlan(req.params.id);
    res.json({plan,default_stages:[...DEFAULT_PROJECT_GANTT_STAGES]});
  }catch(e){ res.status(500).json({error:e.message}); }
});

app.put('/api/projects/:id/gantt-plan', requireRole(...PROJECT_ROLES), requireProjectVnextPermission('project_gantt_manage'), async (req,res)=>{
  try{
    const projects=await db.getProjects();
    const project=projects.find(p=>String(p.id)===String(req.params.id));
    if(!project) return res.status(404).json({error:'Project tidak ditemukan.'});
    const existing=await db.getProjectGanttPlan(req.params.id);
    const calculated=buildSequentialGanttPlan(req.body.start_date,req.body.stages);
    await db.replaceProjectGanttPlan(req.params.id,req.body.start_date,calculated,req.session.user.name);
    const fresh=await db.getProjectGanttPlan(req.params.id);
    logActivity(req,'project',existing?'UPDATE GANTT PLAN':'CREATE GANTT PLAN',project.nama_project||req.params.id);
    res.json({plan:fresh,default_stages:[...DEFAULT_PROJECT_GANTT_STAGES]});
  }catch(e){
    const message=String(e.message||e);
    const status=/tanggal|tahap|durasi|100/i.test(message)?400:500;
    res.status(status).json({error:message});
  }
});

// PXL-VNEXT-3B — Project Material Request APIs
app.get('/api/projects/:projectId/material-requests', requireProjectMrRead, async (req,res)=>{
  try{res.json(await db.getProjectMaterialRequests(req.params.projectId));}catch(e){res.status(500).json({error:e.message});}
});

app.get('/api/project-material-requests/:id', requireProjectMrRead, async (req,res)=>{
  try{const mr=await db.getProjectMaterialRequest(req.params.id);if(!mr)return res.status(404).json({error:'MR Project tidak ditemukan.'});res.json(mr);}catch(e){res.status(500).json({error:e.message});}
});

app.get('/api/projects/:projectId/material-request-catalog', requireProjectMrRead, async (req,res)=>{
  try{
    const [projects,boq]=await Promise.all([db.getProjects(),db.getProjectReportItems(req.params.projectId)]);
    const project=projects.find(p=>String(p.id)===String(req.params.projectId));
    if(!project)return res.status(404).json({error:'Project tidak ditemukan.'});
    const boq_items=(boq||[]).filter(x=>String(x.category||'').toLowerCase()==='material');
    res.json({project,boq_items});
  }catch(e){res.status(500).json({error:e.message});}
});

app.post('/api/projects/:projectId/material-requests', requireProjectMrCreate, async (req,res)=>{
  try{
    const project=(await db.getProjects()).find(p=>String(p.id)===String(req.params.projectId));
    if(!project)return res.status(404).json({error:'Project tidak ditemukan.'});
    const primary=await db.getProjectPrimaryWorkOrder(project.id);
    if(!primary?.ticket_id)return res.status(400).json({error:'Primary WO Project wajib ditetapkan sebelum membuat MR Project.'});
    const created=await db.createProjectMaterialRequest(project.id,req.session.user.name,req.session.user.id);
    const mr=await db.getProjectMaterialRequest(created.id);
    logActivity(req,'project_mr','BUAT MR PROJECT',projectMrLabel(project,mr||created));
    res.status(201).json(mr||created);
  }catch(e){res.status(400).json({error:e.message});}
});

app.put('/api/project-material-requests/:id/items', requireAuth, requireProjectMrOwner, async (req,res)=>{
  try{
    const mr=req.projectMr||await db.getProjectMaterialRequest(req.params.id);
    const items=normalizeProjectMrItems(req.body?.items||[],{requireItems:false});
    await validateProjectMrBoqItems(mr.project_id,items);
    await db.replaceProjectMaterialRequestItems(req.params.id,items,req.session.user.name,req.session.user.id);
    res.json(await db.getProjectMaterialRequest(req.params.id));
  }catch(e){res.status(400).json({error:e.message});}
});

app.post('/api/project-material-requests/:id/submit', requireAuth, requireProjectMrOwner, async (req,res)=>{
  try{
    const mr=req.projectMr||await db.getProjectMaterialRequest(req.params.id);
    const items=normalizeProjectMrItems(mr.items||[],{requireItems:true});
    await validateProjectMrBoqItems(mr.project_id,items);
    await db.transitionProjectMaterialRequest(req.params.id,'submit',req.session.user.name,req.session.user.id,null);
    const fresh=await db.getProjectMaterialRequest(req.params.id),project=(await db.getProjects()).find(p=>String(p.id)===String(fresh.project_id));
    const text=`<b>MR Project diajukan</b> ${projectMrLabel(project,fresh)} oleh ${req.session.user.name}`;
    notifyProjectMrRoles(fresh,text,req.session.user.name);
    logActivity(req,'project_mr','AJUKAN MR PROJECT',projectMrLabel(project,fresh));
    res.json(fresh);
  }catch(e){res.status(400).json({error:e.message});}
});

app.post('/api/project-material-requests/:id/approve', requireProjectMrApproval, rejectProjectMrMutationPayload, async (req,res)=>{
  try{
    await db.transitionProjectMaterialRequest(req.params.id,'approve',req.session.user.name,req.session.user.id,null);
    const fresh=await db.getProjectMaterialRequest(req.params.id),project=(await db.getProjects()).find(p=>String(p.id)===String(fresh.project_id));
    createNotification({type:'project_mr',text:`<b>MR Project Approved</b> ${projectMrLabel(project,fresh)} oleh ${req.session.user.name}`,target_user_id:fresh.created_by_user_id,ref_id:fresh.id,created_by:req.session.user.name});
    logActivity(req,'project_mr','APPROVE MR PROJECT',projectMrLabel(project,fresh));
    res.json(fresh);
  }catch(e){res.status(400).json({error:e.message});}
});

app.post('/api/project-material-requests/:id/reject', requireProjectMrApproval, rejectProjectMrMutationPayload, async (req,res)=>{
  try{
    await db.transitionProjectMaterialRequest(req.params.id,'reject',req.session.user.name,req.session.user.id,String(req.body?.reason||'').trim()||null);
    const fresh=await db.getProjectMaterialRequest(req.params.id),project=(await db.getProjects()).find(p=>String(p.id)===String(fresh.project_id));
    createNotification({type:'project_mr',text:`<b>MR Project Rejected</b> ${projectMrLabel(project,fresh)} oleh ${req.session.user.name}`,target_user_id:fresh.created_by_user_id,ref_id:fresh.id,created_by:req.session.user.name});
    logActivity(req,'project_mr','REJECT MR PROJECT',projectMrLabel(project,fresh));
    res.json(fresh);
  }catch(e){res.status(400).json({error:e.message});}
});

app.post('/api/project-material-requests/:id/movements', requireAuth, async (req,res)=>{
  try{
    const mr=await db.getProjectMaterialRequest(req.params.id);if(!mr)return res.status(404).json({error:'MR Project tidak ditemukan.'});
    const movement_type=String(req.body?.movement_type||'').toLowerCase();
    if(!['take','return','use'].includes(movement_type))return res.status(400).json({error:'Movement harus take, return, atau use.'});
    if(movement_type==='take'&&!hasProjectMrLegacyPermission(req,'material_request_issue'))return res.status(403).json({error:'Pengambilan material membutuhkan permission material_request_issue.'});
    const isOwner=String(mr.created_by_user_id||'')===String(req.session.user.id||'');
    if(movement_type!=='take'&&!isOwner&&!hasProjectMrLegacyPermission(req,'material_request_edit'))return res.status(403).json({error:'Return/Use membutuhkan owner MR atau permission material_request_edit.'});
    const idempotency_key=String(req.body?.idempotency_key||'').trim();
    if(!idempotency_key)return res.status(400).json({error:'idempotency_key wajib diisi.'});
    const items=(Array.isArray(req.body?.items)?req.body.items:[]).map((x,i)=>{const qty=Number(x?.qty);if(!x?.item_id||!Number.isFinite(qty)||qty<=0)throw new Error(`Item movement baris ${i+1} tidak valid.`);const inventory_item_id=movement_type==='take'&&x?.inventory_item_id?String(x.inventory_item_id):null;return {item_id:x.item_id,qty,inventory_item_id};});
    const result=await db.applyProjectMaterialRequestMovement(req.params.id,movement_type,items,req.session.user.name,req.session.user.id,idempotency_key);
    const fresh=await db.getProjectMaterialRequest(req.params.id),project=(await db.getProjects()).find(p=>String(p.id)===String(fresh.project_id));
    const text=`<b>MR Project ${movement_type}</b> ${projectMrLabel(project,fresh)} oleh ${req.session.user.name}`;
    if(!result?.already_applied){
      notifyProjectMrRoles(fresh,text,req.session.user.name);
      createNotification({type:'project_mr',text,target_user_id:fresh.created_by_user_id,ref_id:fresh.id,created_by:req.session.user.name});
      logActivity(req,'project_mr',`MOVEMENT ${movement_type.toUpperCase()}`,projectMrLabel(project,fresh));
    }
    res.json({material_request:fresh,result});
  }catch(e){res.status(400).json({error:e.message});}
});

app.post('/api/project-material-requests/:id/finalize', requireAuth, async (req,res)=>{
  try{
    const mr=await db.getProjectMaterialRequest(req.params.id);if(!mr)return res.status(404).json({error:'MR Project tidak ditemukan.'});
    const owner=String(mr.created_by_user_id||'')===String(req.session.user.id||'');
    if(!owner&&!hasProjectMrLegacyPermission(req,'material_request_edit'))return res.status(403).json({error:'Finalisasi membutuhkan owner MR atau permission material_request_edit.'});
    await db.transitionProjectMaterialRequest(req.params.id,'finalize',req.session.user.name,req.session.user.id,null);
    const fresh=await db.getProjectMaterialRequest(req.params.id),project=(await db.getProjects()).find(p=>String(p.id)===String(fresh.project_id));
    const text=`<b>MR Project Final</b> ${projectMrLabel(project,fresh)} oleh ${req.session.user.name}`;
    notifyProjectMrRoles(fresh,text,req.session.user.name);
    createNotification({type:'project_mr',text,target_user_id:fresh.created_by_user_id,ref_id:fresh.id,created_by:req.session.user.name});
    logActivity(req,'project_mr','FINAL MR PROJECT',projectMrLabel(project,fresh));
    res.json(fresh);
  }catch(e){res.status(400).json({error:e.message});}
});

app.get('/api/project-reports', requireProjectReportRead, async (req,res)=>{
  try{ res.json(await buildProjectReportRows()); }
  catch(e){ res.status(500).json({error:e.message}); }
});


// Ringkasan progress untuk badge di Project Tracker; tidak membuka detail BOQ/history.
app.get('/api/project-report-summaries', requireProjectTrackerRead, async (req,res)=>{
  try{
    const rows=await buildProjectReportRows();
    res.json(rows.map(r=>({
      id:r.id,
      material_summary:r.material_summary,
      jasa_summary:r.jasa_summary,
      progress:r.progress
    })));
  }catch(e){ res.status(500).json({error:e.message}); }
});

// Legacy PXL-STG-0010 endpoints dipertahankan untuk kompatibilitas project yang belum memiliki detail BOQ.
app.put('/api/project-reports/:projectId/boq', requireProjectBoqAccess, async (req,res)=>{
  try{
    const totalBoq=Number(req.body.total_boq);
    if(!Number.isFinite(totalBoq)||totalBoq<=0) return res.status(400).json({error:'Total BOQ wajib lebih dari 0.'});
    const rows=await buildProjectReportRows();
    const current=rows.find(r=>String(r.id)===String(req.params.projectId));
    if(!current) return res.status(404).json({error:'Project tidak ditemukan.'});
    if(current.has_detail_boq) return res.status(400).json({error:'Project sudah memakai Detail BOQ. Total BOQ dihitung otomatis dari Material + Jasa.'});
    if(current.total_done>totalBoq) return res.status(400).json({error:`Total BOQ tidak boleh lebih kecil dari Total Done (${current.total_done}).`});
    await db.upsertProjectReport(req.params.projectId,totalBoq,req.session.user.name);
    logActivity(req,'project','UPDATE PROJECT REPORT BOQ',`${current.nama_project}: ${totalBoq}`);
    res.json((await buildProjectReportRows()).find(r=>String(r.id)===String(req.params.projectId)));
  }catch(e){ res.status(500).json({error:e.message}); }
});

app.post('/api/project-reports/:projectId/achievements', requireProjectAchievementInput, async (req,res)=>{
  try{
    const achievement=Number(req.body.achievement);
    const date=String(req.body.achievement_date||new Date().toISOString().slice(0,10));
    if(!Number.isFinite(achievement)||achievement<=0) return res.status(400).json({error:'Today Achievement wajib lebih dari 0.'});
    const rows=await buildProjectReportRows();
    const current=rows.find(r=>String(r.id)===String(req.params.projectId));
    if(!current) return res.status(404).json({error:'Project tidak ditemukan.'});
    if(current.has_detail_boq) return res.status(400).json({error:'Project sudah memakai Detail BOQ. Input achievement dilakukan per item Material/Jasa.'});
    if(!current.total_boq) return res.status(400).json({error:'Isi Total BOQ terlebih dahulu.'});
    if(current.total_done+achievement>current.total_boq) return res.status(400).json({error:`Achievement melebihi sisa BOQ. Remain saat ini ${current.remain}.`});
    await db.insertProjectReportAchievement({project_id:req.params.projectId,achievement_date:date,achievement,notes:req.body.notes?String(req.body.notes).trim():null,created_by:req.session.user.name});
    logActivity(req,'project','TAMBAH PROJECT ACHIEVEMENT',`${current.nama_project}: +${achievement}`);
    res.status(201).json((await buildProjectReportRows()).find(r=>String(r.id)===String(req.params.projectId)));
  }catch(e){ res.status(500).json({error:e.message}); }
});

app.patch('/api/project-report-achievements/:id', requireRole('superadmin'), async (req,res)=>{
  try{
    const all=await db.getProjectReportAchievements();
    const existing=all.find(a=>String(a.id)===String(req.params.id));
    if(!existing) return res.status(404).json({error:'History achievement tidak ditemukan.'});
    const projectRows=await buildProjectReportRows();
    const current=projectRows.find(r=>String(r.id)===String(existing.project_id));
    const achievement=req.body.achievement===undefined?Number(existing.achievement):Number(req.body.achievement);
    if(!Number.isFinite(achievement)||achievement<=0) return res.status(400).json({error:'Achievement wajib lebih dari 0.'});
    const otherDone=current.total_done-Number(existing.achievement||0);
    if(otherDone+achievement>current.total_boq) return res.status(400).json({error:`Achievement melebihi Total BOQ. Maksimal ${Math.max(current.total_boq-otherDone,0)}.`});
    const patch={achievement};
    if(req.body.achievement_date!==undefined) patch.achievement_date=String(req.body.achievement_date);
    if(req.body.notes!==undefined) patch.notes=req.body.notes?String(req.body.notes).trim():null;
    await db.updateProjectReportAchievement(req.params.id,patch);
    logActivity(req,'project','EDIT PROJECT ACHIEVEMENT',req.params.id);
    res.json((await buildProjectReportRows()).find(r=>String(r.id)===String(existing.project_id)));
  }catch(e){ res.status(500).json({error:e.message}); }
});

app.delete('/api/project-report-achievements/:id', requireRole('superadmin'), async (req,res)=>{
  try{ await db.deleteProjectReportAchievement(req.params.id); logActivity(req,'project','HAPUS PROJECT ACHIEVEMENT',req.params.id); res.json({ok:true}); }
  catch(e){ res.status(500).json({error:e.message}); }
});

// Detail BOQ Material/Jasa
app.post('/api/project-reports/:projectId/items', requireProjectBoqAccess, async (req,res)=>{
  try{
    const rows=await buildProjectReportRows();
    const current=rows.find(r=>String(r.id)===String(req.params.projectId));
    if(!current) return res.status(404).json({error:'Project tidak ditemukan.'});
    const category=String(req.body.category||'').toLowerCase();
    const itemName=String(req.body.item_name||'').trim();
    const boq=Number(req.body.boq_qty);
    if(!['material','jasa'].includes(category)) return res.status(400).json({error:'Kategori wajib Material atau Jasa.'});
    if(!itemName) return res.status(400).json({error:'Nama item/jasa wajib diisi.'});
    if(!Number.isFinite(boq)||boq<=0) return res.status(400).json({error:'BOQ item wajib lebih dari 0.'});
    await db.insertProjectReportItem({project_id:req.params.projectId,category,item_name:itemName,boq_qty:boq,unit:req.body.unit?String(req.body.unit).trim():null,notes:req.body.notes?String(req.body.notes).trim():null,sort_order:Number(req.body.sort_order)||0,status_override:req.body.status_override?String(req.body.status_override).trim():null,created_by:req.session.user.name});
    logActivity(req,'project','TAMBAH DETAIL BOQ',`${current.nama_project}: ${category} - ${itemName}`);
    res.status(201).json((await buildProjectReportRows()).find(r=>String(r.id)===String(req.params.projectId)));
  }catch(e){ res.status(500).json({error:e.message}); }
});


// Import massal Detail BOQ dari Excel (hasil parsing frontend).
app.post('/api/project-reports/:projectId/items/import', requireProjectBoqAccess, async (req,res)=>{
  try{
    const rows=await buildProjectReportRows();
    const current=rows.find(r=>String(r.id)===String(req.params.projectId));
    if(!current) return res.status(404).json({error:'Project tidak ditemukan.'});
    const importRows=Array.isArray(req.body.rows)?req.body.rows:[];
    if(!importRows.length) return res.status(400).json({error:'Data import BOQ kosong.'});
    if(importRows.length>1000) return res.status(400).json({error:'Maksimal 1000 baris per import.'});
    const normalized=[];
    for(let idx=0;idx<importRows.length;idx++){
      const x=importRows[idx]||{};
      const category=String(x.category||'').trim().toLowerCase();
      const itemName=String(x.item_name||'').trim();
      const boq=Number(x.boq_qty);
      if(!['material','jasa'].includes(category)) return res.status(400).json({error:`Baris ${idx+2}: Kategori harus Material atau Jasa.`});
      if(!itemName) return res.status(400).json({error:`Baris ${idx+2}: Nama Item/Jasa wajib diisi.`});
      if(!Number.isFinite(boq)||boq<=0) return res.status(400).json({error:`Baris ${idx+2}: BOQ wajib lebih dari 0.`});
      normalized.push({
        project_id:req.params.projectId,
        category,
        item_name:itemName,
        boq_qty:boq,
        unit:x.unit?String(x.unit).trim():null,
        notes:x.notes?String(x.notes).trim():null,
        sort_order:Number.isFinite(Number(x.sort_order))?Number(x.sort_order):idx+1,
        status_override:null,
        created_by:req.session.user.name
      });
    }
    for(const item of normalized) await db.insertProjectReportItem(item);
    logActivity(req,'project','IMPORT DETAIL BOQ',`${current.nama_project}: ${normalized.length} baris`);
    res.status(201).json((await buildProjectReportRows()).find(r=>String(r.id)===String(req.params.projectId)));
  }catch(e){ res.status(500).json({error:e.message}); }
});

app.patch('/api/project-report-items/:id', requireProjectBoqAccess, async (req,res)=>{
  try{
    const all=await db.getProjectReportItems();
    const existing=all.find(i=>String(i.id)===String(req.params.id));
    if(!existing) return res.status(404).json({error:'Detail BOQ tidak ditemukan.'});
    const ach=await db.getProjectReportItemAchievements(req.params.id);
    const done=ach.reduce((n,a)=>n+Number(a.achievement||0),0);
    const patch={};
    if(req.body.category!==undefined){ const c=String(req.body.category).toLowerCase(); if(!['material','jasa'].includes(c)) return res.status(400).json({error:'Kategori tidak valid.'}); patch.category=c; }
    if(req.body.item_name!==undefined){ const x=String(req.body.item_name).trim(); if(!x)return res.status(400).json({error:'Nama item/jasa wajib diisi.'}); patch.item_name=x; }
    if(req.body.boq_qty!==undefined){ const q=Number(req.body.boq_qty); if(!Number.isFinite(q)||q<=0)return res.status(400).json({error:'BOQ item wajib lebih dari 0.'}); if(q<done)return res.status(400).json({error:`BOQ tidak boleh lebih kecil dari Total Done (${done}).`}); patch.boq_qty=q; }
    if(req.body.unit!==undefined) patch.unit=req.body.unit?String(req.body.unit).trim():null;
    if(req.body.notes!==undefined) patch.notes=req.body.notes?String(req.body.notes).trim():null;
    if(req.body.sort_order!==undefined) patch.sort_order=Number(req.body.sort_order)||0;
    if(req.body.status_override!==undefined) patch.status_override=req.body.status_override?String(req.body.status_override).trim():null;
    await db.updateProjectReportItem(req.params.id,patch);
    logActivity(req,'project','EDIT DETAIL BOQ',req.params.id);
    res.json((await buildProjectReportRows()).find(r=>String(r.id)===String(existing.project_id)));
  }catch(e){ res.status(500).json({error:e.message}); }
});

app.delete('/api/project-report-items/:id', requireProjectBoqAccess, async (req,res)=>{
  try{ await db.deleteProjectReportItem(req.params.id); logActivity(req,'project','HAPUS DETAIL BOQ',req.params.id); res.json({ok:true}); }
  catch(e){ res.status(500).json({error:e.message}); }
});

// PXL-DOC-0001 — isolated, read-only Project Documentation access.
const PROJECT_DOC_PERMISSIONS=['project_documentation_view','project_documentation_export','project_documentation_manage'];
function hasProjectDocumentationPermission(req,permission){
  const user=req.session?.user||{};
  const role=String(user.role||'').toLowerCase().replace(/[ _-]/g,'');
  return role==='superadmin'||(PROJECT_DOC_PERMISSIONS.includes(permission)&&Array.isArray(user.custom_menus)&&user.custom_menus.includes(permission));
}
function requireProjectDocumentation(permission='project_documentation_view'){
  return (req,res,next)=>{
    if(!req.session?.user)return res.status(401).json({error:'Unauthorized'});
    if(!hasProjectDocumentationPermission(req,'project_documentation_view')||!hasProjectDocumentationPermission(req,permission))
      return res.status(403).json({error:'Izin Dokumentasi Project tidak tersedia.'});
    next();
  };
}
app.get('/api/project-documentation/projects',requireProjectDocumentation(),async(req,res)=>{
  try{
    const projects=await db.getProjects();
    res.json((projects||[]).map(p=>({id:p.id,project_number:p.project_number,nama_project:p.nama_project,name:p.name})));
  }catch(e){res.status(500).json({error:e.message});}
});
app.get('/api/project-documentation/projects/:id/photos',requireProjectDocumentation(),async(req,res)=>{
  try{
    const project=(await db.getProjects()).find(p=>String(p.id)===String(req.params.id));
    if(!project)return res.status(404).json({error:'Project tidak ditemukan.'});
    const [items,photos]=await Promise.all([db.getProjectReportItems(project.id),db.getProjectReportItemPhotos({projectId:project.id})]);
    const lookup=new Map(items.map(i=>[String(i.id),i]));
    res.json(photos.map(p=>({id:p.id,item_name:lookup.get(String(p.project_report_item_id))?.item_name||'Item Project',image_url:p.secure_url,secure_url:'/api/project-documentation/photos/'+encodeURIComponent(p.id)+'/image',evidence_time:p.evidence_time,uploaded_at:p.uploaded_at})));
  }catch(e){res.status(500).json({error:e.message});}
});
app.get('/api/project-documentation/photos/:id/image',requireProjectDocumentation(),async(req,res)=>{
  try{
    const photo=await db.getProjectReportItemPhoto(req.params.id);
    if(!photo||photo.deleted_at)return res.status(404).json({error:'Foto tidak ditemukan.'});
    const remote=await fetch(photo.secure_url,{timeout:45000});
    if(!remote.ok)return res.status(502).json({error:'Foto tidak tersedia.'});
    res.setHeader('Content-Type',remote.headers.get('content-type')||'image/jpeg');
    res.setHeader('Cache-Control','private, no-store');
    remote.body.pipe(res);
  }catch(e){if(!res.headersSent)res.status(500).json({error:e.message});else res.end();}
});

// PXL-VNEXT-3D — Project photo downloads
app.get('/api/project-report-item-photos/:photoId/download', requireProjectPhotoRead, async (req,res)=>{
  try{
    const photo=await db.getProjectReportItemPhoto(req.params.photoId);
    if(!photo)return res.status(404).json({error:'Foto Project tidak ditemukan.'});
    const remote=await fetch(photo.secure_url,{timeout:45000});
    if(!remote.ok)return res.status(502).json({error:'File foto Project tidak dapat diambil.'});
    res.setHeader('Content-Type',remote.headers.get('content-type')||'image/jpeg');
    res.setHeader('Content-Disposition',`attachment; filename="${projectPhotoDownloadFilename(photo)}"`);
    remote.body.pipe(res);
  }catch(e){if(!res.headersSent)res.status(500).json({error:e.message});else res.end();}
});

app.get('/api/project-report-items/:id/photos/download-all', requireProjectPhotoRead, async (req,res)=>{
  try{
    const [items,projects]=await Promise.all([db.getProjectReportItems(),db.getProjects()]);
    const item=items.find(x=>String(x.id)===String(req.params.id));
    if(!item)return res.status(404).json({error:'Detail BOQ tidak ditemukan.'});
    const project=projects.find(x=>String(x.id)===String(item.project_id));
    if(!project)return res.status(404).json({error:'Project tidak ditemukan.'});
    const photos=await db.getProjectReportItemPhotos({itemId:item.id});
    if(!photos.length)return res.status(404).json({error:'Belum ada foto aktif untuk item ini.'});
    const archive=archiver('zip',{zlib:{level:6}});
    res.setHeader('Content-Type','application/zip');
    res.setHeader('Content-Disposition',`attachment; filename="${projectPhotoZipFilename({projectNumber:project.project_number||project.id,itemId:item.id})}"`);
    archive.pipe(res);
    for(let i=0;i<photos.length;i++){
      const photo=photos[i];
      const remote=await fetch(photo.secure_url,{timeout:45000});
      if(!remote.ok)throw new Error('Gagal mengambil foto '+photo.id);
      archive.append(remote.body,{name:projectPhotoZipEntryName(photo,i)});
    }
    await archive.finalize();
  }catch(e){if(!res.headersSent)res.status(500).json({error:e.message});else res.end();}
});

// PXL-VNEXT-3D — Project item photos
app.get('/api/project-report-items/:id/photos', requireProjectPhotoRead, async (req,res)=>{
  try{
    const items=await db.getProjectReportItems();
    const item=items.find(x=>String(x.id)===String(req.params.id));
    if(!item)return res.status(404).json({error:'Detail BOQ tidak ditemukan.'});
    const photos=await db.getProjectReportItemPhotos({itemId:item.id});
    const links=photos.length?await db.getProjectReportAchievementPhotoLinks({photoIds:photos.map(x=>x.id)}):[];
    const byPhoto=new Map();for(const l of links){const k=String(l.photo_id);if(!byPhoto.has(k))byPhoto.set(k,[]);byPhoto.get(k).push(l.achievement_id)}
    res.json(photos.map(p=>({...p,achievement_ids:byPhoto.get(String(p.id))||[],evidence_count:(byPhoto.get(String(p.id))||[]).length})));
  }catch(e){res.status(500).json({error:e.message});}
});

app.get('/api/projects/:id/photos', requireProjectPhotoRead, async (req,res)=>{
  try{
    const [projects,items]=await Promise.all([db.getProjects(),db.getProjectReportItems()]);
    const project=projects.find(x=>String(x.id)===String(req.params.id));
    if(!project)return res.status(404).json({error:'Project tidak ditemukan.'});
    const projectItems=items.filter(x=>String(x.project_id)===String(project.id));
    const itemById=new Map(projectItems.map(x=>[String(x.id),x]));
    const photos=await db.getProjectReportItemPhotos({projectId:project.id});
    const links=photos.length?await db.getProjectReportAchievementPhotoLinks({photoIds:photos.map(x=>x.id)}):[];
    const byPhoto=new Map();for(const l of links){const k=String(l.photo_id);if(!byPhoto.has(k))byPhoto.set(k,[]);byPhoto.get(k).push(l.achievement_id)}
    res.json(photos.map(p=>{const sourceItem=itemById.get(String(p.project_report_item_id));return {...p,item_name:sourceItem?.item_name||'Item Project',item_category:sourceItem?.category||null,achievement_ids:byPhoto.get(String(p.id))||[],evidence_count:(byPhoto.get(String(p.id))||[]).length}}));
  }catch(e){res.status(500).json({error:e.message});}
});

app.post('/api/project-report-items/:id/photos/signature', requireProjectPhotoUpload, async (req,res)=>{
  try{
    if(!cloudinaryReady())return res.status(503).json({error:'Cloudinary belum dikonfigurasi.'});
    const [items,projects]=await Promise.all([db.getProjectReportItems(),db.getProjects()]);
    const item=items.find(x=>String(x.id)===String(req.params.id));
    if(!item)return res.status(404).json({error:'Detail BOQ tidak ditemukan.'});
    const project=projects.find(x=>String(x.id)===String(item.project_id));
    if(!project)return res.status(404).json({error:'Project tidak ditemukan.'});
    const timestamp=Math.floor(Date.now()/1000);
    const projectKey=safeProjectPhotoFilename(project.project_number||project.id);
    const public_id=`pixelapps/project/${projectKey}/${item.id}/${timestamp}-${crypto.randomBytes(5).toString('hex')}`;
    const params={public_id,timestamp};
    res.json({cloud_name:CLOUDINARY_CLOUD_NAME,api_key:CLOUDINARY_API_KEY,timestamp,public_id,signature:cloudinarySignature(params),generated_filename:public_id.split('/').pop()});
  }catch(e){res.status(500).json({error:e.message});}
});

app.post('/api/project-report-items/:id/photos', requireProjectPhotoUpload, async (req,res)=>{
  let cleanupPublicId=null;
  try{
    const [items,projects]=await Promise.all([db.getProjectReportItems(),db.getProjects()]);
    const item=items.find(x=>String(x.id)===String(req.params.id));
    if(!item)return res.status(404).json({error:'Detail BOQ tidak ditemukan.'});
    const project=projects.find(x=>String(x.id)===String(item.project_id));
    if(!project)return res.status(404).json({error:'Project tidak ditemukan.'});
    if(!req.body.secure_url||!req.body.cloudinary_public_id)return res.status(400).json({error:'Data upload Cloudinary tidak lengkap.'});
    const projectKey=safeProjectPhotoFilename(project.project_number||project.id);
    const expectedPrefix=`pixelapps/project/${projectKey}/${item.id}/`;
    const publicId=String(req.body.cloudinary_public_id||'').trim();
    if(!publicId.startsWith(expectedPrefix))return res.status(400).json({error:'Public ID Cloudinary tidak sesuai item Project.'});
    let secureUrl;
    try{secureUrl=new URL(String(req.body.secure_url));}catch(_){return res.status(400).json({error:'URL Cloudinary tidak valid.'});}
    const expectedCloudPath=`/${CLOUDINARY_CLOUD_NAME}/image/upload/`;
    if(secureUrl.protocol!=='https:'||secureUrl.hostname!=='res.cloudinary.com'||!secureUrl.pathname.startsWith(expectedCloudPath)||!decodeURIComponent(secureUrl.pathname).includes('/'+publicId+'.')) return res.status(400).json({error:'URL Cloudinary tidak sesuai akun/item Project.'});
    cleanupPublicId=publicId;
    const invalid=(message)=>{const err=new Error(message);err.statusCode=400;throw err;};
    const latitude=Number(req.body.latitude),longitude=Number(req.body.longitude);
    if(!Number.isFinite(latitude)||!Number.isFinite(longitude))invalid('GPS foto Project wajib valid.');
    const source=String(req.body.source_type||'').toLowerCase();
    if(!['camera','gallery'].includes(source))invalid('Sumber foto Project tidak valid.');
    const semantics=String(req.body.time_semantics||'').toLowerCase();
    const expected=source==='camera'?'documentation':'upload';
    if(!['documentation','upload'].includes(semantics)||semantics!==expected)invalid('Semantik waktu foto tidak sesuai sumber.');
    const evidenceDate=new Date(req.body.evidence_time||Date.now());
    if(Number.isNaN(evidenceDate.getTime()))invalid('Waktu foto Project tidak valid.');
    const saved=await db.insertProjectReportItemPhoto({
      project_id:item.project_id,project_report_item_id:item.id,secure_url:secureUrl.toString(),cloudinary_public_id:cleanupPublicId,
      original_filename:req.body.original_filename?String(req.body.original_filename):null,generated_filename:req.body.generated_filename?String(req.body.generated_filename):null,
      source_type:source,project_number_snapshot:String(project.project_number||project.id),latitude,longitude,address_text:String(req.body.address_text||'Alamat tidak tersedia'),
      location_label:req.body.location_label?String(req.body.location_label):null,evidence_time:evidenceDate.toISOString(),time_semantics:semantics,
      uploaded_by_user_id:String(req.session.user.id||''),uploaded_by:req.session.user.name,uploaded_at:new Date().toISOString()
    });
    cleanupPublicId=null;
    logActivity(req,'project','UPLOAD FOTO PROJECT',`${project.project_number||project.id} · ${item.id}`);
    res.status(201).json(saved);
  }catch(e){
    if(cleanupPublicId){try{await destroyCloudinaryImage(cleanupPublicId)}catch(cleanErr){db.insertLog({category:'project',action:'CLOUDINARY CLEANUP GAGAL',user:req.session?.user?.name||'System',detail:cleanupPublicId+' · '+cleanErr.message,ip:req.ip||''}).catch(()=>{})}}
    res.status(e.statusCode||e.status||500).json({error:e.message});
  }
});

app.delete('/api/project-report-items/:id/photos/:photoId', requireProjectPhotoRead, async (req,res)=>{
  try{
    if(!isProjectPhotoDeleteRole(req.session?.user?.role))return res.status(403).json({error:'Hapus foto Project hanya untuk Admin/Superadmin.'});
    const photo=await db.getProjectReportItemPhoto(req.params.photoId,{includeDeleted:true});
    if(!photo||String(photo.project_report_item_id)!==String(req.params.id))return res.status(404).json({error:'Foto Project tidak ditemukan.'});
    if(photo.deleted_at)return res.json({ok:true,already_deleted:true});
    const saved=await db.softDeleteProjectReportItemPhoto(photo.id,{deleted_at:new Date().toISOString(),deleted_by_user_id:String(req.session.user.id||''),deleted_by:req.session.user.name});
    logActivity(req,'project','HAPUS FOTO PROJECT',`${photo.project_number_snapshot||photo.project_id} · ${photo.id}`);
    res.json({ok:true,photo:saved});
  }catch(e){res.status(500).json({error:e.message});}
});

app.get('/api/project-report-items/:id/material-overrides', requireProjectReportRead, async (req,res)=>{
  try{
    const all=await db.getProjectReportItems();
    const item=all.find(i=>String(i.id)===String(req.params.id));
    if(!item)return res.status(404).json({error:'Detail BOQ tidak ditemukan.'});
    res.json(await db.getProjectMaterialOverrides({itemId:item.id}));
  }catch(e){res.status(500).json({error:e.message});}
});

app.post('/api/project-report-items/:id/material-overrides', requireRole('superadmin'), async (req,res)=>{
  try{
    const [allItems,projects]=await Promise.all([db.getProjectReportItems(),db.getProjects()]);
    const item=allItems.find(i=>String(i.id)===String(req.params.id));
    if(!item)return res.status(404).json({error:'Detail BOQ tidak ditemukan.'});
    if(String(item.category||'').toLowerCase()!=='material')return res.status(400).json({error:'Override hanya berlaku untuk Material BOQ Project.'});
    const project=projects.find(p=>String(p.id)===String(item.project_id));
    if(!project)return res.status(400).json({error:'Project tidak ditemukan.'});
    const input=normalizeProjectMaterialOverrideInput(req.body||{});
    const primary=await db.getProjectPrimaryWorkOrder(item.project_id);
    const override=await db.insertProjectMaterialOverride({
      project_id:item.project_id,
      project_boq_item_id:item.id,
      primary_work_order_ticket_id:primary?.ticket_id||null,
      item_name_snapshot:item.item_name,
      qty:input.qty,
      reason:input.reason,
      created_by_user_id:req.session.user.id,
      created_by:req.session.user.name,
      created_at:new Date().toISOString()
    });
    logActivity(req,'project','OVERRIDE MATERIAL PROJECT',`${project.project_number||project.nama_project||project.id} · ${item.item_name} · +${input.qty} · ${input.reason}`);
    const refreshedProject=(await buildProjectReportRows()).find(row=>String(row.id)===String(item.project_id));
    const refreshedItem=(refreshedProject?.items||[]).find(row=>String(row.id)===String(item.id))||null;
    const ledger=refreshedItem?{
      mr_approved_qty:refreshedItem.mr_approved_qty,
      override_qty:refreshedItem.override_qty,
      usage_limit:refreshedItem.usage_limit,
      available_for_use:refreshedItem.available_for_use
    }:null;
    res.status(201).json({override,item:refreshedItem,ledger});
  }catch(e){
    const message=String(e.message||e);
    res.status(/override|alasan|qty/i.test(message)?400:500).json({error:message});
  }
});

app.post('/api/project-report-items/:id/achievements', requireProjectAchievementInput, async (req,res)=>{
  try{
    const all=await db.getProjectReportItems();
    const item=all.find(i=>String(i.id)===String(req.params.id));
    if(!item) return res.status(404).json({error:'Detail BOQ tidak ditemukan.'});
    const achievement=Number(req.body.achievement);
    if(!Number.isFinite(achievement)||achievement<=0)return res.status(400).json({error:'Achievement wajib lebih dari 0.'});
    const isMaterial=String(item.category||'').toLowerCase()==='material';
    const usageState=isMaterial?await getFreshProjectMaterialUsageState(item):null;
    const hist=isMaterial?usageState.achievements:await db.getProjectReportItemAchievements(req.params.id);
    const done=isMaterial?usageState.total_done:hist.reduce((n,a)=>n+Number(a.achievement||0),0);
    const boq=Number(item.boq_qty)||0;
    if(done+achievement>boq)return res.status(400).json({error:`Achievement melebihi remain item. Maksimal ${Math.max(boq-done,0)}.`});
    if(isMaterial){
      const usage=checkProjectMaterialUsage({itemName:item.item_name,mrApprovedQty:usageState.mr_approved_qty,usageLimit:usageState.usage_limit,totalDone:done,requestedToday:achievement});
      if(!usage.ok)return res.status(400).json({error:usage.message});
    }
    const photoIds=normalizePhotoIds(req.body.photo_ids);
    if(!photoIds.length)return res.status(400).json({error:'Minimal 1 foto Project wajib dipilih untuk Input Today.'});
    const photos=await db.getProjectReportItemPhotos({itemId:item.id});
    const evidence=validateProjectPhotoEvidence({itemId:item.id,photoIds,photos});
    if(!evidence.ok)return res.status(400).json({error:evidence.error});
    await db.createProjectReportItemAchievementWithPhotos({
      itemId:item.id,
      achievementDate:String(req.body.achievement_date||new Date().toISOString().slice(0,10)),
      achievement,
      notes:req.body.notes?String(req.body.notes).trim():null,
      actor:req.session.user.name,
      actorId:String(req.session.user.id||''),
      photoIds:evidence.photoIds
    });
    logActivity(req,'project','TAMBAH ACHIEVEMENT ITEM',`${item.item_name}: +${achievement} · ${evidence.photoIds.length} foto`);
    res.status(201).json((await buildProjectReportRows()).find(r=>String(r.id)===String(item.project_id)));
  }catch(e){ res.status(500).json({error:e.message}); }
});

app.patch('/api/project-report-item-achievements/:id', requireRole('superadmin'), async (req,res)=>{
  try{
    const allAch=await db.getProjectReportItemAchievements();
    const existing=allAch.find(a=>String(a.id)===String(req.params.id));
    if(!existing)return res.status(404).json({error:'Achievement item tidak ditemukan.'});
    const allItems=await db.getProjectReportItems();
    const item=allItems.find(i=>String(i.id)===String(existing.item_id));
    if(!item)return res.status(404).json({error:'Detail BOQ tidak ditemukan.'});
    const achievement=req.body.achievement===undefined?Number(existing.achievement):Number(req.body.achievement);
    if(!Number.isFinite(achievement)||achievement<=0)return res.status(400).json({error:'Achievement wajib lebih dari 0.'});
    const isMaterial=String(item.category||'').toLowerCase()==='material';
    let otherDone,currentTotal,proposedTotal;
    if(isMaterial){
      const usageState=await getFreshProjectMaterialUsageState(item);
      const freshExisting=(usageState.achievements||[]).find(a=>String(a.id)===String(existing.id));
      if(!freshExisting)return res.status(404).json({error:'Achievement item tidak ditemukan.'});
      const currentAchievement=Number(freshExisting.achievement)||0;
      currentTotal=Number(usageState.total_done)||0;
      otherDone=currentTotal-currentAchievement;
      proposedTotal=otherDone+achievement;
      if(proposedTotal>Number(item.boq_qty))return res.status(400).json({error:`Achievement melebihi BOQ item. Maksimal ${Math.max(Number(item.boq_qty)-otherDone,0)}.`});
      if(proposedTotal>currentTotal){
        const usage=checkProjectMaterialUsage({itemName:item.item_name,mrApprovedQty:usageState.mr_approved_qty,usageLimit:usageState.usage_limit,totalDone:currentTotal,requestedToday:proposedTotal-currentTotal});
        if(!usage.ok)return res.status(400).json({error:usage.message});
      }
    }else{
      const hist=allAch.filter(a=>String(a.item_id)===String(item.id));
      otherDone=hist.filter(a=>String(a.id)!==String(existing.id)).reduce((n,a)=>n+Number(a.achievement||0),0);
      proposedTotal=otherDone+achievement;
      if(proposedTotal>Number(item.boq_qty))return res.status(400).json({error:`Achievement melebihi BOQ item. Maksimal ${Math.max(Number(item.boq_qty)-otherDone,0)}.`});
    }
    const patch={achievement};
    if(req.body.achievement_date!==undefined)patch.achievement_date=String(req.body.achievement_date);
    if(req.body.notes!==undefined)patch.notes=req.body.notes?String(req.body.notes).trim():null;
    await db.updateProjectReportItemAchievement(req.params.id,patch);
    logActivity(req,'project','EDIT ACHIEVEMENT ITEM',req.params.id);
    res.json((await buildProjectReportRows()).find(r=>String(r.id)===String(item.project_id)));
  }catch(e){ res.status(500).json({error:e.message}); }
});

app.delete('/api/project-report-item-achievements/:id', requireRole('superadmin'), async (req,res)=>{
  try{ await db.deleteProjectReportItemAchievement(req.params.id); logActivity(req,'project','HAPUS ACHIEVEMENT ITEM',req.params.id); res.json({ok:true}); }
  catch(e){ res.status(500).json({error:e.message}); }
});

// ══════════════════════════════════════════
//  MATERIAL REQUEST (akses: superadmin, akunting, manager)
// ══════════════════════════════════════════

// POST — teknisi submit material saat selesaikan tiket
app.post('/api/material-requests', requireAuth, async (req, res) => {
  try {
    const { ticket_id, materials, jasa, notes } = req.body;
    const matArr  = Array.isArray(materials) ? materials : [];
    const jasaArr = Array.isArray(jasa) ? jasa : [];
    if (!ticket_id || (!matArr.length && !jasaArr.length)) {
      return res.status(400).json({ error: 'ticket_id wajib diisi dan minimal 1 material atau 1 jasa.' });
    }
    // Validasi tiap material
    for (const m of matArr) {
      if (!m.name || !m.qty || Number(m.qty) <= 0) {
        return res.status(400).json({ error: 'Setiap material wajib punya nama dan jumlah > 0.' });
      }
    }
    // Validasi tiap jasa
    for (const j of jasaArr) {
      if (!j.name || !j.qty || Number(j.qty) <= 0) {
        return res.status(400).json({ error: 'Setiap jasa wajib punya nama dan jumlah > 0.' });
      }
    }
    // Ambil wo_number untuk referensi cepat
    const tickets = await db.getTickets(null, true);
    const ticket = tickets.find(t => t.id === ticket_id);

    const entry = await db.insertMaterialRequest({
      ticket_id,
      wo_number:  ticket?.wo_number || null,
      technician: req.session.user.name,
      materials:  matArr,
      jasa:       jasaArr,
      notes
    });
    logActivity(req, 'ticket', 'REQUEST MATERIAL/JASA', `WO: ${ticket?.wo_number||ticket_id} · ${matArr.length} material, ${jasaArr.length} jasa`);
    createNotification({
      type: 'mr',
      text: `<b>Material Request baru</b> untuk ${ticket?.wo_number||ticket_id} oleh ${req.session.user.name}`,
      target_role: 'superadmin',
      ref_id: entry.id,
      created_by: req.session.user.name,
    });
    res.status(201).json(entry);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// GET — hanya superadmin, akunting, manager (data mentah)
app.get('/api/material-requests', requireRole('superadmin','accounting','manager'), async (req, res) => {
  try { res.json(await db.getMaterialRequests()); }
  catch(e) { res.status(500).json({ error: e.message }); }
});

// PXL-WH-0001 — Warehouse-only endpoints; no changes to SO/WO/MR/Inventory.
app.get('/api/warehouse/monitor',requireAuth,async(req,res)=>{
 const auth=require('./pxl-urg-0116a-warehouse-reminder');
 if(!auth.canView(req.session?.user))return res.status(403).json({error:'Forbidden'});
 try{
  const [sources,officialCatalog]=await Promise.all([db.getWarehouseSourceData(),db.getWarehouseOfficialCatalog()]);
  const model=require('./pxl-wh-0001-monitor');
  const rows=model.build(sources);
  const officialById=new Map(officialCatalog.filter(i=>i.id).map(i=>[String(i.id),i]));
  // Presentation only: show PX code on linked official materials.
  // Historical non-PROBUS item snapshots remain unchanged and searchable in their original WO.
  for(const row of rows){
   row.items=row.items.map(item=>{
    const official=officialById.get(String(item.inventory_item_id||''));
    return official?{...item,sku:official.sku,legacy_sku:item.sku||''}:item;
   });
  }
  let saved;
  try{saved=await db.getWarehouseMonitorRecords();}
  catch(e){return res.status(503).json({error:'Migration PXL-WH-0001 belum tersedia. Tidak ada data sumber yang diubah.'});}
  const byKey=new Map(saved.map(x=>[x.source_key,x]));
  const missing=rows.filter(r=>!byKey.has(r.source_key)).map(r=>r.source_key);
  if(missing.length){
   const created=await db.createWarehouseMonitorRecords(missing);
   for(const entry of created)byKey.set(entry.source_key,entry);
  }
  if(rows.some(r=>!byKey.has(r.source_key))){
   saved=await db.getWarehouseMonitorRecords();
   for(const entry of saved)byKey.set(entry.source_key,entry);
  }
  for(const row of rows){
   const entry=byKey.get(row.source_key);
   if(!entry)throw Error('Nomor Warehouse belum dapat dibuat');
   const year=String(entry.created_at||'').slice(0,4)||String(new Date().getFullYear());
   row.wh_id=entry.id;row.wh_number='WH-'+year+'-'+String(entry.id).padStart(4,'0');
   row.manual_items=entry.manual_items||[];row.note=entry.note||'';
  }
  res.set('Cache-Control','no-store');
  res.json({rows,permissions:require('./pxl-wh-0001g-permissions').flags(req.session?.user)});
 }catch(e){console.error('Warehouse monitor error:',e.message);res.status(503).json({error:'Monitoring Warehouse belum siap: '+e.message});}
});
app.patch('/api/warehouse/monitor/:id',requireAuth,async(req,res)=>{
 const auth=require('./pxl-urg-0116a-warehouse-reminder');
 if(!auth.canView(req.session?.user))return res.status(403).json({error:'Forbidden'});
 if(!require('./pxl-wh-0001g-permissions').can(req.session?.user,'warehouse_material_manage'))return res.status(403).json({error:'Izin Warehouse belum diberikan.'});
 const items=req.body?.manual_items,note=String(req.body?.note||'');
 if(!Number.isSafeInteger(Number(req.params.id))||Number(req.params.id)<1)return res.status(400).json({error:'Nomor Warehouse tidak valid'});
 if(!Array.isArray(items)||items.length>200||note.length>1000)return res.status(400).json({error:'Daftar item atau catatan tidak valid'});
 try{
  const inventory=await db.getWarehouseOfficialCatalog(),bySku=new Map(inventory.map(i=>[i.sku,i]));
  const normalized=[];
  for(const item of items){
   const master=bySku.get(String(item.sku||''));
   const qty=Number(item.qty);
   if(!master||!Number.isFinite(qty)||qty<=0||qty>1000000)return res.status(400).json({error:'Pilih SKU PX resmi dan quantity yang valid'});
   normalized.push({inventory_item_id:master.id,sku:master.sku,name:master.name,unit:master.unit||'pcs',qty,source:'MANUAL'});
  }
  const entry=await db.updateWarehouseMonitorRecord(Number(req.params.id),{manual_items:normalized,note});
  if(!entry)return res.status(404).json({error:'Nomor Warehouse tidak ditemukan'});
  res.json({ok:true,entry,stock_changed:false,source_changed:false});
 }catch(e){res.status(503).json({error:'Gagal menyimpan metadata Warehouse: '+e.message});}
});
app.get('/api/warehouse/stock-checks',requireAuth,async(req,res)=>{
 const auth=require('./pxl-urg-0116a-warehouse-reminder');
 if(!auth.canView(req.session?.user))return res.status(403).json({error:'Forbidden'});
 try{res.set('Cache-Control','no-store');res.json({rows:await db.getWarehouseStockChecks()});}
 catch(e){res.status(503).json({error:'Audit stok fisik belum tersedia: '+e.message});}
});
app.post('/api/warehouse/stock-checks',requireAuth,async(req,res)=>{
 const auth=require('./pxl-urg-0116a-warehouse-reminder');
 if(!auth.canView(req.session?.user))return res.status(403).json({error:'Forbidden'});
 if(!require('./pxl-wh-0001g-permissions').can(req.session?.user,'warehouse_stock_verify'))return res.status(403).json({error:'Izin Warehouse belum diberikan.'});
 const qty=Number(req.body?.physical_qty),note=String(req.body?.note||'').trim();
 if(!Number.isFinite(qty)||qty<0||qty>100000000||note.length>1000)return res.status(400).json({error:'Jumlah fisik atau catatan tidak valid'});
 try{
  const items=await db.getWarehouseOfficialCatalog();
  const master=items.find(i=>String(i.id)===String(req.body?.inventory_item_id||'')&&i.sku===String(req.body?.sku||'')&&i.inventory_available);
  if(!master)return res.status(404).json({error:'Pilih SKU PX yang terhubung ke Inventory resmi'});
  const row=await db.insertWarehouseStockCheck({inventory_item_id:String(master.id),sku:master.sku,item_name:master.name,system_qty:Number(master.stock)||0,physical_qty:qty,actor_name:String(req.session.user.name||''),note});
  res.status(201).json({row,stock_changed:false});
 }catch(e){res.status(503).json({error:'Pencatatan verifikasi gagal: '+e.message});}
});
// PXL-WH-0001G — drafts are editable; only FINAL documents feed USED reports.
app.get('/api/warehouse/daily-usage/drafts',requireAuth,async(req,res)=>{
 const permission=require('./pxl-wh-0001g-permissions');
 if(!permission.can(req.session?.user,'warehouse_view'))return res.status(403).json({error:'Forbidden'});
 const date=String(req.query.date||''),month=String(req.query.month||'');
 const ledger=require('./pxl-urg-0116c-stock-ledger');
 if(date&&!ledger.validDate(date))return res.status(400).json({error:'Tanggal tidak valid'});
 if(month&&!/^\d{4}-(0[1-9]|1[0-2])$/.test(month))return res.status(400).json({error:'Bulan tidak valid'});
 if(!date&&!month)return res.status(400).json({error:'Pilih tanggal atau bulan'});
 try{res.set('Cache-Control','no-store');res.json({documents:await db.getWarehouseUsageDocuments(date?{date}:{month})});}
 catch(e){res.status(503).json({error:'Dokumen Warehouse belum tersedia: '+e.message});}
});
app.post('/api/warehouse/daily-usage/drafts',requireAuth,async(req,res)=>{
 const permission=require('./pxl-wh-0001g-permissions');
 if(!permission.can(req.session?.user,'warehouse_usage_write'))return res.status(403).json({error:'Izin Input Daily Material Usage belum diberikan'});
 const body=req.body||{},date=String(body.usage_date||'');
 const ledger=require('./pxl-urg-0116c-stock-ledger');
 if(!ledger.validDate(date)||date>ledger.localDate(new Date().toISOString()))return res.status(400).json({error:'Tanggal tidak valid'});
 try{
  const [records,catalog,sources]=await Promise.all([db.getWarehouseMonitorRecords(),db.getWarehouseOfficialCatalog(),db.getWarehouseSourceData()]);
  const record=records.find(x=>Number(x.id)===Number(body.warehouse_id)&&x.source_key===String(body.source_key||''));
  if(!record)return res.status(400).json({error:'Pilih nomor SO/WO yang valid'});
  const wh=require('./pxl-wh-0001-monitor').build(sources).find(x=>x.source_key===record.source_key);
  if(!wh?.so_number&&!wh?.wo_number)return res.status(400).json({error:'SO/WO sumber tidak ditemukan'});
  const lines=require('./pxl-wh-0001g-draft').normalizeLines(body.items,catalog);
  const actor=String(req.session.user.name||req.session.user.username||'Warehouse');
  const doc=await db.createWarehouseUsageDraft({warehouse_id:record.id,source_key:record.source_key,usage_date:date,lines,status:'DRAFT',created_by:actor,updated_by:actor});
  if(!doc)throw Error('Draft tidak dapat disimpan');
  res.status(201).json({ok:true,document:doc,stock_changed:false});
 }catch(e){res.status(400).json({error:e.message});}
});
app.put('/api/warehouse/daily-usage/drafts/:id',requireAuth,async(req,res)=>{
 const permission=require('./pxl-wh-0001g-permissions');
 if(!permission.can(req.session?.user,'warehouse_usage_write'))return res.status(403).json({error:'Izin Input Daily Material Usage belum diberikan'});
 const id=Number(req.params.id),rev=Number(req.body?.revision);
 if(!Number.isSafeInteger(id)||id<1||!Number.isSafeInteger(rev)||rev<1)return res.status(400).json({error:'ID/revisi draft tidak valid'});
 try{
  const [docs,catalog]=await Promise.all([db.getWarehouseUsageDocuments({}),db.getWarehouseOfficialCatalog()]);
  const doc=docs.find(x=>Number(x.id)===id);
  if(!doc)return res.status(404).json({error:'Draft tidak ditemukan'});
  if(doc.status!=='DRAFT')return res.status(409).json({error:'Dokumen final tidak dapat diedit'});
  const newDate=String(req.body?.usage_date||doc.usage_date);
  const ledger=require('./pxl-urg-0116c-stock-ledger');
  if(!ledger.validDate(newDate)||newDate>ledger.localDate(new Date().toISOString()))return res.status(400).json({error:'Tanggal revisi tidak valid'});
  const lines=require('./pxl-wh-0001g-draft').normalizeLines(req.body?.items,catalog);
  const result=await db.updateWarehouseUsageDraft(id,rev,{lines,usage_date:newDate,updated_by:String(req.session.user.name||req.session.user.username||'Warehouse')});
  if(!result)return res.status(409).json({error:'Draft sudah berubah di sesi lain. Muat ulang terlebih dahulu'});
  res.json({ok:true,document:result,stock_changed:false});
 }catch(e){res.status(400).json({error:e.message});}
});
app.post('/api/warehouse/daily-usage/drafts/:id/finalize',requireAuth,async(req,res)=>{
 const permission=require('./pxl-wh-0001g-permissions');
 if(!permission.can(req.session?.user,'warehouse_usage_write'))return res.status(403).json({error:'Izin Input Daily Material Usage belum diberikan'});
 const id=Number(req.params.id),rev=Number(req.body?.revision);
 if(!Number.isSafeInteger(id)||id<1||!Number.isSafeInteger(rev)||rev<1)return res.status(400).json({error:'ID/revisi tidak valid'});
 try{
  const [docs,catalog]=await Promise.all([db.getWarehouseUsageDocuments({}),db.getWarehouseOfficialCatalog()]);
  const doc=docs.find(x=>Number(x.id)===id);
  if(!doc)return res.status(404).json({error:'Draft tidak ditemukan'});
  if(doc.status!=='DRAFT')return res.status(409).json({error:'Dokumen sudah FINAL'});
  require('./pxl-wh-0001g-draft').normalizeLines(doc.lines,catalog,{final:true});
  const actor=String(req.session.user.name||req.session.user.username||'Warehouse');
  const result=await db.finalizeWarehouseUsageDraft(id,rev,actor);
  if(!result?.ok)return res.status(409).json({error:'Finalisasi stok belum terkonfirmasi. Muat ulang dokumen dan periksa histori Inventory.'});
  res.json({...result,wo_changed:false});
 }catch(e){res.status(400).json({error:e.message});}
});
// PXL-WH-0001C: immutable daily USED records, separate from Inventory OUT/stock.
app.get('/api/warehouse/daily-usage',requireAuth,async(req,res)=>{
 const auth=require('./pxl-urg-0116a-warehouse-reminder');
 if(!auth.canView(req.session?.user))return res.status(403).json({error:'Forbidden'});
 const date=String(req.query.date||''),month=String(req.query.month||'');
 if(date&&!require('./pxl-urg-0116c-stock-ledger').validDate(date))return res.status(400).json({error:'Tanggal tidak valid'});
 if(month&&!/^\d{4}-(0[1-9]|1[0-2])$/.test(month))return res.status(400).json({error:'Bulan tidak valid'});
 if(!date&&!month)return res.status(400).json({error:'Pilih tanggal atau bulan'});
 try{res.set('Cache-Control','no-store');res.json({rows:await db.getWarehouseDailyUsage(date?{date}:{month})});}
 catch(e){res.status(503).json({error:'Daily Usage belum tersedia: '+e.message});}
});
app.post('/api/warehouse/daily-usage',requireAuth,async(req,res)=>{
 return res.status(410).json({error:'Gunakan Simpan Draft dari tampilan Warehouse terbaru.'});
});
// PXL-WH-0001G: validate ALL rows first, then single atomic append-only insert.
app.post('/api/warehouse/daily-usage/batch',requireAuth,async(req,res)=>{
 return res.status(410).json({error:'Gunakan Simpan Draft dari tampilan Warehouse terbaru.'});
});
app.get('/api/warehouse/inventory-options',requireAuth,async(req,res)=>{
 const auth=require('./pxl-urg-0116a-warehouse-reminder');
 if(!auth.canView(req.session?.user))return res.status(403).json({error:'Forbidden'});
 try{const items=await db.getWarehouseOfficialCatalog();res.set('Cache-Control','no-store');res.json({items,official_catalog:'PROBUS',sku_prefix:'PX-'});}
 catch(e){res.status(503).json({error:'Master Inventory tidak tersedia'});}
});
app.get('/api/warehouse/monthly-out',requireAuth,async(req,res)=>{
 const auth=require('./pxl-urg-0116a-warehouse-reminder');
 if(!auth.canView(req.session?.user))return res.status(403).json({error:'Forbidden'});
 const month=String(req.query.month||'');
 if(!/^\d{4}-(0[1-9]|1[0-2])$/.test(month))return res.status(400).json({error:'Periode harus YYYY-MM'});
 try{
  const ledger=require('./pxl-urg-0116c-stock-ledger');
  const [catalog,history,usage]=await Promise.all([db.getWarehouseOfficialCatalog(),db.getInventoryLedgerHistory(),db.getWarehouseDailyUsage({})]);
  const sums=new Map();
  for(const tx of history){
   if(!tx.created_at||ledger.localDate(tx.created_at).slice(0,7)!==month)continue;
   const key=String(tx.item_id),part=sums.get(key)||{incoming:0,outgoing:0};
   const q=Number(tx.qty);if(!Number.isFinite(q))throw Error('Transaksi Inventory invalid');
   if(q<0)part.outgoing+=-q;else part.incoming+=q;
   sums.set(key,part);
  }
  // Month opening/closing come from the same immutable Inventory ledger as Daily/Weekly.
  const first=month+'-01';
  const monthEnd=new Date(Date.UTC(Number(month.slice(0,4)),Number(month.slice(5,7)),0)).toISOString().slice(0,10);
  const today=ledger.localDate(new Date().toISOString());
  if(first>today)return res.status(400).json({error:'Bulan mendatang belum memiliki laporan'});
  const through=monthEnd<today?monthEnd:today;
  const mapped=catalog.filter(i=>i.id);
  const daily=require('./pxl-wh-0001c-ledger');
  const begin=daily.safeDailyLedger({items:mapped,transactions:history,date:first});
  const finish=daily.safeDailyLedger({items:mapped,transactions:history,date:through});
  const endMap=new Map(finish.items.map(i=>[String(i.item_id),i]));
  const periodRows=begin.items.map(item=>{
    const last=endMap.get(String(item.item_id));
    const movement=sums.get(String(item.item_id))||{incoming:0,outgoing:0};
    const quality=item.quality==='invalid_balance'||last?.quality==='invalid_balance'?'invalid_balance':
      item.quality==='balance_mismatch'||last?.quality==='balance_mismatch'?'balance_mismatch':
      item.quality==='trial_negative'||last?.quality==='trial_negative'?'trial_negative':item.quality;
    return {...item,incoming:movement.incoming,outgoing:movement.outgoing,closing:last?.closing??null,quality};
  });
  const overlay=require('./pxl-wh-0001n-used-projection').projectStock({items:periodRows,usage,start:first,end:through});
  res.set('Cache-Control','no-store');
  res.json({month,through_date:through,...overlay,note:overlay.projection_note});
 }catch(e){res.status(503).json({error:'Rekap Warehouse belum tersedia: '+e.message});}
});

// PXL-URG-0116C — read-only historical stock IN/OUT and opening/closing by WITA date.
app.get('/api/warehouse/stock-ledger',requireAuth,async(req,res)=>{
  const reminder=require('./pxl-urg-0116a-warehouse-reminder');
  if(!reminder.canView(req.session?.user))return res.status(403).json({error:'Forbidden'});
  const ledger=require('./pxl-urg-0116c-stock-ledger');
  const date=String(req.query.date||'');
  if(!ledger.validDate(date))return res.status(400).json({error:'Tanggal harus berformat YYYY-MM-DD'});
  const today=ledger.localDate(new Date().toISOString());
  if(date>today)return res.status(400).json({error:'Tanggal mendatang belum memiliki saldo akhir'});
  try{
    const [catalog,transactions,usage]=await Promise.all([
      db.getWarehouseOfficialCatalog(),db.getInventoryLedgerHistory(),db.getWarehouseDailyUsage({})
    ]);
    const items=catalog.filter(i=>i.id).map(i=>({...i,id:i.id}));
    const ledger=require('./pxl-wh-0001c-ledger').safeDailyLedger({items,transactions,date});
    const finalUsed=require('./pxl-wh-0001m-daily-used').addUsedToDaily(ledger,usage);
    const projection=require('./pxl-wh-0001n-used-projection').projectStock({items:finalUsed.items,usage,start:date,end:date});
    res.setHeader('Cache-Control','no-store');
    return res.json({...finalUsed,...projection});
  }catch(e){console.error('PXL-URG-0116C ledger read failed:',e.message);return res.status(503).json({error:'Laporan stok belum tersedia: '+e.message});}
});

// PXL-WH-0001L — read-only weekly stock for selected Monday-Sunday period.
app.get('/api/warehouse/weekly-stock',requireAuth,async(req,res)=>{
 const reminder=require('./pxl-urg-0116a-warehouse-reminder');
 if(!reminder.canView(req.session?.user))return res.status(403).json({error:'Forbidden'});
 const weekly=require('./pxl-wh-0001l-weekly');
 const date=String(req.query.week_start||'');
 if(!require('./pxl-urg-0116c-stock-ledger').validDate(date)||weekly.monday(date)!==date)
  return res.status(400).json({error:'Awal minggu harus tanggal Senin yang valid (YYYY-MM-DD)'});
 try{
  const [catalog,transactions,usage]=await Promise.all([db.getWarehouseOfficialCatalog(),db.getInventoryLedgerHistory(),db.getWarehouseDailyUsage({})]);
  const data=weekly.buildWeeklyLedger({items:catalog.filter(i=>i.id),transactions,weekStart:date});
  const overlay=require('./pxl-wh-0001n-used-projection').projectStock({items:data.items,usage,start:date,end:data.through_date});
  res.setHeader('Cache-Control','no-store');return res.json({...data,...overlay});
 }catch(e){console.error('Warehouse weekly stock read failed:',e.message);res.status(/mendatang|tanggal|minggu/i.test(e.message)?400:503).json({error:'Laporan Weekly Stock: '+e.message});}
});

// PXL-URG-0116B — warehouse admin queue and append-only inspection history.
app.get('/api/warehouse/mr-review',requireAuth,async(req,res)=>{
  const mod=require('./pxl-urg-0116a-warehouse-reminder');
  if(!mod.canView(req.session?.user))return res.status(403).json({error:'Forbidden'});
  try{
    const [tickets,mrs,crmRequests,crmWorkOrders,audit]=await Promise.all([
      db.getTickets(null,true),db.getMRForms(),db.getCrmMaterialRequests(),db.getCrmWorkOrders(),db.getWarehouseMrAudit()
    ]);
    res.setHeader('Cache-Control','no-store');
    res.json({rows:mod.pendingForTickets({tickets,mrs,crmRequests,crmWorkOrders},{all:true}),audit,audit_ready:!audit.unavailable});
  }catch(error){res.status(503).json({error:'Warehouse review belum siap. Periksa migration staging dan koneksi database.'});}
});
app.post('/api/warehouse/mr-review/:source/:id/inspection',requireAuth,async(req,res)=>{
  const mod=require('./pxl-urg-0116a-warehouse-reminder');
  if(!mod.canView(req.session?.user))return res.status(403).json({error:'Forbidden'});
 if(!require('./pxl-wh-0001g-permissions').can(req.session?.user,'warehouse_stock_verify'))return res.status(403).json({error:'Izin Warehouse belum diberikan.'});
  const source=String(req.params.source||'');
  if(!['mr_form','crm_mr'].includes(source))return res.status(400).json({error:'Sumber MR tidak valid'});
  const outcome=String(req.body?.outcome||'');
  if(!['checked','discrepancy'].includes(outcome))return res.status(400).json({error:'Hasil pemeriksaan tidak valid'});
  const note=String(req.body?.note||'').trim();
  if(!note||note.length>1000)return res.status(400).json({error:'Catatan pemeriksaan wajib diisi (maks 1000 karakter)'});
  const qty=Number(req.body?.quantity_checked);
  if(!Number.isFinite(qty)||qty<0||qty>1000000)return res.status(400).json({error:'Quantity harus bernilai 0 hingga 1000000'});
  try{
    const sourceRows=source==='mr_form'?await db.getMRForms():await db.getCrmMaterialRequests();
    const mr=sourceRows.find(row=>String(row.id)===String(req.params.id));
    if(!mr)return res.status(404).json({error:'Material Request tidak ditemukan'});
    const entry=await db.insertWarehouseMrAudit({
      source,mr_id:String(mr.id),outcome,note,quantity_checked:qty,
      actor_id:String(req.session.user.id||''),actor_name:String(req.session.user.name||''),
      snapshot_status:String(mr.status||''),snapshot_warehouse_status:String(mr.warehouse_status||'')
    });
    logActivity(req,'warehouse','PEMERIKSAAN MR',source+' / '+mr.id+' / '+outcome);
    res.status(201).json({entry,stock_changed:false,mr_status_changed:false});
  }catch(e){res.status(503).json({error:'Pemeriksaan belum tersimpan. Pastikan migration audit sudah dijalankan di staging.'});}
});

// PXL-URG-0116A — internal-only unresolved MR reminders after WO closing.
// No database writes, no technician exposure, no impact to WO closing.
app.get('/api/warehouse/unfinished-mr-reminders', requireAuth, async (req,res)=>{
  const reminder=require('./pxl-urg-0116a-warehouse-reminder');
  if(!reminder.canView(req.session?.user))return res.status(403).json({error:'Forbidden'});
  try{
    const [tickets,mrs,crmRequests,crmWorkOrders]=await Promise.all([
      db.getTickets(null,true),db.getMRForms(),db.getCrmMaterialRequests(),db.getCrmWorkOrders()
    ]);
    const rows=reminder.pendingForTickets({tickets,mrs,crmRequests,crmWorkOrders});
    res.setHeader('Cache-Control','no-store');
    return res.json({total:rows.length,rows});
  }catch(e){return res.status(500).json({error:'Warehouse reminder unavailable'});}
});

// ══════════════════════════════════════════
//  MATERIAL REQUEST FORM (akses semua role)
// ══════════════════════════════════════════
app.get('/api/material-requests-form', requireAuth, async (req,res)=>{
  try{ res.json(await db.getMRForms()); }
  catch(e){ res.status(500).json({error:e.message}); }
});

// PXL-WH-0001P: MR only records plans/taken/returns. NO Inventory mutation.
app.post('/api/material-requests-form',requireAuth,async(req,res)=>{
 try{
  const status=String(req.body?.status||'draft').toLowerCase();
  if(!['draft','taken'].includes(status))return res.status(400).json({error:'MR baru hanya boleh Draft atau Diambil'});
  const items=Array.isArray(req.body?.items)?req.body.items:[];
  if(status==='taken')require('./pxl-wh-0001p-policy').normalizeMR(items);
  const hasUnmapped=items.some(i=>!i.inventory_item_id);
  const effective=status==='taken'&&hasUnmapped?'draft':status;
  const entry=await db.insertMRForm({...req.body,status:effective,created_by:req.session.user.name});
  logActivity(req,'material','BUAT MR FORM',`WO: ${req.body.wo_number}`);
  return res.status(201).json({...entry,stock_changed:false,...(effective==='draft'&&status==='taken'?{warehouse_pending:true}: {})});
 }catch(e){return res.status(400).json({error:e.message});}
});
app.patch('/api/material-requests-form/:id',requireAuth,async(req,res)=>{
 try{
  const existing=(await db.getMRForms()).find(x=>String(x.id)===String(req.params.id));
  if(!existing)return res.status(404).json({error:'MR tidak ditemukan'});
  const status=String(req.body?.status||existing.status).toLowerCase();
  const valid=(existing.status==='draft'&&['draft','taken'].includes(status))||(existing.status==='taken'&&status==='returned');
  if(!valid)return res.status(409).json({error:'Status MR terkunci. Alur: Draft → Taken → Returned. MR tidak mengubah stok.'});
  const items=Array.isArray(req.body?.items)?req.body.items:existing.items;
  if(status==='taken')require('./pxl-wh-0001p-policy').normalizeMR(items);
  if(status==='returned')require('./pxl-wh-0001p-policy').normalizeMR(items,{returnMode:true,previous:existing.items});
  const entry=await db.updateMRForm(existing.id,{...req.body,items,status});
  return res.json({...entry,stock_changed:false});
 }catch(e){return res.status(409).json({error:e.message});}
});
app.delete('/api/material-requests-form/:id',requireAuth,async(req,res)=>{
 try{
  if(String(req.session?.user?.role||'').toLowerCase()!=='superadmin')return res.status(403).json({error:'Hanya Superadmin boleh menghapus MR Draft'});
  const existing=(await db.getMRForms()).find(x=>String(x.id)===String(req.params.id));
  if(!existing)return res.status(404).json({error:'MR tidak ditemukan'});
  if(existing.status!=='draft')return res.status(409).json({error:'MR Taken/Returned hanya dapat dibatalkan melalui proses audit, tidak boleh dihapus'});
  await db.deleteMRForm(existing.id);
  return res.json({ok:true,stock_changed:false,restored_items:0});
 }catch(e){return res.status(500).json({error:e.message});}
});

// ══════════════════════════════════════════
//  SYSTEM TOOLS — READ ONLY (superadmin only)
//  PXL-URG-0076
// ══════════════════════════════════════════
function pxlSysExec(bin,args=[],opts={}) {
  try { return execFileSync(bin,args,{encoding:'utf8',timeout:1800,maxBuffer:1024*1024,...opts}).trim(); }
  catch(_) { return ''; }
}
function pxlSysProc(pattern) { return Boolean(pxlSysExec('/usr/bin/pgrep',['-f',pattern])); }
function pxlSysDisk() {
  const out=pxlSysExec('/bin/df',['-kP','/']);
  const p=(out.split('\n').filter(Boolean).pop()||'').trim().split(/\s+/);
  if(p.length<6) return null;
  return {total_bytes:Number(p[1])*1024,used_bytes:Number(p[2])*1024,free_bytes:Number(p[3])*1024,used_percent:Number(String(p[4]).replace('%',''))||0,mount:p[5]};
}
function pxlSysPathSize(target) {
  if(!target||!fs.existsSync(target)) return 0;
  const out=pxlSysExec('/usr/bin/du',['-sk',target]);
  const kb=Number(String(out).split(/\s+/)[0]);
  return Number.isFinite(kb)?kb*1024:0;
}
function pxlSysCpuSnapshot() {
  return os.cpus().reduce((a,c)=>{ const t=c.times||{}; a.total+=Object.values(t).reduce((s,n)=>s+Number(n||0),0); a.idle+=Number(t.idle||0); return a; },{total:0,idle:0});
}
async function pxlSysCpuPercent() {
  const a=pxlSysCpuSnapshot(); await new Promise(r=>setTimeout(r,180)); const b=pxlSysCpuSnapshot();
  const dt=b.total-a.total,di=b.idle-a.idle;
  return dt>0?Math.max(0,Math.min(100,Math.round((100-(di/dt*100))*10)/10)):0;
}
async function pxlSysProbe(url,options={}) {
  const started=Date.now();
  try {
    const controller=new AbortController(); const timer=setTimeout(()=>controller.abort(),Number(options.timeout_ms||2500));
    const response=await fetch(url,{signal:controller.signal,redirect:options.redirect||'follow',headers:{'Cache-Control':'no-cache',...(options.headers||{})}}); clearTimeout(timer);
    return {ok:response.status>=200&&response.status<500,status:response.status,response_ms:Date.now()-started};
  } catch(e) { return {ok:false,status:0,response_ms:Date.now()-started,error:String(e.name||e.message||e).slice(0,120)}; }
}
function pxlSysSlowRequests(){
  const empty={window_hours:24,count:0,slowest:null,recent:[]};
  try{
    if(!fs.existsSync(PXL_SLOW_REQUEST_LOG))return empty;
    const cutoff=Date.now()-(24 * 60 * 60 * 1000);
    const rows=fs.readFileSync(PXL_SLOW_REQUEST_LOG,'utf8').split('\n').filter(Boolean).map(line=>{try{return JSON.parse(line)}catch(_){return null}}).filter(x=>x&&Date.parse(x.ts)>=cutoff);
    rows.sort((a,b)=>Date.parse(b.ts)-Date.parse(a.ts));
    const slowest=rows.reduce((best,row)=>!best||Number(row.duration_ms)>Number(best.duration_ms)?row:best,null);
    return {window_hours:24,count:rows.length,slowest,recent:rows.slice(0,5)};
  }catch(_){return empty;}
}
function pxlSysGit() {
  const cwd=__dirname;
  const sha=pxlSysExec('/usr/bin/git',['rev-parse','HEAD'],{cwd});
  const branch=pxlSysExec('/usr/bin/git',['rev-parse','--abbrev-ref','HEAD'],{cwd});
  const parts=pxlSysExec('/usr/bin/git',['log','-1','--pretty=%H%x09%s%x09%cI'],{cwd}).split('\t');
  const subject=parts[1]||'';
  return {sha:sha||parts[0]||null,short_sha:(sha||parts[0]||'').slice(0,7)||null,branch:branch||null,subject:subject||null,revision:(subject.match(/PXL-[A-Z]+-\d+[A-Z0-9-]*/)||[])[0]||null,committed_at:parts[2]||null};
}
function pxlSysBackup() {
  const dir=path.join(__dirname,'backups');
  if(!fs.existsSync(dir)) return {directory_exists:false,count:0,latest:null,total_bytes:0};
  const files=fs.readdirSync(dir).map(name=>{try{const st=fs.statSync(path.join(dir,name));return st.isFile()?{name,size:st.size,mtime:st.mtime.toISOString()}:null}catch(_){return null}}).filter(Boolean).sort((a,b)=>String(b.mtime).localeCompare(String(a.mtime)));
  return {directory_exists:true,count:files.length,latest:files[0]||null,total_bytes:files.reduce((s,f)=>s+f.size,0)};
}
function pxlSysCloudinaryBackup() {
  const root='/home/deploy/pixelapps-backups/cloudinary';
  const manifestDir=path.join(root,'manifests');
  if(!fs.existsSync(manifestDir)) return {configured:false,directory_exists:false,latest:null,manifest_count:0,object_count:0,object_bytes:0};
  let manifests=[];
  try{manifests=fs.readdirSync(manifestDir).filter(x=>x.endsWith('.json')).map(name=>{const full=path.join(manifestDir,name);const st=fs.statSync(full);let data={};try{data=JSON.parse(fs.readFileSync(full,'utf8'))}catch(_){}return{name,mtime:st.mtime.toISOString(),period_mode:data.period_mode||null,files:Array.isArray(data.files)?data.files.length:0,errors:Array.isArray(data.errors)?data.errors.length:0,work_orders:Number(data.work_orders||0),services:Number(data.services||0)}}).sort((a,b)=>String(b.mtime).localeCompare(String(a.mtime)))}catch(_){}
  let objects=[],objectBytes=0;const objectDir=path.join(root,'objects');
  try{objects=fs.readdirSync(objectDir).filter(name=>{try{return fs.statSync(path.join(objectDir,name)).isFile()}catch(_){return false}});objectBytes=objects.reduce((sum,name)=>{try{return sum+fs.statSync(path.join(objectDir,name)).size}catch(_){return sum}},0)}catch(_){}
  return {configured:true,directory_exists:true,latest:manifests[0]||null,manifest_count:manifests.length,object_count:objects.length,object_bytes:objectBytes};
}
function pxlSysErrors() {
  const out=pxlSysExec('/usr/bin/tail',['-n','300','/var/log/pixelapps-node.log']);
  if(!out) return [];
  const re=/(error|gagal|bad gateway|request-uri too large|ECONN|\b50[0234]\b|\b414\b)/i;
  return out.split('\n').filter(x=>re.test(x)).slice(-12).map(x=>x.replace(/\s+/g,' ').trim().slice(0,500));
}
function pxlSysDependencies() {
  let compat=''; try{compat=fs.readFileSync('/etc/nginx/conf.d/pixelapps-rest-compat.conf','utf8')}catch(_){}
  return {
    cloudinary:{configured:cloudinaryReady()},
    database:{mode:String(cfg.POSTGREST_URL||'').includes('127.0.0.1:3003')?'local-vps':'external'},
    supabase_storage:{still_referenced:/storage\/v1\//.test(compat)&&/supabase\.co/.test(compat)}
  };
}
app.get('/api/system-tools',requireRole('superadmin'),async(req,res)=>{
  try{
    const memTotal=os.totalmem(),memFree=os.freemem();
    const [cpuPercent,nodeProbe,nginxProbe,restProbe,publicProbe]=await Promise.all([
      pxlSysCpuPercent(),
      pxlSysProbe('http://127.0.0.1:3001/api/environment'),
      pxlSysProbe('http://127.0.0.1/',{headers:{Host:'internal.pixelsolusindo.com'},redirect:'manual'}),
      pxlSysProbe('http://127.0.0.1:3003/rest/v1/tickets?select=id&limit=1'),
      pxlSysProbe('https://internal.pixelsolusindo.com/',{timeout_ms:3500})
    ]);
    const backup=pxlSysBackup(),slowRequests=pxlSysSlowRequests();
    res.setHeader('Cache-Control','no-store, max-age=0');
    res.json({
      revision:'PXL-SYS-0002',generated_at:new Date().toISOString(),
      server:{hostname:os.hostname(),uptime_seconds:Math.round(os.uptime()),cpu_count:os.cpus().length,cpu_percent:cpuPercent,load_average:os.loadavg().map(v=>Math.round(v*100)/100),memory:{total_bytes:memTotal,used_bytes:Math.max(0,memTotal-memFree),free_bytes:memFree,used_percent:memTotal?Math.round((memTotal-memFree)/memTotal*1000)/10:0},disk:pxlSysDisk()},
      services:{pixelapps_node:{running:true,pid:process.pid},nginx:{running:pxlSysProc('nginx: master process')},postgresql17:{running:pxlSysProc('/usr/lib/postgresql/17/bin/postgres')},postgrest:{running:pxlSysProc('/usr/local/bin/postgrest /etc/pixelapps/postgrest.conf')}},
      application:{node:nodeProbe,local_rest:restProbe},
      monitoring:{threshold_ms:PXL_SLOW_REQUEST_THRESHOLD_MS,slow_requests:slowRequests,probes:{node_local:nodeProbe,nginx_local:nginxProbe,postgrest:restProbe,public_cloudflare:publicProbe}},
      storage:{project_bytes:pxlSysPathSize(__dirname),log_bytes:(()=>{try{return fs.statSync('/var/log/pixelapps-node.log').size}catch(_){return 0}})(),backups:backup,cloudinary_backup:pxlSysCloudinaryBackup(),cloudinary_monthly:cloudBackupCenter.monthlyStatus('/home/deploy/pixelapps-backups/cloudinary'),database:{status:restProbe.ok?'connected':'unavailable',size_bytes:null}},
      deployment:pxlSysGit(),dependencies:pxlSysDependencies(),recent_errors:pxlSysErrors()
    });
  }catch(e){console.error('[PXL-URG-0076] system tools error:',e);res.status(500).json({error:'System Tools gagal membaca status server.'});}
});

// PXL-SYS-0001B — monthly Cloudinary backup reminder + low-resource download center
const CLOUDINARY_BACKUP_ROOT='/home/deploy/pixelapps-backups/cloudinary';
app.get('/api/cloudinary-backup/reminder',requireRole('superadmin'),(req,res)=>{
  try{
    res.setHeader('Cache-Control','no-store, max-age=0');
    res.json(cloudBackupCenter.reminder(CLOUDINARY_BACKUP_ROOT));
  }catch(e){res.status(500).json({error:'Gagal membaca reminder backup Cloudinary.'});}
});
app.get('/api/cloudinary-backup/monthly-status',requireRole('superadmin'),(req,res)=>{
  try{
    res.setHeader('Cache-Control','no-store, max-age=0');
    res.json({retention_months:cloudBackupCenter.MONTHLY_RETENTION_MONTHS,reminder_days:cloudBackupCenter.REMINDER_DAYS,rows:cloudBackupCenter.monthlyStatus(CLOUDINARY_BACKUP_ROOT)});
  }catch(e){res.status(500).json({error:'Gagal membaca status monthly backup.'});}
});
app.post('/api/cloudinary-backup/monthly/:period/download-token',requireRole('superadmin'),(req,res)=>{
  try{
    const period=String(req.params.period||'');
    if(!cloudBackupCenter.validPeriod('monthly',period))return res.status(400).json({error:'Period monthly tidak valid.'});
    const file=cloudBackupCenter.archivePath(CLOUDINARY_BACKUP_ROOT,period);
    if(!fs.existsSync(file))return res.status(409).json({error:'Archive monthly belum siap. Tunggu proses H-14 selesai.'});
    const token=jwt.sign({kind:'cloudinary-backup-download',period,by:req.session.user.name||'superadmin'},JWT_SECRET,{expiresIn:'10m'});
    res.json({token,expires_in_seconds:600,period});
  }catch(e){res.status(500).json({error:'Gagal membuat token download backup.'});}
});
app.get('/api/cloudinary-backup/monthly/:period/download',(req,res)=>{
  try{
    const period=String(req.params.period||''),token=String(req.query.token||'');
    if(!cloudBackupCenter.validPeriod('monthly',period)||!token)return res.status(401).json({error:'Download token tidak valid.'});
    let decoded;try{decoded=jwt.verify(token,JWT_SECRET)}catch(_){return res.status(401).json({error:'Download token sudah tidak valid/expired.'})}
    if(decoded?.kind!=='cloudinary-backup-download'||decoded?.period!==period)return res.status(403).json({error:'Download token tidak sesuai.'});
    const file=cloudBackupCenter.archivePath(CLOUDINARY_BACKUP_ROOT,period);
    if(!fs.existsSync(file))return res.status(404).json({error:'Archive monthly tidak ditemukan.'});
    const st=fs.statSync(file);res.setHeader('Cache-Control','private, no-store, max-age=0');
    res.download(file,path.basename(file),err=>{
      if(err){console.error('[PXL-SYS-0001B] monthly download error:',err.message||err);return;}
      try{
        cloudBackupCenter.markDownloaded(CLOUDINARY_BACKUP_ROOT,period,{downloaded_by:decoded.by||'superadmin',bytes:st.size,archive_name:path.basename(file)});
        db.insertLog({category:'system',action:'DOWNLOAD CLOUDINARY MONTHLY BACKUP',user:decoded.by||'superadmin',detail:period+' · '+st.size+' bytes',ip:req.headers['x-forwarded-for']?.split(',')[0]?.trim()||req.socket?.remoteAddress||''}).catch(()=>{});
      }catch(e){console.error('[PXL-SYS-0001B] gagal mencatat receipt download:',e.message||e);}
    });
  }catch(e){res.status(500).json({error:'Gagal download monthly backup.'});}
});

// ══════════════════════════════════════════
//  ACTIVITY LOG (superadmin only)
// ══════════════════════════════════════════

// Helper — log aktivitas (fire and forget)
function logActivity(req, category, action, detail='') {
  const user = req.session?.user?.name || 'anonymous';
  const ip   = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket?.remoteAddress || '';
  db.insertLog({ category, action, user, detail, ip }).catch(()=>{});
}

// GET logs — superadmin only
app.get('/api/activity-logs', requireRole('superadmin'), async (req, res) => {
  try {
    const page=Math.max(1,Number(req.query.page)||1);
    const pageSize=Math.min(100,Math.max(10,Number(req.query.page_size)||50));
    const category=String(req.query.category||'').trim();
    const user=String(req.query.user||'').trim();
    const search=String(req.query.search||'').trim();
    const dateFilter=String(req.query.date||'').trim();
    const now=Date.now();
    let since='';
    if(dateFilter==='today')since=new Date(now-864e5).toISOString();
    else if(dateFilter==='yesterday')since=new Date(now-2*864e5).toISOString();
    else if(dateFilter==='week')since=new Date(now-7*864e5).toISOString();
    else if(dateFilter==='month')since=new Date(now-30*864e5).toISOString();
    const offset=(page-1)*pageSize;
    let rows=await db.getLogs(pageSize+1,offset,{category,user,search,since});
    if(dateFilter==='yesterday'){
      const upper=new Date(now-864e5).getTime();
      rows=rows.filter(x=>new Date(x.timestamp).getTime()<upper);
    }
    const hasMore=rows.length>pageSize;
    if(hasMore)rows=rows.slice(0,pageSize);
    res.json({items:rows,page,page_size:pageSize,has_more:hasMore});
  }
  catch(e) { res.status(500).json({ error: e.message }); }
});

// DELETE semua logs — superadmin only
app.delete('/api/activity-logs', requireRole('superadmin'), async (req, res) => {
  try { await db.clearLogs(); res.json({ ok: true }); }
  catch(e) { res.status(500).json({ error: e.message }); }
});
// ══════════════════════════════════════════

// GET semua visit (superadmin/admin lihat semua, sales lihat milik sendiri)
app.get('/api/sales-visits', requireAuth, async (req, res) => {
  try {
    const role = req.session.user.role;
    const isPrivileged = ['admin','superadmin','manager'].includes(role);
    const filterUserId = isPrivileged ? null : req.session.user.id;
    const visits = await db.getSalesVisits(filterUserId);
    res.json(visits);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// PXL-URG-0062 — normalisasi Sales PIC + week progress untuk import Kunjungan.
function pxlNormalizeVisitSalesName(value){
  return String(value||'').trim().toLowerCase().replace(/\s+/g,' ');
}
function pxlVisitWeekProgress(dateStr){
  if(!dateStr) return null;
  const d=new Date(String(dateStr).slice(0,10)+'T12:00:00');
  if(Number.isNaN(d.getTime())) return null;
  const target=new Date(d.valueOf());
  const dayNr=(d.getDay()+6)%7;
  target.setDate(target.getDate()-dayNr+3);
  const firstThursday=new Date(target.getFullYear(),0,4,12,0,0);
  const diff=(target-firstThursday)/(86400000*7);
  const weekNum=1+Math.floor(diff);
  return 'W-'+String(weekNum).padStart(2,'0');
}

// POST bulk import kunjungan dari Excel — SUPERADMIN ONLY
app.post('/api/sales-visits/import', requireRole('superadmin'), async (req, res) => {
  try {
    const { rows } = req.body;
    if (!Array.isArray(rows) || !rows.length) {
      return res.status(400).json({ error: 'Data import kosong atau format salah.' });
    }
    const results = { success: 0, failed: 0, errors: [] };
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      try {
        if (!r.customer_name || !r.prospect_date) {
          results.failed++;
          results.errors.push(`Baris ${i+2}: customer_name dan prospect_date wajib diisi.`);
          continue;
        }
        const rawSalesPic=String(r.sales_pic||req.session.user.name||'').trim();
        const normalizedSalesPic=pxlNormalizeVisitSalesName(rawSalesPic);
        const matchedSales=activeSales.find(u=>pxlNormalizeVisitSalesName(u.name)===normalizedSalesPic)||null;
        const salesPic=matchedSales?.name||rawSalesPic;
        await db.insertSalesVisit({
          sales_pic:       salesPic,
          sales_user_id:   matchedSales?.id || req.session.user.id,
          customer_name:   String(r.customer_name||'').trim(),
          pic_name:        r.pic_name ? String(r.pic_name).trim() : null,
          customer_phone:  r.customer_phone || null,
          address:         r.address || null,
          kabupaten:       r.kabupaten || null,
          customer_type:   r.customer_type || null,
          sub_segmentasi:  r.sub_segmentasi || null,
          activity:        r.activity || null,
          week_progress:   r.week_progress || pxlVisitWeekProgress(r.prospect_date),
          visit_status:    r.visit_status || 'Visited',
          cust_status:     r.cust_status || 'Canvasing',
          lat:             null,
          lng:             null,
          location_manual: true,
          estimasi_omzet:  r.estimasi_omzet ? Number(r.estimasi_omzet) : null,
          realisasi_omzet: r.realisasi_omzet ? Number(r.realisasi_omzet) : null,
          prospect_date:   r.prospect_date,
          next_follow_up:  r.next_follow_up || null,
          notes:           r.notes || null,
          status:          r.cust_status || 'prospect',
        });
        results.success++;
      } catch (rowErr) {
        results.failed++;
        results.errors.push(`Baris ${i+2}: ${rowErr.message}`);
      }
    }
    logActivity(req, 'kunjungan', 'IMPORT EXCEL', `${results.success} berhasil, ${results.failed} gagal`);
    res.json(results);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// POST buat visit baru
app.post('/api/sales-visits', requireAuth, async (req, res) => {
  try {
    const { customer_name, customer_phone, address,
            pic_name, kabupaten, customer_type, sub_segmentasi, activity, week_progress,
            visit_status, cust_status,
            lat, lng, location_manual,
            estimasi_omzet, realisasi_omzet,
            prospect_date, next_follow_up, notes } = req.body;
    if (!customer_name || !prospect_date) {
      return res.status(400).json({ error: 'customer_name dan prospect_date wajib diisi.' });
    }
    // Operator boleh override sales_pic dari body
    const isOperator = req.session.user.role === 'operator';
    const salesPic = String((isOperator && req.body.sales_pic_override) ? req.body.sales_pic_override : req.session.user.name).trim();
    const visit = await db.insertSalesVisit({
      sales_pic:       salesPic,
      sales_user_id:   req.session.user.id,
      customer_name,
      pic_name:        pic_name       || null,
      customer_phone:  customer_phone || null,
      address:         address        || null,
      kabupaten:       kabupaten      || null,
      customer_type:   customer_type  || null,
      sub_segmentasi:  sub_segmentasi || null,
      activity:        activity       || null,
      week_progress:   week_progress  || null,
      visit_status:    visit_status   || 'Visited',
      cust_status:     cust_status    || 'Canvasing',
      lat:             lat            || null,
      lng:             lng            || null,
      location_manual: location_manual|| false,
      estimasi_omzet:  estimasi_omzet  ? Number(estimasi_omzet)  : null,
      realisasi_omzet: realisasi_omzet ? Number(realisasi_omzet) : null,
      prospect_date,
      next_follow_up:  next_follow_up || null,
      notes:           notes          || null,
      status:          cust_status    || 'prospect',
    });
    logActivity(req, 'ticket', 'KUNJUNGAN SALES', `Customer: ${customer_name} · Status: ${visit_status||'Visited'}`);
    createNotification({
      type: 'kunjungan',
      text: `<b>Kunjungan baru</b> dicatat oleh ${salesPic} — ${customer_name}`,
      target_role: 'superadmin',
      ref_id: visit.id,
      created_by: salesPic,
    });
    res.status(201).json(visit);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// PATCH update visit (status, realisasi, notes, dll)
app.patch('/api/sales-visits/:id', requireAuth, async (req, res) => {
  try {
    const role = req.session.user.role;
    const visits = await db.getSalesVisits(null);
    const visit = visits.find(v => v.id === req.params.id);
    if (!visit) return res.status(404).json({ error: 'Visit tidak ditemukan.' });
    // Sales hanya bisa edit miliknya sendiri
    if (!['admin','superadmin','manager'].includes(role) && visit.sales_user_id !== req.session.user.id) {
      return res.status(403).json({ error: 'Akses ditolak.' });
    }
    // sales_pic dan sales_user_id tidak bisa diubah, KECUALI oleh superadmin
    // (mis. untuk mengoreksi kunjungan yang salah input Sales PIC oleh operator)
    let patch;
    if (role === 'superadmin') {
      patch = { ...req.body };
      // Kalau superadmin kirim sales_pic baru, pastikan sales_user_id ikut disesuaikan
      if (req.body.sales_pic && !req.body.sales_user_id) {
        const users = await db.getUsers();
        const matchedUser = users.find(u => u.name === req.body.sales_pic);
        patch.sales_user_id = matchedUser ? matchedUser.id : null;
      }
    } else {
      const { sales_pic: _, sales_user_id: __, ...rest } = req.body;
      patch = rest;
    }
    const updated = await db.updateSalesVisit(req.params.id, patch);
    res.json(updated);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// DELETE visit (admin/superadmin only)
app.delete('/api/sales-visits/:id', requireRole('admin','superadmin','manager'), async (req, res) => {
  try { await db.deleteSalesVisit(req.params.id); res.json({ ok: true }); }
  catch(e) { res.status(500).json({ error: e.message }); }
});

// GET pipeline dates preview (helper untuk frontend)
app.get('/api/sales-visits/pipeline-dates', requireAuth, (req, res) => {
  const { prospect_date } = req.query;
  if (!prospect_date) return res.status(400).json({ error: 'prospect_date required.' });
  try {
    res.json({ prospect_date, ...db.computePipelineDates(prospect_date) });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ══════════════════════════════════════════
//  JOB STAGES (per teknisi dalam tim)
// ══════════════════════════════════════════
app.post('/api/tickets/:id/stage', requireRole('technician','admin'), async (req, res) => {
  try {
    const { stage, lat, lng, tech_signature, customer_signature } = req.body;
    const VALID = ['berangkat','tiba','selesai'];
    if (!VALID.includes(stage)) return res.status(400).json({ error: 'Stage tidak valid.' });
    if (stage === 'selesai' && !String(tech_signature || '').trim()) {
      return res.status(400).json({ error: 'Tanda tangan teknisi wajib diisi sebelum WO diselesaikan.' });
    }
    if (stage === 'selesai' && !String(customer_signature || '').trim()) {
      return res.status(400).json({ error: 'Tanda tangan customer wajib diisi sebelum WO diselesaikan.' });
    }

    const now      = new Date().toISOString();
    const userName = req.session.user.name;

    // ambil semua tiket lalu cari berdasarkan id + membership
    const allTickets = await db.getTickets(null);
    const ticket = allTickets.find(t => t.id === req.params.id);
    if (!ticket) return res.status(404).json({ error: 'Tiket tidak ditemukan.' });
    if (String(ticket.status||'').toLowerCase()==='cancelled') return res.status(409).json({ error: 'WO Cancelled tidak dapat diproses.' });
    const manualSurvey=String(ticket.source_type||'manual').toLowerCase()==='manual'&&String(ticket.work_order_type||'')==='Survey'&&!ticket.sales_order_id&&!ticket.so_number;
    if(stage==='selesai'&&manualSurvey&&!['ready_for_so','so_created'].includes(String(ticket.survey_status||''))){
      return res.status(409).json({error:'Submit Laporan Hasil Survey terlebih dahulu sebelum menyelesaikan WO Survey.'});
    }

    // cek apakah user adalah anggota tim tiket ini
    const techs = Array.isArray(ticket.technicians) ? ticket.technicians
                : ticket.technician ? [ticket.technician] : [];
    if (req.session.user.role === 'technician' && !techs.includes(userName)) {
      return res.status(403).json({ error: 'Anda bukan anggota tim tiket ini.' });
    }

    // ambil semua stages tiket ini
    const existing = await db.getJobStages(req.params.id);

    // cek duplikat per-tiket (bukan per-teknisi) — shared lock
    if (stage !== 'selesai') {
      if (existing.find(s => s.stage === stage)) {
        // stage sudah diklik oleh siapapun — update status saja jika belum sync
        const stageStatusMap = { berangkat:'travelling', tiba:'ongoing', selesai:'done' };
        const expectedStatus = stageStatusMap[stage];
        if (ticket.status !== expectedStatus) {
          await db.updateTicket(req.params.id, { status: expectedStatus });
        }
        return res.status(200).json({ ok: true, already_done: true, stage, status: expectedStatus });
      }
      // tiba: pastikan berangkat sudah ada (oleh siapapun)
      if (stage === 'tiba' && !existing.find(s => s.stage === 'berangkat')) {
        return res.status(400).json({ error: 'Harus ada anggota tim yang sudah Berangkat.' });
      }
    }

    // Simpan stage (berangkat & tiba saja, per-teknisi)
    let entry = null;
    if (stage !== 'selesai') {
      entry = await db.insertJobStage({
        ticket_id:  req.params.id,
        stage,
        timestamp:  now,
        technician: userName,
        lat:        lat || null,
        lng:        lng || null
      });
    }

    // Auto update status tiket berdasarkan stage
    // travelling: jika ada yang berangkat
    // ongoing: jika ada yang tiba
    // done: jika salah satu klik selesai → semua selesai
    const stageStatusMap = {
      berangkat: 'travelling',
      tiba:      'ongoing',
      selesai:   'done'
    };
    const newStatus = stageStatusMap[stage];
    if (newStatus) {
      const ticketPatch = { status: newStatus };
      if (stage === 'selesai') {
        ticketPatch.tech_signature = tech_signature;
        ticketPatch.customer_signature = customer_signature;
      }
      await db.updateTicket(req.params.id, ticketPatch);
      await db.insertStatusHistory({
        ticket_id:  req.params.id,
        status:     newStatus,
        timestamp:  now,
        technician: userName,
        lat:        lat || null,
        lng:        lng || null
      });
    }

    logActivity(req, 'stage', `STAGE: ${stage.toUpperCase()}`, `Ticket: ${req.params.id}`);
    res.status(201).json(entry || { ok: true, stage, status: newStatus });
  } catch(e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});


// ══════════════════════════════════════════
//  PXL-URG-0086 — PACKAGE RECIPE (STANDALONE UAT)
//  No Sales Order / MR / WO / Inventory quantity integration.
// ══════════════════════════════════════════
function packageNum(value){const n=Number(value);return Number.isFinite(n)?n:0;}
function packageText(value,max=160){return String(value??'').trim().slice(0,max);}
function normalizePackageItems(items){
  if(!Array.isArray(items))return[];
  return items.map((item,index)=>{
    const type=['material','service','cost'].includes(String(item.item_type||'').toLowerCase())?String(item.item_type).toLowerCase():'material';
    const category=['camera','dvr','cable','other'].includes(String(item.item_category||'').toLowerCase())?String(item.item_category).toLowerCase():'other';
    return {
      sort_order:index,
      item_type:type,
      item_category:category,
      item_name:packageText(item.item_name,200),
      brand:packageText(item.brand,100)||null,
      qty:Math.max(0,packageNum(item.qty)),
      unit:packageText(item.unit,40)||'pcs',
      hpp_unit:Math.max(0,packageNum(item.hpp_unit)),
      markup_percent:packageNum(item.markup_percent),
      dvr_channels:category==='dvr'?Math.max(0,Math.trunc(packageNum(item.dvr_channels)))||null:null,
      cable_type:category==='cable'?packageText(item.cable_type,40)||null:null,
      is_optional:item.is_optional===true,
      inventory_item_id:packageText(item.inventory_item_id,80)||null
    };
  }).filter(item=>item.item_name);
}
function packagePricing(recipe,items){
  const ppn=Math.max(0,packageNum(recipe.ppn_percent));
  const hpp=items.reduce((sum,item)=>item.item_type==='cost'?sum:sum+packageNum(item.qty)*packageNum(item.hpp_unit),0);
  const exPpn=items.reduce((sum,item)=>{
    const base=packageNum(item.qty)*packageNum(item.hpp_unit);
    return sum+base*(1+packageNum(item.markup_percent)/100);
  },0);
  const suggested=exPpn*(1+ppn/100);
  const basePrice=packageNum(recipe.package_price)>0?packageNum(recipe.package_price):suggested;
  const discount=Math.min(100,Math.max(0,packageNum(recipe.discount_percent)));
  const finalPrice=basePrice*(1-discount/100);
  const finalExPpn=ppn>=0?finalPrice/(1+ppn/100):finalPrice;
  const profit=finalExPpn-hpp;
  const margin=finalExPpn>0?profit/finalExPpn*100:0;
  return {hpp_total:hpp,sell_ex_ppn:exPpn,ppn_percent:ppn,suggested_price:suggested,base_price:basePrice,discount_percent:discount,final_price:finalPrice,profit,margin_percent:margin};
}
function packageVersionHistory(row){
  const versions=Array.isArray(row?.versions)?row.versions:[];
  const key=item=>{
    const inv=String(item?.inventory_item_id||'').trim();
    if(inv)return 'inv:'+inv;
    return [String(item?.item_type||'material').toLowerCase(),String(item?.item_name||'').trim().toLowerCase(),String(item?.sort_order??'')].join('|');
  };
  const sourceLabel=(version)=>{
    const source=String(version?.snapshot?.audit?.source||'').toLowerCase();
    if(source==='master_pricelist')return 'Master Pricelist';
    if(source==='manual')return 'Manual';
    if(source==='copy')return 'Copy Paket';
    if(source==='excel_import')return 'Excel Import';
    const by=String(version?.created_by||'').toLowerCase();
    if(by.includes('bulk import')||by.includes('excel')||by.includes('pxl-urg-0099'))return 'Excel Import';
    return 'Legacy / Sistem';
  };
  return versions.map((version,index)=>{
    const current=version?.snapshot||{},previous=versions[index+1]?.snapshot||null;
    const prevItems=new Map((Array.isArray(previous?.items)?previous.items:[]).map(item=>[key(item),item]));
    const hppChanges=[];
    for(const item of Array.isArray(current.items)?current.items:[]){
      const old=prevItems.get(key(item));
      if(!old)continue;
      const oldHpp=packageNum(old.hpp_unit),newHpp=packageNum(item.hpp_unit);
      if(oldHpp!==newHpp)hppChanges.push({item_name:item.item_name||old.item_name||'',inventory_item_id:item.inventory_item_id||old.inventory_item_id||null,old_hpp:oldHpp,new_hpp:newHpp});
    }
    const fieldChanges=[];
    if(previous){
      for(const field of ['name','brand','category','status','ppn_percent','package_price','discount_percent']){
        const a=previous?.[field]??null,b=current?.[field]??null;
        if(String(a)!==String(b))fieldChanges.push({field,old_value:a,new_value:b});
      }
    }
    return {revision_no:version.revision_no,created_at:version.created_at,created_by:version.created_by||null,source:sourceLabel(version),action:current?.audit?.action||(!previous?'create':'update'),note:current?.audit?.note||null,hpp_changes:hppChanges,field_changes:fieldChanges};
  });
}

function validatePackageRecipe(recipe,items){
  const warnings=[];
  const cameraItems=items.filter(x=>x.item_category==='camera'&&x.item_type==='material');
  const dvrItems=items.filter(x=>x.item_category==='dvr'&&x.item_type==='material');
  const cableItems=items.filter(x=>x.item_category==='cable'&&x.item_type==='material'&&(/\bRG59\b/i.test(String(x.item_name||''))||/\bRG6\b/i.test(String(x.item_name||''))||['rg59','rg6'].includes(String(x.cable_type||'').trim().toLowerCase())));
  const cameraQty=cameraItems.reduce((s,x)=>s+packageNum(x.qty),0);
  const cableMeters=cableItems.reduce((s,x)=>s+packageNum(x.qty),0);
  const cableMin=cameraQty*10;
  if(cameraQty>0&&cableMeters<cableMin){
    warnings.push({rule_id:'RULE-PKG-001',level:'warning',message:`Kabel RG59/RG6 kurang dari standar: tersedia ${cableMeters} m, minimum ${cableMin} m untuk ${cameraQty} kamera.`,actual:cableMeters,expected:cableMin});
  }
  let requiredChannels=0;
  if(cameraQty>=1&&cameraQty<=4)requiredChannels=4;
  else if(cameraQty>=5&&cameraQty<=8)requiredChannels=8;
  else if(cameraQty>=9&&cameraQty<=16)requiredChannels=16;
  if(requiredChannels){
    const maxChannels=Math.max(0,...dvrItems.map(x=>{
      const explicit=packageNum(x.dvr_channels);if(explicit)return explicit;
      const name=String(x.item_name||'').toUpperCase();
      let m=name.match(/\b(4|8|16|32)\s*(?:CH|CHANNEL)\b/);
      if(m)return Number(m[1]);
      m=name.match(/\bNVR[-\s]?(?:1)?(04|08|16|32)\b/);
      if(m)return Number(m[1]);
      m=name.match(/\bDS-[0-9]{2}(04|08|16|32)[A-Z0-9-]*\b/);
      if(m)return Number(m[1]);
      return 0;
    }));
    if(maxChannels<requiredChannels){
      warnings.push({rule_id:cameraQty<=4?'RULE-PKG-002':cameraQty<=8?'RULE-PKG-003':'RULE-PKG-004',level:'warning',message:`Kapasitas DVR tidak sesuai: ${cameraQty} kamera membutuhkan minimal DVR ${requiredChannels} Channel, tersedia maksimum ${maxChannels||0} Channel.`,actual:maxChannels,expected:requiredChannels});
    }
  }
  const cameraBrands=[...new Set(cameraItems.map(x=>packageText(x.brand,100).toLowerCase()).filter(Boolean))];
  const dvrBrands=[...new Set(dvrItems.map(x=>packageText(x.brand,100).toLowerCase()).filter(Boolean))];
  if(cameraBrands.length&&dvrBrands.length){
    const mismatch=cameraBrands.some(b=>!dvrBrands.includes(b))||dvrBrands.some(b=>!cameraBrands.includes(b));
    if(mismatch)warnings.push({rule_id:'RULE-PKG-005',level:'warning',message:'Brand Camera dan DVR berbeda. Periksa kompatibilitas perangkat sebelum paket digunakan.',actual:{camera:cameraBrands,dvr:dvrBrands},expected:'brand sama'});
  }
  return {camera_qty:cameraQty,cable_rg59_rg6_m:cableMeters,required_cable_m:cableMin,warnings,warning_count:warnings.length};
}
async function nextPackageCode(){
  const year=new Date().getFullYear(),rows=await db.getPackageRecipes();
  const re=new RegExp('^PKG-'+year+'-(\\d{4,})$');
  let max=0;(rows||[]).forEach(row=>{const m=String(row.package_code||'').match(re);if(m)max=Math.max(max,Number(m[1])||0);});
  return 'PKG-'+year+'-'+String(max+1).padStart(4,'0');
}
function packagePayload(body,user,existing){
  const items=normalizePackageItems(body?.items);
  if(!packageText(body?.name,200))throw new Error('Nama paket wajib diisi.');
  if(!items.length)throw new Error('Recipe minimal memiliki satu item.');
  const recipe={
    name:packageText(body.name,200),
    brand:packageText(body.brand,100)||null,
    category:packageText(body.category,100)||'CCTV',
    status:['draft','active','inactive'].includes(String(body.status||'').toLowerCase())?String(body.status).toLowerCase():'draft',
    ppn_percent:Math.max(0,packageNum(body.ppn_percent||11)),
    package_price:packageNum(body.package_price)>0?packageNum(body.package_price):null,
    discount_percent:Math.min(100,Math.max(0,packageNum(body.discount_percent))),
    notes:packageText(body.notes,3000)||null,
    updated_by:user?.name||null
  };
  if(!existing)recipe.created_by=user?.name||null;
  return {recipe,items,pricing:packagePricing(recipe,items),validation:validatePackageRecipe(recipe,items)};
}
async function loadPackageInventoryCatalog(){
  const inventory=await db.getInventoryItems();
  const baseUrl=String(cfg.POSTGREST_URL||'').replace(/\/$/,'');
  const key=cfg.POSTGREST_KEY||'';
  let prices=[],maps=[];
  try{
    const headers={'Content-Type':'application/json',...(key?{'apikey':key,'Authorization':'Bearer '+key}:{})};
    const [priceRes,mapRes]=await Promise.all([
      fetch(baseUrl+'/rest/v1/master_pricelist_items?is_active=eq.true&select=source_key,brand,item_name,price',{headers}),
      fetch(baseUrl+'/rest/v1/master_pricelist_inventory_map?select=inventory_item_id,source_key',{headers})
    ]);
    if(priceRes.ok)prices=await priceRes.json();
    if(mapRes.ok)maps=await mapRes.json();
  }catch(_){}
  const priceByKey=new Map((Array.isArray(prices)?prices:[]).map(x=>[String(x.source_key),x]));
  const mapByInv=new Map((Array.isArray(maps)?maps:[]).map(x=>[String(x.inventory_item_id),x]));
  return (Array.isArray(inventory)?inventory:[]).map(inv=>{
    const map=mapByInv.get(String(inv.id));
    const price=map?.source_key?priceByKey.get(String(map.source_key)):null;
    const name=String(inv.name||'');
    const upper=name.toUpperCase();
    let inferred='other';
    if(/\b(DVR|XVR|NVR)\b/.test(upper))inferred='dvr';
    else if(/\b(RG59|RG6|CABLE|KABEL)\b/.test(upper))inferred='cable';
    else if(/\b(CAMERA|KAMERA|CCTV|IPC|HAC)\b/.test(upper))inferred='camera';
    return {inventory_item_id:inv.id,sku:inv.sku||null,name,category:inv.category||null,recipe_category:inferred,unit:inv.unit||'pcs',stock:Number(inv.stock||0),brand:price?.brand||null,hpp:price?Number(price.price||0):null,hpp_mapped:!!price};
  });
}
function packagePriceDiffs(packages,catalog){
  const byId=new Map(catalog.map(x=>[String(x.inventory_item_id),x]));
  const byName=new Map(catalog.map(x=>[String(x.name||'').trim().toLowerCase(),x]));
  const diffs=[];
  (packages||[]).forEach(pkg=>(pkg.items||[]).forEach(item=>{
    if(item.item_type!=='material')return;
    const cat=(item.inventory_item_id&&byId.get(String(item.inventory_item_id)))||byName.get(String(item.item_name||'').trim().toLowerCase());
    if(!cat||cat.hpp==null)return;
    const oldPrice=Number(item.hpp_unit||0),newPrice=Number(cat.hpp||0);
    if(oldPrice!==newPrice)diffs.push({package_id:pkg.id,package_code:pkg.package_code,package_name:pkg.name,item_id:item.id,item_name:item.item_name,inventory_item_id:cat.inventory_item_id,old_hpp:oldPrice,new_hpp:newPrice});
  }));
  return diffs;
}
app.get('/api/inventory/price-status',requireAuth,async(req,res)=>{
  try{
    const rows=await loadPackageInventoryCatalog();
    res.json({items:(rows||[]).map(x=>({inventory_item_id:x.inventory_item_id,has_price:x.hpp_mapped===true}))});
  }catch(e){res.status(500).json({error:e.message});}
});

function packageRecipesCanAccess(req){
  const user=req.session?.user||{};
  const role=String(user.role||'').toLowerCase().replace(/[ _-]/g,'');
  if(role==='superadmin')return true;
  const perms=new Set([...(Array.isArray(user.custom_menus)?user.custom_menus:[]),...(Array.isArray(user.extra_roles)?user.extra_roles:[])].map(String));
  return perms.has('package_recipes')||perms.has('package_recipes_read')||perms.has('package_recipes_write')||perms.has('package_recipes_view')||perms.has('package_recipes_manage');
}
function requirePackageRecipes(req,res,next){
  if(!req.session?.user)return res.status(401).json({error:'Unauthorized'});
  if(!packageRecipesCanAccess(req))return res.status(403).json({error:'Tidak memiliki akses Master Paket.'});
  next();
}

app.get('/api/package-recipes/inventory-catalog',requirePackageRecipes,async(req,res)=>{
  try{res.json({items:await loadPackageInventoryCatalog()});}catch(e){res.status(500).json({error:e.message});}
});
app.get('/api/package-recipes/hpp-refresh-preview',requirePackageRecipes,async(req,res)=>{
  try{
    const [packages,catalog]=await Promise.all([db.getPackageRecipes(),loadPackageInventoryCatalog()]);
    const changes=packagePriceDiffs(packages,catalog);
    res.json({changes,package_count:new Set(changes.map(x=>x.package_id)).size,item_count:changes.length});
  }catch(e){res.status(500).json({error:e.message});}
});
app.post('/api/package-recipes/hpp-refresh-apply',requirePackageRecipes,async(req,res)=>{
  try{
    const [packages,catalog]=await Promise.all([db.getPackageRecipes(),loadPackageInventoryCatalog()]);
    const changes=packagePriceDiffs(packages,catalog);
    const grouped=new Map();
    changes.forEach(c=>{if(!grouped.has(c.package_id))grouped.set(c.package_id,[]);grouped.get(c.package_id).push(c);});
    let updatedPackages=0,updatedItems=0;
    for(const pkg of packages||[]){
      const list=grouped.get(pkg.id);if(!list?.length)continue;
      const byItem=new Map(list.map(x=>[String(x.item_id),x]));
      const items=(pkg.items||[]).map(item=>{
        const ch=byItem.get(String(item.id));if(!ch)return item;
        updatedItems++;
        return {...item,hpp_unit:ch.new_hpp,inventory_item_id:ch.inventory_item_id||item.inventory_item_id||null};
      });
      await db.updatePackageRecipe(pkg.id,{name:pkg.name,brand:pkg.brand,category:pkg.category,status:pkg.status,ppn_percent:pkg.ppn_percent,package_price:pkg.package_price,discount_percent:pkg.discount_percent,notes:pkg.notes,updated_by:req.session.user.name},items,{source:'master_pricelist',action:'hpp_sync',note:list.length+' HPP item diperbarui'});
      updatedPackages++;
    }
    logActivity(req,'package_recipe','SINKRON HPP PAKET',updatedItems+' item · '+updatedPackages+' paket');
    res.json({ok:true,updated_packages:updatedPackages,updated_items:updatedItems});
  }catch(e){res.status(500).json({error:e.message});}
});

app.get('/api/package-recipes',requirePackageRecipes,async(req,res)=>{
  try{
    const rows=await db.getPackageRecipes();
    res.json((rows||[]).map(row=>({...row,pricing:packagePricing(row,row.items||[]),validation:validatePackageRecipe(row,row.items||[])})));
  }catch(e){res.status(500).json({error:e.message});}
});
app.get('/api/package-recipes/:id/history',requirePackageRecipes,async(req,res)=>{
  try{const row=await db.getPackageRecipe(req.params.id);if(!row)return res.status(404).json({error:'Paket tidak ditemukan.'});res.json({package_id:row.id,package_code:row.package_code,name:row.name,history:packageVersionHistory(row)});}
  catch(e){res.status(500).json({error:e.message});}
});
app.get('/api/package-recipes/:id',requirePackageRecipes,async(req,res)=>{
  try{const row=await db.getPackageRecipe(req.params.id);if(!row)return res.status(404).json({error:'Paket tidak ditemukan.'});res.json({...row,pricing:packagePricing(row,row.items||[]),validation:validatePackageRecipe(row,row.items||[])});}
  catch(e){res.status(500).json({error:e.message});}
});
app.post('/api/package-recipes/validate',requirePackageRecipes,async(req,res)=>{
  try{const items=normalizePackageItems(req.body?.items);const recipe={ppn_percent:req.body?.ppn_percent,package_price:req.body?.package_price,discount_percent:req.body?.discount_percent};res.json({pricing:packagePricing(recipe,items),validation:validatePackageRecipe(recipe,items)});}
  catch(e){res.status(400).json({error:e.message});}
});
app.post('/api/package-recipes',requirePackageRecipes,async(req,res)=>{
  try{
    const parsed=packagePayload(req.body,req.session.user,null);
    const row=await db.insertPackageRecipe({...parsed.recipe,package_code:await nextPackageCode()},parsed.items,{source:'manual',action:'create'});
    logActivity(req,'package_recipe','BUAT PAKET',`${row.package_code} · ${row.name}`);
    res.status(201).json({...row,pricing:packagePricing(row,row.items||[]),validation:validatePackageRecipe(row,row.items||[])});
  }catch(e){res.status(400).json({error:e.message});}
});
app.patch('/api/package-recipes/:id',requirePackageRecipes,async(req,res)=>{
  try{
    const existing=await db.getPackageRecipe(req.params.id);if(!existing)return res.status(404).json({error:'Paket tidak ditemukan.'});
    const parsed=packagePayload(req.body,req.session.user,existing);
    const row=await db.updatePackageRecipe(req.params.id,parsed.recipe,parsed.items,{source:'manual',action:'update'});
    logActivity(req,'package_recipe','UPDATE PAKET',`${row.package_code} · ${row.name}`);
    res.json({...row,pricing:packagePricing(row,row.items||[]),validation:validatePackageRecipe(row,row.items||[])});
  }catch(e){res.status(400).json({error:e.message});}
});
app.post('/api/package-recipes/:id/copy',requirePackageRecipes,async(req,res)=>{
  try{
    const source=await db.getPackageRecipe(req.params.id);if(!source)return res.status(404).json({error:'Paket sumber tidak ditemukan.'});
    const name=packageText(req.body?.name,200)||source.name+' - Copy';
    const data={name,brand:source.brand,category:source.category,status:'draft',ppn_percent:source.ppn_percent,package_price:source.package_price,discount_percent:source.discount_percent,notes:source.notes,created_by:req.session.user.name,updated_by:req.session.user.name,package_code:await nextPackageCode()};
    const items=(source.items||[]).map(({id,package_id,created_at,sort_order,...item})=>item);
    const row=await db.insertPackageRecipe(data,items,{source:'copy',action:'copy',note:'Copy dari '+source.package_code});
    logActivity(req,'package_recipe','COPY PAKET',`${source.package_code} → ${row.package_code}`);
    res.status(201).json({...row,pricing:packagePricing(row,row.items||[]),validation:validatePackageRecipe(row,row.items||[])});
  }catch(e){res.status(400).json({error:e.message});}
});
app.delete('/api/package-recipes/:id',requirePackageRecipes,async(req,res)=>{
  try{const row=await db.getPackageRecipe(req.params.id);if(!row)return res.status(404).json({error:'Paket tidak ditemukan.'});await db.deletePackageRecipe(req.params.id);logActivity(req,'package_recipe','HAPUS PAKET',`${row.package_code} · ${row.name}`);res.json({ok:true});}
  catch(e){res.status(500).json({error:e.message});}
});

// ══════════════════════════════════════════
//  SERVICE CENTER — PXL-URG-0077
// ══════════════════════════════════════════
const SERVICE_CUSTOMER_CARE='+62 811-3961-8857';
const SERVICE_TECH_PHONE='+62 812-2682-4787';
const SERVICE_STATUSES=['received','diagnosis','waiting_approval','waiting_part','in_progress','testing','completed','ready_pickup','picked_up','cancelled'];

function servicePerm(req,permission){
  const u=req.session?.user||{},role=String(u.role||'').toLowerCase();
  if(role==='superadmin') return true;
  const granted=[...(Array.isArray(u.custom_menus)?u.custom_menus:[]),...(Array.isArray(u.pr_roles)?u.pr_roles:[]),...(Array.isArray(u.extra_roles)?u.extra_roles:[])];
  if(granted.includes(permission)) return true;
  const defaults={
    manager:['service_view_all','service_create','service_assign','service_update','service_photo','service_cost','service_close','service_report'],
    admin:['service_view_all','service_create','service_assign','service_update','service_photo','service_cost','service_close','service_report'],
    operator:['service_view_all','service_create','service_assign','service_update','service_photo'],
    technician:[]
  };
  return (defaults[role]||[]).includes(permission);
}
function serviceCanOpen(req,row){
  if(!row)return false;
  if(servicePerm(req,'service_view_all'))return true;
  if(String(req.session?.user?.role||'').toLowerCase()==='technician') return true;
  return false;
}
function serviceReminderLevel(row){
  if(!row?.estimated_done_date||['picked_up','cancelled'].includes(row.status))return null;
  const due=new Date(String(row.estimated_done_date).slice(0,10)+'T00:00:00'),today=new Date();today.setHours(0,0,0,0);
  if(Number.isNaN(due.getTime()))return null;
  const days=Math.floor((today-due)/86400000);
  if(days>5)return{key:'priority',label:'Overdue Prioritas',days};
  if(days>=2)return{key:'overdue',label:'Overdue',days};
  if(days===0)return{key:'today',label:'Due Today',days};
  if(days===-1)return{key:'h1',label:'H-1',days};
  return null;
}
async function nextServiceNumber(){
  const year=new Date().getFullYear(),rows=await db.getServiceOrders();
  const re=new RegExp('^SRV-'+year+'-(\\d{4,})$');
  let max=0;
  for(const row of rows){const m=String(row.service_number||'').match(re);if(m)max=Math.max(max,Number(m[1])||0);}
  return `SRV-${year}-${String(max+1).padStart(4,'0')}`;
}
app.get('/api/service-center/technicians',requireAuth,async(req,res)=>{
  try{if(!servicePerm(req,'service_create')&&!servicePerm(req,'service_assign'))return res.status(403).json({error:'Akses ditolak.'});const users=await db.getUsers();res.json((users||[]).filter(u=>String(u.role||'').toLowerCase()==='technician'&&u.is_active!==false).map(u=>({id:u.id,name:u.name})));}
  catch(e){res.status(500).json({error:e.message});}
});
app.get('/api/service-orders',requireAuth,async(req,res)=>{
  try{let rows=await db.getServiceOrders();if(!servicePerm(req,'service_view_all'))rows=rows.filter(row=>serviceCanOpen(req,row));res.json(rows.map(row=>{const{intake_customer_signature:_,intake_pixel_signature:__,handover_customer_signature:___,handover_pixel_signature:____,...safe}=row;return{...safe,intake_signed:!!(row.intake_customer_signature&&row.intake_pixel_signature),handover_signed:!!(row.handover_customer_signature&&row.handover_pixel_signature),reminder:serviceReminderLevel(row)}}));}
  catch(e){res.status(500).json({error:e.message});}
});
app.get('/api/service-orders/:id',requireAuth,async(req,res)=>{
  try{const row=await db.getServiceOrder(req.params.id);if(!serviceCanOpen(req,row))return res.status(row?403:404).json({error:row?'Akses ditolak.':'Service tidak ditemukan.'});const[history,photos]=await Promise.all([db.getServiceHistory(row.id,false),db.getServicePhotos(row.id,false)]);res.json({...row,history,photos,reminder:serviceReminderLevel(row),contacts:{customer_care:SERVICE_CUSTOMER_CARE,technician:SERVICE_TECH_PHONE}});}
  catch(e){res.status(500).json({error:e.message});}
});
app.post('/api/service-orders',requireAuth,blockStagingDemoOnProduction,async(req,res)=>{
  try{
    if(!servicePerm(req,'service_create'))return res.status(403).json({error:'Tidak memiliki akses membuat penerimaan service.'});
    const b=req.body||{};
    const now=new Date().toISOString();
    const row=await db.insertServiceOrder({service_number:await nextServiceNumber(),tracking_token:crypto.randomBytes(16).toString('hex'),customer_name:String(b.customer_name||'').trim()||null,customer_phone:String(b.customer_phone||'').trim()||null,customer_address:String(b.customer_address||'').trim()||null,device_type:String(b.device_type||'').trim()||null,brand:String(b.brand||'').trim()||null,model:String(b.model||'').trim()||null,serial_number:String(b.serial_number||'').trim()||null,complaint:String(b.complaint||'').trim()||null,initial_condition:String(b.initial_condition||'').trim()||null,accessories:Array.isArray(b.accessories)?b.accessories.map(x=>String(x).trim()).filter(Boolean):[],technician_user_id:b.technician_user_id||null,technician_name:String(b.technician_name||'').trim()||null,status:'received',estimated_done_date:b.estimated_done_date||null,received_at:now,created_by:req.session.user.name,updated_by:req.session.user.name});
    await db.insertServiceHistory({service_id:row.id,status:'received',note:'Barang diterima di Pixel Solusindo.',customer_visible:true,created_by:req.session.user.name});
    logActivity(req,'service','PENERIMAAN SERVICE',`${row.service_number} · ${row.customer_name} · ${row.device_type}`);
    res.status(201).json({...row,tracking_url:`/service/track/${row.tracking_token}`,contacts:{customer_care:SERVICE_CUSTOMER_CARE,technician:SERVICE_TECH_PHONE}});
  }catch(e){res.status(500).json({error:e.message});}
});
app.patch('/api/service-orders/:id',requireAuth,async(req,res)=>{
  try{
    const current=await db.getServiceOrder(req.params.id);if(!serviceCanOpen(req,current))return res.status(current?403:404).json({error:current?'Akses ditolak.':'Service tidak ditemukan.'});
    if(!servicePerm(req,'service_update'))return res.status(403).json({error:'Tidak memiliki akses update service.'});
    const b=req.body||{},patch={updated_by:req.session.user.name};
    const allowed=servicePerm(req,'service_view_all')?['status','diagnosis','customer_update','estimated_done_date','technician_user_id','technician_name','estimated_cost','final_cost','customer_name','customer_phone','customer_address','device_type','brand','model','serial_number','initial_condition','complaint','accessories']:['status','diagnosis','customer_update'];
    for(const key of allowed)if(Object.prototype.hasOwnProperty.call(b,key))patch[key]=b[key];
    if(patch.status!==undefined){
      if(!SERVICE_STATUSES.includes(patch.status))return res.status(400).json({error:'Status service tidak valid.'});
      if(patch.status==='ready_pickup')patch.ready_at=new Date().toISOString();
      if(patch.status==='picked_up'){patch.picked_up_at=new Date().toISOString();patch.closed_at=new Date().toISOString();patch.is_archived=true;}
      if(patch.status==='cancelled'){patch.closed_at=new Date().toISOString();patch.is_archived=true;}
    }
    const updated=await db.updateServiceOrder(current.id,patch);
    if(patch.status!==undefined||b.timeline_note)await db.insertServiceHistory({service_id:current.id,status:patch.status||current.status,note:String(b.timeline_note||b.customer_update||'').trim()||null,customer_visible:b.customer_visible!==false,created_by:req.session.user.name});
    logActivity(req,'service','UPDATE SERVICE',`${current.service_number} · ${patch.status||'data'}`);
    res.json({...updated,reminder:serviceReminderLevel(updated)});
  }catch(e){res.status(500).json({error:e.message});}
});
app.post('/api/service-orders/:id/signatures',requireAuth,async(req,res)=>{
  try{
    const current=await db.getServiceOrder(req.params.id);
    if(!serviceCanOpen(req,current)) return res.status(current?403:404).json({error:current?'Akses ditolak.':'Service tidak ditemukan.'});
    const stage=String(req.body.stage||'').toLowerCase();
    if(!['intake','handover'].includes(stage)) return res.status(400).json({error:'Tahap tanda tangan tidak valid.'});
    if(stage==='intake'&&!servicePerm(req,'service_create')) return res.status(403).json({error:'Tidak memiliki akses penerimaan service.'});
    if(stage==='handover'&&!servicePerm(req,'service_update')) return res.status(403).json({error:'Tidak memiliki akses pengembalian service.'});
    const customerName=String(req.body.customer_name||'').trim();
    const customerSignature=String(req.body.customer_signature||'').trim();
    const pixelSignature=String(req.body.pixel_signature||'').trim();
    if(!customerName) return res.status(400).json({error:'Nama pihak customer wajib diisi.'});
    if(!/^data:image\/(?:png|jpeg|jpg);base64,/i.test(customerSignature)) return res.status(400).json({error:'Tanda tangan customer tidak valid.'});
    if(!/^data:image\/(?:png|jpeg|jpg);base64,/i.test(pixelSignature)) return res.status(400).json({error:'Tanda tangan petugas Pixel tidak valid.'});
    const now=new Date().toISOString();
    const prefix=stage==='intake'?'intake':'handover';
    const patch={
      [prefix+'_customer_name']:customerName,
      [prefix+'_customer_signature']:customerSignature,
      [prefix+'_pixel_user_id']:req.session.user.id||null,
      [prefix+'_pixel_name']:req.session.user.name||null,
      [prefix+'_pixel_signature']:pixelSignature,
      [prefix+'_signed_at']:now,
      updated_by:req.session.user.name
    };
    if(stage==='handover'){
      patch.status='picked_up';
      patch.picked_up_at=now;
      patch.closed_at=now;
      patch.is_archived=true;
    }
    const updated=await db.updateServiceOrder(current.id,patch);
    await db.insertServiceHistory({
      service_id:current.id,
      status:stage==='handover'?'picked_up':current.status,
      note:stage==='handover'?'Barang diserahkan kembali dan ditandatangani customer serta petugas Pixel.':'Penerimaan barang ditandatangani customer serta petugas Pixel.',
      customer_visible:true,
      created_by:req.session.user.name
    });
    logActivity(req,'service',stage==='handover'?'TTD PENGEMBALIAN SERVICE':'TTD PENERIMAAN SERVICE',current.service_number);
    res.json(updated);
  }catch(e){res.status(500).json({error:e.message});}
});

app.get('/api/service-orders/:id/receipt.pdf',requireAuth,async(req,res)=>{
  try{
    const row=await db.getServiceOrder(req.params.id);
    if(!serviceCanOpen(req,row)) return res.status(row?403:404).json({error:row?'Akses ditolak.':'Service tidak ditemukan.'});
    const type=req.query.type==='handover'?'handover':'intake';
    return reportSvc.serviceReceiptPdf(res,row,type);
  }catch(e){if(!res.headersSent)res.status(500).json({error:e.message});}
});

app.get('/api/service-track/:token/receipt.pdf',async(req,res)=>{
  try{
    const row=await db.getServiceOrderByToken(req.params.token);
    if(!row) return res.status(404).json({error:'Tracking service tidak ditemukan.'});
    const type=req.query.type==='handover'?'handover':'intake';
    res.setHeader('Cache-Control','private, no-store, max-age=0');
    return reportSvc.serviceReceiptPdf(res,row,type);
  }catch(e){if(!res.headersSent)res.status(500).json({error:'E-Tanda Terima sedang tidak tersedia.'});}
});

app.get('/api/service-center/reminders',requireAuth,async(req,res)=>{
  try{let rows=await db.getServiceOrders();if(!servicePerm(req,'service_view_all'))rows=rows.filter(row=>serviceCanOpen(req,row));const items=rows.map(row=>({row,reminder:serviceReminderLevel(row)})).filter(x=>x.reminder),counts={h1:0,today:0,overdue:0,priority:0};items.forEach(x=>counts[x.reminder.key]++);res.json({counts,total:items.length,items:items.slice(0,8).map(x=>({id:x.row.id,service_number:x.row.service_number,customer_name:x.row.customer_name,device:[x.row.device_type,x.row.brand,x.row.model].filter(Boolean).join(' '),...x.reminder}))});}
  catch(e){res.status(500).json({error:e.message});}
});
app.get('/api/service-orders/:id/photos',requireAuth,async(req,res)=>{
  try{const row=await db.getServiceOrder(req.params.id);if(!serviceCanOpen(req,row))return res.status(row?403:404).json({error:'Akses ditolak.'});res.json(await db.getServicePhotos(row.id,false));}
  catch(e){res.status(500).json({error:e.message});}
});
app.post('/api/service-orders/:id/photos/signature',requireAuth,async(req,res)=>{
  try{
    if(!servicePerm(req,'service_photo'))return res.status(403).json({error:'Tidak memiliki akses upload foto.'});
    if(!cloudinaryReady())return res.status(503).json({error:'Cloudinary belum dikonfigurasi.'});
    const row=await db.getServiceOrder(req.params.id);if(!serviceCanOpen(req,row))return res.status(row?403:404).json({error:'Akses ditolak.'});
    const now=Date.now(),date=new Date(now).toISOString().slice(0,10).replace(/-/g,''),num=safeDocPart(row.service_number||row.id),public_id=`helpdesk-pixel/service-center/${num}/${num}-${date}-${now}-${Math.random().toString(36).slice(2,8)}`,timestamp=Math.floor(now/1000),params={public_id,timestamp};
    res.json({cloud_name:CLOUDINARY_CLOUD_NAME,api_key:CLOUDINARY_API_KEY,timestamp,public_id,signature:cloudinarySignature(params),generated_filename:public_id.split('/').pop()});
  }catch(e){res.status(500).json({error:e.message});}
});
app.post('/api/service-orders/:id/photos',requireAuth,async(req,res)=>{
  try{
    if(!servicePerm(req,'service_photo'))return res.status(403).json({error:'Tidak memiliki akses upload foto.'});
    const row=await db.getServiceOrder(req.params.id);if(!serviceCanOpen(req,row))return res.status(row?403:404).json({error:'Akses ditolak.'});
    if(!req.body.secure_url||!req.body.cloudinary_public_id)return res.status(400).json({error:'Data upload Cloudinary tidak lengkap.'});
    const saved=await db.insertServicePhoto({service_id:row.id,photo_type:String(req.body.photo_type||'progress'),image_url:req.body.secure_url,secure_url:req.body.secure_url,cloudinary_public_id:req.body.cloudinary_public_id,original_filename:req.body.original_filename||null,generated_filename:req.body.generated_filename||null,caption:req.body.caption||null,visible_to_customer:req.body.visible_to_customer!==false,uploaded_by:req.session.user.name,uploaded_by_id:req.session.user.id});
    logActivity(req,'service','UPLOAD FOTO SERVICE',`${row.service_number} · ${saved.photo_type}`);res.status(201).json(saved);
  }catch(e){res.status(500).json({error:e.message});}
});
app.get('/api/service-track/:token',async(req,res)=>{
  try{const row=await db.getServiceOrderByToken(req.params.token);if(!row)return res.status(404).json({error:'Tracking service tidak ditemukan.'});const[history,photos]=await Promise.all([db.getServiceHistory(row.id,true),db.getServicePhotos(row.id,true)]);res.setHeader('Cache-Control','no-store, max-age=0');res.json({service_number:row.service_number,customer_name:row.customer_name,customer_address:row.customer_address,device_type:row.device_type,brand:row.brand,model:row.model,serial_number:row.serial_number,complaint:row.complaint,status:row.status,estimated_done_date:row.estimated_done_date,received_at:row.received_at,ready_at:row.ready_at,picked_up_at:row.picked_up_at,technician_name:row.technician_name,customer_update:row.customer_update,history,photos,receipts:{intake:!!(row.intake_customer_signature&&row.intake_pixel_signature),handover:!!(row.handover_customer_signature&&row.handover_pixel_signature)},contacts:{customer_care:SERVICE_CUSTOMER_CARE,technician:SERVICE_TECH_PHONE}});}
  catch(e){res.status(500).json({error:'Tracking service sedang tidak tersedia.'});}
});
app.get('/service/track/:token',(req,res)=>res.sendFile(path.join(__dirname,'public','service-track.html')));

// ══════════════════════════════════════════
//  WORK ORDER PHOTOS — CLOUDINARY
//  PXL-REV-0052
// ══════════════════════════════════════════
app.get('/api/tickets/:id/photos', requireAuth, async (req,res)=>{
  try{ res.json(await db.getWorkOrderPhotos(req.params.id,false)); }
  catch(e){ res.status(500).json({error:e.message}); }
});

app.post('/api/tickets/:id/photos/signature', requireAuth, async (req,res)=>{
  try{
    if(!cloudinaryReady()) return res.status(503).json({error:'Cloudinary belum dikonfigurasi di Vercel Environment Variables.'});
    const ticket=(await db.getTickets(null,true)).find(x=>String(x.id)===String(req.params.id));
    if(!ticket) return res.status(404).json({error:'Work Order tidak ditemukan.'});
    // PXL-REV-0065: setiap file harus memiliki Cloudinary public_id yang unik.
    // Nomor urut berbasis jumlah foto dapat bentrok pada multi-upload atau retry.
    const now=Date.now();
    const date=new Date(now).toISOString().slice(0,10).replace(/-/g,'');
    const wo=safeDocPart(ticket.wo_number||ticket.id);
    const uniqueSuffix=`${now}-${Math.random().toString(36).slice(2,8)}`;
    const public_id=`helpdesk-pixel/work-orders/${wo}/${wo}-${date}-${uniqueSuffix}`;
    const timestamp=Math.floor(now/1000);
    const params={public_id,timestamp};
    res.json({cloud_name:CLOUDINARY_CLOUD_NAME,api_key:CLOUDINARY_API_KEY,timestamp,public_id,signature:cloudinarySignature(params),generated_filename:public_id.split('/').pop()});
  }catch(e){res.status(500).json({error:e.message});}
});

app.post('/api/tickets/:id/photos', requireAuth, async (req,res)=>{
  try{
    const role=String(req.session.user.role||'').toLowerCase();
    if(!['technician','sales','operator','manager','admin','superadmin'].includes(role)) return res.status(403).json({error:'Tidak memiliki akses upload foto pekerjaan.'});
    if(!req.body.secure_url || !req.body.cloudinary_public_id) return res.status(400).json({error:'Data upload Cloudinary tidak lengkap.'});
    const row=await db.insertWorkOrderPhoto({
      ticket_id:req.params.id,image_url:req.body.secure_url,secure_url:req.body.secure_url,
      cloudinary_public_id:req.body.cloudinary_public_id,original_filename:req.body.original_filename,
      generated_filename:req.body.generated_filename,caption:req.body.caption,
      visible_to_customer:req.body.visible_to_customer!==false,uploaded_by:req.session.user.name,uploaded_by_id:req.session.user.id
    });
    logActivity(req,'ticket','UPLOAD FOTO WO',`WO ID: ${req.params.id} · ${row.generated_filename||row.cloudinary_public_id}`);
    res.status(201).json(row);
  }catch(e){res.status(500).json({error:e.message});}
});

app.patch('/api/tickets/:id/photos/:photoId', requireAuth, async(req,res)=>{
  try{
    const patch={};
    if(req.body.caption!==undefined) patch.caption=String(req.body.caption||'').trim()||null;
    if(req.body.visible_to_customer!==undefined) patch.visible_to_customer=req.body.visible_to_customer===true;
    res.json(await db.updateWorkOrderPhoto(req.params.photoId,patch));
  }catch(e){res.status(500).json({error:e.message});}
});

app.delete('/api/tickets/:id/photos/:photoId', requireAuth, async(req,res)=>{
  try{
    const role=String(req.session.user.role||'').toLowerCase();
    if(!['admin','superadmin'].includes(role)) return res.status(403).json({error:'Hanya Admin/Superadmin yang dapat menghapus foto.'});
    const row=await db.updateWorkOrderPhoto(req.params.photoId,{deleted_at:new Date().toISOString(),deleted_by:req.session.user.name});
    logActivity(req,'ticket','HAPUS FOTO WO',`WO ID: ${req.params.id} · Foto: ${req.params.photoId}`);
    res.json({ok:true,row});
  }catch(e){res.status(500).json({error:e.message});}
});

// ══════════════════════════════════════════
//  PUBLIC TRACKING
// ══════════════════════════════════════════
app.get('/api/track/:token', async (req, res) => {
  try {
    const ticket = await db.getTicketByToken(req.params.token);
    if (!ticket) return res.status(404).json({ error: 'Tiket tidak ditemukan.' });
    if (isExpired(ticket)) return res.status(410).json({ error: 'Link tracking sudah kedaluwarsa.' });

    const [legacyInvoices, invoiceV1, status_history, job_stages, photos] = await Promise.all([
      db.getInvoicesByTicket(ticket.id),
      db.getInvoiceV1ByTicket(ticket.id),
      db.getStatusHistory(ticket.id),
      db.getJobStages(ticket.id),
      db.getWorkOrderPhotos(ticket.id, true)
    ]);

    const invoiceMap = new Map();
    [...(legacyInvoices || []), ...(invoiceV1 || [])].forEach((invoice, index) => {
      const key = String(invoice?.id || `legacy-${index}`);
      if (!invoiceMap.has(key)) invoiceMap.set(key, invoice);
    });
    const invoices = [...invoiceMap.values()];

    logActivity(req, 'tracking', 'LIHAT TRACKING', `WO: ${ticket.wo_number} · Customer: ${ticket.customer_name||'-'}`);
    res.json({
      wo_number: ticket.wo_number,
      project_name: ticket.project_name,
      customer_name: ticket.customer_name,
      customer_phone: ticket.customer_phone || null,
      technician: ticket.technician,
      technicians: ticket.technicians || (ticket.technician ? [ticket.technician] : []),
      status: ticket.status,
      worked_at: ticket.worked_at,
      description: ticket.description,
      last_lat: ticket.last_lat,
      last_lng: ticket.last_lng,
      last_gps_at: ticket.last_gps_at,
      created_at: ticket.created_at,
      expires_at: trackExpiry(ticket).toISOString(),
      invoices,
      invoice_count: invoices.length,
      status_history: status_history || [],
      job_stages: job_stages || [],
      tech_signature: ticket.tech_signature || null,
      customer_signature: ticket.customer_signature || null,
      photos: photos || []
    });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});


// ══════════════════════════════════════════
//  CUSTOMER TRACKING BANNER CMS — PXL-TRACK-0002
//  Isolated from Work Order / Service Center business logic.
// ══════════════════════════════════════════
const TRACKING_BANNERS_FILE = path.join(__dirname,'data','tracking_banners.json');
const TRACKING_BANNER_UPLOAD_DIR = path.join(__dirname,'public','uploads','tracking-banners');
fs.mkdirSync(path.dirname(TRACKING_BANNERS_FILE),{recursive:true});
fs.mkdirSync(TRACKING_BANNER_UPLOAD_DIR,{recursive:true});

const TRACKING_BANNER_DEFAULTS = [
  {id:'tb-cctv',title:'Sistem CCTV lebih lengkap untuk keamanan maksimal',subtitle:'Tambahkan titik kamera, UPS, atau maintenance sesuai kebutuhan lokasi Anda.',image_url:'',cta_text:'Konsultasi Sekarang',cta_url:'https://wa.me/6281234567890',placement:'header',audience:'work_order',start_date:'2026-09-01',end_date:'2027-12-31',sort_order:1,active:true},
  {id:'tb-upgrade',title:'Upgrade SSD & RAM agar perangkat lebih cepat',subtitle:'Upgrade performa untuk laptop kerja dan komputer operasional Anda.',image_url:'',cta_text:'Lihat Paket Upgrade',cta_url:'https://wa.me/6281234567890',placement:'header',audience:'service_center',start_date:'2026-09-01',end_date:'2027-12-31',sort_order:2,active:true},
  {id:'tb-maintenance',title:'Maintenance berkala untuk sistem yang tetap optimal',subtitle:'Pengecekan kamera, storage, konektor, dan kualitas rekaman secara rutin.',image_url:'',cta_text:'Jadwalkan Maintenance',cta_url:'https://wa.me/6281234567890',placement:'header',audience:'all',start_date:'2026-09-01',end_date:'2027-12-31',sort_order:3,active:true}
];
function readTrackingBanners(){
  try{
    if(!fs.existsSync(TRACKING_BANNERS_FILE)) fs.writeFileSync(TRACKING_BANNERS_FILE,JSON.stringify(TRACKING_BANNER_DEFAULTS,null,2));
    const data=JSON.parse(fs.readFileSync(TRACKING_BANNERS_FILE,'utf8'));
    return Array.isArray(data)?data:[];
  }catch(_){ return TRACKING_BANNER_DEFAULTS.map(x=>({...x})); }
}
function writeTrackingBanners(rows){
  fs.writeFileSync(TRACKING_BANNERS_FILE,JSON.stringify(rows,null,2));
}
function cleanTrackingBanner(input={},existing={}){
  const val=(k,max=500)=>String(input[k]??existing[k]??'').trim().slice(0,max);
  const bool=input.active===undefined?existing.active!==false:input.active===true||String(input.active)==='true';
  const placement=['header','footer'].includes(val('placement',20))?val('placement',20):'header';
  const audience=['all','work_order','service_center'].includes(val('audience',30))?val('audience',30):'work_order';
  return {
    ...existing,
    title:val('title',160),
    subtitle:val('subtitle',280),
    image_url:val('image_url',600),
    cta_text:val('cta_text',80),
    cta_url:val('cta_url',700),
    placement,
    audience,
    start_date:val('start_date',10),
    end_date:val('end_date',10),
    sort_order:Number.isFinite(Number(input.sort_order))?Number(input.sort_order):(Number(existing.sort_order)||1),
    active:bool
  };
}
const trackingBannerUpload=multer({
  storage:multer.diskStorage({
    destination:(_req,_file,cb)=>cb(null,TRACKING_BANNER_UPLOAD_DIR),
    filename:(_req,file,cb)=>{
      const ext=String(path.extname(file.originalname)||'.jpg').toLowerCase().replace(/[^.a-z0-9]/g,'');
      cb(null,'tracking-banner-'+Date.now()+'-'+crypto.randomBytes(4).toString('hex')+ext);
    }
  }),
  limits:{fileSize:2*1024*1024},
  fileFilter:(_req,file,cb)=>cb(null,/^image\/(jpeg|png|webp)$/i.test(String(file.mimetype||'')))
});

app.get('/api/tracking-banners', (req,res)=>{
  const audience=String(req.query.audience||'work_order').toLowerCase();
  const placement=String(req.query.placement||'header').toLowerCase();
  const today=new Date().toISOString().slice(0,10);
  const rows=readTrackingBanners().filter(x=>{
    if(x.active===false) return false;
    if(String(x.placement||'header')!==placement) return false;
    const a=String(x.audience||'all');
    if(a!=='all'&&a!==audience) return false;
    if(x.start_date&&String(x.start_date)>today) return false;
    if(x.end_date&&String(x.end_date)<today) return false;
    return true;
  }).sort((a,b)=>(Number(a.sort_order)||0)-(Number(b.sort_order)||0));
  res.json(rows);
});
app.get('/api/admin/tracking-banners', requireRole('superadmin'), (_req,res)=>res.json(readTrackingBanners().sort((a,b)=>(Number(a.sort_order)||0)-(Number(b.sort_order)||0))));
app.post('/api/admin/tracking-banners', requireRole('superadmin'), (req,res)=>{
  const rows=readTrackingBanners();
  const row=cleanTrackingBanner(req.body||{});
  if(!row.title) return res.status(400).json({error:'Judul banner wajib diisi.'});
  row.id='tb-'+Date.now().toString(36)+'-'+crypto.randomBytes(3).toString('hex');
  rows.push(row); writeTrackingBanners(rows); res.json(row);
});
app.patch('/api/admin/tracking-banners/:id', requireRole('superadmin'), (req,res)=>{
  const rows=readTrackingBanners(),idx=rows.findIndex(x=>String(x.id)===String(req.params.id));
  if(idx<0) return res.status(404).json({error:'Banner tidak ditemukan.'});
  rows[idx]=cleanTrackingBanner(req.body||{},rows[idx]);
  if(!rows[idx].title) return res.status(400).json({error:'Judul banner wajib diisi.'});
  writeTrackingBanners(rows); res.json(rows[idx]);
});
app.delete('/api/admin/tracking-banners/:id', requireRole('superadmin'), (req,res)=>{
  const rows=readTrackingBanners(),next=rows.filter(x=>String(x.id)!==String(req.params.id));
  if(next.length===rows.length) return res.status(404).json({error:'Banner tidak ditemukan.'});
  writeTrackingBanners(next); res.json({ok:true});
});
app.post('/api/admin/tracking-banners/upload', requireRole('superadmin'), trackingBannerUpload.single('file'), (req,res)=>{
  if(!req.file) return res.status(400).json({error:'File gambar JPG, PNG, atau WEBP maksimal 2 MB wajib dipilih.'});
  res.json({url:'/uploads/tracking-banners/'+req.file.filename});
});

app.get('/track/:token', (req, res) => {
  const trackFile = path.join(__dirname, 'public', 'track.html');
  if (fs.existsSync(trackFile)) {
    res.sendFile(trackFile);
  } else {
    // Fallback: redirect ke root dengan token
    res.redirect('/?track=' + req.params.token);
  }
});


// ══════════════════════════════════════════
// PXL-STG-0002 — FONDASI INTEGRASI WO
// Hanya menambah relasi opsional. Status/KPI WO existing tidak diubah.
// ══════════════════════════════════════════
const WO_FOUNDATION_ROLES = ['sales','manager','admin','superadmin'];
const demoDate = (offsetDays=0) => {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  d.setHours(9,0,0,0);
  return d.toISOString();
};
const normalizeDemoPhone = value => {
  const d=String(value||'').replace(/\D/g,'');
  if(!d) return '';
  if(d.startsWith('62')) return d;
  if(d.startsWith('0')) return '62'+d.slice(1);
  return '62'+d;
};

app.get('/api/integration/wo-foundation', requireRole(...WO_FOUNDATION_ROLES), async (req,res)=>{
  try{
    const [tickets,sos,wos,customers,users]=await Promise.all([
      db.getTickets(null,true), db.getSalesOrders(), db.getCrmWorkOrders(), db.getCrmCustomers(), db.getUsers()
    ]);
    const demo = {
      customers: customers.filter(x=>x.source_marker===STAGING_DEMO_MARKER).length,
      sales_orders: sos.filter(x=>x.source_marker===STAGING_DEMO_MARKER).length,
      tickets: tickets.filter(x=>String(x.integration_key||'').startsWith(STAGING_DEMO_MARKER)).length,
      crm_work_orders: wos.filter(x=>x.source_marker===STAGING_DEMO_MARKER).length,
      technicians: users.filter(x=>String(x.username||'').startsWith('stg.tech.')).length
    };
    const linkedTickets=tickets.filter(x=>x.sales_order_id||x.so_number).length;
    const manualTickets=tickets.filter(x=>!x.sales_order_id&&!x.so_number).length;
    res.setHeader('Cache-Control','no-store, max-age=0');
    res.json({
      revision:'PXL-STG-0002', environment:IS_STAGING?'staging':'production',
      rules:{work_order_center:true,sales_order_optional:true,kpi_status_unchanged:true,demo_seed_enabled:IS_STAGING},
      totals:{tickets:tickets.length,sales_orders:sos.length,crm_work_orders:wos.length,customers:customers.length,technicians:users.filter(x=>x.role==='technician'||(x.extra_roles||[]).includes('technician')).length,linked_tickets:linkedTickets,manual_tickets:manualTickets},
      demo
    });
  }catch(e){res.status(500).json({error:e.message});}
});

app.post('/api/staging/demo/wo-foundation', requireRole('superadmin'), async (req,res)=>{
  if(!IS_STAGING) return res.status(403).json({error:'Seed dummy hanya tersedia pada staging.'});
  try{
    const result={created:{technicians:[],customers:[],sales_orders:[],tickets:[],crm_work_orders:[]},skipped:[]};

    const existingUsers=await db.getUsersWithPassword();
    const techSpecs=[
      ['stg.tech.made','STG Teknisi Made'],['stg.tech.wayan','STG Teknisi Wayan'],
      ['stg.tech.komang','STG Teknisi Komang'],['stg.tech.kadek','STG Teknisi Kadek']
    ];
    for(const [username,name] of techSpecs){
      let u=existingUsers.find(x=>x.username===username);
      if(!u){u=await db.insertUser({username,password:'DemoTech#2026',name,role:'technician',custom_menus:[],extra_roles:[],is_active:true});result.created.technicians.push(u);}
      else result.skipped.push(`user:${username}`);
    }

    let customers=await db.getCrmCustomers();
    const customerSpecs=[
      {name:'STG-DEMO Villa Samudra',type:'B2B',sales_pic:'Admin Staging',phone:'081200000101',address:'Canggu, Bali'},
      {name:'STG-DEMO Restoran Purnama',type:'B2B',sales_pic:'Admin Staging',phone:'081200000102',address:'Denpasar, Bali'},
      {name:'STG-DEMO Toko Teknologi',type:'B2C',sales_pic:'Admin Staging',phone:'081200000103',address:'Badung, Bali'}
    ];
    const demoCustomers=[];
    for(const spec of customerSpecs){
      let c=customers.find(x=>x.source_marker===STAGING_DEMO_MARKER&&x.name===spec.name);
      if(!c){c=await db.insertCrmCustomer({...spec,normalized_phone:normalizeDemoPhone(spec.phone),status:'active',source_marker:STAGING_DEMO_MARKER,created_by:req.session.user.name});result.created.customers.push(c);customers.push(c);}
      else result.skipped.push(`customer:${spec.name}`);
      demoCustomers.push(c);
    }

    let sos=await db.getSalesOrders();
    const soSpecs=[
      {key:'SO-001',customer:demoCustomers[0],status:'approved',items:[{item_name:'CCTV 2MP',qty:4,unit_price:0,item_type:'item'},{item_name:'Instalasi CCTV',qty:1,unit_price:0,item_type:'service'}]},
      {key:'SO-002',customer:demoCustomers[1],status:'approved',items:[{item_name:'Access Point',qty:3,unit_price:0,item_type:'item'}]},
      {key:'SO-003',customer:demoCustomers[2],status:'draft',items:[{item_name:'Switch PoE 8 Port',qty:1,unit_price:0,item_type:'item'}]}
    ];
    const demoSos=[];
    for(const spec of soSpecs){
      let so=sos.find(x=>x.source_marker===STAGING_DEMO_MARKER&&x.integration_key===`${STAGING_DEMO_MARKER}-${spec.key}`);
      if(!so){so=await db.insertSalesOrder({customer_id:spec.customer.id,customer_name:spec.customer.name,customer_phone:spec.customer.phone,items:spec.items,total_amount:0,status:spec.status,source_marker:STAGING_DEMO_MARKER,integration_key:`${STAGING_DEMO_MARKER}-${spec.key}`,notes:'Data sampling fondasi integrasi WO',created_by:req.session.user.name});result.created.sales_orders.push(so);sos.push(so);}
      else result.skipped.push(`sales-order:${spec.key}`);
      demoSos.push(so);
    }

    let tickets=await db.getTickets(null,true);
    let crmWos=await db.getCrmWorkOrders();
    const woSpecs=[
      {no:'STG-DEMO-WO-001',customer:demoCustomers[0],so:demoSos[0],tech:'STG Teknisi Made',days:1},
      {no:'STG-DEMO-WO-002',customer:demoCustomers[1],so:demoSos[1],tech:'STG Teknisi Wayan',days:1},
      {no:'STG-DEMO-WO-003',customer:demoCustomers[2],so:null,tech:'STG Teknisi Komang',days:2},
      {no:'STG-DEMO-WO-004',customer:demoCustomers[0],so:null,tech:'STG Teknisi Kadek',days:2},
      {no:'STG-DEMO-WO-005',customer:demoCustomers[1],so:null,tech:'STG Teknisi Made',days:3},
      {no:'STG-DEMO-WO-006',customer:demoCustomers[2],so:null,tech:'STG Teknisi Wayan',days:4}
    ];
    for(const spec of woSpecs){
      const integrationKey=`${STAGING_DEMO_MARKER}-${spec.no}`;
      let ticket=tickets.find(x=>x.integration_key===integrationKey||x.wo_number===spec.no);
      if(!ticket){
        const now=new Date().toISOString();
        ticket=await db.insertTicket({
          wo_number:spec.no,project_name:`Sampling ${spec.customer.name}`,customer_name:spec.customer.name,
          customer_phone:spec.customer.phone,technicians:[spec.tech],technician:spec.tech,created_by:req.session.user.name,
          status:'assigned',worked_at:demoDate(spec.days),description:'Data sampling PXL-STG-0002. Status KPI existing tetap digunakan.',
          rating:0,tracking_token:crypto.randomBytes(14).toString('hex'),last_lat:null,last_lng:null,last_gps_at:null,
          source_type:spec.so?'sales_order':'manual',sales_order_id:spec.so?.id||null,so_number:spec.so?.so_number||null,
          crm_customer_id:spec.customer.id,integration_key:integrationKey,integration_meta:{revision:'PXL-STG-0002',demo:true}
        });
        await db.insertStatusHistory({ticket_id:ticket.id,status:'assigned',timestamp:now,technician:req.session.user.name,lat:null,lng:null});
        result.created.tickets.push(ticket);tickets.push(ticket);
      }else result.skipped.push(`ticket:${spec.no}`);

      let crmWo=crmWos.find(x=>x.integration_key===integrationKey||x.wo_number===spec.no);
      if(!crmWo){
        crmWo=await db.insertCrmWorkOrder({number_source:'manual',wo_number:spec.no,ticket_id:ticket.id,
          sales_order_id:spec.so?.id||null,so_number:spec.so?.so_number||null,customer_id:spec.customer.id,
          customer_name:spec.customer.name,customer_phone:spec.customer.phone,source_type:spec.so?'sales_order':'manual',
          integration_key:integrationKey,source_marker:STAGING_DEMO_MARKER,status:'draft',created_by:req.session.user.name});
        result.created.crm_work_orders.push(crmWo);crmWos.push(crmWo);
      }else result.skipped.push(`crm-work-order:${spec.no}`);

      if(spec.so && (!spec.so.linked_work_order_id || spec.so.linked_work_order_id!==ticket.id)){
        const updated=await db.updateSalesOrder(spec.so.id,{linked_work_order_id:ticket.id,linked_wo_number:ticket.wo_number,converted_to_wo_at:new Date().toISOString()});
        Object.assign(spec.so,updated);
      }
    }

    logActivity(req,'staging','SEED DEMO WO FOUNDATION',`PXL-STG-0002 · ${result.created.tickets.length} WO dibuat`);
    res.status(201).json({ok:true,revision:'PXL-STG-0002',credentials:{technician_username_prefix:'stg.tech.',password:'DemoTech#2026'},...result});
  }catch(e){
    const message=String(e.message||e);
    const migrationHint=/column|schema cache|PGRST/i.test(message)?' Jalankan SQL PXL-STG-0002 terlebih dahulu pada Supabase staging.':'';
    res.status(500).json({error:message+migrationHint});
  }
});

app.delete('/api/staging/demo/wo-foundation', requireRole('superadmin'), async (req,res)=>{
  if(!IS_STAGING) return res.status(403).json({error:'Cleanup dummy hanya tersedia pada staging.'});
  try{
    const out={tickets:0,crm_work_orders:0,sales_orders:0,customers:0,technicians:0};
    const [tickets,wos,sos,customers,users]=await Promise.all([db.getTickets(null,true),db.getCrmWorkOrders(),db.getSalesOrders(),db.getCrmCustomers(),db.getUsersWithPassword()]);
    for(const row of wos.filter(x=>x.source_marker===STAGING_DEMO_MARKER)){await db.deleteCrmWorkOrder(row.id);out.crm_work_orders++;}
    for(const row of tickets.filter(x=>String(x.integration_key||'').startsWith(STAGING_DEMO_MARKER))){await db.deleteTicket(row.id);out.tickets++;}
    for(const row of sos.filter(x=>x.source_marker===STAGING_DEMO_MARKER)){await db.deleteSalesOrder(row.id);out.sales_orders++;}
    for(const row of customers.filter(x=>x.source_marker===STAGING_DEMO_MARKER)){await db.deleteCrmCustomer(row.id);out.customers++;}
    for(const row of users.filter(x=>String(x.username||'').startsWith('stg.tech.'))){await db.deleteUser(row.id);out.technicians++;}
    logActivity(req,'staging','HAPUS DEMO WO FOUNDATION',`PXL-STG-0002 · ${out.tickets} WO dihapus`);
    res.json({ok:true,deleted:out});
  }catch(e){res.status(500).json({error:e.message});}
});

// ══════════════════════════════════════════
// CRM + SALES ORDER FLOW — PXL-REV-0035 CUMULATIVE
// ══════════════════════════════════════════
const CRM_WRITE_ROLES=['sales','manager','admin','superadmin'];
function hasSalesOrderPermission(req, permission){
  const u=req.session?.user||{};
  const custom=Array.isArray(u.custom_menus)?u.custom_menus:[];
  if(u.custom_menus_override===true) return custom.includes(permission);
  if(String(u.role||'').toLowerCase()==='superadmin') return true;
  return custom.includes(permission);
}
function requireSalesOrderPermission(permission){
  return (req,res,next)=>{
    if(!req.session?.user)return res.status(401).json({error:'Unauthorized'});
    if(!hasSalesOrderPermission(req,permission))return res.status(403).json({error:permission==='sales_order_approve'?'Anda tidak memiliki izin Setujui Sales Order.':'Anda tidak memiliki izin Buat Work Order.'});
    next();
  };
}
// PXL-VNEXT-1A — permission segmentasi customer terpisah dari akses CRM legacy.
function hasCustomerSegmentPermission(req,permission){
  const u=req.session?.user||{};
  if(String(u.role||'').toLowerCase()==='superadmin') return true;
  const custom=Array.isArray(u.custom_menus)?u.custom_menus:[];
  return custom.includes(permission);
}
function normalizeCustomerClassification(body){
  const out={...body};
  if(out.market_segment!==undefined){
    const seg=String(out.market_segment||'Unclassified').trim();
    if(!['B2B','B2C','Unclassified'].includes(seg)) throw new Error('Market Segment tidak valid.');
    let sector=out.sector==null?'':String(out.sector).trim();
    if(seg==='Unclassified') sector='';
    const allowedSectors={B2B:['Pemerintahan','Swasta','Retail','Corporate'],B2C:['End User','Hospitality'],Unclassified:[]};
    if(seg!=='Unclassified'&&!allowedSectors[seg].includes(sector)) throw new Error(`Sector ${seg} tidak valid.`);
    out.market_segment=seg; out.sector=sector||null;
  }
  return out;
}
app.get('/api/crm/report',requireRole(...CRM_READ_ROLES),async(req,res)=>{try{res.json(await db.getCrmReport())}catch(e){res.status(500).json({error:e.message})}});
app.get('/api/crm/customers',requireRole(...CRM_READ_ROLES),async(req,res)=>{try{res.json(await db.getCrmCustomers())}catch(e){res.status(500).json({error:e.message})}});
app.post('/api/crm/customers',requireRole(...CRM_WRITE_ROLES),async(req,res)=>{try{if(!req.body.name)return res.status(400).json({error:'Nama customer wajib diisi'});let body={...req.body};if(body.market_segment!==undefined){if(!hasCustomerSegmentPermission(req,'customer_segment_manage'))return res.status(403).json({error:'Anda tidak memiliki izin Kelola Segmentasi Customer.'});body=normalizeCustomerClassification(body)}else{body.market_segment='Unclassified';body.sector=null}const x=await db.insertCrmCustomer({...body,created_by:req.session.user.name});logActivity(req,'crm','BUAT CUSTOMER',x.name);res.status(201).json(x)}catch(e){res.status(400).json({error:e.message})}});
app.patch('/api/crm/customers/:id',requireRole(...CRM_WRITE_ROLES),async(req,res)=>{try{let body={...req.body};if(body.market_segment!==undefined||body.sector!==undefined){if(!hasCustomerSegmentPermission(req,'customer_segment_manage'))return res.status(403).json({error:'Anda tidak memiliki izin Kelola Segmentasi Customer.'});body=normalizeCustomerClassification(body)}res.json(await db.updateCrmCustomer(req.params.id,body))}catch(e){res.status(400).json({error:e.message})}});
app.post('/api/crm/customers/bulk-classification',requireRole(...CRM_WRITE_ROLES),async(req,res)=>{
  try{
    if(!hasCustomerSegmentPermission(req,'customer_segment_bulk_manage'))return res.status(403).json({error:'Anda tidak memiliki izin Bulk Segmentasi Customer.'});
    const ids=[...new Set((Array.isArray(req.body.ids)?req.body.ids:[]).map(x=>String(x||'').trim()).filter(Boolean))];
    if(!ids.length)return res.status(400).json({error:'Pilih minimal 1 customer.'});
    if(ids.length>500)return res.status(400).json({error:'Maksimal 500 customer dalam satu proses bulk.'});
    const classification=normalizeCustomerClassification({market_segment:req.body.market_segment,sector:req.body.sector});
    const customers=await db.getCrmCustomers();
    const byId=new Map((customers||[]).map(c=>[String(c.id),c]));
    const missing=ids.filter(id=>!byId.has(id));
    if(missing.length)return res.status(400).json({error:`${missing.length} customer tidak ditemukan. Muat ulang CRM lalu coba lagi.`});
    const updated=[];
    for(const id of ids)updated.push(await db.updateCrmCustomer(id,{market_segment:classification.market_segment,sector:classification.sector}));
    logActivity(req,'crm','BULK SEGMENTASI CUSTOMER',`${updated.length} customer → ${classification.market_segment}${classification.sector?' / '+classification.sector:''}`);
    res.json({ok:true,updated_count:updated.length,market_segment:classification.market_segment,sector:classification.sector,customers:updated});
  }catch(e){res.status(400).json({error:e.message})}
});
app.delete('/api/crm/customers/:id',requireRole('superadmin'),async(req,res)=>{try{const deleted=await db.deleteCrmCustomer(req.params.id);logActivity(req,'crm','HAPUS CUSTOMER',deleted?.name||req.params.id);res.json({ok:true,deleted})}catch(e){const status=/foreign key|constraint|reference/i.test(String(e.message))?409:500;res.status(status).json({error:status===409?'Customer masih terhubung dengan data lain dan belum dapat dihapus.':e.message})}});


// PXL-STG-0003B/0003C/STG-0004 — options, approval, MR and inventory issue.
app.get('/api/sales-orders/options',requireRole(...SO_READ_ROLES),async(req,res)=>{
  try{
    const [users,inventory,crmRows]=await Promise.all([db.getUsers(),db.getInventoryItems(),db.getCrmCustomers()]);
    const salesUsers=(users||[]).filter(u=>u.is_active!==false&&String(u.role||'').toLowerCase()!=='superadmin'&&(u.role==='sales'||(u.extra_roles||[]).includes('sales')))
      .map(u=>({id:u.id,name:u.name,email:u.email||null,role:u.role}));
    const items=(inventory||[]).filter(i=>i.is_active!==false).map(i=>({id:i.id,name:i.name,sku:i.sku||null,unit:i.unit||'pcs',stock:Number(i.stock||0),tracking_mode:i.tracking_mode||'quantity'}));
    const crmCustomers=(crmRows||[]).map(c=>({id:c.id,name:c.name,phone:c.phone||null,address:c.address||null,market_segment:c.market_segment||'Unclassified',sector:c.sector||null}));
    res.json({sales_users:salesUsers,inventory_items:items,customers:crmCustomers,current_user:{id:req.session.user.id,name:req.session.user.name,role:req.session.user.role},can_approve:hasSalesOrderPermission(req,'sales_order_approve'),can_issue:hasSalesOrderPermission(req,'sales_order_create_wo')});
  }catch(e){res.status(500).json({error:e.message})}
});

app.post('/api/sales-orders/:id/approve',requireSalesOrderPermission('sales_order_approve'),async(req,res)=>{
  try{
    const so=(await db.getSalesOrders()).find(x=>String(x.id)===String(req.params.id));
    if(!so)return res.status(404).json({error:'SO tidak ditemukan'});
    if(so.status!=='draft')return res.status(400).json({error:'Hanya SO Draft yang dapat disetujui.'});
    const history=[...(so.history||[]),{at:new Date().toISOString(),by:req.session.user.name,action:'approve',from_status:so.status,status:'approved'}];
    const x=await db.updateSalesOrder(so.id,{status:'approved',approved_by:req.session.user.name,approved_at:new Date().toISOString(),history});
    logActivity(req,'so','SETUJUI SALES ORDER',so.so_number);res.json(x);
  }catch(e){res.status(500).json({error:e.message})}
});

app.post('/api/sales-orders/:id/cancel',requireRole('manager','admin','superadmin'),async(req,res)=>{
  try{
    const so=(await db.getSalesOrders()).find(x=>String(x.id)===String(req.params.id));
    if(!so)return res.status(404).json({error:'SO tidak ditemukan'});
    if(so.linked_work_order_id)return res.status(400).json({error:'SO yang sudah memiliki WO tidak dapat dibatalkan langsung.'});
    const target=req.body.status==='void'?'void':'cancelled';
    const history=[...(so.history||[]),{at:new Date().toISOString(),by:req.session.user.name,action:target,from_status:so.status,status:target,note:req.body.note||null}];
    const x=await db.updateSalesOrder(so.id,{status:target,cancelled_by:req.session.user.name,cancelled_at:new Date().toISOString(),history});
    logActivity(req,'so',target==='void'?'VOID SALES ORDER':'BATALKAN SALES ORDER',so.so_number);res.json(x);
  }catch(e){res.status(500).json({error:e.message})}
});

app.post('/api/sales-orders/:id/material-request',requireRole('sales','manager','admin','superadmin'),async(req,res)=>{
  try{
    const so=(await db.getSalesOrders()).find(x=>String(x.id)===String(req.params.id));
    if(!so)return res.status(404).json({error:'SO tidak ditemukan'});
    if(!so.linked_work_order_id)return res.status(400).json({error:'Buat Work Order terlebih dahulu.'});
    const all=await db.getCrmMaterialRequests();
    let mr=all.find(x=>String(x.sales_order_id||'')===String(so.id)&&String(x.work_order_id||'')===String(so.linked_work_order_id)&&!['cancelled','void'].includes(x.status));
    let created=false;
    if(!mr){
      const items=(so.items||[]).filter(i=>(i.item_type||'item')!=='service'&&i.inventory_item_id).map(i=>({inventory_item_id:i.inventory_item_id,name:i.item_name||i.name,qty:Number(i.qty||0),unit:i.unit||'pcs',stock_at_request:i.stock_at_select??null}));
      if(!items.length)return res.status(400).json({error:'SO tidak memiliki item Inventory untuk Material Request.'});
      mr=await db.insertCrmMaterialRequest({sales_order_id:so.id,so_number:so.so_number,work_order_id:so.linked_work_order_id,wo_number:so.linked_wo_number,customer_name:so.customer_name,items,technician:null,created_by:req.session.user.name});created=true;
      logActivity(req,'mr','BUAT MR DARI WO',`${so.linked_wo_number} / ${so.so_number}`);
    }
    res.status(created?201:200).json({created,material_request:mr});
  }catch(e){res.status(500).json({error:e.message})}
});

app.post('/api/crm/material-requests/:id/issue',requireRole('manager','admin','superadmin'),async(req,res)=>{
  try{
    const mr=(await db.getCrmMaterialRequests()).find(x=>String(x.id)===String(req.params.id));
    if(!mr)return res.status(404).json({error:'Material Request tidak ditemukan'});
    if(mr.status==='issued')return res.status(409).json({error:'Material Request sudah pernah dikeluarkan.'});
    const items=(mr.items||[]).map(i=>({inventory_item_id:i.inventory_item_id,qty_out:Number(i.qty||0)}));
    if(items.some(i=>!i.inventory_item_id||i.qty_out<=0))return res.status(400).json({error:'Ada item MR yang belum terhubung ke Inventory atau qty tidak valid.'});
    // MR is a document-only issue; Inventory is reduced solely on Daily Usage FINAL.
    const result={stock_changed:false,material_items:items.length,source:'MR'};
    const updated=await db.updateCrmMaterialRequest(mr.id,{status:'issued',issued_by:req.session.user.name,issued_at:new Date().toISOString(),inventory_issue_result:result});
    logActivity(req,'mr','SERAH TERIMA MATERIAL MR (TANPA STOK)',`${mr.mr_number} / ${mr.wo_number||'-'}`);res.json({ok:true,material_request:updated,result});
  }catch(e){res.status(400).json({error:e.message})}
});

app.get('/api/sales-orders',requireRole(...SO_READ_ROLES),async(req,res)=>{try{res.json(await db.getSalesOrders())}catch(e){res.status(500).json({error:e.message})}});
app.get('/api/sales-orders/package-recipes',requireRole(...SO_READ_ROLES),async(req,res)=>{
  try{
    const rows=await db.getPackageRecipes();
    res.json({items:(rows||[]).filter(x=>!['inactive'].includes(String(x.status||'').toLowerCase())).map(x=>({
      id:x.id,package_code:x.package_code,name:x.name,brand:x.brand,status:x.status,ppn_percent:x.ppn_percent,package_price:x.package_price,discount_percent:x.discount_percent,
      pricing:packagePricing(x,x.items||[]),
      items:(x.items||[]).map(i=>({id:i.id,item_type:i.item_type,item_category:i.item_category,item_name:i.item_name,brand:i.brand,qty:i.qty,unit:i.unit,hpp_unit:i.hpp_unit,markup_percent:i.markup_percent,inventory_item_id:i.inventory_item_id||null}))
    }))});
  }catch(e){res.status(500).json({error:e.message})}
});
// PXL-PROD-0022B — reusable Site templates for Sales Order.
app.get('/api/sales-orders/site-templates',requireRole(...SO_READ_ROLES),async(req,res)=>{
  try{res.json(await db.getSalesOrderSiteTemplates())}catch(e){res.status(500).json({error:e.message})}
});
app.post('/api/sales-orders/site-templates',requireRole(...CRM_WRITE_ROLES),async(req,res)=>{
  try{
    const template_name=String(req.body.template_name||'').trim();
    const items=Array.isArray(req.body.items)?req.body.items:[];
    if(!template_name)return res.status(400).json({error:'Nama template wajib diisi'});
    if(!items.length)return res.status(400).json({error:'Template Site harus memiliki minimal satu Material/Jasa'});
    const invalid=items.some(i=>{const service=['service','jasa'].includes(String(i.item_type||i.type||'item').toLowerCase());return !i.name||Number(i.qty||0)<=0||(!service&&!i.inventory_item_id)});
    if(invalid)return res.status(400).json({error:'Ada item template yang belum lengkap atau Material belum terhubung ke Inventory'});
    const row=await db.insertSalesOrderSiteTemplate({template_name,description:req.body.description||null,items,created_by:req.session.user.name});
    logActivity(req,'so','BUAT TEMPLATE SITE',template_name);
    res.status(201).json(row);
  }catch(e){res.status(400).json({error:e.message})}
});

const CUSTOMER_SOURCE_OPTIONS=['Meta Ads','Organic','Referral','Walk In','Existing Customer','Lainnya'];
function normalizeSalesOrderMarketSnapshot(body){
  const out={...body};
  const seg=String(out.market_segment||'').trim();
  if(!['B2B','B2C'].includes(seg)) throw new Error('Market Segment wajib dipilih: B2B atau B2C.');
  const sector=String(out.sector||'').trim();
  const allowedSectors={B2B:['Pemerintahan','Swasta','Retail','Corporate'],B2C:['End User','Hospitality']};
  if(!allowedSectors[seg].includes(sector)) throw new Error(`Sector ${seg} tidak valid.`);
  const source=String(out.customer_source||'').trim();
  if(source&&!CUSTOMER_SOURCE_OPTIONS.includes(source)) throw new Error('Sumber Customer tidak valid.');
  if(seg==='B2C'&&!source) throw new Error('B2C: Sumber Customer wajib dipilih.');
  out.market_segment=seg; out.sector=sector; out.customer_source=source||null;
  return out;
}

app.post('/api/sales-orders',requireRole(...CRM_WRITE_ROLES),blockStagingDemoOnProduction,async(req,res)=>{
  try{
    req.body=normalizeSalesOrderMarketSnapshot(req.body);
    const surveySourceTicketId=String(req.body.survey_source_ticket_id||'').trim()||null;
    let surveySourceTicket=null;
    if(surveySourceTicketId){
      if(!hasSalesOrderPermission(req,'sales_order_create_wo'))return res.status(403).json({error:'Anda tidak memiliki izin membuat Sales Order dari hasil Survey.'});
      surveySourceTicket=(await db.getTickets(null,true)).find(x=>String(x.id)===surveySourceTicketId)||null;
      if(!surveySourceTicket)return res.status(404).json({error:'Sumber WO Survey tidak ditemukan.'});
      if(String(surveySourceTicket.source_type||'manual').toLowerCase()!=='manual'||String(surveySourceTicket.work_order_type||'')!=='Survey')return res.status(400).json({error:'Sumber Sales Order harus WO Manual bertipe Survey.'});
      if(String(surveySourceTicket.status||'').toLowerCase()!=='done'||String(surveySourceTicket.survey_status||'')!=='ready_for_so')return res.status(409).json({error:'Hasil Survey belum berstatus Siap Dibuat SO.'});
      if(surveySourceTicket.survey_sales_order_id)return res.status(409).json({error:`Hasil Survey sudah terhubung ke ${surveySourceTicket.survey_so_number||'Sales Order'}.`});
      const existingSurveySo=(await db.getSalesOrders()).find(x=>String(x.survey_source_ticket_id||'')===surveySourceTicketId&&!['cancelled','void'].includes(String(x.status||'').toLowerCase()));
      if(existingSurveySo)return res.status(409).json({error:`Hasil Survey sudah memiliki ${existingSurveySo.so_number||'Sales Order'}.`});
      req.body.survey_source_ticket_id=surveySourceTicketId;
      req.body.survey_source_wo_number=surveySourceTicket.wo_number||req.body.survey_source_wo_number||null;
    }
    // PXL-PROD-0022A — validate Material + Jasa per Site without changing existing SO→WO→MR flow.
    if(!req.body.customer_name)return res.status(400).json({error:'Customer wajib diisi'});
    if(!req.body.sales_pic_user_id)return res.status(400).json({error:'Sales PIC wajib dipilih dari akun Sales'});
    if(!req.body.project_name)return res.status(400).json({error:'Nama project wajib diisi'});
    if(!req.body.address)return res.status(400).json({error:'Alamat/lokasi pekerjaan wajib diisi'});
    const items=Array.isArray(req.body.items)?req.body.items:[];
    const invalid=items.some(i=>{
      const service=['service','jasa'].includes(String(i.item_type||i.type||'item').toLowerCase());
      const packageMaterial=String(i.source_type||'').toLowerCase()==='master_package'&&!!i.package_id;
      return !i.name||Number(i.qty||0)<=0||(!service&&!i.inventory_item_id&&!packageMaterial);
    });
    if(!items.length||invalid)return res.status(400).json({error:'Minimal satu Material/Jasa valid wajib diisi. Material manual wajib dipilih dari Inventory; material Master Paket boleh belum termapping.'});
    const total=items.reduce((s,i)=>s+Number(i.qty||0)*Number(i.unit_price||0),0);
    const x=await db.insertSalesOrder({...req.body,status:'draft',items,total_amount:req.body.total_amount??total,created_by:req.session.user.name});
    if(surveySourceTicket){
      await db.updateTicket(surveySourceTicket.id,{survey_status:'so_created',survey_sales_order_id:String(x.id),survey_so_number:x.so_number||null});
      logActivity(req,'ticket','SURVEY MENJADI SALES ORDER',`${surveySourceTicket.wo_number} → ${x.so_number}`);
    }
    logActivity(req,'so','BUAT SALES ORDER',x.so_number);
    res.status(201).json(x);
  }catch(e){res.status(500).json({error:e.message})}
});
app.patch('/api/sales-orders/:id',requireRole(...CRM_WRITE_ROLES),async(req,res)=>{try{const old=(await db.getSalesOrders()).find(x=>x.id===req.params.id);if(!old)return res.status(404).json({error:'SO tidak ditemukan'});if(req.body.delete===true)return res.status(400).json({error:'Sales Order tidak dapat dihapus. Gunakan status void/cancelled.'});let body={...req.body};if(body.market_segment!==undefined||body.sector!==undefined||body.customer_source!==undefined)body=normalizeSalesOrderMarketSnapshot(body);const history=[...(old.history||[]),{at:new Date().toISOString(),by:req.session.user.name,action:'update',status:body.status||old.status}];res.json(await db.updateSalesOrder(req.params.id,{...body,history}))}catch(e){res.status(400).json({error:e.message})}});


// PXL-STG-0003 — konversi Sales Order menjadi WO operasional existing.
// Idempotent: satu Sales Order hanya boleh terhubung ke satu ticket/WO.
app.post('/api/sales-orders/:id/work-order',requireSalesOrderPermission('sales_order_create_wo'),async(req,res)=>{
  try{
    const salesOrders=await db.getSalesOrders();
    const so=salesOrders.find(x=>String(x.id)===String(req.params.id));
    if(!so) return res.status(404).json({error:'Sales Order tidak ditemukan.'});
    if(['cancelled','void'].includes(String(so.status||'').toLowerCase())){
      return res.status(400).json({error:'Sales Order batal/void tidak dapat dibuatkan Work Order.'});
    }
    if(String(so.status||'').toLowerCase()!=='approved'){
      return res.status(400).json({error:'Sales Order harus berstatus Disetujui sebelum dibuatkan Work Order.'});
    }

    const integrationKey=`sales-order:${so.id}`;
    const tickets=await db.getTickets(null,true);
    let ticket=tickets.find(x=>
      String(x.sales_order_id||'')===String(so.id)||
      String(x.integration_key||'')===integrationKey||
      (so.linked_work_order_id&&String(x.id)===String(so.linked_work_order_id))
    );
    let created=false;

    if(!ticket){
      const year=new Date().getFullYear();
      const re=new RegExp(`^WO-${year}-(\\d+)$`);
      const max=tickets.reduce((m,row)=>{const hit=String(row.wo_number||'').match(re);return hit?Math.max(m,Number(hit[1])):m},0);
      const woNumber=`WO-${year}-${String(max+1).padStart(6,'0')}`;
      const itemSummary=(Array.isArray(so.items)?so.items:[]).map(i=>{
        const name=i.item_name||i.name||'Item';
        return `${name} x ${Number(i.qty||0)}`;
      }).join(', ');
      const now=new Date().toISOString();
      const workedAt=req.body.worked_at||new Date().toISOString().slice(0,10);
      const woProjectName=req.body.project_name||so.project_name||`Pekerjaan ${so.so_number}`;
      const woDescription=req.body.description||[`Dibuat otomatis dari ${so.so_number}.`,so.address?`Lokasi pekerjaan: ${so.address}.`:'',so.notes||'',itemSummary?`Item: ${itemSummary}`:''].filter(Boolean).join(' ');
      const woCrmCustomers=await db.getCrmCustomers();
      const workOrderType=classifyWorkOrderType({wo_number:woNumber,project_name:woProjectName,description:woDescription,customer_name:so.customer_name},woCrmCustomers);
      ticket=await db.insertTicket({
        wo_number:woNumber,
        work_order_type:workOrderType,
        project_name:woProjectName,
        customer_name:so.customer_name||null,
        customer_phone:so.customer_phone||null,
        technicians:[],
        technician:'Belum Ditugaskan',
        created_by:req.session.user.name,
        status:'assigned',
        worked_at:workedAt,
        description:woDescription,
        rating:0,
        tracking_token:crypto.randomBytes(14).toString('hex'),
        last_lat:null,last_lng:null,last_gps_at:null,
        source_type:'sales_order',
        sales_order_id:so.id,
        so_number:so.so_number,
        crm_customer_id:so.customer_id||null,
        integration_key:integrationKey,
        integration_meta:{revision:'PXL-STG-0003B-0003C-STG-0004',source:'sales_order',created_from_so_at:now,work_address:so.address||null}
      });
      await db.insertStatusHistory({ticket_id:ticket.id,status:'assigned',timestamp:now,technician:req.session.user.name,lat:null,lng:null});
      created=true;
    }

    // Mirror CRM bersifat ringkasan; ticket tetap menjadi sumber operasional dan KPI.
    const crmWos=await db.getCrmWorkOrders();
    let crmWo=crmWos.find(x=>
      String(x.ticket_id||'')===String(ticket.id)||
      String(x.sales_order_id||'')===String(so.id)||
      String(x.integration_key||'')===integrationKey
    );
    if(!crmWo){
      crmWo=await db.insertCrmWorkOrder({
        number_source:'manual',wo_number:ticket.wo_number,ticket_id:ticket.id,
        sales_order_id:so.id,so_number:so.so_number,customer_id:so.customer_id||null,
        customer_name:so.customer_name||null,customer_phone:so.customer_phone||null,
        source_type:'sales_order',integration_key:integrationKey,
        source_marker:so.source_marker||null,status:'draft',created_by:req.session.user.name
      });
    }

    const history=[...(so.history||[])];
    if(!history.some(h=>h.action==='create_work_order'&&String(h.ticket_id||'')===String(ticket.id))){
      history.push({at:new Date().toISOString(),by:req.session.user.name,action:'create_work_order',ticket_id:ticket.id,wo_number:ticket.wo_number});
    }
    await db.updateSalesOrder(so.id,{linked_work_order_id:ticket.id,linked_wo_number:ticket.wo_number,converted_to_wo_at:so.converted_to_wo_at||new Date().toISOString(),history});
    logActivity(req,'so',created?'BUAT WO DARI SALES ORDER':'BUKA WO SALES ORDER',`${so.so_number} → ${ticket.wo_number}`);
    res.status(created?201:200).json({ok:true,created,ticket,crm_work_order:crmWo});
  }catch(e){
    const duplicate=/duplicate key|unique constraint|23505/i.test(String(e.message));
    res.status(duplicate?409:500).json({error:duplicate?'Sales Order ini sudah memiliki Work Order. Muat ulang daftar Sales Order.':e.message});
  }
});

app.get('/api/crm/work-orders',requireAuth,async(req,res)=>{try{res.json(await db.getCrmWorkOrders())}catch(e){res.status(500).json({error:e.message})}});
app.post('/api/crm/work-orders',requireRole(...CRM_WRITE_ROLES),blockStagingDemoOnProduction,async(req,res)=>{try{const payload={...req.body,sales_order_id:req.body.sales_order_id||null,so_number:req.body.so_number||null,created_by:req.session.user.name};const x=await db.insertCrmWorkOrder(payload);logActivity(req,'wo','BUAT WO',x.wo_number);res.status(201).json(x)}catch(e){res.status(400).json({error:e.message})}});
app.patch('/api/crm/work-orders/:id',requireAuth,async(req,res)=>{try{res.json(await db.updateCrmWorkOrder(req.params.id,req.body))}catch(e){res.status(500).json({error:e.message})}});

app.get('/api/crm/material-requests',requireAuth,async(req,res)=>{try{res.json(await db.getCrmMaterialRequests())}catch(e){res.status(500).json({error:e.message})}});
app.post('/api/crm/material-requests/from-so/:soId',requireRole(...CRM_WRITE_ROLES),async(req,res)=>{try{const so=(await db.getSalesOrders()).find(x=>x.id===req.params.soId);if(!so)return res.status(404).json({error:'SO tidak ditemukan'});const items=(so.items||[]).filter(x=>(x.item_type||'item')!=='service'&&x.inventory_item_id);if(!items.length)return res.status(400).json({error:'SO tidak memiliki material yang terhubung ke Inventory.'});const x=await db.insertCrmMaterialRequest({sales_order_id:so.id,so_number:so.so_number,work_order_id:req.body.work_order_id||null,wo_number:req.body.wo_number||null,customer_name:so.customer_name,items,technician:req.body.technician||null,created_by:req.session.user.name});logActivity(req,'mr','BUAT MR DARI SO',x.mr_number);res.status(201).json(x)}catch(e){res.status(500).json({error:e.message})}});
app.post('/api/crm/material-requests/:id/verify',requireRole('technician','manager','admin','superadmin'),async(req,res)=>{try{if(!req.body.technician_signature)return res.status(400).json({error:'Tanda tangan teknisi wajib diisi'});const x=await db.updateCrmMaterialRequest(req.params.id,{status:'verified_signed',technician:req.session.user.name,technician_note:req.body.technician_note||null,technician_signature:req.body.technician_signature,verified_at:new Date().toISOString(),verified_items:req.body.items||null});logActivity(req,'mr','VERIFIKASI & SIGN TEKNISI',x.mr_number||req.params.id);res.json(x)}catch(e){res.status(500).json({error:e.message})}});

app.get('/api/crm/additional-materials',requireAuth,async(req,res)=>{try{res.json(await db.getAdditionalMaterialRequests())}catch(e){res.status(500).json({error:e.message})}});
app.post('/api/crm/additional-materials',requireRole('technician','manager','admin','superadmin'),async(req,res)=>{try{if(!req.body.work_order_id||!Array.isArray(req.body.items)||!req.body.items.length)return res.status(400).json({error:'WO dan item tambahan wajib diisi'});const x=await db.insertAdditionalMaterialRequest({...req.body,requested_by:req.session.user.name});logActivity(req,'amr','AJUKAN TAMBAHAN MATERIAL',x.amr_number);res.status(201).json(x)}catch(e){res.status(500).json({error:e.message})}});
app.post('/api/crm/additional-materials/:id/internal-approve',requireRole('manager','admin','superadmin'),async(req,res)=>{try{res.json(await db.updateAdditionalMaterialRequest(req.params.id,{status:'waiting_customer_approval',internal_approved_by:req.session.user.name,internal_approved_at:new Date().toISOString()}))}catch(e){res.status(500).json({error:e.message})}});
app.post('/api/crm/additional-materials/:id/customer-approve',requireRole(...CRM_WRITE_ROLES),async(req,res)=>{try{if(!req.body.customer_approval_name)return res.status(400).json({error:'Nama pemberi persetujuan customer wajib diisi'});res.json(await db.updateAdditionalMaterialRequest(req.params.id,{status:'approved',customer_approval_name:req.body.customer_approval_name,customer_approved_at:new Date().toISOString()}))}catch(e){res.status(500).json({error:e.message})}});


function normalizeWaNumber(v){const d=String(v||'').replace(/\D/g,'');if(!d)return'';if(d.startsWith('62'))return d;if(d.startsWith('0'))return '62'+d.slice(1);return '62'+d;}
app.get('/api/crm/whatsapp-templates',requireRole(...CRM_READ_ROLES),async(req,res)=>{try{res.json(await db.getWhatsappTemplates())}catch(e){res.status(500).json({error:e.message})}});
app.post('/api/crm/communications',requireRole(...CRM_READ_ROLES),async(req,res)=>{try{if(!req.body.customer_id||!req.body.channel)return res.status(400).json({error:'Customer dan channel wajib'});const x=await db.insertCommunicationHistory({...req.body,created_by:req.session.user.name,communication_at:new Date().toISOString()});await db.updateCrmCustomer(req.body.customer_id,{last_communication_at:x.communication_at,last_communication_channel:req.body.channel,next_follow_up_at:req.body.next_follow_up_at||null});res.status(201).json(x)}catch(e){res.status(500).json({error:e.message})}});
app.get('/api/crm/communications/all',requireRole(...CRM_READ_ROLES),async(req,res)=>{try{res.json(await db.getCommunicationHistory())}catch(e){res.status(500).json({error:e.message})}});
app.get('/api/crm/communications/:customerId',requireRole(...CRM_READ_ROLES),async(req,res)=>{try{const rows=await db.getCommunicationHistory();res.json(rows.filter(x=>x.customer_id===req.params.customerId))}catch(e){res.status(500).json({error:e.message})}});
app.post('/api/crm/customer-import/staging',requireRole('superadmin'),async(req,res)=>{try{const rows=Array.isArray(req.body)?req.body:[req.body];const out=[];for(const r of rows){out.push(await db.insertCustomerImportStaging({...r,normalized_phone:normalizeWaNumber(r.phone),import_status:'pending'}))}res.status(201).json(out)}catch(e){res.status(500).json({error:e.message})}});
app.post('/api/crm/customer-import/:id/commit',requireRole('superadmin'),async(req,res)=>{try{const rows=await db.getCustomerImportStaging();const r=rows.find(x=>x.id===req.params.id);if(!r)return res.status(404).json({error:'Data staging tidak ditemukan'});const customers=await db.getCrmCustomers();let c=customers.find(x=>(r.legacy_customer_id&&x.legacy_customer_id===r.legacy_customer_id&&x.source_name===r.source_name)||(r.normalized_phone&&x.normalized_phone===r.normalized_phone));if(c)c=await db.updateCrmCustomer(c.id,{name:r.name,type:r.type,sales_pic:r.sales_pic,phone:r.phone,normalized_phone:r.normalized_phone,email:r.email,address:r.address});else c=await db.insertCrmCustomer({name:r.name,type:r.type||'B2B',sales_pic:r.sales_pic,phone:r.phone,normalized_phone:r.normalized_phone,email:r.email,address:r.address,legacy_customer_id:r.legacy_customer_id,source_name:r.source_name||'existing_customer',status:'active',created_by:req.session.user.name});await db.updateCustomerImportStaging(r.id,{import_status:'imported',matched_customer_id:c.id});res.json(c)}catch(e){res.status(500).json({error:e.message})}});

app.get('/api/crm/invoices',requireRole(...INVOICE_READ_ROLES),async(req,res)=>{try{res.json(await db.getCrmInvoices())}catch(e){res.status(500).json({error:e.message})}});
app.post('/api/crm/invoices/from-so/:soId',requireRole('accounting','manager','admin','superadmin'),async(req,res)=>{try{const so=(await db.getSalesOrders()).find(x=>x.id===req.params.soId);if(!so)return res.status(404).json({error:'SO tidak ditemukan'});const amrs=(await db.getAdditionalMaterialRequests()).filter(x=>x.sales_order_id===so.id&&x.status==='approved');const additional=amrs.flatMap(x=>(x.items||[]).map(i=>({...i,amr_number:x.amr_number})));const base=Number(so.total_amount||0),extra=additional.reduce((s,i)=>s+Number(i.qty||0)*Number(i.unit_price||0),0);const grand=base+extra,downPayment=Number(req.body.down_payment||0),redemption=Number(req.body.redemption||0);const x=await db.insertCrmInvoice({sales_order_id:so.id,so_number:so.so_number,customer_id:so.customer_id||null,customer_name:so.customer_name,work_order_ids:req.body.work_order_ids||[],items:so.items||[],additional_items:additional,base_total:base,additional_total:extra,grand_total:grand,invoice_date:req.body.invoice_date||new Date().toISOString().slice(0,10),due_date:req.body.due_date||null,down_payment:downPayment,redemption,balance_due:Math.max(0,grand-downPayment-redemption),payment_method:req.body.payment_method||'CASH & TRANSFER BANK',remark:req.body.remark||null,billing_address:req.body.billing_address||null,created_by:req.session.user.name});for(const a of amrs)await db.updateAdditionalMaterialRequest(a.id,{status:'invoiced',invoice_id:x.id});logActivity(req,'invoice','BUAT INVOICE DARI SO',x.invoice_number);res.status(201).json(x)}catch(e){res.status(500).json({error:e.message})}});

// ══════════════════════════════════════════
//  AUTO-DELETE ATTACHMENT (30 hari)
//  File fisik lokal VPS dihapus, metadata database tetap ada
// ══════════════════════════════════════════
async function cleanExpiredAttachments() {
  try {
    const now = new Date();
    const deletedAt = now.toISOString();
    const groups = await db.getInvoiceAttachmentsForCleanup();
    let deleted = 0;

    for (const inv of groups.invoices || []) {
      if (!isExpiredLocalAttachment(inv, now)) continue;
      const filename = path.basename(inv.file_url);
      const filepath = path.join(UPLOADS_DIR, filename);
      if (fs.existsSync(filepath)) {
        fs.unlinkSync(filepath);
        deleted++;
        console.log(`🗑️  Auto-delete invoice: ${filename}`);
      }
      await db.markInvoiceAttachmentDeleted(inv.id, deletedAt);
    }

    for (const inv of groups.standalone || []) {
      if (!isExpiredLocalAttachment(inv, now)) continue;
      const filename = path.basename(inv.file_url);
      const filepath = path.join(UPLOADS_DIR, filename);
      if (fs.existsSync(filepath)) {
        fs.unlinkSync(filepath);
        deleted++;
        console.log(`🗑️  Auto-delete standalone invoice: ${filename}`);
      }
      await db.clearStandaloneInvoiceAttachment(inv.id);
    }

    if (deleted > 0) console.log(`✅ Auto-delete selesai: ${deleted} file dihapus`);
  } catch(e) {
    console.error('❌ Auto-delete error:', e.message);
  }
}

// ══════════════════════════════════════════
//  NOTIFICATIONS
// ══════════════════════════════════════════
app.get('/api/notifications', requireAuth, async (req, res) => {
  try {
    const notifs = await db.getNotificationsForUser(req.session.user);
    // Tandai is_read per user berdasarkan read_by array
    const withReadState = notifs.map(n => ({
      ...n,
      is_read: Array.isArray(n.read_by) && n.read_by.includes(req.session.user.id)
    }));
    res.json(withReadState);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/notifications/:id/read', requireAuth, async (req, res) => {
  try {
    await db.markNotificationRead(req.params.id, req.session.user.id);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/notifications/read-all', requireAuth, async (req, res) => {
  try {
    await db.markAllNotificationsRead(req.session.user);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Helper dipakai di seluruh route lain untuk membuat notifikasi baru
async function createNotification({ type, text, target_role, target_user_id, ref_id, created_by }) {
  try {
    await db.insertNotification({ type, text, target_role: target_role || null, target_user_id: target_user_id || null, ref_id: ref_id || null, created_by: created_by || null });
  } catch(e) {
    console.error('Gagal membuat notifikasi:', e.message);
  }
}



// ══════════════════════════════════════════
//  INVENTORY — PXL-REV-0050
//  Memulihkan API Inventory yang sempat hilang dari server cumulative CRM/RBAC.
// ══════════════════════════════════════════
function hasInventoryAccess(req, permission) {
  const user = req.session?.user || {};
  const role = String(user.role || '').toLowerCase().replace(/[ _-]/g, '');
  if (role === 'superadmin') return true;
  // Sesuai RBAC PXL-REV-0048/0049: teknisi tidak dapat membuka modul Inventory.
  if (role === 'technician') return false;

  const custom = Array.isArray(user.custom_menus) ? user.custom_menus : [];
  const defaults = {
    inventory_view: ['admin', 'manager'],
    inventory_manage: ['admin', 'manager'],
    inventory_import_export: ['admin', 'manager'],
    inventory_barcode: ['admin', 'manager'],
    inventory_opname: ['admin', 'manager']
  };
  // Opsi B: default divisi + custom access sebagai tambahan.
  if ((defaults[permission] || []).includes(role)) return true;
  if (custom.includes(permission)) return true;
  if (permission === 'inventory_view' && custom.includes('inventory')) return true;
  return false;
}

function requireInventoryPermission(permission) {
  return (req, res, next) => {
    if (!req.session?.user) return res.status(401).json({ error: 'Unauthorized' });
    if (permission === 'inventory_delete' && String(req.session.user.role || '').toLowerCase().replace(/[ _-]/g, '') !== 'superadmin') {
      return res.status(403).json({ error: 'Hapus inventory hanya untuk Super Admin.' });
    }
    if (!hasInventoryAccess(req, permission)) {
      return res.status(403).json({ error: 'Anda tidak memiliki akses fitur Inventory ini.' });
    }
    next();
  };
}

function inventoryCellValue(cell) {
  const value = cell?.value;
  if (value === null || value === undefined) return '';
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'object') {
    if (Object.prototype.hasOwnProperty.call(value, 'result')) return value.result ?? '';
    if (Array.isArray(value.richText)) return value.richText.map(x => x.text || '').join('');
    if (Object.prototype.hasOwnProperty.call(value, 'text')) return value.text ?? '';
    if (Object.prototype.hasOwnProperty.call(value, 'hyperlink')) return value.text || value.hyperlink || '';
  }
  return value;
}

function inventoryParseNumber(value) {
  if (typeof value === 'number') return value;
  let text = String(value ?? '').trim().replace(/\s/g, '');
  if (!text) return 0;
  if (text.includes('.') && text.includes(',')) text = text.replace(/\./g, '').replace(',', '.');
  else if (text.includes(',')) text = text.replace(',', '.');
  return Number(text);
}

function inventorySheetToRows(worksheet) {
  const headerMap = new Map();
  worksheet.getRow(1).eachCell({ includeEmpty: false }, (cell, col) => {
    const key = String(inventoryCellValue(cell) || '').trim().toLowerCase();
    if (key) headerMap.set(key, col);
  });
  const findCol = names => {
    for (const name of names) {
      const col = headerMap.get(String(name).toLowerCase());
      if (col) return col;
    }
    return null;
  };
  const cols = {
    name: findCol(['Nama Barang', 'Nama Item', 'name']),
    sku: findCol(['SKU', 'sku']),
    product_number: findCol(['Product Number', 'product_number']),
    barcode: findCol(['Barcode', 'barcode']),
    category: findCol(['Kategori', 'Main Kategori', 'category']),
    subcategory: findCol(['Sub Kategori', 'Subkategori', 'subcategory']),
    unit: findCol(['Satuan', 'unit']),
    stock: findCol(['Stok', 'Stok Import', 'Stok Cut Off', 'Stok Saat Ini', 'Qty', 'Quantity', 'stock']),
    min_stock: findCol(['Minimum Stok', 'Stok Minimum', 'min_stock'])
  };
  if (!cols.name || !cols.stock) {
    throw new Error('Header wajib Nama Barang dan Stok tidak ditemukan pada sheet pertama.');
  }
  const get = (row, col) => col ? inventoryCellValue(row.getCell(col)) : '';
  const rows = [];
  for (let rowNumber = 2; rowNumber <= worksheet.actualRowCount; rowNumber++) {
    const row = worksheet.getRow(rowNumber);
    const rawName = String(get(row, cols.name) ?? '').trim();
    const rawStock = get(row, cols.stock);
    const hasAny = rawName || String(rawStock ?? '').trim() || Object.values(cols).some(col => col && String(get(row, col) ?? '').trim());
    if (!hasAny) continue;
    rows.push({
      row_number: rowNumber,
      name: rawName,
      sku: String(get(row, cols.sku) ?? '').trim(),
      product_number: String(get(row, cols.product_number) ?? '').trim(),
      barcode: String(get(row, cols.barcode) ?? '').trim(),
      category: String(get(row, cols.category) ?? '').trim() || 'Belum Dikategorikan',
      subcategory: String(get(row, cols.subcategory) ?? '').trim() || 'Umum',
      unit: String(get(row, cols.unit) ?? '').trim().toLowerCase() || 'pcs',
      stock: inventoryParseNumber(rawStock),
      min_stock: inventoryParseNumber(get(row, cols.min_stock))
    });
  }
  return rows;
}


// PXL-REV-0051 — parser fallback untuk workbook .xlsx yang valid di Excel,
// tetapi menggunakan namespace XML ber-prefix yang tidak dapat dibaca ExcelJS.
function inventoryXmlDecode(value) {
  return String(value || '')
    .replace(/&#(x?[0-9a-f]+);/gi, (_, code) => String.fromCodePoint(
      code[0].toLowerCase() === 'x' ? parseInt(code.slice(1), 16) : parseInt(code, 10)
    ))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
}

function inventoryXmlAttr(fragment, name) {
  const escaped = String(name).replace(':', '\\:');
  const match = String(fragment || '').match(new RegExp('(?:^|\\s)' + escaped + '=["\\\']([^"\\\']*)["\\\']', 'i'));
  return match ? inventoryXmlDecode(match[1]) : '';
}

function inventoryExcelColumnNumber(reference) {
  const match = String(reference || '').toUpperCase().match(/^([A-Z]+)/);
  if (!match) return 0;
  let number = 0;
  for (const char of match[1]) number = number * 26 + char.charCodeAt(0) - 64;
  return number;
}

function inventoryXmlTextNodes(xml) {
  let output = '';
  for (const match of String(xml || '').matchAll(/<(?:[A-Za-z0-9_]+:)?t\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_]+:)?t>/gi)) {
    output += inventoryXmlDecode(match[1]);
  }
  return output;
}

function inventoryMatrixToRows(matrix) {
  const headerMap = new Map();
  (matrix[0] || []).forEach((value, index) => {
    const key = String(value ?? '').trim().toLowerCase();
    if (key) headerMap.set(key, index + 1);
  });
  const findCol = names => {
    for (const name of names) {
      const col = headerMap.get(String(name).toLowerCase());
      if (col) return col;
    }
    return null;
  };
  const cols = {
    name: findCol(['Nama Barang', 'Nama Item', 'name']),
    sku: findCol(['SKU', 'sku']),
    product_number: findCol(['Product Number', 'product_number']),
    barcode: findCol(['Barcode', 'barcode']),
    category: findCol(['Kategori', 'Main Kategori', 'category']),
    subcategory: findCol(['Sub Kategori', 'Subkategori', 'subcategory']),
    unit: findCol(['Satuan', 'unit']),
    stock: findCol(['Stok', 'Stok Import', 'Stok Cut Off', 'Stok Saat Ini', 'Qty', 'Quantity', 'stock']),
    min_stock: findCol(['Minimum Stok', 'Stok Minimum', 'min_stock'])
  };
  if (!cols.name || !cols.stock) {
    throw new Error('Header wajib Nama Barang dan Stok tidak ditemukan pada sheet pertama.');
  }
  const get = (row, col) => col ? row?.[col - 1] ?? '' : '';
  const rows = [];
  for (let index = 1; index < matrix.length; index++) {
    const row = matrix[index] || [];
    const rowNumber = index + 1;
    const rawName = String(get(row, cols.name) ?? '').trim();
    const rawStock = get(row, cols.stock);
    const hasAny = rawName || String(rawStock ?? '').trim() || Object.values(cols).some(col => col && String(get(row, col) ?? '').trim());
    if (!hasAny) continue;
    rows.push({
      row_number: rowNumber,
      name: rawName,
      sku: String(get(row, cols.sku) ?? '').trim(),
      product_number: String(get(row, cols.product_number) ?? '').trim(),
      barcode: String(get(row, cols.barcode) ?? '').trim(),
      category: String(get(row, cols.category) ?? '').trim() || 'Belum Dikategorikan',
      subcategory: String(get(row, cols.subcategory) ?? '').trim() || 'Umum',
      unit: String(get(row, cols.unit) ?? '').trim().toLowerCase() || 'pcs',
      stock: inventoryParseNumber(rawStock),
      min_stock: inventoryParseNumber(get(row, cols.min_stock))
    });
  }
  return rows;
}

async function inventoryParseWorkbookFallback(buffer) {
  const zip = await JSZip.loadAsync(buffer);
  let sheetPath = 'xl/worksheets/sheet1.xml';
  let sheetName = 'Sheet 1';
  const workbookFile = zip.file('xl/workbook.xml');
  const relsFile = zip.file('xl/_rels/workbook.xml.rels');

  if (workbookFile && relsFile) {
    const workbookXml = await workbookFile.async('string');
    const relsXml = await relsFile.async('string');
    const firstSheet = workbookXml.match(/<(?:[A-Za-z0-9_]+:)?sheet\b([^>]*)\/?\s*>/i);
    const relationshipId = firstSheet ? (inventoryXmlAttr(firstSheet[1], 'r:id') || inventoryXmlAttr(firstSheet[1], 'id')) : '';
    if (firstSheet) sheetName = inventoryXmlAttr(firstSheet[1], 'name') || sheetName;
    if (relationshipId) {
      for (const relationship of relsXml.matchAll(/<(?:[A-Za-z0-9_]+:)?Relationship\b([^>]*)\/?\s*>/gi)) {
        if (inventoryXmlAttr(relationship[1], 'Id') !== relationshipId) continue;
        let target = inventoryXmlAttr(relationship[1], 'Target').replace(/^\//, '');
        if (!target.startsWith('xl/')) target = 'xl/' + target.replace(/^\.\//, '');
        sheetPath = target;
        break;
      }
    }
  }

  const sharedStrings = [];
  const sharedStringsFile = zip.file('xl/sharedStrings.xml');
  if (sharedStringsFile) {
    const sharedStringsXml = await sharedStringsFile.async('string');
    for (const item of sharedStringsXml.matchAll(/<(?:[A-Za-z0-9_]+:)?si\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_]+:)?si>/gi)) {
      sharedStrings.push(inventoryXmlTextNodes(item[1]));
    }
  }

  const worksheetFile = zip.file(sheetPath) || zip.file('xl/worksheets/sheet1.xml');
  if (!worksheetFile) throw new Error('Sheet pertama tidak ditemukan di workbook.');
  const worksheetXml = await worksheetFile.async('string');
  const matrix = [];

  for (const rowMatch of worksheetXml.matchAll(/<(?:[A-Za-z0-9_]+:)?row\b([^>]*)>([\s\S]*?)<\/(?:[A-Za-z0-9_]+:)?row>/gi)) {
    const rowNumber = Number(inventoryXmlAttr(rowMatch[1], 'r')) || matrix.length + 1;
    const row = [];
    const cellPattern = /<(?:[A-Za-z0-9_]+:)?c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:[A-Za-z0-9_]+:)?c>)/gi;
    for (const cellMatch of rowMatch[2].matchAll(cellPattern)) {
      const attributes = cellMatch[1];
      const body = cellMatch[2] || '';
      const column = inventoryExcelColumnNumber(inventoryXmlAttr(attributes, 'r'));
      if (!column) continue;
      const type = inventoryXmlAttr(attributes, 't').toLowerCase();
      let value = '';
      if (type === 'inlinestr') {
        value = inventoryXmlTextNodes(body);
      } else {
        const valueMatch = body.match(/<(?:[A-Za-z0-9_]+:)?v\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_]+:)?v>/i);
        const rawValue = valueMatch ? inventoryXmlDecode(valueMatch[1]) : '';
        if (type === 's') value = sharedStrings[Number(rawValue)] ?? '';
        else if (type === 'str' || type === 'e') value = rawValue;
        else if (rawValue !== '' && Number.isFinite(Number(rawValue))) value = Number(rawValue);
        else value = rawValue || inventoryXmlTextNodes(body);
      }
      row[column - 1] = value;
    }
    matrix[rowNumber - 1] = row;
  }

  return { sheetName, rows: inventoryMatrixToRows(matrix) };
}

app.get('/api/inventory/health', async (req, res) => {
  try {
    const health = await db.getInventoryHealth();
    res.json({ ok: true, ...health });
  } catch (e) {
    console.error('[Inventory Health]', e.message);
    res.status(503).json({
      ok: false,
      error: e.message,
      hint: 'Pastikan route Inventory sudah terdeploy dan SQL PXL-REV-0050 telah dijalankan di Supabase.'
    });
  }
});

app.get('/api/inventory/access', requireAuth, (req, res) => {
  res.json({
    view: hasInventoryAccess(req, 'inventory_view'),
    manage: hasInventoryAccess(req, 'inventory_manage'),
    import_export: hasInventoryAccess(req, 'inventory_import_export'),
    barcode: hasInventoryAccess(req, 'inventory_barcode'),
    opname: hasInventoryAccess(req, 'inventory_opname'),
    delete: String(req.session.user.role || '').toLowerCase().replace(/[ _-]/g, '') === 'superadmin'
  });
});

app.get('/api/inventory/categories', requireInventoryPermission('inventory_view'), async (req, res) => {
  try { res.json(await db.getInventoryCategories()); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/inventory/barcode-next', requireInventoryPermission('inventory_manage'), async (req, res) => {
  try { res.json({ barcode: await db.generateInventoryBarcode() }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/inventory/lookup', requireInventoryPermission('inventory_view'), async (req, res) => {
  try {
    const code = String(req.query.code || '').trim();
    if (!code) return res.status(400).json({ error: 'Kode barcode/SKU wajib diisi.' });
    res.json({ item: await db.findInventoryItemByCode(code) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/inventory/sku-preview', requireInventoryPermission('inventory_manage'), async (req, res) => {
  try {
    const category = String(req.query.category || '').trim();
    const subcategory = String(req.query.subcategory || '').trim();
    if (!category || !subcategory) return res.status(400).json({ error: 'Kategori dan Sub Kategori wajib diisi.' });
    res.json({ sku: await db.generateInventorySku(category, subcategory) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/inventory/template.xlsx', requireInventoryPermission('inventory_import_export'), async (req, res) => {
  try {
    const wb = new ExcelJS.Workbook();
    wb.creator = 'Pixel Solusindo';
    const ws = wb.addWorksheet('Template Inventory', { views: [{ state: 'frozen', ySplit: 1 }] });
    ws.columns = [
      { header: 'Nama Barang', key: 'name', width: 36 },
      { header: 'SKU', key: 'sku', width: 18 },
      { header: 'Product Number', key: 'product_number', width: 22 },
      { header: 'Barcode', key: 'barcode', width: 20 },
      { header: 'Kategori', key: 'category', width: 24 },
      { header: 'Sub Kategori', key: 'subcategory', width: 28 },
      { header: 'Satuan', key: 'unit', width: 14 },
      { header: 'Stok', key: 'stock', width: 16 },
      { header: 'Minimum Stok', key: 'min_stock', width: 16 }
    ];
    ws.addRow({
      name: 'Contoh Kabel UTP', sku: '', product_number: 'CBL-001', barcode: '',
      category: 'Material Kabel', subcategory: 'Kabel LAN', unit: 'meter', stock: 100, min_stock: 20
    });
    ws.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
    ws.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE07B39' } };
    ws.autoFilter = 'A1:I1';

    const guide = wb.addWorksheet('Petunjuk');
    [
      'PETUNJUK IMPORT STOK INVENTORY',
      '1. Jangan mengubah nama header pada baris pertama.',
      '2. Nama Barang dan Stok wajib diisi.',
      '3. SKU dan Barcode boleh dikosongkan agar dibuat otomatis.',
      '4. Barang dicocokkan berdasarkan SKU, Product Number, Barcode, lalu Nama Barang.',
      '5. Kategori dan Sub Kategori akan disimpan serta ditambahkan ke master kategori.',
      '6. Nilai Stok menjadi saldo terbaru dan selisih dicatat pada Log Stok.',
      '7. Maksimum 3.000 baris per import.'
    ].forEach(text => guide.addRow([text]));
    guide.getColumn(1).width = 100;
    guide.getRow(1).font = { bold: true };

    const out = await wb.xlsx.writeBuffer();
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="template-import-inventory.xlsx"');
    res.setHeader('Cache-Control', 'no-store');
    res.send(Buffer.from(out));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/inventory/export.xlsx', requireInventoryPermission('inventory_import_export'), async (req, res) => {
  try {
    const [items, logs] = await Promise.all([db.getInventoryItems(), db.getInventoryTransactions()]);
    const wb = new ExcelJS.Workbook();
    wb.creator = 'Pixel Solusindo';
    const ws = wb.addWorksheet('Stok Inventory', { views: [{ state: 'frozen', ySplit: 1 }] });
    ws.columns = [
      { header: 'Nama Barang', key: 'name', width: 36 },
      { header: 'SKU', key: 'sku', width: 18 },
      { header: 'Product Number', key: 'product_number', width: 22 },
      { header: 'Barcode Internal', key: 'barcode', width: 20 },
      { header: 'Barcode Pabrikan', key: 'manufacturer_barcode', width: 22 },
      { header: 'Kategori', key: 'category', width: 24 },
      { header: 'Sub Kategori', key: 'subcategory', width: 28 },
      { header: 'Satuan', key: 'unit', width: 14 },
      { header: 'Stok Saat Ini', key: 'stock', width: 16 },
      { header: 'Minimum Stok', key: 'min_stock', width: 16 },
      { header: 'Status', key: 'status', width: 14 }
    ];
    for (const i of items) {
      const stock = Number(i.stock || 0), min = Number(i.min_stock || 0);
      ws.addRow({
        name: i.name, sku: i.sku || '', product_number: i.product_number || '', barcode: i.barcode || '', manufacturer_barcode: i.manufacturer_barcode || '',
        category: i.category || '', subcategory: i.subcategory || '', unit: i.unit || '', stock, min_stock: min,
        status: stock <= min ? 'Kritis' : (min > 0 && stock <= min * 1.5 ? 'Rendah' : 'Aman')
      });
    }
    ws.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
    ws.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE07B39' } };
    ws.autoFilter = 'A1:K1';

    const logWs = wb.addWorksheet('Log Stok', { views: [{ state: 'frozen', ySplit: 1 }] });
    logWs.columns = [
      { header: 'Tanggal', key: 'date', width: 22 }, { header: 'Jenis', key: 'type', width: 16 },
      { header: 'Barang', key: 'item', width: 34 }, { header: 'Qty', key: 'qty', width: 12 },
      { header: 'Satuan', key: 'unit', width: 12 }, { header: 'Saldo Setelah', key: 'balance', width: 16 },
      { header: 'Referensi', key: 'reference', width: 26 }, { header: 'Catatan', key: 'notes', width: 34 },
      { header: 'Oleh', key: 'actor', width: 22 }
    ];
    for (const l of logs) {
      logWs.addRow({
        date: l.created_at ? new Date(l.created_at).toLocaleString('id-ID') : '', type: l.transaction_type || '',
        item: l.inventory_items?.name || '', qty: Number(l.qty || 0), unit: l.inventory_items?.unit || '',
        balance: Number(l.balance_after || 0), reference: l.reference || '', notes: l.notes || '', actor: l.created_by || ''
      });
    }
    logWs.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
    logWs.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE07B39' } };

    const out = await wb.xlsx.writeBuffer();
    const stamp = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="inventory-${stamp}.xlsx"`);
    res.setHeader('Cache-Control', 'no-store');
    res.send(Buffer.from(out));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/inventory/import/preview', requireInventoryPermission('inventory_import_export'), inventoryExcelUpload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'Pilih file Excel terlebih dahulu.' });
    let rows = [];
    let sheetName = 'Sheet 1';
    let parser = 'exceljs';
    try {
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(req.file.buffer);
      const worksheet = wb.worksheets[0];
      if (!worksheet) throw new Error('Workbook tidak memiliki sheet.');
      rows = inventorySheetToRows(worksheet);
      sheetName = worksheet.name || sheetName;
    } catch (excelJsError) {
      console.warn('[Inventory Import] ExcelJS fallback:', excelJsError.message);
      const fallback = await inventoryParseWorkbookFallback(req.file.buffer);
      rows = fallback.rows;
      sheetName = fallback.sheetName || sheetName;
      parser = 'xlsx-compatible';
    }
    if (!rows.length) return res.status(400).json({ error: 'File Excel tidak memiliki data.' });

    const errors = [];
    const skuSeen = new Set(), pnSeen = new Set(), bcSeen = new Set(), identitySeen = new Set();
    for (const row of rows) {
      if (!row.name) errors.push(`Baris ${row.row_number}: Nama Barang wajib diisi.`);
      if (!Number.isFinite(row.stock) || row.stock < 0) errors.push(`Baris ${row.row_number}: Stok tidak valid.`);
      if (!Number.isFinite(row.min_stock) || row.min_stock < 0) errors.push(`Baris ${row.row_number}: Minimum Stok tidak valid.`);
      for (const [field, seen, label] of [['sku', skuSeen, 'SKU'], ['product_number', pnSeen, 'Product Number'], ['barcode', bcSeen, 'Barcode']]) {
        if (!row[field]) continue;
        const key = row[field].toLowerCase();
        if (seen.has(key)) errors.push(`Baris ${row.row_number}: ${label} duplikat dalam file.`);
        seen.add(key);
      }
      const identity = (row.sku || row.product_number || row.barcode || row.name).toLowerCase();
      if (identitySeen.has(identity)) errors.push(`Baris ${row.row_number}: Barang yang sama muncul lebih dari sekali dalam file.`);
      identitySeen.add(identity);
    }
    res.json({ ok: errors.length === 0, sheet: sheetName, row_count: rows.length, rows, errors, parser });
  } catch (e) {
    console.error('[Inventory Import Preview]', e);
    res.status(400).json({ error: e.message });
  }
});

app.post('/api/inventory/import/commit', requireInventoryPermission('inventory_import_export'), async (req, res) => {
  try {
    const rows = Array.isArray(req.body.rows) ? req.body.rows : [];
    if (!rows.length) return res.status(400).json({ error: 'Tidak ada data import untuk diproses.' });
    if (rows.length > 3000) return res.status(400).json({ error: 'Maksimum 3.000 baris per import.' });
    const result = await db.importInventoryCutoff(rows, req.session.user.name);
    logActivity(req, 'inventory', 'IMPORT STOK EXCEL', `${rows.length} baris`);
    res.json({ ok: true, result });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.get('/api/inventory/items', requireInventoryPermission('inventory_view'), async (req, res) => {
  try { res.json(await db.getInventoryItems()); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
app.get('/api/inventory/logs', requireInventoryPermission('inventory_view'), async (req, res) => {
  try { res.json(await db.getInventoryTransactions()); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
app.get('/api/inventory/opnames', requireInventoryPermission('inventory_view'), async (req, res) => {
  try { res.json(await db.getInventoryOpnames()); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/inventory/items', requireInventoryPermission('inventory_manage'), async (req, res) => {
  try {
    const name = String(req.body.name || '').trim();
    const qty = Number(req.body.qty || 0);
    if (!name) return res.status(400).json({ error: 'Nama barang wajib diisi.' });
    if (qty < 0) return res.status(400).json({ error: 'Qty tidak boleh negatif.' });
    const category = String(req.body.category || '').trim();
    const subcategory = String(req.body.subcategory || '').trim();
    if (!category || !subcategory) return res.status(400).json({ error: 'Kategori dan subkategori wajib dipilih.' });
    const trackingMode = String(req.body.tracking_mode || 'quantity') === 'serial' ? 'serial' : 'quantity';
    if (trackingMode === 'serial' && qty > 0) return res.status(400).json({ error: 'Stok awal barang serial harus 0. Tambahkan melalui Restock.' });
    const suppliedBarcode = String(req.body.barcode || '').trim();
    const manufacturerBarcode = String(req.body.manufacturer_barcode || '').trim();
    const barcodePattern = /^[A-Za-z0-9._-]{4,64}$/;
    if (suppliedBarcode && !barcodePattern.test(suppliedBarcode)) return res.status(400).json({ error: 'Format barcode internal tidak valid.' });
    if (manufacturerBarcode && !barcodePattern.test(manufacturerBarcode)) return res.status(400).json({ error: 'Format barcode pabrikan tidak valid.' });
    if (suppliedBarcode) {
      const duplicate = await db.findInventoryItemByCode(suppliedBarcode);
      if (duplicate) return res.status(409).json({ error: `Barcode internal sudah digunakan oleh ${duplicate.name} (${duplicate.sku || '-'}).` });
    }
    if (manufacturerBarcode) {
      const duplicateManufacturer = await db.findInventoryItemByManufacturerBarcode(manufacturerBarcode);
      if (duplicateManufacturer) return res.status(409).json({ error: `Barcode pabrikan sudah digunakan oleh ${duplicateManufacturer.name} (${duplicateManufacturer.sku || '-'}).` });
    }
    const sku = String(req.body.sku || '').trim() || await db.generateInventorySku(category, subcategory);
    const barcode = suppliedBarcode || await db.generateInventoryBarcode();
    const item = await db.insertInventoryItem({
      name, sku, product_number: String(req.body.product_number || '').trim() || null,
      category, subcategory, unit: String(req.body.unit || 'pcs'), tracking_mode: trackingMode,
      stock: qty, min_stock: Number(req.body.min_stock || 0), barcode,
      manufacturer_barcode: manufacturerBarcode || null, is_active: true
    });
    if (qty > 0) await db.insertInventoryTransaction({
      item_id: item.id, transaction_type: 'RESTOCK', qty, balance_after: qty,
      reference: 'Stok awal', notes: 'Barang baru', created_by: req.session.user.name
    });
    const persisted = await db.getInventoryItem(item.id);
    if (!persisted) throw new Error('Barang tidak ditemukan kembali setelah disimpan ke PostgreSQL VPS.');
    logActivity(req, 'inventory', 'TAMBAH BARANG', `${name} · stok awal ${qty}`);
    res.status(201).json({ ok: true, item: persisted });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.patch('/api/inventory/items/:id/name', requireAuth, async (req, res) => {
  try {
    const role = String(req.session?.user?.role || '').toLowerCase().replace(/[ _-]/g, '');
    if (role !== 'superadmin') return res.status(403).json({ error: 'Edit nama Inventory hanya untuk Super Admin.' });
    const item = await db.getInventoryItem(req.params.id);
    if (!item) return res.status(404).json({ error: 'Barang tidak ditemukan.' });
    const name = String(req.body?.name || '').trim().replace(/\s+/g, ' ');
    if (!name) return res.status(400).json({ error: 'Nama barang wajib diisi.' });
    if (name.length > 180) return res.status(400).json({ error: 'Nama barang terlalu panjang.' });
    const all = await db.getInventoryItems();
    const duplicate = (Array.isArray(all) ? all : []).find(x => String(x.id) !== String(item.id) && String(x.name || '').trim().toLowerCase() === name.toLowerCase());
    if (duplicate) return res.status(409).json({ error: 'Nama barang sudah digunakan oleh '+duplicate.name+' ('+(duplicate.sku||'-')+').' });
    const updated = await db.updateInventoryItem(item.id, { name });
    try {
      const base = String(cfg.POSTGREST_URL || '').replace(/\/$/, '');
      if (base) {
        await fetch(base + '/rest/v1/master_pricelist_inventory_map?inventory_item_id=eq.' + encodeURIComponent(item.id), {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', 'Prefer': 'return=minimal' },
          body: JSON.stringify({ inventory_name: name, updated_at: new Date().toISOString() })
        });
      }
    } catch (mapError) {
      console.warn('[Inventory Rename] Master Pricelist snapshot sync skipped:', mapError.message);
    }
    logActivity(req, 'inventory', 'EDIT NAMA BARANG', (item.name || '-') + ' → ' + name);
    res.json({ ok: true, item: updated, master_pricelist_link_preserved: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.patch('/api/inventory/items/:id/manufacturer-barcode', requireInventoryPermission('inventory_manage'), async (req, res) => {
  try {
    const item = await db.getInventoryItem(req.params.id);
    if (!item) return res.status(404).json({ error: 'Barang tidak ditemukan.' });
    const manufacturerBarcode = String(req.body.manufacturer_barcode || '').trim();
    if (!manufacturerBarcode) return res.status(400).json({ error: 'Barcode pabrikan wajib diisi.' });
    if (!/^[A-Za-z0-9._-]{4,64}$/.test(manufacturerBarcode)) return res.status(400).json({ error: 'Format barcode pabrikan tidak valid.' });
    const duplicate = await db.findInventoryItemByManufacturerBarcode(manufacturerBarcode);
    if (duplicate && String(duplicate.id) !== String(item.id)) {
      return res.status(409).json({ error: `Barcode pabrikan sudah digunakan oleh ${duplicate.name} (${duplicate.sku || '-'}).` });
    }
    const updated = await db.updateInventoryItem(item.id, { manufacturer_barcode: manufacturerBarcode });
    logActivity(req, 'inventory', 'BARCODE PABRIKAN', `${item.name} · ${manufacturerBarcode}`);
    res.json({ ok: true, item: updated });
  } catch (e) {
    const message = String(e.message || e);
    res.status(message.includes('duplicate key') ? 409 : 500).json({ error: message });
  }
});

app.delete('/api/inventory/items/:id', requireInventoryPermission('inventory_delete'), async (req, res) => {
  try {
    const result = await db.deleteInventoryItem(req.params.id, req.session.user.name);
    logActivity(req, 'inventory', 'HAPUS BARANG', `${result.name || req.params.id} · stok dinolkan dan item dinonaktifkan`);
    res.json({ ok: true, item: result });
  } catch (e) {
    const message = String(e.message || e);
    res.status(message.includes('Barang tidak ditemukan') ? 404 : 500).json({ error: message });
  }
});


// PXL-URG-0051 — Inventory duplicate / similar item manager.
// Review only: candidate detection never changes Inventory automatically.
// Merge/nonaktif destructive actions follow inventory_delete (Super Admin) protection.
function inventoryDuplicateNorm(value){
  return String(value||'').toUpperCase()
    .replace(/[^A-Z0-9]+/g,' ')
    .replace(/\b(CAMERA|KAMERA|CCTV|IP|ANALOG|OUTDOOR|INDOOR|PCS|PC|UNIT|NEW|PRODUCT|BARANG)\b/g,' ')
    .replace(/\s+/g,' ').trim();
}
function inventoryDuplicateTokens(value){
  return inventoryDuplicateNorm(value).split(' ').filter(x=>x.length>1);
}
function inventoryDuplicatePackageClass(value){
  const tokens=String(value||'').toUpperCase().replace(/[^A-Z0-9]+/g,' ').split(/\s+/).filter(Boolean);
  return tokens.some(x=>['PAKET','KIT','BUNDLE','SET'].includes(x))?'package':'single';
}
function inventoryMergeUnitClass(value){
  const unit=String(value||'pcs').trim().toLowerCase();
  if(['unit','pcs','pc','piece','pieces'].includes(unit))return 'pcs';
  return unit;
}
function inventoryDuplicateModels(value){
  return [...new Set(inventoryDuplicateTokens(value).filter(x=>{
    if(!(/[A-Z]/.test(x)&&/\d/.test(x)&&x.length>=4))return false;
    if(/^\d+(?:GB|TB|MB|MHZ|GHZ|W|V|A|MP|CH|PORT)$/i.test(x))return false;
    return true;
  }))];
}
function inventoryDuplicateResolutionMP(value){
  const m=String(value||'').toUpperCase().match(/\b(\d{1,2})\s*MP\b/);
  return m?Number(m[1]):null;
}
function inventoryDuplicateModelCodes(value){
  const raw=String(value||'').toUpperCase();
  const matches=raw.match(/\b(?:DS-[A-Z0-9][A-Z0-9-]{3,}|IPC-[A-Z0-9][A-Z0-9-]{3,}|HAC-[A-Z0-9][A-Z0-9-]{3,}|DHI-[A-Z0-9][A-Z0-9-]{3,}|NVR-?[A-Z0-9]*\d[A-Z0-9-]{2,}|DVR-?[A-Z0-9]*\d[A-Z0-9-]{2,}|XVR-?[A-Z0-9]*\d[A-Z0-9-]{2,}|TC-R\d[A-Z0-9-]*)\b/g)||[];
  return [...new Set(matches.map(x=>x.replace(/[^A-Z0-9-]/g,'')).filter(x=>!/^(?:NVR|DVR|XVR|IPC|HAC)$/.test(x)))];
}
function inventoryDuplicateModelCore(value){
  return String(value||'').toUpperCase().replace(/-(?:I|W|A|F|S|T|Z|L|P|N|H|M|E\d?|E\d+|L\d+)+$/,'');
}
function inventoryDuplicateSharedExactModel(a,b){
  const am=inventoryDuplicateModelCodes(a),bm=inventoryDuplicateModelCodes(b);
  return am.find(x=>bm.includes(x))||null;
}
function inventoryDuplicateSharedCoreModel(a,b){
  const am=inventoryDuplicateModelCodes(a),bm=inventoryDuplicateModelCodes(b);
  for(const x of am){
    const xc=inventoryDuplicateModelCore(x);
    const y=bm.find(z=>inventoryDuplicateModelCore(z)===xc);
    if(y)return {a:x,b:y,core:xc};
  }
  return null;
}

function inventoryDuplicateChannelCount(value){
  const raw=String(value||'').toUpperCase();

  // Explicit text is authoritative: 4CH, 5 Channel, 10CH, 128CH, etc.
  let m=raw.match(/\b(\d{1,3})\s*(?:CH|CHANNELS?|CHANNEL)\b/);
  if(m)return Number(m[1]);

  // Common Hikvision-style DS-76xx / DS-96xx recorder families.
  m=raw.match(/\bDS-(?:7[6-9]|9[0-9])(04|08|16|32|64|128)[A-Z0-9-]*/);
  if(m)return Number(String(m[1]).replace(/^0/,''));

  // Dahua DHI-NVRxxxx / NVRxxxx / XVRxxxx / DVRxxxx: channel often encoded in final 2-3 digits.
  m=raw.match(/\b(?:DHI-)?(?:NVR|XVR|DVR)\d{2,4}(04|08|16|32|64|128)(?:\D|$)/);
  if(m)return Number(String(m[1]).replace(/^0/,''));

  // Existing local shorthand, e.g. NVR-104MH-D / NVR-108MH-D.
  m=raw.match(/\bNVR-?10(4|8)(?:\D|$)/);
  if(m)return Number(m[1]);

  // Tiandy examples: TC-R3105 = 5CH, TC-R3110 = 10CH.
  m=raw.match(/\bTC-R\d{2}(\d{2})(?:\D|$)/);
  if(m){
    const n=Number(m[1]);
    if(n>0&&n<=128)return n;
  }
  return null;
}
function inventoryDuplicateStorageGB(value){
  const raw=String(value||'').toUpperCase();
  const m=raw.match(/\b(\d+(?:\.\d+)?)\s*(TB|GB)\b/);
  if(!m)return null;
  const n=Number(m[1]);
  return m[2]==='TB'?Math.round(n*1000):Math.round(n);
}
function inventoryDuplicateStorageSeries(value){
  const raw=String(value||'').toUpperCase().replace(/[^A-Z0-9]+/g,' ');
  const series=[
    ['SKYHAWK AI',/\bSKYHAWK\s+AI\b/],
    ['SKYHAWK',/\bSKYHAWK\b/],
    ['BARRACUDA',/\bBARRACUDA\b/],
    ['IRONWOLF',/\bIRONWOLF\b/],
    ['EXOS',/\bEXOS\b/],
    ['PURPLE',/\b(?:WD\s+)?PURPLE\b/],
    ['BLUE',/\b(?:WD\s+)?BLUE\b/],
    ['RED',/\b(?:WD\s+)?RED\b/],
    ['GOLD',/\b(?:WD\s+)?GOLD\b/]
  ];
  for(const [name,re] of series)if(re.test(raw))return name;
  return null;
}
function inventoryDuplicateFirmwareClass(value){
  const raw=' '+String(value||'').toUpperCase().replace(/[^A-Z0-9]+/g,' ')+' ';
  if(/\sRFI\s/.test(raw))return 'RFI';
  if(/\sMFI\s/.test(raw))return 'MFI';
  return null;
}

function inventoryDuplicatePoeClass(value){
  const raw=' '+String(value||'').toUpperCase().replace(/[^A-Z0-9]+/g,' ')+' ';
  if(/\s(?:NON|NO|WITHOUT)\s+POE\s/.test(raw))return 'NON_POE';
  if(/\sPOE\s/.test(raw))return 'POE';
  return null;
}
function inventoryDuplicateRecorderClass(value){
  const raw=' '+String(value||'').toUpperCase().replace(/[^A-Z0-9]+/g,' ')+' ';
  if(/\sNVR\s/.test(raw)||/\bNVR-?[A-Z0-9]*\d/.test(raw))return 'NVR';
  if(/\sDVR\s/.test(raw)||/\bDVR-?[A-Z0-9]*\d/.test(raw))return 'DVR';
  if(/\sXVR\s/.test(raw)||/\bXVR-?[A-Z0-9]*\d/.test(raw))return 'XVR';
  return null;
}

function inventoryDuplicateProductClass(value){
  const raw=' '+String(value||'').toUpperCase().replace(/[^A-Z0-9]+/g,' ')+' ';
  if(/\sMICRO\s*SD\s/.test(raw)||/\sMICROSD\s/.test(raw)||/\sTF\s*CARD\s/.test(raw))return 'MICRO_SD';
  if(/\sFLASHDISK\s/.test(raw)||/\sFLASH\s*DRIVE\s/.test(raw)||/\sUSB\s*FLASH\s/.test(raw))return 'FLASHDISK';
  if(/\sPC\s*AIO\s/.test(raw)||/\sALL\s*IN\s*ONE\s/.test(raw))return 'PC_AIO';
  if(/\sRAM\s/.test(raw)||/\sDDR[345]\s/.test(raw))return 'RAM';
  if(/\sSSD\s/.test(raw))return 'SSD';
  if(/\sHDD\s/.test(raw)||/\sHARD\s*DISK\s/.test(raw))return 'HDD';
  if(/\sNVR\s/.test(raw))return 'NVR';
  if(/\sDVR\s/.test(raw))return 'DVR';
  if(/\sXVR\s/.test(raw))return 'XVR';
  return null;
}
function inventoryDuplicateMemoryBrand(value){
  const raw=' '+String(value||'').toUpperCase().replace(/[^A-Z0-9]+/g,' ')+' ';
  const brands=[
    ['HIKSEMI',/\sHIKSEMI\s/],
    ['KINGSTON',/\sKINGSTON\s/],
    ['IMOU',/\sIMOU\s/],
    ['LEXAR',/\sLEXAR\s/],
    ['SANDISK',/\sSAN\s*DISK\s|\sSANDISK\s/],
    ['SEAGATE',/\sSEAGATE\s/],
    ['WESTERN DIGITAL',/\sWESTERN\s+DIGITAL\s|\sWD\s/],
    ['TOSHIBA',/\sTOSHIBA\s/],
    ['SAMSUNG',/\sSAMSUNG\s/],
    ['ADATA',/\sADATA\s/],
    ['TRANSCEND',/\sTRANSCEND\s/]
  ];
  for(const [name,re] of brands)if(re.test(raw))return name;
  return null;
}
function inventoryDuplicateCriticalMismatch(a,b){
  const aMp=inventoryDuplicateResolutionMP(a.name),bMp=inventoryDuplicateResolutionMP(b.name);
  if(aMp&&bMp&&aMp!==bMp)return 'Resolusi berbeda '+aMp+'MP vs '+bMp+'MP';

  const aCh=inventoryDuplicateChannelCount(a.name),bCh=inventoryDuplicateChannelCount(b.name);
  if(aCh&&bCh&&aCh!==bCh)return 'Channel berbeda '+aCh+'CH vs '+bCh+'CH';

  const aStorage=inventoryDuplicateStorageGB(a.name),bStorage=inventoryDuplicateStorageGB(b.name);
  if(aStorage&&bStorage&&aStorage!==bStorage)return 'Kapasitas storage berbeda';

  const aSeries=inventoryDuplicateStorageSeries(a.name),bSeries=inventoryDuplicateStorageSeries(b.name);
  if(aSeries&&bSeries&&aSeries!==bSeries)return 'Series storage berbeda '+aSeries+' vs '+bSeries;

  const aFw=inventoryDuplicateFirmwareClass(a.name),bFw=inventoryDuplicateFirmwareClass(b.name);
  if(aFw&&bFw&&aFw!==bFw)return 'Tipe berbeda '+aFw+' vs '+bFw;

  const aPoe=inventoryDuplicatePoeClass(a.name),bPoe=inventoryDuplicatePoeClass(b.name);
  if(aPoe&&bPoe&&aPoe!==bPoe)return 'PoE berbeda '+aPoe+' vs '+bPoe;

  const aRecorder=inventoryDuplicateRecorderClass(a.name),bRecorder=inventoryDuplicateRecorderClass(b.name);
  if(aRecorder&&bRecorder&&aRecorder!==bRecorder)return 'Jenis recorder berbeda '+aRecorder+' vs '+bRecorder;

  const aClass=inventoryDuplicateProductClass(a.name),bClass=inventoryDuplicateProductClass(b.name);
  if(aClass&&bClass&&aClass!==bClass)return 'Jenis produk berbeda '+aClass+' vs '+bClass;

  const memoryClasses=new Set(['MICRO_SD','FLASHDISK','SSD','HDD','RAM']);
  if(aClass&&bClass&&aClass===bClass&&memoryClasses.has(aClass)){
    const aBrand=inventoryDuplicateMemoryBrand(a.name),bBrand=inventoryDuplicateMemoryBrand(b.name);
    if(aBrand&&bBrand&&aBrand!==bBrand)return 'Brand berbeda '+aBrand+' vs '+bBrand;
  }

  return null;
}
function inventoryDuplicateScore(a,b){
  if(inventoryDuplicatePackageClass(a.name)!==inventoryDuplicatePackageClass(b.name))return 0;

  const criticalMismatch=inventoryDuplicateCriticalMismatch(a,b);
  if(criticalMismatch)return 0;

  const an=inventoryDuplicateNorm(a.name),bn=inventoryDuplicateNorm(b.name);
  if(!an||!bn)return 0;

  if(String(a.sku||'')&&String(a.sku)===String(b.sku))return 100;
  if(String(a.manufacturer_barcode||'')&&String(a.manufacturer_barcode)===String(b.manufacturer_barcode))return 100;

  const exactModel=inventoryDuplicateSharedExactModel(a.name,b.name);
  const coreModel=inventoryDuplicateSharedCoreModel(a.name,b.name);
  const aSpecificModels=inventoryDuplicateModelCodes(a.name),bSpecificModels=inventoryDuplicateModelCodes(b.name);
  const aMp=inventoryDuplicateResolutionMP(a.name),bMp=inventoryDuplicateResolutionMP(b.name);
  // Critical specification mismatch sudah difilter sebelum scoring.
  // Model/tipe adalah acuan utama. Indoor/Outdoor dan deskripsi umum tidak menurunkan score.
  if(exactModel)return 100;

  // Model inti sama tetapi suffix minor berbeda: tetap sangat mirip.
  if(coreModel)return 98;

  // Jika kedua sisi punya model spesifik tetapi modelnya berbeda, jangan pernah auto-merge.
  if(aSpecificModels.length&&bSpecificModels.length)return 0;

  if(an===bn)return 100;

  // Model generik/alphanumeric yang sama tetap kuat, tetapi di bawah exact brand-code parser.
  const am=inventoryDuplicateModels(a.name),bm=inventoryDuplicateModels(b.name);
  const sharedModel=am.find(x=>bm.includes(x));
  if(sharedModel){
    if((aMp&&!bMp)||(!aMp&&bMp))return 97;
    return 98;
  }

  const at=new Set(inventoryDuplicateTokens(a.name)),bt=new Set(inventoryDuplicateTokens(b.name));
  const common=[...at].filter(x=>bt.has(x)).length;
  const union=new Set([...at,...bt]).size;
  const j=union?common/union:0;
  const min=Math.min(at.size,bt.size);
  const coverage=min?common/min:0;

  // Jika hanya satu sisi mencantumkan MP dan tidak ada model kuat, tahan di review manual.
  const oneSidedMp=(aMp&&!bMp)||(!aMp&&bMp);
  if(oneSidedMp){
    if((an.includes(bn)||bn.includes(an))&&Math.min(an.length,bn.length)>=6)return 94;
    if(coverage>=0.8&&common>=2)return 90;
    if(coverage>=0.6&&common>=2)return 82;
    return 0;
  }

  // Similarity nama saja tidak boleh masuk level auto-merge 97/98/100.
  if((an.includes(bn)||bn.includes(an))&&Math.min(an.length,bn.length)>=6)return Math.min(96,Math.max(90,Math.round(coverage*100)));
  if(coverage>=0.8&&common>=2)return Math.min(94,Math.max(86,Math.round((coverage*.7+j*.3)*100)));
  if(coverage>=0.6&&common>=2)return Math.min(90,Math.max(76,Math.round((coverage*.65+j*.35)*100)));
  return 0;
}

app.get('/api/inventory/duplicates', requireInventoryPermission('inventory_manage'), async (req,res)=>{
  try{
    const rows=await db.getInventoryItems();
    const items=Array.isArray(rows)?rows.filter(x=>x&&x.is_active!==false):[];
    const candidates=[];
    for(let i=0;i<items.length;i++){
      for(let j=i+1;j<items.length;j++){
        const a=items[i],b=items[j];
        const score=inventoryDuplicateScore(a,b);
        if(score<76)continue;
        candidates.push({
          score,
          a:{id:a.id,name:a.name,sku:a.sku||null,product_number:a.product_number||null,category:a.category||null,subcategory:a.subcategory||null,unit:a.unit||'pcs',stock:Number(a.stock||0),tracking_mode:a.tracking_mode||'quantity'},
          b:{id:b.id,name:b.name,sku:b.sku||null,product_number:b.product_number||null,category:b.category||null,subcategory:b.subcategory||null,unit:b.unit||'pcs',stock:Number(b.stock||0),tracking_mode:b.tracking_mode||'quantity'}
        });
      }
    }
    candidates.sort((x,y)=>y.score-x.score||String(x.a.name).localeCompare(String(y.a.name),'id',{numeric:true}));
    res.json({count:candidates.length,candidates:candidates.slice(0,300)});
  }catch(e){res.status(500).json({error:e.message});}
});

app.post('/api/inventory/duplicates/merge', requireInventoryPermission('inventory_delete'), async (req,res)=>{
  let target=null,source=null,targetUpdated=false;
  try{
    const targetId=String(req.body.target_id||'').trim(),sourceId=String(req.body.source_id||'').trim();
    if(!targetId||!sourceId||targetId===sourceId)return res.status(400).json({error:'Item utama dan item duplikat wajib berbeda.'});
    [target,source]=await Promise.all([db.getInventoryItem(targetId),db.getInventoryItem(sourceId)]);
    if(!target||target.is_active===false||!source||source.is_active===false)return res.status(404).json({error:'Salah satu item Inventory tidak ditemukan / sudah nonaktif.'});
    if(String(target.tracking_mode||'quantity')==='serial'||String(source.tracking_mode||'quantity')==='serial'){
      return res.status(400).json({error:'Merge item tracking Serial diblokir untuk menjaga serial number/history. Gunakan review manual.'});
    }
    const similarity=inventoryDuplicateScore(target,source);
    if(similarity<97){
      return res.status(400).json({error:'Merge review hanya diizinkan untuk kandidat similarity minimal 97% dan paket/non-paket tidak boleh dicampur.'});
    }
    if(inventoryMergeUnitClass(target.unit)!==inventoryMergeUnitClass(source.unit)){
      return res.status(400).json({error:'Satuan item berbeda. Samakan satuan terlebih dahulu sebelum Merge.'});
    }
    const sourceStock=Number(source.stock||0),targetStock=Number(target.stock||0),mergedStock=targetStock+sourceStock;
    await db.updateInventoryItem(target.id,{stock:mergedStock});
    targetUpdated=true;
    await db.updateInventoryItem(source.id,{stock:0,is_active:false});
    await db.insertInventoryTransaction({item_id:target.id,transaction_type:'MERGE_IN',qty:sourceStock,balance_after:mergedStock,reference:'Merge Inventory',notes:'Gabung dari '+source.name+' ('+(source.sku||'-')+')',created_by:req.session.user.name});
    await db.insertInventoryTransaction({item_id:source.id,transaction_type:'MERGED_OUT',qty:-sourceStock,balance_after:0,reference:'Merge Inventory',notes:'Digabung ke '+target.name+' ('+(target.sku||'-')+')',created_by:req.session.user.name});
    logActivity(req,'inventory','MERGE ITEM',source.name+' → '+target.name+' · stok '+targetStock+' + '+sourceStock+' = '+mergedStock);
    res.json({ok:true,target_id:target.id,source_id:source.id,merged_stock:mergedStock});
  }catch(e){
    if(targetUpdated&&target){
      try{await db.updateInventoryItem(target.id,{stock:Number(target.stock||0)});}catch(_){}
    }
    res.status(500).json({error:e.message});
  }
});


app.post('/api/inventory/duplicates/merge-exact-bulk', requireInventoryPermission('inventory_delete'), async (req,res)=>{
  try{
    const rows=await db.getInventoryItems();
    const items=Array.isArray(rows)?rows.filter(x=>x&&x.is_active!==false):[];
    const byId=new Map(items.map(x=>[String(x.id),x]));
    const adj=new Map(items.map(x=>[String(x.id),new Set()]));

    for(let i=0;i<items.length;i++){
      for(let j=i+1;j<items.length;j++){
        if(inventoryDuplicateScore(items[i],items[j])!==100)continue;
        adj.get(String(items[i].id)).add(String(items[j].id));
        adj.get(String(items[j].id)).add(String(items[i].id));
      }
    }

    const seen=new Set(),components=[];
    for(const item of items){
      const startId=String(item.id);
      if(seen.has(startId)||!adj.get(startId)?.size)continue;
      const stack=[startId],ids=[];seen.add(startId);
      while(stack.length){
        const id=stack.pop();ids.push(id);
        for(const n of adj.get(id)||[])if(!seen.has(n)){seen.add(n);stack.push(n);}
      }
      if(ids.length>1)components.push(ids.map(id=>byId.get(id)).filter(Boolean));
    }

    const merges=[],skipped=[];
    for(const component of components){
      const partitions=new Map();
      for(const item of component){
        const mode=String(item.tracking_mode||'quantity');
        const unit=inventoryMergeUnitClass(item.unit);
        const key=mode+'|'+unit;
        if(!partitions.has(key))partitions.set(key,[]);
        partitions.get(key).push(item);
      }

      for(const group of partitions.values()){
        if(group.length<2)continue;
        if(String(group[0].tracking_mode||'quantity')==='serial'){
          skipped.push({reason:'Tracking Serial',items:group.map(x=>x.name)});
          continue;
        }

        const sorted=[...group].sort((a,b)=>
          Number(b.stock||0)-Number(a.stock||0) ||
          String(a.sku||'').localeCompare(String(b.sku||''),'id',{numeric:true}) ||
          String(a.name||'').localeCompare(String(b.name||''),'id',{numeric:true})
        );
        const target=sorted.shift();
        for(const source of sorted){
          if(inventoryDuplicateScore(target,source)!==100){
            skipped.push({reason:'Bukan exact 100% saat validasi ulang',items:[target.name,source.name]});
            continue;
          }
          merges.push({target_id:target.id,source_id:source.id});
        }
      }
    }

    if(!merges.length){
      return res.json({ok:true,groups_total:0,groups_merged:0,items_deactivated:0,stock_moved:0,skipped});
    }

    const result=await db.mergeInventoryDuplicatesBulk(merges,req.session.user.name);
    logActivity(req,'inventory','MERGE MASSAL 100% RPC',
      Number(result.items_deactivated||0)+' item · '+Number(result.stock_moved||0)+' stok dipindahkan');

    res.json({...result,skipped:[...(Array.isArray(result.skipped)?result.skipped:[]),...skipped]});
  }catch(e){
    console.error('[PXL-URG-0051G Bulk Merge RPC]',e);
    const message=String(e.message||e);
    res.status(message.includes('inventory_merge_duplicates_bulk')?503:500).json({
      error:message.includes('inventory_merge_duplicates_bulk')
        ?'RPC PostgreSQL inventory_merge_duplicates_bulk belum tersedia. Jalankan SQL PXL-URG-0051G terlebih dahulu.'
        :message
    });
  }
});

app.post('/api/inventory/duplicates/merge-98-bulk', requireInventoryPermission('inventory_delete'), async (req,res)=>{
  try{
    const rows=await db.getInventoryItems();
    const items=Array.isArray(rows)?rows.filter(x=>x&&x.is_active!==false):[];
    const byId=new Map(items.map(x=>[String(x.id),x]));
    const adj=new Map(items.map(x=>[String(x.id),new Set()]));

    for(let i=0;i<items.length;i++){
      for(let j=i+1;j<items.length;j++){
        if(inventoryDuplicateScore(items[i],items[j])!==98)continue;
        adj.get(String(items[i].id)).add(String(items[j].id));
        adj.get(String(items[j].id)).add(String(items[i].id));
      }
    }

    const seen=new Set(),components=[];
    for(const item of items){
      const startId=String(item.id);
      if(seen.has(startId)||!adj.get(startId)?.size)continue;
      const stack=[startId],ids=[];seen.add(startId);
      while(stack.length){
        const id=stack.pop();ids.push(id);
        for(const n of adj.get(id)||[])if(!seen.has(n)){seen.add(n);stack.push(n);}
      }
      if(ids.length>1)components.push(ids.map(id=>byId.get(id)).filter(Boolean));
    }

    const merges=[],skipped=[];
    for(const component of components){
      const partitions=new Map();
      for(const item of component){
        const mode=String(item.tracking_mode||'quantity');
        const unit=inventoryMergeUnitClass(item.unit);
        const key=mode+'|'+unit;
        if(!partitions.has(key))partitions.set(key,[]);
        partitions.get(key).push(item);
      }

      for(const group of partitions.values()){
        if(group.length<2)continue;
        if(String(group[0].tracking_mode||'quantity')==='serial'){
          skipped.push({reason:'Tracking Serial',items:group.map(x=>x.name)});
          continue;
        }

        const sorted=[...group].sort((a,b)=>
          Number(b.stock||0)-Number(a.stock||0) ||
          String(a.sku||'').localeCompare(String(b.sku||''),'id',{numeric:true}) ||
          String(a.name||'').localeCompare(String(b.name||''),'id',{numeric:true})
        );
        const target=sorted.shift();

        for(const source of sorted){
          const score=inventoryDuplicateScore(target,source);
          if(score!==98){
            skipped.push({reason:'Bukan exact 98% saat validasi ulang',items:[target.name,source.name],score});
            continue;
          }
          merges.push({target_id:target.id,source_id:source.id});
        }
      }
    }

    if(!merges.length){
      return res.json({ok:true,groups_total:0,groups_merged:0,items_deactivated:0,stock_moved:0,skipped});
    }

    const result=await db.mergeInventoryDuplicatesBulk(merges,req.session.user.name);
    logActivity(req,'inventory','MERGE MASSAL 98% RPC',
      Number(result.items_deactivated||0)+' item · '+Number(result.stock_moved||0)+' stok dipindahkan');

    res.json({...result,skipped:[...(Array.isArray(result.skipped)?result.skipped:[]),...skipped]});
  }catch(e){
    console.error('[PXL-URG-0051J Bulk Merge 98%]',e);
    res.status(500).json({error:String(e.message||e)});
  }
});

app.post('/api/inventory/duplicates/merge-97-bulk', requireInventoryPermission('inventory_delete'), async (req,res)=>{
  try{
    const rows=await db.getInventoryItems();
    const items=Array.isArray(rows)?rows.filter(x=>x&&x.is_active!==false):[];
    const byId=new Map(items.map(x=>[String(x.id),x]));
    const adj=new Map(items.map(x=>[String(x.id),new Set()]));

    for(let i=0;i<items.length;i++){
      for(let j=i+1;j<items.length;j++){
        if(inventoryDuplicateScore(items[i],items[j])!==97)continue;
        adj.get(String(items[i].id)).add(String(items[j].id));
        adj.get(String(items[j].id)).add(String(items[i].id));
      }
    }

    const seen=new Set(),components=[];
    for(const item of items){
      const startId=String(item.id);
      if(seen.has(startId)||!adj.get(startId)?.size)continue;
      const stack=[startId],ids=[];seen.add(startId);
      while(stack.length){
        const id=stack.pop();ids.push(id);
        for(const n of adj.get(id)||[])if(!seen.has(n)){seen.add(n);stack.push(n);}
      }
      if(ids.length>1)components.push(ids.map(id=>byId.get(id)).filter(Boolean));
    }

    const merges=[],skipped=[];
    for(const component of components){
      const partitions=new Map();
      for(const item of component){
        const mode=String(item.tracking_mode||'quantity');
        const unit=inventoryMergeUnitClass(item.unit);
        const key=mode+'|'+unit;
        if(!partitions.has(key))partitions.set(key,[]);
        partitions.get(key).push(item);
      }

      for(const group of partitions.values()){
        if(group.length<2)continue;
        if(String(group[0].tracking_mode||'quantity')==='serial'){
          skipped.push({reason:'Tracking Serial',items:group.map(x=>x.name)});
          continue;
        }

        const sorted=[...group].sort((a,b)=>
          Number(b.stock||0)-Number(a.stock||0) ||
          String(a.sku||'').localeCompare(String(b.sku||''),'id',{numeric:true}) ||
          String(a.name||'').localeCompare(String(b.name||''),'id',{numeric:true})
        );
        const target=sorted.shift();

        for(const source of sorted){
          const score=inventoryDuplicateScore(target,source);
          if(score!==97){
            skipped.push({reason:'Bukan exact 97% saat validasi ulang',items:[target.name,source.name],score});
            continue;
          }
          merges.push({target_id:target.id,source_id:source.id});
        }
      }
    }

    if(!merges.length){
      return res.json({ok:true,groups_total:0,groups_merged:0,items_deactivated:0,stock_moved:0,skipped});
    }

    const result=await db.mergeInventoryDuplicatesBulk(merges,req.session.user.name);
    logActivity(req,'inventory','MERGE MASSAL 97% RPC',
      Number(result.items_deactivated||0)+' item · '+Number(result.stock_moved||0)+' stok dipindahkan');

    res.json({...result,skipped:[...(Array.isArray(result.skipped)?result.skipped:[]),...skipped]});
  }catch(e){
    console.error('[PXL-URG-0051K Bulk Merge 97%]',e);
    res.status(500).json({error:String(e.message||e)});
  }
});

app.post('/api/inventory/duplicates/deactivate', requireInventoryPermission('inventory_delete'), async (req,res)=>{
  try{
    const id=String(req.body.item_id||'').trim();
    if(!id)return res.status(400).json({error:'Item wajib dipilih.'});
    const item=await db.getInventoryItem(id);
    if(!item||item.is_active===false)return res.status(404).json({error:'Item tidak ditemukan / sudah nonaktif.'});
    if(Number(item.stock||0)!==0)return res.status(400).json({error:'Item masih memiliki stok '+Number(item.stock||0)+' '+(item.unit||'pcs')+'. Merge atau nolkan stok melalui proses Inventory yang benar sebelum dinonaktifkan.'});
    const updated=await db.updateInventoryItem(item.id,{is_active:false});
    logActivity(req,'inventory','NONAKTIF ITEM DUPLIKAT',item.name+' · '+(item.sku||'-'));
    res.json({ok:true,item:updated});
  }catch(e){res.status(500).json({error:e.message});}
});

app.post('/api/inventory/items/:id/restock-batch', requireInventoryPermission('inventory_manage'), async (req, res) => {
  try {
    const item = await db.getInventoryItem(req.params.id);
    if (!item) return res.status(404).json({ error: 'Barang tidak ditemukan.' });
    const serialNumbers = Array.isArray(req.body.serial_numbers)
      ? req.body.serial_numbers.map(v => String(v || '').trim()).filter(Boolean) : [];
    const qty = item.tracking_mode === 'serial' ? serialNumbers.length : Number(req.body.qty || 0);
    if (qty <= 0) return res.status(400).json({ error: 'Qty restock harus lebih dari 0.' });
    const result = await db.restockInventoryBatch(item.id, qty, serialNumbers, String(req.body.reference || 'Restock').trim(), req.session.user.name);
    logActivity(req, 'inventory', 'RESTOCK BATCH', `${item.name} +${qty} ${item.unit}`);
    res.json(result);
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.post('/api/inventory/items/:id/restock', requireInventoryPermission('inventory_manage'), async (req, res) => {
  try {
    const qty = Number(req.body.qty || 0);
    if (qty <= 0) return res.status(400).json({ error: 'Qty restock harus lebih dari 0.' });
    const item = await db.getInventoryItem(req.params.id);
    if (!item) return res.status(404).json({ error: 'Barang tidak ditemukan.' });
    const balance = Number(item.stock || 0) + qty;
    const updated = await db.updateInventoryItem(item.id, { stock: balance });
    await db.insertInventoryTransaction({
      item_id: item.id, transaction_type: 'RESTOCK', qty, balance_after: balance,
      reference: req.body.reference || 'Restock', notes: req.body.notes || null, created_by: req.session.user.name
    });
    logActivity(req, 'inventory', 'RESTOCK', `${item.name} +${qty} ${item.unit}`);
    res.json(updated);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/inventory/opname', requireInventoryPermission('inventory_opname'), async (req, res) => {
  try {
    const lines = Array.isArray(req.body.items) ? req.body.items : [];
    if (!lines.length) return res.status(400).json({ error: 'Tidak ada barang untuk opname.' });
    let matched = 0, different = 0;
    const opname = await db.insertInventoryOpname({ item_count: lines.length, matched_count: 0, difference_count: 0, created_by: req.session.user.name, notes: req.body.notes || null });
    for (const line of lines) {
      const item = await db.getInventoryItem(line.item_id);
      if (!item) continue;
      const system = Number(item.stock || 0), physical = Number(line.physical_stock || 0), diff = physical - system;
      diff === 0 ? matched++ : different++;
      await db.insertInventoryOpnameItem({ opname_id: opname.id, item_id: item.id, system_stock: system, physical_stock: physical, difference: diff, notes: line.notes || null });
      if (diff !== 0) {
        await db.updateInventoryItem(item.id, { stock: physical });
        await db.insertInventoryTransaction({ item_id: item.id, transaction_type: 'OPNAME', qty: diff, balance_after: physical, reference: `Opname ${opname.id}`, notes: line.notes || null, created_by: req.session.user.name });
      }
    }
    await db.updateInventoryOpname(opname.id, { matched_count: matched, difference_count: different });
    logActivity(req, 'inventory', 'STOCK OPNAME', `${lines.length} item · ${different} selisih`);
    res.json({ ok: true, item_count: lines.length, matched_count: matched, difference_count: different });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ─────────────────────────────────────────
// UNIVERSAL REPORTS + INVOICE PDF TEMPLATE
// PXL-REV-0035 CUMULATIVE
// ─────────────────────────────────────────
async function getReportRows(moduleName){
  const crm=await db.getCrmReport();
  const modules={
    dashboard:[{...crm.counts,revenue:crm.revenue,pipeline:crm.pipeline}],
    report:crm.tickets,
    tickets:crm.tickets,
    invoice:[...(crm.invoices||[]), ...((await db.getStandaloneInvoices())||[])],
    kpi:[{module:'KPI',tickets:crm.counts.tickets,invoices:crm.counts.invoices,revenue:crm.revenue}],
    sales:crm.sales_orders,
    kunjungan:crm.visits,
    archive:await db.getArchivedTickets(),
    users:await db.getUsers(),
    actlog:await db.getLogs(),
    materials:await db.getMRForms(),
    inventory:[{keterangan:'Inventory menggunakan PostgreSQL/PostgREST VPS. Export detail tetap tersedia dari tombol Export Excel pada modul Inventory.'}],
    pr:await db.getPurchaseRequests(),
    projects:crm.projects,
    crm:[...(crm.customers||[]),...(crm.sales_orders||[]),...(crm.work_orders||[])],
    supplier:await db.getSuppliers()
  };
  if(!(moduleName in modules)) throw new Error('Module report tidak dikenal');
  return modules[moduleName]||[];
}
app.get('/api/reports/:module.:format', requireAuth, async(req,res)=>{
  try{
    const rows=await getReportRows(req.params.module);
    const title=`Report ${req.params.module}`;
    if(req.params.format==='xlsx') return reportSvc.writeExcel(res,title,rows);
    if(req.params.format==='pdf') return reportSvc.writePdf(res,title,rows);
    res.status(400).json({error:'Format report harus pdf atau xlsx'});
  }catch(e){res.status(500).json({error:e.message});}
});
app.get('/api/invoices/:id/template.pdf', requireAuth, async(req,res)=>{
  try{
    const id=req.params.id;
    const crm=(await db.getCrmInvoices()).find(x=>String(x.id)===id||String(x.invoice_number)===id);
    if(crm) return reportSvc.invoicePdf(res,crm);
    const standalone=(await db.getStandaloneInvoices()).find(x=>String(x.id)===id);
    if(standalone) return reportSvc.invoicePdf(res,{...standalone,invoice_number:standalone.invoice_number||standalone.original_name,customer_name:standalone.customer_name||'Customer'});
    const tickets=await db.getTickets(null,true);
    for(const t of tickets){
      const invs=await db.getInvoicesByTicket(t.id);
      const inv=(invs||[]).find(x=>String(x.id)===id);
      if(inv) return reportSvc.invoicePdf(res,{...inv,invoice_number:inv.invoice_number||inv.original_name,customer_name:t.customer_name,description:inv.description||`Invoice WO ${t.wo_number||'-'}`});
    }
    res.status(404).json({error:'Invoice tidak ditemukan'});
  }catch(e){res.status(500).json({error:e.message});}
});

// PXL-URG-0043 — Master Pricelist persistent cache/history API (Superadmin only).
require('./pxl-urg-0043-master-pricelist-cache')(app,{requireAuth,db});

// PXL-STG-0009A — modul terpisah Form Cuti / Izin
require('./pxl-stg-0009a-leave-api')(app,{db,requireAuth,logActivity});

// PXL-ATT-0001 — Absensi Online V1
require('./pxl-attendance-api')(app,{db,requireAuth,logActivity,cloudinaryReady,cloudinarySignature,CLOUDINARY_CLOUD_NAME,CLOUDINARY_API_KEY});

// PXL-RPT-0001 — Superadmin-only, read-only Report Center.
require('./report-center-api').install(app,{db,requireAuth,reportSvc});

// PXL-CORP-0007A — independent monitoring routes.
require('./pxl-corp-0007a-api')(app,{db,requireAuth});

// SPA fallback harus berada setelah seluruh route API/report.
app.get('*', (req, res) => res.sendFile(path.join(__dirname,'public','index.html')));

app.listen(PORT, () => {
  console.log(`\n✅ Helpdesk Pixel v5.3 → http://localhost:${PORT}`);
  console.log(`💾 Mode: ${db.USE_POSTGREST ? 'PostgREST VPS' : 'Local JSON'}`);
  console.log(`🗑️  Auto-delete invoice attachment: ${ATTACH_EXPIRE_DAYS} hari\n`);

  // Jalankan saat server start
  cleanExpiredAttachments();

  // Jalankan setiap 24 jam
  setInterval(cleanExpiredAttachments, 24 * 60 * 60 * 1000);
});